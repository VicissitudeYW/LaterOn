const settings = window.LaterOnSettings;
// 翻译助手：设置页的动态文字（拼出来的句子、对话框、诊断行）统一走 i18n 词典。
// 兜底：个别环境（如测试）没加载 i18n.js 时，直接返回词条 key，不让页面崩掉。
const t = (...args) => (window.LaterOnI18n ? window.LaterOnI18n.t(...args) : String(args[0] ?? ""));
// 当前是不是英文界面（影响标点全角/半角和日期格式这类细节）。
const isEn = () => document.documentElement.lang === "en";

// 「已读收藏自动清除」的天数：最短 30 天、最长 180 天，默认 30 天。
// 用户手打的数字可能是 5 或 999，这里统一夹回合法区间再存。
const MIN_CLEAN_DAYS = 30;
const MAX_CLEAN_DAYS = 180;
const TRASH_RETENTION_MS = 30 * 86400000;
const restoringIds = new Set();
let trashRenderGeneration = 0;
let dataOperationPending = false;
function clampDays(value) {
  const days = Number(value);
  if (!Number.isFinite(days)) return MIN_CLEAN_DAYS;
  return Math.min(MAX_CLEAN_DAYS, Math.max(MIN_CLEAN_DAYS, Math.round(days)));
}

async function init() {
  await window.LaterOnI18n?.getLanguage();
  window.LaterOnI18n?.applyStatic();
  // 浏览器标签页的标题也跟着语言走（HTML 里的 <title> 只是中文默认值）。
  document.title = `LaterOn · ${t("settings")}`;
  const current = await settings.get();

  // 还原控件当前值
  document.querySelectorAll("[data-setting]").forEach((el) => {
    const value = current[el.dataset.setting];
    if (el.type === "checkbox") el.checked = !!value;
    else if (el.type === "number") el.value = clampDays(value);
    else if (el.tagName === "SELECT") el.value = value;
    else if (el.classList.contains("segmented")) {
      el.querySelectorAll("button").forEach((b) => b.classList.toggle("active", b.dataset.value === value));
    }
  });
  syncAutoCleanControls();

  // 开关 / 下拉：改动即保存
  document.querySelectorAll("[data-setting]").forEach((el) => {
    if (el.classList.contains("segmented")) return;
    const handler = async () => {
      const key = el.dataset.setting;
      const previous = current[key];
      let value;
      if (el.type === "number") {
        // 天数输入：非数字或超出 30–180 就夹回合法范围，并把框里的数改回夹过的值。
        const clamped = clampDays(el.value);
        el.value = clamped;
        value = clamped;
      } else {
        value = el.type === "checkbox" ? el.checked : el.value;
      }
      el.disabled = true;
      if (key === "autoCleanEnabled") syncAutoCleanControls();
      try {
        await settings.set({ [key]: value });
        current[key] = value;
      } catch {
        if (el.type === "checkbox") el.checked = !!previous;
        else el.value = el.type === "number" ? clampDays(previous) : previous;
        await LaterOnDialog.alert({ tone: "danger", title: t("operationFailed"), message: t("settingsSaveFailed") });
      } finally {
        el.disabled = false;
        syncAutoCleanControls();
      }
    };
    el.addEventListener("change", handler);
  });

  // 分段按钮（主题 / 字号）
  document.querySelectorAll(".segmented").forEach((seg) => {
    const key = seg.dataset.setting;
    seg.querySelectorAll("button").forEach((button) => {
      button.addEventListener("click", async () => {
        seg.querySelectorAll("button").forEach((b) => b.classList.remove("active"));
        button.classList.add("active");
        await settings.set({ [key]: button.dataset.value });
        if (key === "language") {
          await window.LaterOnI18n?.setLanguage(button.dataset.value);
          window.setTimeout(() => window.location.reload(), 0);
        }
      });
    });
  });

  // 快捷键：展示当前绑定
  try {
    const commands = await chrome.commands.getAll();
    const save = commands.find((c) => c.name === "quick-save");
    const translate = commands.find((c) => c.name === "toggle-translation");
    const saveAll = commands.find((c) => c.name === "save-all-tabs");
    document.querySelector("#cmdSave").textContent = save?.shortcut ? t("shortcutDefault", { shortcut: save.shortcut, def: "Alt+1" }) : t("shortcutNotSet", { def: "Alt+1" });
    document.querySelector("#cmdTranslate").textContent = translate?.shortcut ? t("shortcutDefault", { shortcut: translate.shortcut, def: "Alt+2" }) : t("shortcutNotSet", { def: "Alt+2" });
    document.querySelector("#cmdSaveAll").textContent = saveAll?.shortcut ? t("shortcutDefault", { shortcut: saveAll.shortcut, def: "Alt+Shift+1" }) : t("shortcutNotSet", { def: "Alt+Shift+1" });
  } catch {
    document.querySelector("#cmdSave").textContent = t("shortcutNotSet", { def: "Alt+1" });
    document.querySelector("#cmdTranslate").textContent = t("shortcutNotSet", { def: "Alt+2" });
    document.querySelector("#cmdSaveAll").textContent = t("shortcutNotSet", { def: "Alt+Shift+1" });
  }

  document.querySelector("#openShortcuts").addEventListener("click", () => {
    chrome.tabs.create({ url: "chrome://extensions/shortcuts" }).catch(() => {
      LaterOnDialog.alert({
        title: t("openShortcutsFailTitle"),
        message: t("openShortcutsFailMsg")
      });
    });
  });

  document.querySelector("#replayOnboarding")?.addEventListener("click", async () => {
    const url = `${chrome.runtime.getURL("library.html")}?guide=1`;
    const tab = await chrome.tabs.getCurrent().catch(() => null);
    if (tab?.id) await chrome.tabs.update(tab.id, { url });
    else window.location.href = url;
  });

  watchDiagnostics();

  // 返回：回到全屏收藏墙。
  // 优先走「真正的后退」——从收藏墙切过来的话，退回上一步就是刚才那面墙（滚动位置也保留）。
  // 如果设置页是单独打开的（比如从扩展的选项进来），没有上一步可退，就直接打开全屏页。
  document.querySelector("#back").addEventListener("click", (event) => {
    event.preventDefault();
    const libraryUrl = chrome.runtime.getURL("library.html");
    const goToLibrary = () => { window.location.href = libraryUrl; };
    if (window.history.length > 1) {
      window.history.back();
      // 页面真跳走了，这个定时器会跟着页面一起消失；它还能跑说明没退成，兜底跳过去。
      window.setTimeout(goToLibrary, 300);
      return;
    }
    goToLibrary();
  });

  // 点左上角的品牌标识 = 回全屏首页。
  // 和右边那个「返回收藏」刻意做得不一样：返回是「退回上一步」（可能是某个项目、某个滚动位置），
  // 品牌标识是「回首页」——所以先把「当前项目」复位成全部项目再跳过去，
  // 无论刚才钻在哪个项目里，过去都是首页那一屏。
  document.querySelector("#settingsHome").addEventListener("click", async (event) => {
    event.preventDefault();
    const url = chrome.runtime.getURL("library.html");
    if (event.metaKey || event.ctrlKey || event.shiftKey) {
      chrome.tabs.create({ url });
      return;
    }
    try {
      await chrome.storage.local.set({ laterOnActiveProject: "all" });
    } catch {
      // 存不下也得让人回得去：跳过去就是了，大不了还是上次那个项目。
    }
    const tab = await chrome.tabs.getCurrent();
    if (tab?.id) await chrome.tabs.update(tab.id, { url });
    else window.location.href = url;
  });

  // 导出收藏
  document.querySelector("#exportBtn").addEventListener("click", async () => {
    if (dataOperationPending) return;
    setDataOperationPending(true);
    try {
      const response = await chrome.runtime.sendMessage({ type: "EXPORT_BACKUP" });
      if (!response?.ok || !Array.isArray(response.backup?.items)) throw new Error(response?.error || t("operationFailed"));
      const payload = { ...response.backup, version: 3, readingPositions: response.backup.readingPositions || {} };
      const blob = new Blob([JSON.stringify(payload, null, 2)], { type: "application/json" });
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = `lateron-backup-${new Date().toISOString().slice(0, 10)}.json`;
      link.click();
      window.setTimeout(() => URL.revokeObjectURL(url), 0);
    } catch (error) {
      await showDataError("exportFailTitle", error);
    } finally {
      setDataOperationPending(false);
    }
  });

  // 导入收藏（按网址去重合并）
  const fileInput = document.querySelector("#importFile");
  document.querySelector("#importBtn").addEventListener("click", () => fileInput.click());
  fileInput.addEventListener("change", async () => {
    const file = fileInput.files[0];
    if (!file || dataOperationPending) return;
    setDataOperationPending(true);
    try {
      const parsed = JSON.parse(await file.text());
      if (!parsed || !Array.isArray(parsed.items)) throw new Error(t("importBadFile"));
      const response = await chrome.runtime.sendMessage({ type: "IMPORT_BACKUP", backup: parsed });
      if (!response?.ok) throw new Error(response?.error || t("operationFailed"));
      await LaterOnDialog.alert({
        tone: "success",
        title: t("importDoneTitle"),
        message: t("importDoneMsg", { added: response.added || 0, duplicates: response.duplicates || 0, invalid: response.invalid || 0, total: response.total || 0 })
      });
    } catch (error) {
      await showDataError("importFailTitle", error);
    } finally {
      fileInput.value = "";
      setDataOperationPending(false);
    }
  });

  // 清空所有收藏
  document.querySelector("#wipeBtn").addEventListener("click", async () => {
    if (dataOperationPending) return;
    setDataOperationPending(true);
    try {
      const confirmed = await LaterOnDialog.confirm({
        tone: "danger",
        title: t("wipeConfirmTitle"),
        message: t("wipeConfirmMsg"),
        confirmText: t("wipeConfirmBtn")
      });
      if (!confirmed) return;
      const response = await chrome.runtime.sendMessage({ type: "CLEAR_ITEMS" });
      if (!response?.ok) throw new Error(response?.error || t("operationFailed"));
      try { localStorage.removeItem("laterOnPanelCache"); } catch {}
      await renderTrash(response.trash);
      await LaterOnDialog.alert({ tone: "success", title: t("wipeDoneTitle"), message: t("wipeDoneMsg") });
    } catch (error) {
      await showDataError("wipeFailTitle", error);
    } finally {
      setDataOperationPending(false);
    }
  });

  document.querySelector("#trashList")?.addEventListener("click", async (event) => {
    const button = event.target.closest("button[data-trash-id]");
    if (button) await restoreTrashItem(button.dataset.trashId);
  });
  document.querySelector("#trashDetails")?.addEventListener("toggle", (event) => {
    if (event.target.open) renderTrash().catch(() => setTrashStatus(t("trashLoadFailed")));
  });
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === "local" && changes.laterOnTrash) {
      renderTrash(changes.laterOnTrash.newValue || []).catch(() => setTrashStatus(t("trashLoadFailed")));
    }
  });
  await renderTrash().catch(() => setTrashStatus(t("trashLoadFailed")));
}

function syncAutoCleanControls() {
  const toggle = document.querySelector('[data-setting="autoCleanEnabled"]');
  const days = document.querySelector('[data-setting="autoCleanDays"]');
  if (toggle && days) days.disabled = !toggle.checked || toggle.disabled;
}

function setDataOperationPending(pending) {
  dataOperationPending = pending;
  for (const id of ["exportBtn", "importBtn", "importFile", "wipeBtn"]) {
    const control = document.getElementById(id);
    if (control) control.disabled = pending;
  }
}

async function showDataError(title, error) {
  await LaterOnDialog.alert({ tone: "danger", title: t(title), message: String(error?.message || error || t("operationFailed")) });
}

function setTrashStatus(message) {
  const status = document.querySelector("#trashStatus");
  if (status) status.textContent = message;
}

async function renderTrash(suppliedEntries) {
  const list = document.querySelector("#trashList");
  if (!list) return;
  const generation = ++trashRenderGeneration;
  const stored = Array.isArray(suppliedEntries) ? null : await chrome.storage.local.get("laterOnTrash");
  if (generation !== trashRenderGeneration) return;
  const now = Date.now();
  const entries = (Array.isArray(suppliedEntries) ? suppliedEntries : stored?.laterOnTrash || [])
    .filter((entry) => entry?.item?.id && Number(entry.deletedAt) + TRASH_RETENTION_MS > now)
    .sort((left, right) => Number(right.deletedAt) - Number(left.deletedAt));
  const count = document.querySelector("#trashCount");
  if (count) count.textContent = t("trashCount", { n: entries.length });
  list.replaceChildren();
  if (!entries.length) {
    const empty = document.createElement("p");
    empty.className = "setting-note";
    empty.textContent = t("trashEmpty");
    list.append(empty);
  }
  for (const entry of entries) {
    const row = document.createElement("div");
    row.className = "trash-row";
    const copy = document.createElement("div");
    copy.className = "trash-copy";
    const title = document.createElement("strong");
    title.className = "trash-title";
    title.textContent = entry.item.title || entry.item.url || t("itemFallback");
    title.title = title.textContent;
    const remaining = document.createElement("span");
    remaining.className = "trash-remaining";
    remaining.textContent = t("trashRemaining", { n: Math.min(30, Math.ceil((Number(entry.deletedAt) + TRASH_RETENTION_MS - now) / 86400000)) });
    copy.append(title, remaining);
    const restore = document.createElement("button");
    restore.className = "setting-action";
    restore.type = "button";
    restore.dataset.trashId = entry.item.id;
    restore.disabled = restoringIds.has(entry.item.id);
    restore.textContent = t("trashRestore");
    restore.setAttribute("aria-label", t("trashRestoreItem", { title: title.textContent }));
    row.append(copy, restore);
    list.append(row);
  }
}

async function restoreTrashItem(id) {
  if (!id || restoringIds.has(id)) return;
  restoringIds.add(id);
  const buttons = () => [...document.querySelectorAll("button[data-trash-id]")].filter((button) => button.dataset.trashId === id);
  buttons().forEach((button) => { button.disabled = true; });
  setTrashStatus("");
  try {
    const response = await chrome.runtime.sendMessage({ type: "RESTORE_TRASH_ITEM", id });
    if (!response?.ok) throw new Error(response?.error || t("operationFailed"));
    await renderTrash(response.trash);
    setTrashStatus(t("trashRestored"));
  } catch (error) {
    setTrashStatus(t("trashRestoreFailed"));
    await showDataError("trashRestoreFailed", error);
  } finally {
    restoringIds.delete(id);
    buttons().forEach((button) => { button.disabled = false; });
  }
}

// ── 快捷键自检 ──────────────────────────────────────────────
// 这些映射存的是 i18n 词条 key，显示时用 t() 按当前语言取词。
const COMMAND_KEYS = {
  "quick-save": "cmdSavePage",
  "toggle-translation": "cmdTranslatePage",
  "save-all-tabs": "cmdSaveAllTabs"
};
const TRIGGER_KEYS = { shortcut: "triggerShortcut", menu: "triggerMenu", panel: "triggerPanel" };
// 「封面是从哪一层拿到的」的词条 key（对应提取函数里的 imageFrom）。
const COVER_SOURCE_KEYS = {
  share: "coverShare",
  image_src: "coverImageSrc",
  itemprop: "coverItemprop",
  jsonld: "coverJsonld",
  poster: "coverPoster",
  background: "coverBackground",
  lazy: "coverLazy",
  biggest: "coverBiggest",
  youtube: "coverYoutube",
  "generic-skipped": "coverGenericSkipped",
  none: "coverNone"
};
// 「标题是从哪一层拿到的」的词条 key（对应提取函数里的 titleFrom）。
const TITLE_SOURCE_KEYS = {
  "dom-headline": "titleDomHeadline",
  share: "titleShare",
  twitter: "titleTwitter",
  "meta-title": "titleMetaTitle",
  jsonld: "coverJsonld",
  "page-title": "titlePageTitle",
  youtube: "titleYoutube",
  tab: "titleTab",
  fallback: "titleFallback",
  none: "titleNone"
};

function diagnosticTime(timestamp) {
  return timestamp ? new Date(timestamp).toLocaleString(isEn() ? "en-US" : "zh-CN") : "";
}

function watchDiagnostics() {
  const details = document.querySelector(".settings-diagnostics");
  if (!details) return;
  const keys = ["laterOnDiag", "laterOnPanelDiag", "laterOnLocateDiag"];
  const isVisible = () => details.open && !document.hidden;
  let timer = null;
  let generation = 0;
  let reading = false;

  function scheduleRefresh() {
    if (timer !== null || reading || !isVisible()) return;
    timer = window.setTimeout(async () => {
      timer = null;
      if (!isVisible()) return;
      const current = generation;
      reading = true;
      try {
        const stored = await chrome.storage.local.get(keys);
        if (current === generation && isVisible()) renderDiag(stored);
      } catch {} finally {
        reading = false;
        if (current !== generation) scheduleRefresh();
      }
    }, 80);
  }

  function refresh() {
    generation += 1;
    if (isVisible()) scheduleRefresh();
    else {
      window.clearTimeout(timer);
      timer = null;
    }
  }

  details.addEventListener("toggle", refresh);
  document.addEventListener("visibilitychange", refresh);
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === "local" && isVisible() && keys.some((key) => Object.hasOwn(changes, key))) refresh();
  });
  scheduleRefresh();
}

function renderDiag(stored) {
  const diag = stored.laterOnDiag || {};

  // 侧栏打开速度：分段耗时慢在哪一步，看这一行就知道（排查「打开慢」用）。
  const speedEl = document.querySelector("#diagPanelSpeed");
  if (speedEl) {
    const panel = stored.laterOnPanelDiag;
    if (!panel?.at) {
      speedEl.textContent = t("panelNever");
    } else {
      // 各段含义：page = 页面/脚本就绪，cache = 读秒开快照，paint = 画第一屏，
      // data = 等存储返回，migrate = 整理旧封面，other = 没被任何一段认领的剩余时间。
      const segEntries = [
        ["page", "segPage"],
        ["cache", "segCache"],
        ["paint", "segPaint"],
        ["data", "segData"],
        ["migrate", "segMigrate"],
        ["other", "segOther"]
      ].filter(([key]) => (panel[key] ?? 0) > 0);
      const parts = [
        diagnosticTime(panel.at),
        t("totalSeconds", { n: (panel.total / 1000).toFixed(1) }),
        // 给个判断，免得看到数字不知道算快还是算慢。
        panel.total <= 1000 ? t("speedOk") : panel.total <= 2000 ? t("speedSlowish") : t("speedSlow"),
        ...segEntries.map(([key, label]) => `${t(label)} ${t("msUnit", { n: panel[key] })}`)
      ];
      if (panel.bytes) parts.push(t("dataSizeKB", { n: Math.round(panel.bytes / 1024) }));
      if (panel.localStorageSlow) parts.push(t("localStorageSlow"));
      if (panel.cacheHit === false) parts.push(t("cacheOff"));
      if (panel.cacheHit === true) parts.push(t("cacheOn"));
      if (panel.items != null) parts.push(t("itemsCount", { n: panel.items }));
      if (Array.isArray(panel.slow) && panel.slow.length) {
        parts.push(t("slowestFiles", { list: panel.slow.map((entry) => `${entry.name} ${t("msUnit", { n: entry.ms })}`).join(isEn() ? ", " : "、") }));
      }
      speedEl.textContent = parts.join(" · ");
    }
  }

  // 侧栏「滚到正在读那篇」的诊断：到底找没找到那张卡、滚没滚、滚完在不在视野里。
  const locateEl = document.querySelector("#diagLocate");
  if (locateEl) {
    const loc = stored.laterOnLocateDiag;
    if (!loc?.at) {
      locateEl.textContent = t("locateNever");
    } else {
      const parts = [diagnosticTime(loc.at)];
      if (loc.found === false) {
        parts.push(t("locateNotFound"));
      } else {
        parts.push(loc.inView === false ? t("locateOutOfView") : t("locateInView"));
        if (loc.scrolled === false) parts.push(t("locateNoScroll"));
        if (loc.attempts != null) parts.push(t("locateAttempts", { n: loc.attempts }));
      }
      if (loc.viewport) parts.push(t("viewportPx", { n: loc.viewport }));
      locateEl.textContent = parts.join(" · ");
    }
  }

  const shortcutEl = document.querySelector("#diagShortcut");
  if (shortcutEl) {
    shortcutEl.textContent = diag.lastCommandAt
      ? t("shortcutLine", { time: diagnosticTime(diag.lastCommandAt), cmd: COMMAND_KEYS[diag.lastCommand] ? t(COMMAND_KEYS[diag.lastCommand]) : diag.lastCommand })
      : t("neverTriggered");
  }

  const runEl = document.querySelector("#diagRun");
  if (runEl) {
    const at = diag.lastResultAt || diag.lastRunAt;
    if (!at) {
      runEl.textContent = t("neverRan");
    } else {
      const triggerLabel = TRIGGER_KEYS[diag.lastTrigger] ? t(TRIGGER_KEYS[diag.lastTrigger]) : (diag.lastTrigger || t("triggerShortcut"));
      const parts = [
        diagnosticTime(at),
        t("fromTrigger", { trigger: triggerLabel }),
        t("addedCount", { n: diag.lastAdded ?? 0 }),
        t("duplicateCount", { n: diag.lastDuplicated ?? 0 })
      ];
      if (diag.lastMoved) parts.push(t("movedCount", { n: diag.lastMoved }));
      if (diag.lastEnriched) parts.push(t("enrichedCount", { n: diag.lastEnriched }));
      if (diag.lastDegraded) parts.push(t("degradedCount", { n: diag.lastDegraded }));
      runEl.textContent = parts.join(" · ");
    }
  }

  const errorRow = document.querySelector("#diagErrorRow");
  const errorEl = document.querySelector("#diagError");
  if (errorRow && errorEl) {
    const hasError = !!diag.lastError;
    errorRow.hidden = !hasError;
    if (hasError) errorEl.textContent = t("errorLine", { time: diagnosticTime(diag.lastErrorAt), msg: diag.lastError });
  }

  const stageEl = document.querySelector("#diagStage");
  if (stageEl) {
    if (!diag.lastStage) {
      stageEl.textContent = t("neverRan");
    } else {
    const parts = [t("stageLine", { stage: diag.lastStage, time: diagnosticTime(diag.lastStageAt || diag.lastRunAt) })];
      if (diag.lastProgress) parts.push(t("progressLabel", { p: diag.lastProgress }));
      if (diag.lastTabCount != null) parts.push(t("tabCount", { n: diag.lastTabCount }));
      stageEl.textContent = parts.join(" · ");
    }
  }

  // 标题和封面分别是从哪一层拿到的——抓不全的站点，看一眼这里就知道卡在哪一步。
  const coverEl = document.querySelector("#diagCover");
  if (coverEl) {
    if (!diag.lastCoverAt) {
      coverEl.textContent = t("coverNever");
    } else {
      const titleLabel = TITLE_SOURCE_KEYS[diag.lastTitleFrom] ? t(TITLE_SOURCE_KEYS[diag.lastTitleFrom]) : (diag.lastTitleFrom || t("unknown"));
      const coverLabel = COVER_SOURCE_KEYS[diag.lastCoverFrom] ? t(COVER_SOURCE_KEYS[diag.lastCoverFrom]) : (diag.lastCoverFrom || t("unknown"));
      const extra = diag.lastCoverTitle ? (isEn() ? ` (${diag.lastCoverTitle})` : `（${diag.lastCoverTitle}）`) : "";
      coverEl.textContent = [diagnosticTime(diag.lastCoverAt), t("coverLine", { title: titleLabel, cover: coverLabel }) + extra].join(" · ");
    }
  }
}

init();
