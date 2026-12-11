(function () {
  const existing = globalThis.__laterOnReadingPosition;
  if (existing && !existing.disposed) {
    try { if (existing.isListening?.()) return; } catch {}
    try { existing.dispose?.(); } catch {}
  }
  const normalize = globalThis.LaterOnUrl.normalize;

  const state = {
    itemId: null,
    expectedUrl: "",
    href: "",
    savedY: 0,
    lastY: 0,
    armed: false,
    saveTimer: null,
    prompt: null,
    promptPending: false,
    language: "",
    promptTimer: null,
    restoreTimers: [],
    disposed: false,
    dispose: null,
    isListening: () => chrome.runtime.onMessage.hasListener(handleInit)
  };
  globalThis.__laterOnReadingPosition = state;
  const initTimer = setTimeout(dispose, 5000);

  function scrollPosition() {
    return Math.max(0, Math.round(window.scrollY || window.pageYOffset || 0));
  }

  function matchesPage() {
    if (state.disposed || !state.itemId) return false;
    const href = window.location.href;
    if (href === state.href) return true;
    if (normalize(href) !== state.expectedUrl) {
      dispose();
      return false;
    }
    state.href = href;
    return true;
  }

  function removePrompt() {
    clearTimeout(state.promptTimer);
    state.prompt?.remove();
    state.prompt = null;
  }

  function isContextInvalidError(error) {
    return /extension context invalidated|context invalidated/i.test(String(error?.message || error || ""));
  }

  function listenForInput(enabled) {
    for (const event of ["wheel", "touchstart", "pointerdown", "keydown"]) {
      if (enabled) window.addEventListener(event, userStartedReading, { passive: true });
      else window.removeEventListener(event, userStartedReading);
    }
  }

  function stopTracking() {
    clearTimeout(state.saveTimer);
    state.saveTimer = null;
    for (const timer of state.restoreTimers) clearTimeout(timer);
    state.restoreTimers = [];
    removePrompt();
    listenForInput(false);
    window.removeEventListener("scroll", scheduleSave);
  }

  function dispose() {
    if (state.disposed) return;
    state.disposed = true;
    clearTimeout(initTimer);
    stopTracking();
    document.removeEventListener("visibilitychange", onVisibility);
    window.removeEventListener("pagehide", onPageHide);
    window.removeEventListener("pageshow", onVisibility);
    window.removeEventListener("hashchange", matchesPage);
    window.removeEventListener("popstate", matchesPage);
    globalThis.navigation?.removeEventListener("currententrychange", matchesPage);
    try { chrome.runtime.onMessage.removeListener(handleInit); } catch {}
  }
  state.dispose = dispose;

  // `chrome.runtime.sendMessage(...).catch(...)` 只处理 Promise 拒绝；扩展上下文失效时
  // sendMessage 本身会在返回 Promise 之前同步 throw。必须把调用也放进 try/catch。
  function safeSendMessage(message) {
    if (state.disposed) return Promise.resolve(null);
    try {
      const pending = chrome.runtime.sendMessage(message);
      return Promise.resolve(pending).catch((error) => {
        if (isContextInvalidError(error)) dispose();
        return null;
      });
    } catch (error) {
      // 同步抛错在内容脚本里基本只会发生于扩展更新 / 重载；直接停掉旧实例，
      // 之后新版本再次注入时会建立一套干净监听。
      dispose();
      return Promise.resolve(null);
    }
  }

  function safeRuntimeUrl(path) {
    if (state.disposed) return "";
    try { return chrome.runtime.getURL(path); }
    catch { dispose(); return ""; }
  }

  function sendPosition() {
    if (!state.armed || !matchesPage()) return;
    const y = scrollPosition();
    if (Math.abs(y - state.lastY) < 8) return;
    state.lastY = y;
    const itemId = state.itemId;
    safeSendMessage({ type: "SAVE_READING_POSITION", itemId, y }).then((response) => {
      if (response?.ok === false && state.itemId === itemId) dispose();
    });
  }

  function scheduleSave() {
    if (document.hidden || !state.armed || !matchesPage()) return;
    clearTimeout(state.saveTimer);
    state.saveTimer = null;
    if (Math.abs(scrollPosition() - state.lastY) < 8) return;
    state.saveTimer = setTimeout(() => {
      state.saveTimer = null;
      if (!document.hidden) sendPosition();
    }, 500);
  }

  function userStartedReading(event) {
    if (!matchesPage()) return;
    if (state.prompt && event?.composedPath?.().includes(state.prompt)) return;
    state.promptPending = false;
    for (const timer of state.restoreTimers) clearTimeout(timer);
    state.restoreTimers = [];
    state.armed = true;
    removePrompt();
    listenForInput(false);
    if (!document.hidden) window.addEventListener("scroll", scheduleSave, { passive: true });
  }

  function continueFromSavedPosition() {
    if (document.hidden || !matchesPage()) return;
    const target = state.savedY;
    removePrompt();
    window.scrollTo({ top: target, behavior: "smooth" });
    // 图片和异步正文可能继续撑高页面；短暂复查两次，仍只恢复同一个 scrollY。
    state.restoreTimers = [450, 1100].map((delay) => setTimeout(() => {
      if (document.hidden || !matchesPage()) return;
      window.scrollTo({ top: target, behavior: "auto" });
      if (delay === 1100) {
        state.lastY = scrollPosition();
        userStartedReading();
      }
    }, delay));
  }

  function showPrompt(language) {
    if (state.disposed) return;
    removePrompt();
    const host = document.createElement("div");
    host.id = "lateron-reading-position";
    const shadow = host.attachShadow({ mode: "open" });
    const en = language === "en";
    const iconUrl = safeRuntimeUrl("icon128.png");
    if (!iconUrl) return;
    shadow.innerHTML = `
      <style>
        :host{all:initial;position:fixed;right:28px;top:50%;transform:translateY(-50%);z-index:2147483647}
        .box{font-family:"PingFang SC","Microsoft YaHei",-apple-system,BlinkMacSystemFont,"Segoe UI",system-ui,sans-serif;font-weight:500;display:flex;align-items:center;gap:8px;padding:10px 12px 10px 10px;border:1px solid rgba(255,255,255,.14);border-radius:999px;background:rgba(24,23,21,.94);box-shadow:0 14px 38px rgba(0,0,0,.24),inset 0 1px 0 rgba(255,255,255,.06);color:#fff;backdrop-filter:blur(18px);animation:lateron-in .28s cubic-bezier(.22,1,.36,1) both}
        .mark{display:block;width:36px;height:36px;border-radius:50%;object-fit:cover;box-shadow:0 4px 10px rgba(0,0,0,.22)}
        button{all:unset;box-sizing:border-box;cursor:pointer}
        .resume{padding:12px 20px;border-radius:999px;font-family:inherit;font-weight:650;font-size:15px;line-height:1.2;letter-spacing:.01em;white-space:nowrap}
        .resume:hover{background:rgba(255,255,255,.11)}
        .close{display:grid;place-items:center;width:34px;height:34px;margin-left:2px;border-radius:50%;color:rgba(255,255,255,.58)}
        .close svg{display:block;width:16px;height:16px;fill:none;stroke:currentColor;stroke-width:2;stroke-linecap:round}
        .close:hover{background:rgba(255,255,255,.1);color:#fff}
        @keyframes lateron-in{from{opacity:0;transform:translateX(16px) scale(.96)}to{opacity:1;transform:none}}
        @media(prefers-reduced-motion:reduce){.box{animation:none}}
        @media(max-width:520px){:host{right:12px}.box{max-width:calc(100vw - 24px)}}
      </style>
      <div class="box" role="status">
        <img class="mark" src="${iconUrl}" alt="" />
        <button class="resume" type="button">${en ? "Continue from last position" : "继续上次位置"}</button>
        <button class="close" type="button" aria-label="${en ? "Dismiss" : "关闭"}"><svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3.5 3.5l9 9m0-9-9 9"/></svg></button>
      </div>`;
    shadow.querySelector(".resume").addEventListener("click", continueFromSavedPosition);
    shadow.querySelector(".close").addEventListener("click", () => userStartedReading());
    (document.documentElement || document.body).appendChild(host);
    state.prompt = host;
    state.promptTimer = setTimeout(removePrompt, 12000);
  }

  function onVisibility() {
    if (!matchesPage()) return;
    if (document.hidden) {
      if (state.saveTimer !== null) sendPosition();
      state.promptPending ||= Boolean(state.prompt || state.restoreTimers.length);
      stopTracking();
      return;
    }
    if (state.armed) {
      window.addEventListener("scroll", scheduleSave, { passive: true });
      return;
    }
    if (state.prompt || state.restoreTimers.length) return;
    if (state.promptPending) {
      state.promptPending = false;
      showPrompt(state.language);
    }
    if (!state.disposed) listenForInput(true);
  }

  function onPageHide(event) {
    if (state.saveTimer !== null) sendPosition();
    if (event.persisted) {
      state.promptPending ||= Boolean(state.prompt || state.restoreTimers.length);
      stopTracking();
    } else dispose();
  }

  function handleInit(message, _sender, sendResponse) {
    if (state.disposed || message?.type !== "LATERON_READING_POSITION_INIT" || !message.itemId) return;
    const href = window.location.href;
    if (normalize(href) !== message.expectedUrl) return;
    if (state.itemId === message.itemId && state.expectedUrl === message.expectedUrl) {
      state.language = message.language;
      sendResponse({ ok: true });
      return;
    }
    clearTimeout(initTimer);
    stopTracking();
    state.itemId = message.itemId;
    state.expectedUrl = message.expectedUrl;
    state.href = href;
    state.savedY = Math.max(0, Number(message.y) || 0);
    state.lastY = scrollPosition();
    state.language = message.language;
    state.promptPending = state.savedY >= 160 && Math.abs(state.lastY - state.savedY) >= 120;
    state.armed = !state.promptPending;
    onVisibility();
    sendResponse({ ok: true });
  }

  try {
    chrome.runtime.onMessage.addListener(handleInit);
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("pagehide", onPageHide);
    window.addEventListener("pageshow", onVisibility);
    window.addEventListener("hashchange", matchesPage);
    window.addEventListener("popstate", matchesPage);
    globalThis.navigation?.addEventListener("currententrychange", matchesPage);
  } catch {
    dispose();
  }
})();
