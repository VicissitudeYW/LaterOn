(function () {
  const ITEMS_KEY = "laterOnItems";
  const POSITIONS_KEY = "laterOnReadingPositions";
  const SETTINGS_KEY = "laterOnSettings";
  const START_TIMEOUT_MS = 12_000;
  const START_CONCURRENCY = 4;
  const TAB_ATTEMPT_TIMEOUT_MS = 1500;
  const RETRY_DELAYS_MS = [0, 100, 250, 500, 1000, 2000, 4000];
  const TIMEOUT_RETRY_LIMIT = 1;
  const ATTEMPT_TIMED_OUT = Symbol("attempt timed out");
  const normalize = globalThis.LaterOnUrl.normalize;
  const startingTabs = new Map();

  function fairAttemptTimeout(deadline, remainingTargets) {
    const remainingMs = Math.max(0, deadline - Date.now());
    return Math.max(25, Math.min(TAB_ATTEMPT_TIMEOUT_MS,
      remainingMs * START_CONCURRENCY / Math.max(1, remainingTargets) * 0.5));
  }

  async function initializeTab({ tabId, message, token }, deadline, attemptTimeout, inFlightInjections) {
    const tabDeadline = Math.min(deadline, Date.now() + attemptTimeout);
    const canRetry = () => startingTabs.get(tabId) === token && Date.now() < deadline;
    const current = () => canRetry() && Date.now() < tabDeadline;
    const bounded = (promise, limit = Infinity) => {
      const remainingMs = Math.max(0, tabDeadline - Date.now());
      const timedOutValue = remainingMs <= limit ? ATTEMPT_TIMED_OUT : null;
      return withTimeout(Promise.resolve(promise).catch(() => null), Math.min(limit, remainingMs), timedOutValue);
    };
    const retryTimedOutAttempt = () => canRetry() ? "retry-timeout" : "stop";
    if (!canRetry()) return "stop";
    if (!current()) return "retry-timeout";
    const tab = await bounded(chrome.tabs.get(tabId));
    if (tab === ATTEMPT_TIMED_OUT) return retryTimedOutAttempt();
    if (!canRetry() || !tab || tab.discarded || tab.frozen) return "stop";
    if (tab.pendingUrl) return normalize(tab.pendingUrl) === message.expectedUrl ? "retry" : "stop";
    if (normalize(tab.url) !== message.expectedUrl) {
      return !tab.url || tab.url === "about:blank" || tab.status === "loading" ? "retry" : "stop";
    }
    if (!current()) return "retry-timeout";

    const existing = await bounded(chrome.tabs.sendMessage(tabId, message, { frameId: 0 }), 500);
    if (existing === ATTEMPT_TIMED_OUT) return retryTimedOutAttempt();
    if (!canRetry()) return "stop";
    if (existing?.ok) return "started";
    if (!current()) return "retry-timeout";
    let injectionPromise = inFlightInjections.get(tabId);
    if (!injectionPromise) {
      injectionPromise = Promise.resolve().then(() => chrome.scripting.executeScript({
        target: { tabId }, files: ["url-utils.js", "content-reading-position.js"]
      }));
      inFlightInjections.set(tabId, injectionPromise);
      const clearInjection = () => {
        if (inFlightInjections.get(tabId) === injectionPromise) inFlightInjections.delete(tabId);
      };
      injectionPromise.then(clearInjection, clearInjection);
    }
    const injection = await bounded(injectionPromise);
    if (injection === ATTEMPT_TIMED_OUT) return tab.status === "loading" ? "retry" : retryTimedOutAttempt();
    const documentId = injection?.[0]?.documentId;
    if (!canRetry()) return "stop";
    if (!documentId) {
      return tab.status === "loading" ? "retry" : current() ? "stop" : "retry-timeout";
    }
    if (!current()) return "retry-timeout";
    const response = await bounded(chrome.tabs.sendMessage(tabId, message, { documentId }));
    if (response === ATTEMPT_TIMED_OUT) return retryTimedOutAttempt();
    if (!canRetry()) return "stop";
    if (response?.ok === true) return "started";
    return current() ? "stop" : "retry-timeout";
  }

  async function start(targets, knownItems) {
    if (!Array.isArray(targets)) return 0;
    const deadline = Date.now() + START_TIMEOUT_MS;
    const requests = new Map(targets.filter((entry) => Number.isInteger(entry?.tabId) && entry.tabId >= 0
      && typeof entry.itemId === "string" && entry.itemId).map(({ tabId, itemId }) => [tabId, itemId]));
    if (!requests.size) return 0;
    const token = Symbol();
    const inFlightInjections = new Map();
    for (const tabId of requests.keys()) startingTabs.set(tabId, token);
    try {
      const keys = knownItems ? [POSITIONS_KEY, SETTINGS_KEY] : [ITEMS_KEY, POSITIONS_KEY, SETTINGS_KEY];
      const stored = await withTimeout(chrome.storage.local.get(keys), START_TIMEOUT_MS, null);
      if (!stored) return 0;
      const items = new Map((knownItems || stored[ITEMS_KEY] || []).map((item) => [item.id, item]));
      const language = stored[SETTINGS_KEY]?.language === "en" ? "en" : "zh-CN";
      let tasks = [...requests].flatMap(([tabId, itemId]) => {
        const url = items.get(itemId)?.url;
        return /^https?:\/\//i.test(url || "") ? [{ tabId, token, message: {
          type: "LATERON_READING_POSITION_INIT", itemId, expectedUrl: normalize(url), y: stored[POSITIONS_KEY]?.[itemId] || 0, language
        }, timeoutRetries: 0 }] : [];
      });
      let started = 0;
      for (const delay of RETRY_DELAYS_MS) {
        if (!tasks.length || Date.now() + delay >= deadline) break;
        if (delay) await new Promise((resolve) => setTimeout(resolve, delay));
        const retry = [];
        let next = 0;
        await Promise.all(Array.from({ length: Math.min(START_CONCURRENCY, tasks.length) }, async () => {
          while (next < tasks.length && Date.now() < deadline) {
            const index = next++;
            const task = tasks[index];
            const timeout = delay === 0 ? fairAttemptTimeout(deadline, tasks.length - index) : TAB_ATTEMPT_TIMEOUT_MS;
            const result = await initializeTab(task, deadline, timeout, inFlightInjections).catch(() => "stop");
            if (result === "started") started++;
            else if (result === "retry") retry.push(task);
            else if (result === "retry-timeout" && timeout < TAB_ATTEMPT_TIMEOUT_MS
              && task.timeoutRetries < TIMEOUT_RETRY_LIMIT) {
              retry.push({ ...task, timeoutRetries: task.timeoutRetries + 1 });
            }
          }
        }));
        tasks = retry;
      }
      return started;
    } finally {
      for (const tabId of requests.keys()) if (startingTabs.get(tabId) === token) startingTabs.delete(tabId);
      inFlightInjections.clear();
    }
  }

  async function navigate(tabId, itemId) {
    const stored = await chrome.storage.local.get(ITEMS_KEY);
    const item = (stored[ITEMS_KEY] || []).find((entry) => entry.id === itemId);
    if (!/^https?:\/\//i.test(item?.url || "")) return false;
    await chrome.tabs.update(tabId, { url: item.url });
    start([{ tabId, itemId }], [item]).catch(() => {});
    return true;
  }

  async function savePosition(itemId, rawY, sender) {
    if (typeof itemId !== "string" || !itemId || !Number.isFinite(rawY)
      || sender.frameId !== 0 || !Number.isInteger(sender.tab?.id) || !/^https?:\/\//i.test(sender.url || "")) return false;
    const y = Math.max(0, Math.round(rawY));
    const page = normalize(sender.url);
    if (sender.tab.url && normalize(sender.tab.url) !== page) return false;
    return globalThis.LaterOnQueueItemWrite(async () => {
      const stored = await chrome.storage.local.get([ITEMS_KEY, POSITIONS_KEY]);
      const item = (stored[ITEMS_KEY] || []).find((entry) => entry.id === itemId);
      if (!item || normalize(item.url) !== page) return false;
      const positions = stored[POSITIONS_KEY] || {};
      if (Math.abs(Number(positions[itemId] || 0) - y) >= 8) {
        await chrome.storage.local.set({ [POSITIONS_KEY]: { ...positions, [itemId]: y } });
      }
      return true;
    });
  }

  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    const type = message?.type;
    let task;
    if (type === "SAVE_READING_POSITION") {
      task = savePosition(message.itemId, message.y, sender).then((ok) => ({ ok }));
    } else if (type === "START_READING_POSITION" || type === "NAVIGATE_READING_TAB") {
      const page = sender.url?.split(/[?#]/, 1)[0];
      const library = page === chrome.runtime.getURL("library.html");
      if (!library && page !== chrome.runtime.getURL("sidepanel.html")) return;
      if (type === "NAVIGATE_READING_TAB") {
        if (!library || sender.tab?.id !== message.tabId || !Number.isInteger(message.tabId)) return;
        task = navigate(message.tabId, message.itemId).then((ok) => ({ ok }));
      } else {
        task = start(message.targets).then((started) => ({ ok: started > 0, started }));
      }
    } else return;
    task.then(sendResponse).catch(() => sendResponse({ ok: false }));
    return true;
  });

  globalThis.LaterOnReadingPositions = { start };
})();
