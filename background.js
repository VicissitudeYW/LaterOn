importScripts("url-utils.js", "reading-position-background.js");
const normalizeUrl = LaterOnUrl.normalize;

const STORAGE_KEY = "laterOnItems";
const PROJECTS_KEY = "laterOnProjects";
const SETTINGS_KEY = "laterOnSettings";
const CURRENT_ITEM_KEY = "laterOnCurrentItem";
const POSITIONS_KEY = "laterOnReadingPositions";
const TRASH_KEY = "laterOnTrash";
const TRASH_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
const RESERVED_PROJECT_IDS = new Set(["all", "unfiled", "archive"]);
// 后台保存只串行化读改写这一小段；网页抓取和提示不占用队列。
// 每次提交都读取最新列表，避免批量抓取期间的单篇保存被旧快照覆盖。
let itemWriteQueue = Promise.resolve();
function queueItemWrite(task) {
  const pending = itemWriteQueue.then(task);
  itemWriteQueue = pending.catch(() => {});
  return pending;
}
globalThis.LaterOnQueueItemWrite = queueItemWrite;
// 网页修改与删除共用添加/自动清理的队列，始终从最新存储按 id 修改。
async function mutateItems({ operation, ids, patch = {} }) {
  if (!["delete", "update"].includes(operation) || !Array.isArray(ids) || ids.some(id => typeof id !== "string")) {
    throw new Error("Invalid item mutation");
  }
  return queueItemWrite(async () => {
    const stored = await chrome.storage.local.get([STORAGE_KEY, COVERS_KEY, ORDER_KEY, CURRENT_ITEM_KEY, POSITIONS_KEY, TRASH_KEY]);
    const original = stored[STORAGE_KEY] || [];
    const targets = new Set(ids);
    let affected = 0;
    const nextItems = operation === "delete"
      ? original.filter(item => { if (!targets.has(item.id)) return true; affected++; return false; })
      : original.map(item => {
        if (!targets.has(item.id)) return item;
        affected++;
        const next = { ...patch };
        delete next.id;
        if (next.status) {
          next.read = next.status === "done";
          next.doneAt = next.status === "done"
            ? (item.status === "done" && Number(item.doneAt) ? item.doneAt : Date.now())
            : null;
        }
        return { ...item, ...next };
      });
    const write = operation === "delete" ? removalWrite(stored, targets) : { [STORAGE_KEY]: nextItems };
    // 一次提交网页、封面、顺序及当前阅读标记；失败时不返回成功结果。
    await chrome.storage.local.set(write);
    return { ok: true, items: write[STORAGE_KEY], covers: write[COVERS_KEY] || stored[COVERS_KEY] || {}, trash: write[TRASH_KEY] || stored[TRASH_KEY] || [], affected };
  });
}

function retainedTrash(entries, now = Date.now()) {
  return (Array.isArray(entries) ? entries : []).filter(entry => entry?.item?.id
    && Number.isFinite(entry.deletedAt) && now - entry.deletedAt < TRASH_RETENTION_MS);
}

function removalWrite(stored, targets, now = Date.now()) {
  const items = stored[STORAGE_KEY] || [];
  const covers = { ...(stored[COVERS_KEY] || {}) };
  const positions = { ...(stored[POSITIONS_KEY] || {}) };
  const removed = items.filter(item => targets.has(item.id));
  const entries = removed.map(item => ({
    item: { ...item },
    cover: covers[item.id] || (typeof item.image === "string" && item.image.startsWith("local://") ? covers[item.image.slice(8)] : "") || "",
    position: Number.isFinite(positions[item.id]) && positions[item.id] >= 0 ? positions[item.id] : 0,
    deletedAt: now
  }));
  for (const item of removed) {
    delete covers[item.id];
    delete positions[item.id];
  }
  const write = {
    [STORAGE_KEY]: items.filter(item => !targets.has(item.id)),
    [COVERS_KEY]: covers,
    [POSITIONS_KEY]: positions,
    [ORDER_KEY]: Object.fromEntries(Object.entries(stored[ORDER_KEY] || {}).map(
      ([scope, list]) => [scope, Array.isArray(list) ? list.filter(id => !targets.has(id)) : list]
    )),
    [TRASH_KEY]: [...entries, ...retainedTrash(stored[TRASH_KEY], now).filter(entry => !targets.has(entry.item.id))]
  };
  if (targets.has(stored[CURRENT_ITEM_KEY])) write[CURRENT_ITEM_KEY] = null;
  return write;
}

async function clearItems() {
  return queueItemWrite(async () => {
    const stored = await chrome.storage.local.get([STORAGE_KEY, COVERS_KEY, ORDER_KEY, CURRENT_ITEM_KEY, POSITIONS_KEY, TRASH_KEY]);
    const ids = new Set((stored[STORAGE_KEY] || []).map(item => item.id));
    const write = { ...removalWrite(stored, ids), [CURRENT_ITEM_KEY]: null };
    await chrome.storage.local.set(write);
    return { ok: true, items: [], covers: write[COVERS_KEY], trash: write[TRASH_KEY], affected: ids.size };
  });
}

async function deleteProjectWithItems(id) {
  if (!validProjectId(id)) throw new Error("Invalid project ID");
  return queueItemWrite(async () => {
    const stored = await chrome.storage.local.get([STORAGE_KEY, PROJECTS_KEY, COVERS_KEY, ORDER_KEY, CURRENT_ITEM_KEY, POSITIONS_KEY, TRASH_KEY]);
    const ids = new Set((stored[STORAGE_KEY] || []).filter(item => item.projectId === id).map(item => item.id));
    const write = removalWrite(stored, ids);
    write[PROJECTS_KEY] = (stored[PROJECTS_KEY] || []).filter(project => project.id !== id);
    delete write[ORDER_KEY][id];
    await chrome.storage.local.set(write);
    return { ok: true, items: write[STORAGE_KEY], covers: write[COVERS_KEY], projects: write[PROJECTS_KEY], orders: write[ORDER_KEY], trash: write[TRASH_KEY], affected: ids.size };
  });
}

async function restoreTrashItem(id) {
  if (!validRecordId(id)) throw new Error("Invalid item ID");
  return queueItemWrite(async () => {
    const stored = await chrome.storage.local.get([STORAGE_KEY, PROJECTS_KEY, COVERS_KEY, POSITIONS_KEY, TRASH_KEY]);
    const trash = retainedTrash(stored[TRASH_KEY]);
    const entry = trash.find(record => record.item.id === id);
    if (!entry) throw new Error("This page is no longer in the recycle bin");
    const items = stored[STORAGE_KEY] || [];
    if (items.some(item => item.id === id || normalizeUrl(item.url) === normalizeUrl(entry.item.url))) {
      throw new Error("This page is already in your library");
    }
    if (!validWebUrl(entry.item.url)) throw new Error("Invalid saved URL");
    const projectIds = new Set((stored[PROJECTS_KEY] || []).map(project => project.id));
    const item = { ...entry.item, projectId: projectIds.has(entry.item.projectId) ? entry.item.projectId : null };
    if (isDoneItem(item)) item.doneAt = Date.now();
    const covers = { ...(stored[COVERS_KEY] || {}) };
    if (safeImage(entry.cover)) {
      covers[id] = entry.cover;
      item.image = `local://${id}`;
    } else if (typeof item.image === "string" && item.image.startsWith("local://")) {
      item.image = "";
    }
    const positions = { ...(stored[POSITIONS_KEY] || {}) };
    if (Number.isFinite(entry.position) && entry.position >= 0) positions[id] = Math.round(entry.position);
    const nextTrash = trash.filter(record => record.item.id !== id);
    const nextItems = [item, ...items];
    await chrome.storage.local.set({ [STORAGE_KEY]: nextItems, [COVERS_KEY]: covers, [POSITIONS_KEY]: positions, [TRASH_KEY]: nextTrash });
    return { ok: true, items: nextItems, covers, trash: nextTrash, restored: item };
  });
}

function validRecordId(value) {
  return typeof value === "string" && value.length > 0 && value.length <= 200 && value.trim() === value
    && !["__proto__", "prototype", "constructor"].includes(value);
}

function validProjectId(value) {
  return validRecordId(value) && !RESERVED_PROJECT_IDS.has(value);
}

function validWebUrl(value) {
  if (typeof value !== "string") return false;
  try { return ["http:", "https:"].includes(new URL(value).protocol); }
  catch { return false; }
}

function recordObject(value) {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function safeImage(value) {
  return typeof value === "string" && (validWebUrl(value) || /^data:image\/(?:png|jpe?g|gif|webp|avif|bmp|x-icon);base64,[A-Za-z0-9+/=\s]+$/i.test(value));
}

function finiteTimestamp(value) {
  return value == null || (typeof value === "number" && Number.isFinite(value) && value >= 0);
}

async function importBackup(backup) {
  if (!recordObject(backup) || !Array.isArray(backup.items)
    || (backup.type !== undefined && backup.type !== "lateron-backup")
    || (backup.version !== undefined && (!Number.isInteger(backup.version) || backup.version < 1 || backup.version > 3))
    || (backup.projects !== undefined && !Array.isArray(backup.projects))
    || ["covers", "order", "readingPositions"].some(key => backup[key] !== undefined && !recordObject(backup[key]))) {
    throw new Error("Invalid LaterOn backup");
  }
  return queueItemWrite(async () => {
    const stored = await chrome.storage.local.get([STORAGE_KEY, PROJECTS_KEY, COVERS_KEY, ORDER_KEY, POSITIONS_KEY, TRASH_KEY]);
    const items = [...(stored[STORAGE_KEY] || [])];
    const projects = [...(stored[PROJECTS_KEY] || [])];
    const projectIds = new Set(projects.map(project => project.id));
    const incomingProjectIds = new Set();
    const importedProjects = new Map();
    let invalid = 0;
    for (const project of backup.projects || []) {
      if (!recordObject(project) || !validProjectId(project.id) || typeof project.name !== "string" || !project.name.trim()
        || !finiteTimestamp(project.createdAt) || incomingProjectIds.has(project.id)) {
        invalid += 1;
        continue;
      }
      incomingProjectIds.add(project.id);
      if (projectIds.has(project.id)) continue;
      const next = { id: project.id, name: project.name.trim().slice(0, 200), createdAt: project.createdAt ?? Date.now() };
      if (project.archived === true) next.archived = true;
      if (project.pinned === true) next.pinned = true;
      if (typeof project.note === "string") next.note = project.note;
      if (safeImage(project.cover)) next.cover = project.cover;
      projects.push(next);
      projectIds.add(next.id);
      importedProjects.set(next.id, project);
    }
    const byId = new Map(items.map(item => [item.id, item]));
    const recycledById = new Map(retainedTrash(stored[TRASH_KEY]).map(entry => [entry.item.id, entry.item]));
    const byUrl = new Map(items.map(item => [normalizeUrl(item.url), item]));
    const incomingIds = new Map();
    const mappedIds = new Map();
    const newIds = new Set();
    const covers = { ...(stored[COVERS_KEY] || {}) };
    const positions = { ...(stored[POSITIONS_KEY] || {}) };
    let duplicates = 0;
    for (const item of backup.items) {
      if (!recordObject(item) || !validRecordId(item.id) || !validWebUrl(item.url)
        || ["title", "description", "image", "favicon", "source"].some(key => item[key] !== undefined && typeof item[key] !== "string")
        || !finiteTimestamp(item.savedAt) || !finiteTimestamp(item.doneAt)
        || (item.status !== undefined && !["unread", "reading", "done"].includes(item.status))
        || (item.projectId != null && item.projectId !== "" && !validRecordId(item.projectId))) {
        invalid += 1;
        continue;
      }
      const url = normalizeUrl(item.url);
      if (recycledById.has(item.id) && normalizeUrl(recycledById.get(item.id).url) !== url) {
        invalid += 1;
        continue;
      }
      if (incomingIds.has(item.id)) {
        if (incomingIds.get(item.id) === url) duplicates += 1;
        else invalid += 1;
        continue;
      }
      incomingIds.set(item.id, url);
      if (byId.has(item.id) && normalizeUrl(byId.get(item.id).url) !== url) {
        invalid += 1;
        continue;
      }
      if (byUrl.has(url)) {
        duplicates += 1;
        mappedIds.set(item.id, byUrl.get(url).id);
        continue;
      }
      const status = item.status || (item.read === true ? "done" : "unread");
      const cover = backup.covers?.[item.id];
      const next = {
        id: item.id, url: item.url, title: item.title || item.url, description: item.description || "暂无摘要",
        image: safeImage(cover) ? `local://${item.id}` : safeImage(item.image) ? item.image : "",
        favicon: safeImage(item.favicon) ? item.favicon : "", source: item.source || safeHostname(item.url),
        projectId: projectIds.has(item.projectId) ? item.projectId : null,
        savedAt: item.savedAt ?? Date.now(), status, read: status === "done", doneAt: status === "done" ? item.doneAt ?? null : null
      };
      for (const key of ["titleEdited", "descriptionEdited", "imageEdited"]) if (item[key] === true) next[key] = true;
      items.push(next);
      byId.set(next.id, next);
      byUrl.set(url, next);
      mappedIds.set(item.id, next.id);
      newIds.add(next.id);
      if (safeImage(cover)) covers[next.id] = cover;
    }
    for (const [sourceId, position] of Object.entries(backup.readingPositions || {})) {
      const id = mappedIds.get(sourceId);
      if (id && !Object.hasOwn(positions, id) && Number.isFinite(position) && position >= 0) positions[id] = Math.round(position);
    }
    for (const project of projects) {
      const original = importedProjects.get(project.id);
      if (!Array.isArray(original?.coverPick)) continue;
      project.coverPick = [...new Set(original.coverPick.map(id => mappedIds.get(id)).filter(id => id && byId.get(id)?.projectId === project.id))].slice(0, 3);
    }
    const orders = { ...(stored[ORDER_KEY] || {}) };
    for (const [scope, ids] of Object.entries(backup.order || {})) {
      if (!["all", "unfiled", "archive"].includes(scope) && !projectIds.has(scope)) continue;
      if (!Array.isArray(ids)) continue;
      const existing = Array.isArray(orders[scope]) ? orders[scope].filter(id => byId.has(id)) : [];
      orders[scope] = [...new Set([...existing, ...ids.map(id => mappedIds.get(id)).filter(Boolean)])];
    }
    await chrome.storage.local.set({ [STORAGE_KEY]: items, [PROJECTS_KEY]: projects, [COVERS_KEY]: covers, [ORDER_KEY]: orders, [POSITIONS_KEY]: positions });
    return { ok: true, added: newIds.size, duplicates, invalid, total: items.length };
  });
}

async function exportBackup() {
  return queueItemWrite(async () => {
    const stored = await chrome.storage.local.get([STORAGE_KEY, PROJECTS_KEY, COVERS_KEY, ORDER_KEY, POSITIONS_KEY]);
    return { ok: true, backup: {
      type: "lateron-backup", version: 3, exportedAt: Date.now(), items: stored[STORAGE_KEY] || [],
      projects: stored[PROJECTS_KEY] || [], covers: stored[COVERS_KEY] || {}, order: stored[ORDER_KEY] || {}, readingPositions: stored[POSITIONS_KEY] || {}
    } };
  });
}

async function updateSettings(patch) {
  if (!recordObject(patch) || Object.keys(patch).some((key) => key.length > 80)) throw new Error("Invalid settings patch");
  return queueItemWrite(async () => {
    const stored = await chrome.storage.local.get(SETTINGS_KEY);
    const current = recordObject(stored[SETTINGS_KEY]) ? stored[SETTINGS_KEY] : {};
    const next = { ...current, ...patch };
    if (Object.hasOwn(patch, "askFolderOnSingle")) next.askFolderOnSingleOptIn = true;
    await chrome.storage.local.set({ [SETTINGS_KEY]: next });
    return { ok: true, settings: next };
  });
}

async function usesEnglish() {
  try { return (await chrome.storage.local.get(SETTINGS_KEY))[SETTINGS_KEY]?.language === "en"; }
  catch { return false; }
}
// 收藏卡片的自定义顺序（全屏 / 侧栏共用）：清掉收藏时也要把顺序里的 id 一并去掉。
const ORDER_KEY = "laterOnOrder";
// 用户自己上传的封面（体积大）：单独一个键存放 { 收藏 id: dataURL }，
// 收藏条目里只记 local://<id> 指针；清除过期收藏时要把对应封面也删掉。
const COVERS_KEY = "laterOnCovers";
// 「一键收藏」待处理的那一批标签页：临时存在 session 里（关掉浏览器就没了，不占磁盘）。
const PENDING_KEY = "laterOnPendingBatch";
const PENDING_TTL_MS = 10 * 60 * 1000;
const PICKER_TAB_KEY = `${PENDING_KEY}_picker-tab`;
let pendingWriteQueue = Promise.resolve();
function queuePendingWrite(task) {
  const pending = pendingWriteQueue.then(task);
  pendingWriteQueue = pending.catch(() => {});
  return pending;
}

function pendingKey(tabId) {
  return `${PENDING_KEY}:${tabId}`;
}
function pickerTabKey(tabId) {
  return `${PICKER_TAB_KEY}:${tabId}`;
}

async function clearPendingPickerTab(tabId, expectedBatchId = null) {
  const indexKey = pickerTabKey(tabId);
  const indexed = await chrome.storage.session.get(indexKey);
  const owner = indexed[indexKey];
  if (!owner || !Number.isInteger(owner.sourceTabId) || typeof owner.batchId !== "string"
    || (expectedBatchId && owner.batchId !== expectedBatchId)) return;
  const key = pendingKey(owner.sourceTabId);
  const stored = await chrome.storage.session.get(key);
  if (stored[key]?.batchId === owner.batchId && stored[key]?.pickerTabId === tabId) {
    await chrome.storage.session.remove([key, indexKey]);
    return;
  }
  await chrome.storage.session.remove(indexKey);
}

chrome.tabs.onRemoved?.addListener(async (tabId) => {
  try {
    await queuePendingWrite(() => clearPendingPickerTab(tabId));
  } catch {}
});
// 上次用过的项目：整窗添加的弹窗默认选中它，单篇添加默认「等待整理」。
const LAST_PROJECT_KEY = "laterOnLastProjectId";

async function ensureTranslationCss(tabId, cache = null) {
  if (!tabId) return;
  const cachedTabs = cache?.tabs;
  const generation = cache?.generations.get(tabId) || 0;
  if (cachedTabs?.has(tabId)) return;
  const css = { target: { tabId }, files: ["translation.css"] };
  try {
    await chrome.scripting.removeCSS?.(css).catch(() => {});
    await chrome.scripting.insertCSS(css);
    if (cachedTabs && (cache.generations.get(tabId) || 0) === generation) cachedTabs.add(tabId);
  } catch {
    // 页面受保护或已关闭，忽略即可。
  }
}

// ── 工具栏图标反馈 ──────────────────────────────────────────
// 品牌图标保持干净，不再常驻显示“当前网页已收藏”的 ✓；只有用户主动收藏时的
// 进度或错误会短暂出现，结束后恢复无角标的默认状态。
let actionFeedbackTimer = null;
let actionFeedbackUntil = 0;

async function resetActionAppearance() {
  if (Date.now() < actionFeedbackUntil) return;
  const en = await usesEnglish();
  const baseTitle = en ? "Open the LaterOn side panel" : "打开 LaterOn 侧栏";
  await chrome.action?.setBadgeText?.({ text: "" });
  await chrome.action?.setTitle?.({ title: baseTitle });
}

async function showActionFeedback(text, color, duration) {
  actionFeedbackUntil = Date.now() + duration;
  clearTimeout(actionFeedbackTimer);
  await chrome.action?.setBadgeText?.({ text });
  await chrome.action?.setBadgeBackgroundColor?.({ color });
  actionFeedbackTimer = setTimeout(() => {
    actionFeedbackUntil = 0;
    resetActionAppearance().catch(() => {});
  }, duration);
}

// ── 地址栏搜索：输入 `lo` + 空格后直接查 LaterOn ─────────────
function escapeOmniboxText(value) {
  return String(value || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function omniboxMatches(items, projects, text) {
  const words = String(text || "").trim().toLocaleLowerCase().split(/\s+/).filter(Boolean);
  const projectNames = new Map((projects || []).map((project) => [project.id, project.name]));
  const archived = new Set((projects || []).filter((project) => project.archived).map((project) => project.id));
  return (items || [])
    .filter((item) => isWebUrl(item.url) && !archived.has(item.projectId))
    .map((item) => {
      const title = String(item.title || item.url || "");
      const project = projectNames.get(item.projectId) || "";
      const haystack = `${title} ${item.description || ""} ${item.source || ""} ${item.url || ""} ${project}`.toLocaleLowerCase();
      if (words.some((word) => !haystack.includes(word))) return null;
      const loweredTitle = title.toLocaleLowerCase();
      const phrase = words.join(" ");
      const score = !words.length ? 0
        : loweredTitle.startsWith(phrase) ? 4
          : loweredTitle.includes(phrase) ? 3
            : words.every((word) => loweredTitle.includes(word)) ? 2 : 1;
      return { item, project, score };
    })
    .filter(Boolean)
    .sort((a, b) => b.score - a.score || Number(b.item.savedAt || 0) - Number(a.item.savedAt || 0))
    .slice(0, 5);
}

async function setOmniboxDefault(text = "") {
  if (!chrome.omnibox?.setDefaultSuggestion) return;
  const en = await usesEnglish();
  const value = escapeOmniboxText(String(text || "").trim());
  const description = value
    ? (en ? `Search LaterOn for <match>${value}</match>` : `在 LaterOn 中搜索 <match>${value}</match>`)
    : (en ? "Search your LaterOn pages" : "搜索 LaterOn 网页");
  await chrome.omnibox.setDefaultSuggestion({ description }).catch(() => {});
}

let omniboxGeneration = 0;
chrome.omnibox?.onInputStarted?.addListener(() => { setOmniboxDefault().catch(() => {}); });
chrome.omnibox?.onInputChanged?.addListener((text, suggest) => {
  const generation = ++omniboxGeneration;
  Promise.all([
    chrome.storage.local.get([STORAGE_KEY, PROJECTS_KEY]),
    usesEnglish(),
    setOmniboxDefault(text)
  ]).then(([stored, en]) => {
    if (generation !== omniboxGeneration) return;
    const inbox = en ? "Inbox" : "等待整理";
    const suggestions = omniboxMatches(stored[STORAGE_KEY] || [], stored[PROJECTS_KEY] || [], text).map(({ item, project }) => ({
      content: item.url,
      description: `<match>${escapeOmniboxText(String(item.title || item.url).slice(0, 100))}</match> <dim>— ${escapeOmniboxText(project || inbox)} · ${escapeOmniboxText(item.source || "")}</dim>`
    }));
    suggest(suggestions);
  }).catch(() => suggest([]));
});

async function openFromOmnibox(url, disposition) {
  if (disposition === "newForegroundTab" || disposition === "newBackgroundTab") {
    return chrome.tabs.create({ url, active: disposition === "newForegroundTab" });
  }
  try { return await chrome.tabs.update({ url }); }
  catch { return chrome.tabs.create({ url }); }
}

function startSavedReading(tabId, item) {
  if (item) LaterOnReadingPositions.start([{ tabId, itemId: item.id }], [item]).catch(() => {});
}

chrome.omnibox?.onInputEntered?.addListener((text, disposition) => {
  (async () => {
    const value = String(text || "").trim();
    if (isWebUrl(value)) {
      const stored = await chrome.storage.local.get(STORAGE_KEY);
      const item = (stored[STORAGE_KEY] || []).find((entry) => normalizeUrl(entry.url) === normalizeUrl(value));
      if (item && isWebUrl(item.url)) {
        await chrome.storage.local.set({ [CURRENT_ITEM_KEY]: item.id });
        const tab = await openFromOmnibox(item.url, disposition);
        startSavedReading(tab?.id, item);
        return;
      }
    }
    const url = new URL(chrome.runtime.getURL("library.html"));
    if (value) url.searchParams.set("q", value);
    url.searchParams.set("from", "omnibox");
    await openFromOmnibox(url.href, disposition);
  })().catch(() => {});
});

// ── 诊断记录 ────────────────────────────────────────────────
// 快捷键有可能被 macOS 或其他软件半路截走，导致「按了没反应」。
// 这里把「是否收到按键 / 执行结果 / 报错」记到本地，设置页会展示出来，
// 一眼就能判断到底是按键没到达扩展，还是扩展执行时出错了。
const DIAG_KEY = "laterOnDiag";
async function recordDiag(patch) {
  try {
    const stored = await chrome.storage.local.get(DIAG_KEY);
    await chrome.storage.local.set({ [DIAG_KEY]: { ...(stored[DIAG_KEY] || {}), ...patch } });
  } catch {
    // 诊断信息写不进去不影响主流程。
  }
}

// ── 右键菜单：不依赖快捷键的备用入口 ────────────────────────
// 快捷键只在「扩展首次安装」时由 Chrome 绑定，且可能被系统占用；
// 右键菜单任何时候都能用，作为兜底。
const MENU_SAVE_ALL = "lateron-save-all-tabs";
const MENU_SAVE_PAGE = "lateron-save-page";
let contextMenuRefresh = Promise.resolve();

function setupContextMenus(english) {
  // onStartup / onInstalled / 设置变更可能同时触发刷新；串行执行 removeAll → create，
  // 避免两个回调交错后创建出 duplicate id。每次 create 都消费 lastError，
  // 防止 Chrome 把竞态错误冒泡成「Unchecked runtime.lastError」。
  contextMenuRefresh = contextMenuRefresh.catch(() => {}).then(async () => {
    const titles = (english ?? await usesEnglish())
      ? { page: "Add this page to LaterOn", all: "Add all tabs in this window to LaterOn" }
      : { page: "添加此页面到 LaterOn", all: "添加本窗口所有标签页到 LaterOn" };
    await new Promise((resolve) => {
      try {
        chrome.contextMenus.removeAll(() => {
          void chrome.runtime.lastError;
          resolve();
        });
      } catch {
        resolve();
      }
    });
    const create = (options) => {
      try {
        chrome.contextMenus.create(options, () => { void chrome.runtime.lastError; });
      } catch {
        // 菜单已存在或权限未就绪时忽略。
      }
    };
    create({ id: MENU_SAVE_PAGE, title: titles.page, contexts: ["page", "action"] });
    create({ id: MENU_SAVE_ALL, title: titles.all, contexts: ["page", "action"] });
  });
  return contextMenuRefresh;
}

// Chrome 与 Edge 共用 Side Panel API。manifest 里不再绑定 default_popup，
// 再显式开启 openPanelOnActionClick，工具栏图标便会在两端直接切换 LaterOn 侧栏。
// 浏览器保存该偏好，仅在启动、安装或更新时确认。
async function setupSidePanelAction() {
  if (typeof chrome.sidePanel?.setPanelBehavior !== "function") return false;
  try {
    await chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true });
    return true;
  } catch {
    return false;
  }
}

function initializeBackground() {
  setupContextMenus();
  setupSidePanelAction();
  resetActionAppearance().catch(() => {});
  ensureLegacyCleanup().catch(() => {});
  queueItemWrite(scheduleMaintenance).catch(() => {});
}
chrome.runtime.onInstalled.addListener(initializeBackground);
chrome.runtime.onStartup.addListener(initializeBackground);

// ── 自动清除过期的「已读」收藏 ────────────────────────────────
// 从「标为已读的那一天」起算，超过设定天数（默认 30 天，30–180 天可调）就自动删掉，
// 免得读完的东西一直堆在收藏库里。
const CLEAN_ALARM = "laterOnAutoClean";
const DAY_MS = 24 * 60 * 60 * 1000;
const CLEAN_MIN_DAYS = 30;
const CLEAN_MAX_DAYS = 180;
const CLEAN_DEFAULT_DAYS = 30;
const MIN_ALARM_DELAY_MS = 30_000;

function normalizeCleanDays(value) {
  const days = Number(value);
  if (!Number.isFinite(days)) return CLEAN_DEFAULT_DAYS;
  return Math.min(CLEAN_MAX_DAYS, Math.max(CLEAN_MIN_DAYS, Math.round(days)));
}

// 兼容老数据：1.40 之前没有 status 字段，只有 read 布尔。
function isDoneItem(item) {
  if (!item) return false;
  if (item.status) return item.status === "done";
  return item.read === true;
}

async function purgeExpiredItems() {
  return queueItemWrite(purgeExpiredItemsNow);
}

async function purgeExpiredItemsNow() {
  try {
    const stored = await chrome.storage.local.get([SETTINGS_KEY, TRASH_KEY]);
    const settings = stored[SETTINGS_KEY] || {};
    const items = settings.autoCleanEnabled === false ? [] : (await chrome.storage.local.get(STORAGE_KEY))[STORAGE_KEY] || [];
    const cutoff = Date.now() - normalizeCleanDays(settings.autoCleanDays) * DAY_MS;
    const expiredIds = new Set(items.filter((item) => isDoneItem(item) && Number(item.doneAt) > 0 && Number(item.doneAt) <= cutoff).map((item) => item.id));
    if (!expiredIds.size) {
      const trash = retainedTrash(stored[TRASH_KEY]);
      if (trash.length !== (stored[TRASH_KEY] || []).length) await chrome.storage.local.set({ [TRASH_KEY]: trash });
      return 0;
    }
    const related = await chrome.storage.local.get([ORDER_KEY, COVERS_KEY, CURRENT_ITEM_KEY, POSITIONS_KEY]);
    await chrome.storage.local.set(removalWrite({ ...stored, ...related, [STORAGE_KEY]: items }, expiredIds));
    return expiredIds.size;
  } catch {
    return 0;
  }
}

function earliestDoneAt(items) {
  let earliest = Infinity;
  for (const item of items || []) {
    const doneAt = Number(item?.doneAt);
    if (isDoneItem(item) && doneAt > 0) earliest = Math.min(earliest, doneAt);
  }
  return earliest;
}

function earliestTrashExpiry(trash) {
  let earliest = Infinity;
  for (const entry of trash || []) {
    if (entry?.item?.id && Number.isFinite(entry.deletedAt)) earliest = Math.min(earliest, entry.deletedAt + TRASH_RETENTION_MS);
  }
  return earliest;
}

async function scheduleMaintenance() {
  if (!chrome.alarms?.get) return;
  const stored = await chrome.storage.local.get([SETTINGS_KEY, TRASH_KEY]);
  const settings = stored[SETTINGS_KEY] || {};
  const completedExpiry = settings.autoCleanEnabled === false ? Infinity
    : earliestDoneAt((await chrome.storage.local.get(STORAGE_KEY))[STORAGE_KEY]) + normalizeCleanDays(settings.autoCleanDays) * DAY_MS;
  const deadline = Math.min(completedExpiry, earliestTrashExpiry(stored[TRASH_KEY]));
  const existing = await chrome.alarms.get(CLEAN_ALARM);
  if (!Number.isFinite(deadline)) {
    if (existing) await chrome.alarms.clear(CLEAN_ALARM);
    return;
  }
  const soon = Date.now() + MIN_ALARM_DELAY_MS;
  if (existing && !existing.periodInMinutes && (existing.scheduledTime === deadline ||
    (deadline <= soon && existing.scheduledTime <= soon))) return;
  await chrome.alarms.create(CLEAN_ALARM, { when: Math.max(deadline, soon) });
}

chrome.alarms?.onAlarm?.addListener((alarm) => {
  if (alarm?.name !== CLEAN_ALARM) return;
  purgeExpiredItems().then(() => queueItemWrite(scheduleMaintenance)).catch(() => {});
});
chrome.storage.onChanged?.addListener((changes, area) => {
  if (area !== "local") return;
  const before = changes[SETTINGS_KEY]?.oldValue || {};
  const after = changes[SETTINGS_KEY]?.newValue || {};
  if ((before.language === "en") !== (after.language === "en")) {
    setupContextMenus(after.language === "en");
    resetActionAppearance().catch(() => {});
  }
  const cleanChanged = (before.autoCleanEnabled === false) !== (after.autoCleanEnabled === false)
    || (after.autoCleanEnabled !== false && normalizeCleanDays(before.autoCleanDays) !== normalizeCleanDays(after.autoCleanDays));
  const items = changes[STORAGE_KEY];
  const trash = changes[TRASH_KEY];
  if (cleanChanged || (items && earliestDoneAt(items.oldValue) !== earliestDoneAt(items.newValue))
    || (trash && earliestTrashExpiry(trash.oldValue) !== earliestTrashExpiry(trash.newValue))) {
    queueItemWrite(scheduleMaintenance).catch(() => {});
  }
});

// ── 新标签页劫持（已移除）──
// 曾经支持「把新标签页换成 LaterOn 全屏收藏墙」（设置项 newTabPage + onCreated 监听），
// 现已下线：新标签恢复浏览器默认行为，不再有任何劫持。

chrome.contextMenus.onClicked.addListener((info, tab) => {
  if (info.menuItemId === MENU_SAVE_ALL) {
    saveAllTabsInWindow("menu").catch((error) => reportFailure(error));
  } else if (info.menuItemId === MENU_SAVE_PAGE && tab?.id) {
    quickSave(tab, "menu").catch((error) => reportFailure(error));
  }
});

// 工具栏图标的左键行为由上面的 setPanelBehavior 交给浏览器原生处理：
// 点击直接打开 / 聚焦 LaterOn 侧栏，不再经过缩略图 popup。

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  const dataOperations = {
    RESTORE_TRASH_ITEM: () => restoreTrashItem(message.id),
    IMPORT_BACKUP: () => importBackup(message.backup),
    EXPORT_BACKUP: exportBackup,
    CLEAR_ITEMS: clearItems,
    DELETE_PROJECT: () => deleteProjectWithItems(message.id),
    UPDATE_SETTINGS: () => updateSettings(message.patch)
  };
  if (Object.hasOwn(dataOperations, message?.type)) {
    dataOperations[message.type]()
      .then(sendResponse)
      .catch(error => sendResponse({ ok: false, error: error.message }));
    return true;
  }
  if (message.type === "MUTATE_ITEMS") {
    mutateItems(message)
      .then(sendResponse)
      .catch(error => sendResponse({ ok: false, error: error.message }));
    return true;
  }
  if (message.type === "SAVE_ITEM") {
    saveItem(message.item)
      .then(sendResponse)
      .catch((error) => sendResponse({ ok: false, error: error.message }));
    return true;
  }
  if (message.type === "OPEN_LIBRARY") {
    openLibrary(message.context)
      .then(() => sendResponse({ ok: true }))
      .catch((error) => sendResponse({ ok: false, error: error.message }));
    return true;
  }
  // 「选择项目」窗口点了确认：先回执让它马上关闭，再在后台继续收藏。
  if (message.type === "CONFIRM_BATCH_SAVE") {
    if (!isBatchPickerSender(sender, message.batchId)) {
      sendResponse({ ok: false, error: "Invalid project picker" });
      return false;
    }
    let replied = false;
    const reply = (payload) => {
      if (replied) return;
      replied = true;
      try {
        sendResponse(payload);
      } catch {
        // 窗口已经关掉时端口可能已断开，忽略即可。
      }
      if (payload?.ok) chrome.tabs.remove(sender.tab.id).catch(() => {});
    };
    confirmBatchSave(message.projectId || null, message.batchId, sender.tab?.id, reply)
      .then((result) => reply(result && result.ok === false ? result : { ok: true }))
      .catch((error) => reply({ ok: false, error: String(error?.message || error) }));
    return true;
  }
  if (message.type === "CANCEL_BATCH_SAVE") {
    if (!isBatchPickerSender(sender, message.batchId)) {
      sendResponse({ ok: false, error: "Invalid project picker" });
      return false;
    }
    cancelPendingBatch(message.batchId, { pickerTabId: sender.tab.id })
      .then((result) => {
        sendResponse(result);
        chrome.tabs.remove(sender.tab.id).catch(() => {});
      })
      .catch((error) => sendResponse({ ok: false, error: error.message }));
    return true;
  }
  if (message.type === "GET_BATCH_PICKER") {
    getBatchPickerPayload(message.batchId, sender)
      .then(sendResponse)
      .catch((error) => sendResponse({ ok: false, error: String(error?.message || error) }));
    return true;
  }
  // 扩展来源的项目选择页「新建」统一由后台写库，保证数据和收藏库一致。
  if (message.type === "CREATE_PROJECT") {
    createProject(message.name)
      .then(sendResponse)
      .catch((error) => sendResponse({ ok: false, error: error.message }));
    return true;
  }
  // 弹窗 / 侧栏要显示「当前网页」的标题封面摘要时，统一由后台来抓。
  // 这样全网只有一份提取逻辑，不会出现「改了一处、另一处还是旧行为」。
  if (message.type === "EXTRACT_METADATA") {
    extractTabMetadataById(message.tabId)
      .then((response) => {
        // 记一笔「封面是从哪一层拿到的」，方便在设置页排查抓不到封面的站点。
        if (response?.ok) {
          recordDiag({
            lastCoverFrom: response.metadata?.imageFrom || "none",
            lastTitleFrom: response.metadata?.titleFrom || "none",
            lastCoverTitle: String(response.metadata?.title || "").slice(0, 60),
            lastCoverAt: Date.now()
          });
        }
        sendResponse(response);
      })
      .catch((error) => sendResponse({ ok: false, error: error.message }));
    return true;
  }
  // 侧边栏 / 工具栏小窗口里的「收藏当前网页」按钮。
  // 交给后台统一处理，这样它们和快捷键走的是同一条链路——
  // 设置里打开「收藏单篇前先选项目」时，点按钮同样会先弹浮层，而不是直接收藏。
  if (message.type === "QUICK_SAVE_TAB") {
    (async () => {
      try {
        const tab = message.tabId
          ? await chrome.tabs.get(message.tabId).catch(() => null)
          : (await chrome.tabs.query({ active: true, currentWindow: true }))[0];
        if (!tab?.id || !isWebUrl(tab.url)) {
          sendResponse({ ok: false, error: (await usesEnglish()) ? "The current page can’t be added" : "当前页面无法添加" });
          return;
        }
        const result = await quickSave(tab, message.source || "panel");
        // result.pending 为真 = 已经弹出选项目浮层，真正的收藏要等用户确认。
        sendResponse({ ok: true, ...(result || {}) });
      } catch (error) {
        sendResponse({ ok: false, error: String(error?.message || error) });
      }
    })();
    return true;
  }
});

// 快捷键触发：先记一笔「确实收到了按键」，再执行。
// 这样即使后面执行失败，也能在设置页看出按键有没有到达扩展。
chrome.commands.onCommand.addListener((command, tab) => {
  (async () => {
    await recordDiag({ lastCommand: command, lastTrigger: "shortcut", lastCommandAt: Date.now() });
    try {
      await handleCommand(command, tab);
    } catch (error) {
      await reportFailure(error);
    }
  })();
});

async function handleCommand(command, commandTab) {
  // 「收藏当前窗口所有标签页」不依赖当前激活页是否为网页，单独处理。
  if (command === "save-all-tabs") {
    await saveAllTabsInWindow();
    return;
  }

  const tab = commandTab?.id
    ? commandTab
    : (await chrome.tabs.query({ active: true, currentWindow: true }))[0];

  if (!tab?.id || !isWebUrl(tab.url)) {
    // 在 LaterOn 全屏收藏库里按 Alt+1 时，不能只在工具栏图标上挂一个「!」：
    // 页面本身已有 toast，就把“为什么不能收藏”直接说在人眼正在看的地方。
    // Chrome 设置页等其它受保护页面收不到扩展页消息，仍保留角标兜底。
    const explained = await showLibraryCommandNotice(tab, command);
    if (!explained) await showActionError();
    return;
  }

  if (command === "quick-save") {
    await quickSave(tab);
  } else if (command === "toggle-translation") {
    await toggleTranslation(tab);
  }
}

async function quickSave(tab, source = "shortcut") {
  const en = await usesEnglish();
  // 默认先选项目；用户在设置里明确关闭后才直接收藏。跟整窗收藏走同一套流程——
  // 只在当前网页里弹出选项目浮层，用户选好之后再真正开始收藏。
  if (await shouldAskFolderForSingle()) {
    const storedItems = (await chrome.storage.local.get(STORAGE_KEY))[STORAGE_KEY] || [];
    const knownUrls = new Set(storedItems.map((entry) => normalizeUrl(entry.url)));
    const savedCount = knownUrls.has(normalizeUrl(tab.url || "")) ? 1 : 0;
    await recordDiag({
      lastTrigger: source,
      lastStage: "等待选择项目",
      lastStageAt: Date.now(),
      lastRunAt: Date.now(),
      lastTabCount: 1
    });
    return askFolderThenSave({ tabs: [tab], source, activeTab: tab, savedCount, remembered: { id: "", name: "" } });
  }

  // 统一走 extractTabMetadata：它会在抓取前处理抖音「站内切换视频」的滞后问题，
  // 也自带超时兜底（原先直接注入的写法，遇到卡死的页面会一直挂着）。
  const meta = await extractTabMetadata(tab);

  const fallbackUrl = tab.url || "";
  const baseItem = {
    title: meta.title || tab.title || fallbackUrl,
    description: meta.description || "暂无摘要",
    image: meta.image || "",
    favicon: meta.favicon || tab.favIconUrl || "",
    source: meta.source || safeHostname(fallbackUrl),
    url: meta.url || fallbackUrl
  };
  const saved = await saveItem(baseItem);
  startSavedReading(tab.id, saved.item);
  // 记一笔封面来源（设置页的「自检」会显示），万一某个站点抓不到封面就知道卡在哪层。
  await recordDiag({
    lastCoverFrom: meta.imageFrom || "none",
    lastTitleFrom: meta.titleFrom || "none",
    lastCoverTitle: String(baseItem.title || "").slice(0, 60),
    lastCoverAt: Date.now()
  });
  const message = saved.refreshed
    ? (en ? `Details updated: ${pillTitle(baseItem.title)}` : `已更新信息：${pillTitle(baseItem.title)}`)
    : saved.duplicated
      ? (en ? "This page is already added" : "这个网页已经添加过了")
      : (en ? `Added: ${pillTitle(baseItem.title)}` : `已添加：${pillTitle(baseItem.title)}`);
  await showPagePills(tab.id, [message]).catch(() => {});
  // 把结果回传，好让侧边栏 / 工具栏小窗口的按钮显示正确的字样。
  return { ok: true, duplicated: !!saved.duplicated, refreshed: !!saved.refreshed, updated: !!saved.updated };
}

async function toggleTranslation(tab) {
  await ensureTranslationCss(tab.id);
  const injection = await chrome.scripting.executeScript({
    target: { tabId: tab.id },
    world: "MAIN",
    files: ["content-translation.js"]
  });
  if (injection[0]?.result?.ok === false) await showActionError();
}

async function showActionError() {
  await showActionFeedback("!", "#d94841", 2200);
}

// 给全屏收藏库发送页内提示。runtime.sendMessage 能到达扩展自己的页面，
// 消息带 tabId，避免同时开着多个收藏库标签时每一页都弹一次。
async function showLibraryCommandNotice(tab, command) {
  if (!tab?.id) return false;
  const libraryUrl = chrome.runtime.getURL("library.html");
  if (!String(tab.url || "").startsWith(libraryUrl)) return false;
  const en = await usesEnglish();
  const message = command === "toggle-translation"
    ? (en ? "You’re in LaterOn. Open the page you want to translate, then press Alt+2." : "当前是 LaterOn，请打开需要翻译的网页后再按 Alt+2")
    : (en ? "You’re in LaterOn. Open the page you want to add, then press Alt+1." : "当前是 LaterOn，请先打开想添加的网页，再按 Alt+1");
  try {
    const response = await chrome.runtime.sendMessage({
      type: "SHOW_LIBRARY_NOTICE",
      tabId: tab.id,
      message
    });
    return response?.shown === true;
  } catch {
    return false;
  }
}

// 统一处理失败：记录原因（设置页可查）+ 角标提示 + 在页面上弹药丸，
// 避免出现「按了完全没反应、也不知道哪里错了」的情况。
async function reportFailure(error) {
  const en = await usesEnglish();
  const message = String(error?.message || error || (en ? "Unknown error" : "未知错误"));
  await recordDiag({ lastError: message, lastErrorAt: Date.now() });
  await showActionError();
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (tab?.id && isWebUrl(tab.url)) {
      await showPagePills(tab.id, [en ? `Failed: ${pillTitle(message)}` : `操作失败：${pillTitle(message)}`]);
    }
  } catch {
    // 页面不支持注入时只保留角标提示。
  }
}

// 在页面上弹「药丸」通知：显示在右上角（工具栏图标正下方）。
// messages 支持两种写法：纯文本，或 { text, kind }。
// kind="skip" 显示为灰色的次要提示；kind="move" 显示为橙色的「已搬家」提示。
// 逐条收藏时会一次弹一条，这里限制同屏最多 6 条，超出就让最早的先退场。
async function showPagePills(tabId, messages, cachedCssTabs = null) {
  const list = (messages || [])
    .map((item) => (typeof item === "string" ? { text: item, kind: "" } : item))
    .filter((item) => item && item.text);
  if (!tabId || !list.length) return;

  const MAX_PILLS = 10;
  const shown = list.slice(0, MAX_PILLS);
  const overflow = list.length - shown.length;
  const en = await usesEnglish();

  await ensureTranslationCss(tabId, cachedCssTabs);
  await chrome.scripting.executeScript({
    target: { tabId },
    func: (items, extra, overflowText) => {
      const hostId = "lateron-pill-stack";
      let host = document.getElementById(hostId);
      if (!host) {
        host = document.createElement("div");
        host.id = hostId;
        document.documentElement.appendChild(host);
      }
      const MAX_STACK = 6;
      const all = extra > 0 ? [...items, { text: overflowText, kind: "" }] : [...items];
      all.forEach((item, index) => {
        const pill = document.createElement("div");
        pill.className = "lateron-pill";
        if (item.kind) pill.classList.add(`is-${item.kind}`);
        pill.textContent = item.text;
        host.appendChild(pill);
        while (host.childElementCount > MAX_STACK) host.firstElementChild.remove();
        const hide = () => {
          pill.classList.add("is-out");
          window.setTimeout(() => {
            pill.remove();
            if (!host.childElementCount) host.remove();
          }, 260);
        };
        const delay = index * 90;
        window.setTimeout(() => pill.classList.add("is-in"), 30 + delay);
        window.setTimeout(hide, 2800 + delay);
      });
    },
    args: [shown, overflow, en ? `${overflow} more added` : `还有 ${overflow} 篇已添加`]
  });
}

// 把一条标题压缩成适合放进药丸的单行短文本。
function pillTitle(text) {
  const clean = (text || "").replace(/\s+/g, " ").trim();
  return clean.length > 44 ? `${clean.slice(0, 44)}…` : clean;
}

// 判断一条已有收藏的文案是不是「没意义的占位值」——空、或者只是站点通用名
// （例如在 YouTube 首页级别的页面收藏到的标题就是 "YouTube"）。
function isPlaceholderText(value, source) {
  const text = (value || "").trim();
  if (!text) return true;
  if (/^youtube$/i.test(text)) return true;
  if (source && text.toLowerCase() === String(source).trim().toLowerCase()) return true;
  // 标题被存成了网址，说明当初根本没抓到标题（页面还没渲染完等）。
  if (/^https?:\/\//i.test(text)) return true;
  // 标题被存成了域名（example.com 这种兜底值）也算没抓到。
  if (/^[a-z0-9-]+(\.[a-z]{2,}){1,2}$/i.test(text)) return true;
  // 明显的导航词 / 通用词，同样视为「没抓到标题」。
  // 这样重复收藏一次，就会自动把标题补成正确的。
  if (/^(首页|主页|登录|注册|搜索|搜索结果|全部|分类|列表|购物车|loading|untitled|无标题|error|not found|404)$/i.test(text)) return true;
  return false;
}

// 标题里混着站点名（「文章标题 - 某某网」这类）也算「不干净」，
// 允许重复收藏时用新抓到的、更干净的标题替换掉它。
// 两类都算：
//  · 整个站点名出现在标题里（某某网 / example.com）；
//  · 标题尾巴是站点名的某一段（en.wikipedia.org → wikipedia）。
function titleHasSiteNoise(title, source) {
  const text = (title || "").trim();
  const site = (source || "").trim();
  if (!text) return false;
  if (site.length >= 2 && text.toLowerCase().includes(site.toLowerCase())) return true;
  const words = site
    .toLowerCase()
    .split(/[.\s/]+/)
    .filter((word) => word.length >= 3 && word !== "www" && word !== "com");
  if (!words.length) return false;
  const tail = /[|·•\-–—_/]\s*([\p{Script=Han}A-Za-z0-9]{2,10})$/u.exec(text);
  return !!tail && words.includes(tail[1].toLowerCase());
}

// 重复收藏同一条网址时，决定要不要用「新抓到的信息」刷新旧记录。
// · 用户亲手改过的字段（titleEdited / descriptionEdited / imageEdited）一律不碰，优先级最高。
// · YouTube：元数据按视频 id 唯一确定，而且历史上很容易抓到「上一个页面」的错误信息
//   （详见提取函数里的说明），所以一律刷新，这样重新收藏一次就能把旧的错误信息修好。
// · 其它网站：只补「缺的」，不无谓改动你已经看到的内容。
// 返回值表示是否真的改动了内容。
function mergeDuplicateMetadata(existing, meta) {
  const url = meta.url || existing.url || "";
  const isYouTube = /(^|\.)youtube(-nocookie)?\.com\//i.test(url) || /^https?:\/\/youtu\.be\//i.test(url);
  let changed = false;

  // 用户在收藏库里亲手改过的标题 / 摘要一律锁住：哪怕 YouTube 也不覆盖，
  // 否则下次重复收藏同一网址，他改好的内容会被自动抓取的结果顶掉。
  const titleLocked = existing.titleEdited === true;
  const descriptionLocked = existing.descriptionEdited === true;

  // 新标题必须是个「像样的标题」才允许替换，免得把好标题换成 example.com 这种兜底值。
  const nextTitleUsable = !!meta.title && !isPlaceholderText(meta.title, meta.source);
  const existingTitleWeak =
    isPlaceholderText(existing.title, existing.source) || titleHasSiteNoise(existing.title, existing.source);
  // 还有一种情况：新标题正好是老标题「去掉尾巴」的结果
  // （老：「富贵少爷…名场面 - 小红书」→ 新：「富贵少爷…名场面」）。
  // 这时新的一定更干净，可以放心替换。这条能覆盖那些中文站点——
  // 它们在页面上从不声明自己的名字，光靠 source 判断不出来。
  const existingTitleIsNoisier =
    nextTitleUsable &&
    typeof existing.title === "string" &&
    existing.title.length > meta.title.length &&
    existing.title.startsWith(meta.title) &&
    /^[\s|·•\-–—_/]/.test(existing.title.slice(meta.title.length));
  if (!titleLocked && nextTitleUsable && meta.title !== existing.title && (isYouTube || existingTitleWeak || existingTitleIsNoisier)) {
    existing.title = meta.title;
    changed = true;
  }
  // 用户自己上传/移除过的封面一律锁住：重复收藏时不拿自动抓取的图顶掉它。
  const imageLocked = existing.imageEdited === true;
  // 旧封面是「站点图标」（topbook 弹窗类站点的历史遗留）时也允许替换，
  // 否则重复收藏永远修不好那个错误的封面。
  if (!imageLocked && meta.image && meta.image !== existing.image && (isYouTube || !existing.image || isIconLikeImage(existing.image))) {
    existing.image = meta.image;
    changed = true;
  }
  const hasNewDescription = meta.description && meta.description !== "暂无摘要";
  const descriptionIsMissing = !existing.description || existing.description === "暂无摘要";
  if (!descriptionLocked && hasNewDescription && meta.description !== existing.description && (isYouTube || descriptionIsMissing)) {
    existing.description = meta.description;
    changed = true;
  }
  return changed;
}

// 一条收藏的信息是不是「不完整」（缺封面或摘要）。收尾时用它提醒用户哪几篇没抓全。
// 注意是看「最终存下来的状态」，而不是「这次抓取有没有成功」——
// 否则一条本来就有封面摘要的旧收藏，只是这次抓取失败，也会被误报成「没抓全」。
function isIncomplete(record) {
  return !record?.image || !record?.description || record.description === "暂无摘要";
}

// 校验一个项目 id 是否还存在，并取出它的名字。
// 用途：用户可能在浮层开着的时候把项目删了，或上次用过的项目早已被删，
// 这时要退回「待整理」，否则收藏会带上一个指向不存在项目的归属。
async function resolveProject(projectId) {
  if (!projectId) return { id: null, name: "等待整理" };
  const projects = (await chrome.storage.local.get(PROJECTS_KEY))[PROJECTS_KEY] || [];
  const matched = projects.find((project) => project.id === projectId && !project.archived);
  return matched ? { id: matched.id, name: matched.name } : { id: null, name: "等待整理" };
}

async function saveItem(item, options = {}) {
  const saved = await queueItemWrite(async () => {
    const result = await chrome.storage.local.get(STORAGE_KEY);
    const items = result[STORAGE_KEY] || [];
    const normalizedUrl = normalizeUrl(item.url);
    const index = items.findIndex((entry) => normalizeUrl(entry.url) === normalizedUrl);

    // 已存在相同网址：视为重复收藏——不新建、不挪动顺序；
    // 但会把「缺的 / 明显过期的」信息补上（YouTube 一律刷新，见 mergeDuplicateMetadata）。
    if (index >= 0) {
      const existing = items[index];
      const refreshed = mergeDuplicateMetadata(existing, item);
      if (refreshed) await chrome.storage.local.set({ [STORAGE_KEY]: items });
      return { ok: true, item: existing, updated: true, duplicated: true, refreshed };
    }

    const normalized = {
      id: crypto.randomUUID(),
      title: item.title || item.url,
      description: item.description || "暂无摘要",
      image: item.image || "",
      favicon: item.favicon || "",
      source: item.source || safeHostname(item.url),
      projectId: null,
      url: item.url,
      savedAt: Date.now(),
      status: "unread"
    };
    items.unshift(normalized);
    await chrome.storage.local.set({ [STORAGE_KEY]: items });

    return { ok: true, item: normalized, updated: false, duplicated: false };
  });
  if (!options.silent && !saved.duplicated) {
    await showActionFeedback("✓", "#111111", 1600);
  }
  return saved;
}

// ── 一键收藏所有标签 ────────────────────────────────────────
// 入口：快捷键 Alt+Shift+1 或右键菜单。
// 默认先在当前网页里弹出「选择项目」浮层，选好项目后再真正开始收藏，
// 这样收进来的文章直接归到对应项目，不用事后手动整理。
// 若在设置里关掉了「先选项目」，则直接用上次用过的项目开始收藏。
async function saveAllTabsInWindow(source = "shortcut") {
  // 每一步都记一笔：万一中途卡住或失败，去设置页就能看出停在哪一步。
  const stage = (patch) => recordDiag({ lastTrigger: source, lastStageAt: Date.now(), ...patch });

  try {
    await stage({ lastStage: "开始", lastRunAt: Date.now() });

    const tabs = await chrome.tabs.query({ currentWindow: true });
    const targets = tabs.filter((tab) => isWebUrl(tab.url));
    await stage({ lastStage: "读取标签页", lastTabCount: targets.length });

    if (!targets.length) {
      await recordDiag({
        lastStage: "结束（没有可添加的网页）",
        lastAdded: 0,
        lastDuplicated: 0,
        lastEnriched: 0,
        lastDegraded: 0,
        lastError: "当前窗口没有可添加的网页",
        lastErrorAt: Date.now(),
        lastResultAt: Date.now()
      });
      await showActionError();
      return { ok: false, added: 0, duplicated: 0 };
    }

    const activeTab = tabs.find((tab) => tab.active) || targets[0];
    const settings = (await chrome.storage.local.get(SETTINGS_KEY))[SETTINGS_KEY] || {};
    const savedProject = (await chrome.storage.local.get(LAST_PROJECT_KEY))[LAST_PROJECT_KEY] || "";
    // 上次用过的项目可能已经被删掉了：先校验一次，
    // 免得拿一个不存在的 id 去收藏、或在浮层里默认选中一个已经没了的项目。
    const remembered = await resolveProject(savedProject);

    // 这一批里有多少个网页已经收藏过？
    // 用来在浮层里提前说清楚：「已收藏的会被一起搬过来」，免得用户以为重复的会被跳过、
    // 回头还得手动整理一遍。（按网址去重后统计，同一篇在多个标签页里只算一个。）
    const storedItems = (await chrome.storage.local.get(STORAGE_KEY))[STORAGE_KEY] || [];
    const knownUrls = new Set(storedItems.map((entry) => normalizeUrl(entry.url)));
    const batchUrls = new Set(targets.map((tab) => normalizeUrl(tab.url)));
    let savedCount = 0;
    for (const url of batchUrls) if (knownUrls.has(url)) savedCount += 1;

    // 用户关掉了「先选项目」：直接用上次用过的项目开始。
    if (settings.askFolderOnBatch === false) {
      await stage({ lastStage: "开始添加（未启用项目选择）" });
      return runBatchSave({
        tabs: targets,
        source,
        notifyTabId: activeTab?.id,
        projectId: remembered.id,
        projectName: remembered.name
      });
    }

    await stage({ lastStage: "等待选择项目", lastTabCount: targets.length });
    return askFolderThenSave({ tabs: targets, source, activeTab, savedCount, remembered });
  } catch (error) {
    await recordDiag({
      lastStage: "失败",
      lastError: String(error?.message || error),
      lastErrorAt: Date.now()
    }).catch(() => {});
    await showActionError();
    return { ok: false, added: 0, duplicated: 0 };
  }
}

// 设置里「收藏单篇前先选项目」有没有打开。
// 默认开启；只有用户明确操作过开关且设为 false 时才跳过。
// 旧版自动写入、没有主动设置标记的 false 不当作用户选择。
async function shouldAskFolderForSingle() {
  const settings = (await chrome.storage.local.get(SETTINGS_KEY))[SETTINGS_KEY] || {};
  return !(settings.askFolderOnSingle === false && settings.askFolderOnSingleOptIn === true);
}

// 把这一批标签页暂存起来，弹出「选项目」浮层，等用户选好再真正收藏。
// 单篇收藏和整窗收藏共用这一段，所以两条路径的体验完全一致：
// 都是先选项目 → 再抓取收藏 → 已收藏过的会被搬进所选项目。
async function askFolderThenSave({ tabs, source = "shortcut", activeTab = null, savedCount = 0, remembered = null }) {
  const tabId = activeTab?.id;
  const batchId = crypto.randomUUID();
  pickerRunByTab.set(tabId, batchId);
  try {
    return await showPendingPicker(tabs || [], source, activeTab, savedCount, remembered, batchId);
  } finally {
    if (pickerRunByTab.get(tabId) === batchId) pickerRunByTab.delete(tabId);
  }
}

async function showPendingPicker(targets, source, activeTab, savedCount, remembered, batchId) {
  const tabId = activeTab?.id;
  const last = remembered || (await resolveProject((await chrome.storage.local.get(LAST_PROJECT_KEY))[LAST_PROJECT_KEY] || ""));
  const replaced = { ok: false, pending: false, error: "Save request replaced" };
  if (pickerRunByTab.get(tabId) !== batchId) return replaced;
  let generation;

  // 先把这一批标签页暂存起来，等用户在浮层里选好项目（或新建一个）再真正开始。
  await queuePendingWrite(async () => {
    if (pickerRunByTab.get(tabId) !== batchId) return;
    const session = await chrome.storage.session.get(null);
    const now = Date.now();
    const expired = Object.keys(session).filter((key) => key.startsWith(`${PENDING_KEY}:`)
      && now - (session[key]?.createdAt || 0) > PENDING_TTL_MS);
    if (expired.length) await chrome.storage.session.remove(expired);
    if (pickerRunByTab.get(tabId) !== batchId) return;
    const key = pendingKey(tabId);
    generation = Math.max(now, (session[key]?.createdAt || 0) + 1);
    await chrome.storage.session.set({
      [key]: {
        batchId,
        createdAt: generation,
        source,
        notifyTabId: tabId ?? null,
        pickerTabId: null,
        projectId: last.id || "",
        savedCount,
        tabs: targets.map((tab) => ({
          id: tab.id,
          url: tab.url,
          title: tab.title || tab.url,
          favIconUrl: tab.favIconUrl || "",
          discarded: !!tab.discarded,
          status: tab.status || "",
          windowId: tab.windowId
        }))
      }
    });
  });
  if (pickerRunByTab.get(tabId) !== batchId) return replaced;

  const opened = await openBatchPicker(activeTab, batchId);
  if (!opened) {
    await cancelPendingBatch(batchId, { notifyTabId: tabId });
    if (pickerRunByTab.get(tabId) !== batchId) return replaced;
    const en = await usesEnglish();
    const message = en ? "Couldn’t open the project picker. Try again." : "没能打开项目选择页，请重试";
    await recordDiag({
      lastStage: "项目选择页未打开",
      lastStageAt: Date.now(),
      lastError: message,
      lastErrorAt: Date.now()
    });
    // 能在原网页显示提示时沿用收藏通知药丸；否则用工具栏角标示警。
    const explained = activeTab?.id && isWebUrl(activeTab.url)
      ? await withTimeout(
          showPagePills(activeTab.id, [{ text: message, kind: "skip" }]).then(() => true),
          900,
          false
        )
      : false;
    if (!explained) await showActionError();
    return { ok: false, pending: false, tabCount: targets.length, error: message };
  }
  if (pickerRunByTab.get(tabId) !== batchId) return replaced;
  return { ok: true, pending: true, tabCount: targets.length };
}

// 真正执行「一篇一篇收藏」。
// 处理方式：**一篇一篇来**（顺序执行），而不是同时开好几个。原因有三：
//  1. 同时抓取多个页面会互相抢资源，有的页面还没渲染完就被读取，封面/摘要就会抓不到；
//  2. 顺序处理可以「完成一篇就立刻通知一篇」，进度马上看得见，感知上快得多；
//  3. 某一篇卡住（未加载完、被冻结）只影响它自己，不会拖住后面的标签。
// 与单篇收藏一样抓取标题 / 摘要 / 封面 / 图标；不抓取正文；已收藏过的网址自动去重。
async function runBatchSave({ tabs, source = "shortcut", notifyTabId = null, projectId = null, projectName = "" }) {
  const en = await usesEnglish();
  // 每一步都记一笔：万一中途卡住或失败，去设置页就能看出停在哪一步。
  const stage = (patch) => recordDiag({ lastTrigger: source, lastStageAt: Date.now(), ...patch });
  // 通知统一发到「按下快捷键那一刻的活动标签页」——因为选择项目的小窗口会抢走焦点，
  // 此时「当前活动标签页」已经变成那个弹窗了。
  const notificationCssCache = { tabs: new Set(), generations: new Map() };
  const invalidateNotificationCss = (tabId, changeInfo) => {
    if (changeInfo.status === "loading" || typeof changeInfo.url === "string") {
      notificationCssCache.tabs.delete(tabId);
      notificationCssCache.generations.set(tabId, (notificationCssCache.generations.get(tabId) || 0) + 1);
    }
  };
  chrome.tabs.onUpdated?.addListener(invalidateNotificationCss);
  const notify = (text, kind = "") => notifyTab(notifyTabId, text, kind, notificationCssCache);
  // 这一批要存进哪个项目（用于提示文案）。
  const folderLabel = projectName || (en ? "Inbox" : "等待整理");
  // 只收一篇时（设置里打开了「收藏单篇前先选项目」）提示从简：
  // 跟以前「一键收藏」一样只弹一条结果，不再多出「开始收藏」「全部完成」两条。
  const single = (tabs || []).length === 1;
  const readingTargets = [];
  const readingItems = new Map();

  try {
    const targets = tabs || [];
    if (!targets.length) {
      await recordDiag({
        lastStage: "结束（没有可添加的网页）",
        lastError: "这一批里没有可添加的网页",
        lastErrorAt: Date.now(),
        lastResultAt: Date.now()
      });
      await showActionError();
      return { ok: false, added: 0, duplicated: 0 };
    }

    // 用上一条新增记录定位插入处，保持标签顺序，同时保留期间的新收藏。
    const base = Date.now();
    let previousAddedId = null;
    let added = 0;
    let duplicated = 0;
    let movedCount = 0;
    let enriched = 0;
    let degraded = 0;

    // 收多篇时才播报「开始」；收一篇时静悄悄抓，最后只弹一条结果提示。
    if (!single) await notify(en ? `Adding ${targets.length} tabs → ${folderLabel}` : `开始添加 ${targets.length} 个标签页 → ${folderLabel}`);

    for (let i = 0; i < targets.length; i += 1) {
      const tab = targets[i];
      await stage({
        lastStage: "逐个添加中",
        lastProgress: `${i + 1}/${targets.length}`,
        lastAdded: added,
        lastDuplicated: duplicated
      });

      // ① 抓取这一篇的标题 / 摘要 / 封面 / 图标（最多等 3 秒）。
      const meta = await extractTabMetadata(tab);

      // 单篇收藏时记一笔封面来源，设置页的「最近一次抓取来源」才不会断更。
      if (single) {
        await recordDiag({
          lastCoverFrom: meta.imageFrom || "none",
          lastTitleFrom: meta.titleFrom || "none",
          lastCoverTitle: String(meta.title || "").slice(0, 60),
          lastCoverAt: Date.now()
        });
      }

      const saved = await queueItemWrite(async () => {
        const stored = await chrome.storage.local.get(STORAGE_KEY);
        const items = stored[STORAGE_KEY] || [];
        const key = normalizeUrl(meta.url);
        const existing = items.find((entry) => normalizeUrl(entry.url) === key);
        if (existing) {
          const refreshed = mergeDuplicateMetadata(existing, meta);
          const target = projectId || null;
          const moved = (existing.projectId || null) !== target;
          if (moved) existing.projectId = target;
          if (refreshed || moved) await chrome.storage.local.set({ [STORAGE_KEY]: items });
          return { record: existing, duplicated: true, refreshed, moved };
        }
        const record = {
          id: crypto.randomUUID(),
          title: meta.title || meta.url,
          description: meta.description || "暂无摘要",
          image: meta.image || "",
          favicon: meta.favicon || "",
          source: meta.source || safeHostname(meta.url),
          projectId,
          url: meta.url,
          savedAt: base - i,
          status: "unread"
        };
        const previousIndex = previousAddedId ? items.findIndex((entry) => entry.id === previousAddedId) : -1;
        items.splice(previousIndex + 1, 0, record);
        await chrome.storage.local.set({ [STORAGE_KEY]: items });
        return { record, duplicated: false };
      });
      const { record, refreshed, moved } = saved;
      readingTargets.push({ tabId: tab.id, itemId: record.id });
      readingItems.set(record.id, record);
      if (saved.duplicated) {
        duplicated += 1;
        if (isIncomplete(record)) degraded += 1;
        if (refreshed || moved) {
          if (refreshed) enriched += 1;
          if (moved) movedCount += 1;
          const title = pillTitle(record.title || meta.title);
          const text = moved
            ? (en
              ? (refreshed ? `Moved to “${folderLabel}” and updated: ${title}` : `Moved to “${folderLabel}”: ${title}`)
              : (refreshed ? `已移到「${folderLabel}」并更新信息：${title}` : `已移到「${folderLabel}」：${title}`))
            : (en ? `Details updated: ${title}` : `已更新信息：${title}`);
          await notify(text, moved ? "move" : "");
        } else {
          await notify(en ? `Already added: ${pillTitle(meta.title)}` : `已添加过：${pillTitle(meta.title)}`, "skip");
        }
        continue;
      }
      previousAddedId = record.id;

      added += 1;
      if (isIncomplete(record)) degraded += 1;
      // ③ 成功一篇就通知一篇，并顺手更新角标数字（切到别的标签页也看得到进度）。
      await showActionFeedback(`+${added}`, "#2f9e44", 2600);
      await notify(en ? `Added: ${pillTitle(record.title)}` : `已添加：${pillTitle(record.title)}`);
    }

    // 收尾：角标停一会儿再清掉，页面上再补一条总结。
    await showActionFeedback(added > 0 ? `+${added}` : "✓", added > 0 ? "#2f9e44" : "#111111", 2600);

    // 收尾总结：把「新收进来的」和「已收藏过、这次搬了家 / 本来就在这儿」的都说清楚。
    const summary = (() => {
      if (added > 0) {
        const parts = [en ? `${added} added` : `新增 ${added} 篇`];
        if (movedCount > 0) parts.push(en ? `${movedCount} existing pages moved to “${folderLabel}”` : `${movedCount} 篇已添加网页移入「${folderLabel}」`);
        const stayed = duplicated - movedCount;
        if (stayed > 0) parts.push(en ? `${stayed} already in “${folderLabel}”` : `${stayed} 篇本来就在「${folderLabel}」`);
        return en ? `Done: ${parts.join(" · ")}` : `全部完成：${parts.join("，")}`;
      }
      if (movedCount > 0) return en ? `Done: moved ${movedCount} existing pages to “${folderLabel}”` : `全部完成：把 ${movedCount} 篇已添加网页移入「${folderLabel}」`;
      if (enriched > 0) return en ? `Done: updated ${enriched} pages` : `全部完成：更新了 ${enriched} 篇的信息`;
      return en ? "All of these pages were already added" : "这些网页都已经添加过了";
    })();
    // 收一篇时结果已经在上面那条提示里说清楚了，不再重复播报总结。
    if (!single) {
      await notify(summary);
      if (degraded > 0) {
        await notify(en ? `${degraded} saves have no cover or summary` : `有 ${degraded} 篇没有封面或摘要`, "skip");
      }
    }

    await stage({
      lastStage: "完成",
      lastAdded: added,
      lastDuplicated: duplicated,
      lastMoved: movedCount,
      lastEnriched: enriched,
      lastDegraded: degraded,
      lastError: "",
      lastResultAt: Date.now()
    });
    return { ok: true, added, duplicated, moved: movedCount, enriched, degraded };
  } catch (error) {
    // 任何一步抛错都要留下痕迹，避免再次出现「按了没反应、也不知道为什么」。
    await recordDiag({
      lastStage: "失败",
      lastError: String(error?.message || error),
      lastErrorAt: Date.now()
    }).catch(() => {});
    await showActionError();
    return { ok: false, added: 0, duplicated: 0 };
  } finally {
    chrome.tabs.onUpdated?.removeListener(invalidateNotificationCss);
    if (readingTargets.length) LaterOnReadingPositions.start(readingTargets, [...readingItems.values()]).catch(() => {});
  }
}

const pickerRunByTab = new Map();
function isBatchPickerSender(sender, batchId) {
  if (typeof batchId !== "string" || !batchId || sender?.id !== chrome.runtime.id
    || sender.frameId !== 0 || !Number.isInteger(sender.tab?.id)) return false;
  return sender.url === chrome.runtime.getURL(`picker.html?batchId=${encodeURIComponent(batchId)}`);
}

async function openBatchPicker(tab, batchId) {
  if (!tab?.id || !batchId) return false;
  try {
    const createProperties = {
      url: chrome.runtime.getURL(`picker.html?batchId=${encodeURIComponent(batchId)}`),
      active: true
    };
    if (Number.isInteger(tab.windowId)) createProperties.windowId = tab.windowId;
    createProperties.openerTabId = tab.id;
    const pickerTab = await chrome.tabs.create(createProperties);
    if (!Number.isInteger(pickerTab?.id)) return false;
    const bound = await queuePendingWrite(async () => {
      const key = pendingKey(tab.id);
      const stored = await chrome.storage.session.get(key);
      const pending = stored[key];
      if (!pending || pending.batchId !== batchId
        || (pending.pickerTabId != null && pending.pickerTabId !== pickerTab.id)) return false;
      await chrome.storage.session.set({
        [key]: { ...pending, pickerTabId: pickerTab.id },
        [pickerTabKey(pickerTab.id)]: { sourceTabId: tab.id, batchId }
      });
      return true;
    });
    if (bound) {
      try {
        await chrome.tabs.get(pickerTab.id);
        return true;
      } catch {
        await queuePendingWrite(() => clearPendingPickerTab(pickerTab.id, batchId)).catch(() => {});
      }
    }
    await chrome.tabs.remove(pickerTab.id).catch(() => {});
    return false;
  } catch {
    return false;
  }
}

async function getBatchPickerPayload(batchId, sender) {
  if (!isBatchPickerSender(sender, batchId)) return { ok: false, error: "Invalid project picker" };
  return queuePendingWrite(async () => {
    const session = await chrome.storage.session.get(null);
    const entry = Object.entries(session).find(([key, value]) => key.startsWith(`${PENDING_KEY}:`) && value?.batchId === batchId);
    if (!entry) return { ok: false, error: "This save request is no longer available" };
    const [key, pending] = entry;
    if (!pending.tabs?.length || Date.now() - (pending.createdAt || 0) > PENDING_TTL_MS) {
      const keys = [key];
      if (Number.isInteger(pending.pickerTabId)) keys.push(pickerTabKey(pending.pickerTabId));
      await chrome.storage.session.remove(keys);
      return { ok: false, error: "This save request has expired" };
    }
    if (pending.pickerTabId != null && pending.pickerTabId !== sender.tab.id) {
      return { ok: false, error: "This project picker is already open elsewhere" };
    }
    if (pending.pickerTabId == null) {
      await chrome.storage.session.set({
        [key]: { ...pending, pickerTabId: sender.tab.id },
        [pickerTabKey(sender.tab.id)]: { sourceTabId: pending.notifyTabId, batchId }
      });
    } else {
      const indexKey = pickerTabKey(sender.tab.id);
      const index = await chrome.storage.session.get(indexKey);
      if (index[indexKey]?.batchId !== batchId || index[indexKey]?.sourceTabId !== pending.notifyTabId) {
        await chrome.storage.session.set({
          [indexKey]: { sourceTabId: pending.notifyTabId, batchId }
        });
      }
    }
    const stored = await chrome.storage.local.get([PROJECTS_KEY, STORAGE_KEY, SETTINGS_KEY, COVERS_KEY]);
    const projects = stored[PROJECTS_KEY] || [];
    const items = stored[STORAGE_KEY] || [];
    const settings = stored[SETTINGS_KEY] || {};
    const covers = stored[COVERS_KEY] || {};

    const projectStats = new Map();
    for (const item of items) {
      const projectId = item.projectId || "";
      let stats = projectStats.get(projectId);
      if (!stats) {
        stats = { count: 0, cover: null };
        projectStats.set(projectId, stats);
      }
      stats.count += 1;
      if (stats.cover) continue;

      const image = typeof item.image === "string" ? item.image : "";
      stats.cover = (item.id && covers[item.id])
        || (image.startsWith("local://") ? covers[image.slice(8)] : image)
        || null;
    }
    const firstProjectById = new Map();
    for (const project of projects) {
      if (!firstProjectById.has(project.id)) firstProjectById.set(project.id, project);
    }
    const coverFor = (projectId) => firstProjectById.get(projectId)?.cover || projectStats.get(projectId)?.cover || null;
    const folders = [
      { id: "", name: settings.language === "en" ? "Inbox" : "等待整理", count: projectStats.get("")?.count || 0, cover: coverFor("") },
      ...projects.filter((project) => !project.archived).map((project) => ({ id: project.id, name: project.name, count: (project.id && projectStats.get(project.id)?.count) || 0, cover: coverFor(project.id) }))
    ];

    // 使用入口指定的默认项目；不存在时退回「等待整理」。
    let selected = pending.projectId || "";
    if (selected && !folders.some((folder) => folder.id === selected)) selected = "";

    const pickerPayload = {
      batchId,
      theme: settings.theme || "light",
      language: settings.language === "en" ? "en" : "zh-CN",
      selected,
      savedCount: pending.savedCount || 0,
      folders,
      pages: pending.tabs.map((entry) => ({ title: entry.title || entry.url, url: entry.url }))
    };
    return { ok: true, payload: pickerPayload };
  });
}

// 新建项目（扩展项目选择页和收藏库共用同一份数据，形状保持一致）。
async function createProject(name) {
  const clean = String(name || "").replace(/\s+/g, " ").trim().slice(0, 28);
  if (!clean) return { ok: false, error: (await usesEnglish()) ? "Project name can’t be empty" : "项目名称不能为空" };

  return queueItemWrite(async () => {
    const stored = await chrome.storage.local.get(PROJECTS_KEY);
    const projects = stored[PROJECTS_KEY] || [];
    const existing = projects.find((project) => project.name === clean && !project.archived);
    if (existing) return { ok: true, project: existing, existed: true };

    const project = { id: crypto.randomUUID(), name: clean, createdAt: Date.now() };
    await chrome.storage.local.set({ [PROJECTS_KEY]: [...projects, project] });
    return { ok: true, project, existed: false };
  });
}

// 取出「等待选择项目」的那一批标签页，并记录用户选的项目。
// 返回 null 表示没有待处理的批次（重复点击 / 已过期）。
async function takePendingBatch(batchId, owner) {
  if (typeof batchId !== "string" || !batchId || !owner) return null;
  return queuePendingWrite(async () => {
    const stored = await chrome.storage.session.get(null);
    const entry = Object.entries(stored).find(([key, value]) => key.startsWith(`${PENDING_KEY}:`) && value?.batchId === batchId);
    if (!entry) return null;
    const [key, pending] = entry;
    const isPickerOwner = Number.isInteger(owner.pickerTabId) && pending.pickerTabId === owner.pickerTabId;
    const isRequestOwner = Number.isInteger(owner.notifyTabId) && pending.notifyTabId === owner.notifyTabId && pending.pickerTabId == null;
    if (!isPickerOwner && !isRequestOwner) return null;
    const keys = [key];
    if (Number.isInteger(pending.pickerTabId)) keys.push(pickerTabKey(pending.pickerTabId));
    await chrome.storage.session.remove(keys);
    if (!pending.tabs?.length || Date.now() - (pending.createdAt || 0) > PENDING_TTL_MS) return null;
    return pending;
  });
}

async function claimPendingBatch(projectId, batchId, pickerTabId) {
  const pending = await takePendingBatch(batchId, { pickerTabId });
  if (!pending) return null;

  // 用户选的项目在这段时间里可能被删掉了（浮层最长会停留 10 分钟），
  // 这里再校验一次：不存在就退回「待整理」，不给收藏留下悬空的归属。
  const chosen = await resolveProject(projectId);

  if (chosen.id) await chrome.storage.local.set({ [LAST_PROJECT_KEY]: chosen.id });
  else await chrome.storage.local.remove(LAST_PROJECT_KEY);

  return {
    tabs: pending.tabs,
    source: pending.source || "shortcut",
    notifyTabId: pending.notifyTabId ?? null,
    projectId: chosen.id,
    projectName: chosen.name
  };
}

async function cancelPendingBatch(batchId, owner) {
  const had = !!(await takePendingBatch(batchId, owner));
  if (had) await recordDiag({ lastStage: "已取消（没有添加任何页面）", lastResultAt: Date.now() });
  return { ok: true, cancelled: had };
}

// 确认收藏：先回执（好让选项目的小窗口立刻关闭），再在后台继续一篇一篇地收藏。
async function confirmBatchSave(projectId, batchId, pickerTabId, onAccepted) {
  const claimed = await claimPendingBatch(projectId, batchId, pickerTabId);
  if (!claimed) return { ok: false, error: (await usesEnglish()) ? "This batch has already been processed" : "这一批标签页已经处理过了" };
  if (typeof onAccepted === "function") onAccepted({ ok: true, tabCount: claimed.tabs.length });
  return runBatchSave(claimed);
}

// 把通知发到指定标签页；标签已关闭或不是普通网页时，退回「当前活动标签页」。
function notifyTab(tabId, text, kind = "", cachedCssTabs = null) {
  if (tabId == null) return notifyOnActiveTab(text, kind, cachedCssTabs);
  return chrome.tabs
    .get(tabId)
    .then((tab) => (tab?.id != null && isWebUrl(tab.url) ? showPagePills(tab.id, [{ text, kind }], cachedCssTabs) : notifyOnActiveTab(text, kind, cachedCssTabs)))
    .catch(() => notifyOnActiveTab(text, kind, cachedCssTabs));
}

// 在当前窗口的「活动标签页」上弹一条药丸通知。
// 若当前停在 Chrome 内部页面（新标签页 / 设置页等）无法注入，则只保留角标提示。
async function notifyOnActiveTab(text, kind = "", cachedCssTabs = null) {
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (tab?.id && isWebUrl(tab.url)) await showPagePills(tab.id, [{ text, kind }], cachedCssTabs);
  } catch {
    // 内部页面不允许注入，忽略即可。
  }
}

// 给 Promise 加超时：到点就返回兜底值，绝不让整个流程无限期卡住。
// executeScript 遇到卡死的页面（未加载完、被冻结、渲染进程无响应）可能长时间不返回，
// 批量场景下只要有标签卡住，整个「一键收藏」就会石沉大海（用户看到的就是「没反应」）。
function withTimeout(promise, ms, fallback) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };
    const timer = setTimeout(() => finish(fallback), ms);
    promise.then(
      (value) => finish(value),
      () => finish(fallback)
    );
  });
}

// 读取单个标签页的标题 / 摘要 / 封面 / 图标。
// 顺序处理时每个标签最多等 3 秒（比原来并发时给得更宽松，尽量把封面/摘要抓全）；
// 超时就退回浏览器已有的信息（标题 + 图标），绝不拖住后面的标签。
const EXTRACT_TIMEOUT_MS = 3000;

// 供弹窗 / 侧栏调用：读取指定标签页的标题 / 摘要 / 封面 / 图标。
// 失败时返回 ok:false，调用方自己退回「标签页基础信息」。
async function extractTabMetadataById(tabId) {
  const en = await usesEnglish();
  if (!tabId) return { ok: false, error: en ? "Missing tab" : "缺少标签页" };
  let tab = null;
  try {
    tab = await chrome.tabs.get(tabId);
  } catch {
    tab = null;
  }
  if (!tab) return { ok: false, error: en ? "This tab couldn’t be found" : "找不到这个标签页" };
  if (!isWebUrl(tab.url)) return { ok: false, error: en ? "This page can’t be added. Open a regular web page and try again." : "这个页面无法添加，请打开一个普通网页后重试。" };
  const metadata = await extractTabMetadata(tab);
  return { ok: true, metadata: { ...metadata, url: tab.url } };
}

// ── 抖音：滑动切换视频后，先等 DOM「跟上」当前网址再抓 ──────────────
// 抖音是单页应用。实测站内切换视频时各信号的更新时间线（无头 Chrome，逐 100ms 采样）：
//   切换前  网址=76595  面板=76595  标题=第181集  封面=旧
//   +102ms  网址=96420  面板=76595 标题=第181集  封面=旧   ← 网址已换，面板还是上一条
//   +318ms  网址=96420  面板=96420 标题=第182集  封面=新   ← 全部对齐
// 也就是说「只有网址是瞬时正确的」，标题面板与封面滞后 0.15~0.3 秒（网络慢时更久）。
// 用户滑到下一条视频后立刻按快捷键，就会把上一条的标题和封面存进去——
// 这正是「刷新一下页面就好了」的原因（刷新时网址已指向新视频，重渲染后就对了）。
// 所以对抖音先等面板与网址对齐，最多等 1.5 秒；等不到就尽力而为，绝不无限期拖住。
const DOUYIN_SETTLE_MS = 1500;
const DOUYIN_POLL_MS = 100;

function isDouyinUrl(url) {
  try {
    const host = new URL(url).hostname;
    return /(^|\.)douyin\.com$/.test(host) || /(^|\.)iesdouyin\.com$/.test(host);
  } catch {
    return false;
  }
}

// 从网址里取当前视频 id。详情页是 /video/<id> 或 /note/<id>；
// 首页推荐流用 modal_id 参数承载「正在看哪一条」。
// 先验域名：否则任何网站的 /video/<数字> 都会被当成抖音视频 id（那样很危险）。
function douyinVideoIdFromUrl(url) {
  if (!isDouyinUrl(url)) return "";
  const text = String(url || "");
  const matched =
    /\/video\/(\d{10,})/.exec(text) ||
    /\/note\/(\d{10,})/.exec(text) ||
    /[?&]modal_id=(\d{10,})/.exec(text) ||
    /[?&]vid=(\d{10,})/.exec(text);
  return matched ? matched[1] : "";
}

// 注入到页面里执行（必须自包含）：只读两个 id，判断「标题面板是否已经切到当前这条视频」。
// 面板上的 data-e2e-aweme-id 就是它对应的视频 id，拿它跟「网址里的 id / lark 元数据里的 id」
// 一比，就知道画面上的标题到底属于哪一条。
function probeDouyinFreshness() {
  const idOf = (value) => (String(value || "").match(/(\d{10,})/) || [])[1] || "";
  const panel = document.querySelector('[data-e2e="detail-video-info"]');
  const iframe = document.querySelector('meta[name="lark:url:video_iframe_url"]');
  return {
    urlId:
      (/\/video\/(\d{10,})/.exec(location.href) || [])[1] ||
      (/\/note\/(\d{10,})/.exec(location.href) || [])[1] ||
      (/[?&]modal_id=(\d{10,})/.exec(location.href) || [])[1] ||
      "",
    panelId: panel ? panel.getAttribute("data-e2e-aweme-id") || "" : "",
    larkId: iframe ? idOf(iframe.getAttribute("content")) : ""
  };
}

// 等「标题面板」切到当前网址所指向的那条视频。deadline 由调用方给，
// 这样「等待」和「等完再复核」共用同一份时间预算，不会叠加成好几秒。
async function settleDouyinDom(tab, deadline = Date.now() + DOUYIN_SETTLE_MS) {
  if (!isDouyinUrl(tab?.url)) return;
  if (!tab?.id || tab.discarded || tab.status === "unloaded") return;

  const urlId = douyinVideoIdFromUrl(tab.url);

  for (;;) {
    let probe;
    try {
      const out = await withTimeout(
        chrome.scripting.executeScript({ target: { tabId: tab.id }, func: probeDouyinFreshness }),
        900,
        null
      );
      probe = out?.[0]?.result;
    } catch {
      return; // 注入失败（受保护页面等）就直接放弃，交给后面的兜底逻辑。
    }
    // 面板没有 id 属性（或页面上根本没有面板）→ 无法校验，不浪费时间。
    if (!probe || !probe.panelId) return;

    // 网址里的 id 最权威；首页推荐流没有 id 时用 lark 元数据里的 id 兜底。
    const expected = urlId || probe.larkId;
    if (!expected || probe.panelId === expected) return; // 已对齐 → DOM 是新鲜的
    if (Date.now() >= deadline) return; // 等不到就尽力而为
    await new Promise((resolve) => setTimeout(resolve, DOUYIN_POLL_MS));
  }
}

// 一眼就能看出是「站点图标」而不是内容封面的图片地址。
// 用于两处：① 触发服务端兜底（见 refetchMetaFromServer）；② 允许重复收藏时
// 用真正的封面把存成图标的旧封面替换掉。
function isIconLikeImage(url) {
  if (!url) return false;
  try {
    const file = new URL(url).pathname.split("/").pop().toLowerCase();
    return /^(favicon|apple-touch-icon|icon|logo)[.\-_@]/.test(file) || /^(favicon|icon|logo)\./.test(file);
  } catch {
    return false;
  }
}

// ── 服务端 meta 兜底 ──────────────────────────────────────────────
// 场景（topbook.cc 实测）：这类站点点开文章是「弹窗」，网址靠 pushState 变化，
// head 里的 og 标签根本不会更新——页面里能看到的还是列表页那一套
// （og:image 是站点 icon、og:title 是首页标题）。但直接向服务器请求「当前网址」，
// 返回的 HTML 里却带着这篇内容正确的 og 标签（SSR 渲染）。
// 所以当「页面里抓到的明显是站点通用值」时，由 background 重新请求一次网址补救。
const SERVER_META_TIMEOUT_MS = 8000;

async function refetchMetaFromServer(url) {
  if (!/^https?:\/\//i.test(url || "")) return null;
  try {
    const response = await withTimeout(fetch(url, { credentials: "omit" }), SERVER_META_TIMEOUT_MS, null);
    if (!response || !response.ok) return null;
    if (!/text\/html/i.test(response.headers.get("content-type") || "")) return null;
    // og 标签都在文档头部，前 200KB 足够。
    const html = (await withTimeout(response.text(), SERVER_META_TIMEOUT_MS, "")) || "";
    const head = html.slice(0, 200000);

    const decode = (text) =>
      (text || "")
        .replace(/&amp;/g, "&")
        .replace(/&lt;/g, "<")
        .replace(/&gt;/g, ">")
        .replace(/&quot;/g, '"')
        .replace(/&#0?39;|&apos;/g, "'")
        .replace(/&nbsp;/g, " ")
        .trim();

    // og 标签的属性顺序不固定（content 可能写在 property 前面），两种写法都试。
    const metaTag = (name) => {
      const forward = new RegExp(
        `<meta[^>]+(?:property|name)=["']${name}["'][^>]*?content=["']([^"']*)["']`,
        "i"
      ).exec(head);
      const reversed = new RegExp(
        `<meta[^>]+content=["']([^"']*)["'][^>]*?(?:property|name)=["']${name}["']`,
        "i"
      ).exec(head);
      return decode(forward?.[1] || reversed?.[1]);
    };
    const pageTitle = decode(/<title[^>]*>([\s\S]*?)<\/title>/i.exec(head)?.[1]);

    // 相对地址（/img/cover.jpg）补全成绝对地址。
    const absolute = (value) => {
      if (!value) return "";
      try {
        return new URL(value, url).href;
      } catch {
        return value;
      }
    };

    return {
      title: metaTag("og:title") || metaTag("twitter:title") || pageTitle,
      description: metaTag("og:description") || metaTag("twitter:description") || metaTag("description"),
      image: absolute(
        metaTag("og:image") || metaTag("og:image:url") || metaTag("og:image:secure_url") || metaTag("twitter:image")
      )
    };
  } catch {
    return null;
  }
}

// 给「明显是站点通用值」的抓取结果做服务端兜底（说明见 refetchMetaFromServer）：
// 标题是标签页/文档标题兜底、或标题里混着站点名（首页 og:title 停在列表页的痕迹）、
// 或封面缺失/是站点图标时，重新请求一次网址，用服务器 HTML 里的 og 标签补齐。
// 原地修改并返回 result。
async function applyServerMetaRescue(result) {
  const titleIsWeak =
    ["tab", "page-title", "none", "page", "meta-title"].includes(result.titleFrom) ||
    (result.titleFrom !== "dom-headline" && titleHasSiteNoise(result.title, result.source));
  const imageIsWeak = !result.image || isIconLikeImage(result.image);
  if (!titleIsWeak && !imageIsWeak) return result;

  const server = await refetchMetaFromServer(result.url);
  if (server) {
    const serverTitleUsable =
      server.title &&
      server.title !== result.title &&
      server.title.toLowerCase() !== String(result.source || "").toLowerCase();
    if (titleIsWeak && serverTitleUsable) {
      result.title = server.title;
      result.titleFrom = "server";
    }
    if (imageIsWeak && server.image && !isIconLikeImage(server.image)) {
      result.image = server.image;
      result.imageFrom = "server";
    }
    if (result.description === "暂无摘要" && server.description) {
      result.description = server.description;
    }
  }
  return result;
}

async function extractTabMetadata(tab) {
  const fallback = {
    title: tab.title || tab.url,
    titleFrom: "tab",
    description: "暂无摘要",
    image: "",
    imageFrom: "none",
    favicon: tab.favIconUrl || "",
    source: safeHostname(tab.url),
    url: tab.url
  };

  // 休眠（内存被回收）或从未加载过的标签，注入脚本注定要等到超时，
  // 这种情况直接用浏览器已有的标题和图标，省下几秒白等。
  // 就算注入失败，服务端兜底也还能补救（弹窗类站点的标签页标题同样是错的）。
  if (tab.discarded || tab.status === "unloaded") return applyServerMetaRescue(fallback);

  // 抖音滑动切换视频后，标题面板与封面会滞后于网址；先等它对齐，否则会抓到上一条视频。
  // 等待 + 事后复核共用同一个截止时间，所以最多只耽搁 DOUYIN_SETTLE_MS。
  const expectedId = isDouyinUrl(tab.url) ? douyinVideoIdFromUrl(tab.url) : "";
  const deadline = Date.now() + DOUYIN_SETTLE_MS;
  if (isDouyinUrl(tab.url)) await settleDouyinDom(tab, deadline);

  for (;;) {
    const data = await readTabMetadata(tab);
    if (!data) return applyServerMetaRescue(fallback);

    // 复核：提取脚本会回报它实际读到的视频 id（面板上的那个）。
    // 跟网址一对，就知道读到的标题/封面是不是这条视频的。对不上就趁剩下的时间再读一次。
    if (expectedId && data.videoId && data.videoId !== expectedId && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, DOUYIN_POLL_MS));
      continue;
    }

    const result = {
      title: data.title || fallback.title,
      titleFrom: data.title ? data.titleFrom || "page" : "tab",
      description: data.description || fallback.description,
      image: data.image || "",
      imageFrom: data.imageFrom || "none",
      favicon: data.favicon || fallback.favicon,
      source: data.source || fallback.source,
      url: tab.url
    };
    return applyServerMetaRescue(result);
  }
}

// 往页面注入一次提取脚本，拿回原始结果（注入失败或超时都返回 null）。
async function readTabMetadata(tab) {
  try {
    const injection = await withTimeout(
      chrome.scripting.executeScript({
        target: { tabId: tab.id },
        files: ["content-metadata.js"]
      }),
      EXTRACT_TIMEOUT_MS,
      null
    );
    return injection?.[0]?.result || null;
  } catch {
    return null;
  }
}

async function ensureLegacyCleanup() {
  const flagKey = "laterOnCleanupV165";
  const stored = await chrome.storage.local.get(flagKey);
  if (stored[flagKey]) return;
  await cleanupLegacyContent();
  // “最近在看”已撤下；升级时顺手删除曾经保存的 id 列表，不留下无用数据。
  await chrome.storage.local.remove("laterOnRecentItems");
  await chrome.storage.local.set({ [flagKey]: true });
}

// 一次性迁移清理：1.14.0 起不再保存网页正文，把旧版本可能残留的
// contentHtml / wordCount / byline 字段从已有收藏上移除，释放本地空间。
async function cleanupLegacyContent() {
  return queueItemWrite(async () => {
    const result = await chrome.storage.local.get(STORAGE_KEY);
    const items = result[STORAGE_KEY] || [];
    let changed = false;
    const cleaned = items.map((item) => {
      if (!("contentHtml" in item) && !("wordCount" in item) && !("byline" in item)) return item;
      const { contentHtml: _contentHtml, wordCount: _wordCount, byline: _byline, ...rest } = item;
      changed = true;
      return rest;
    });
    if (changed) await chrome.storage.local.set({ [STORAGE_KEY]: cleaned });
  });
}

function safeHostname(url) {
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return "网页";
  }
}

function isWebUrl(url) {
  return /^https?:\/\//i.test(url || "");
}

async function openLibrary(context = null) {
  const baseUrl = chrome.runtime.getURL("library.html");
  const target = new URL(baseUrl);
  // 只有从侧栏明确点「展开全屏」时才携带现场；工具栏、快捷键等普通入口
  // 继续打开没有参数的首页，因此仍以「全部项目」作为默认落点。
  if (context?.source === "sidepanel") {
    target.searchParams.set("from", "sidepanel");
    if (context.projectId) target.searchParams.set("project", String(context.projectId));
    if (context.filter) target.searchParams.set("filter", String(context.filter));
    if (context.focusItemId) target.searchParams.set("focus", String(context.focusItemId));
  }
  const url = target.href;
  const tabs = await chrome.tabs.query({});
  const existing = tabs.find((tab) => {
    const candidate = tab.url || tab.pendingUrl || "";
    return candidate === baseUrl || candidate.startsWith(`${baseUrl}?`) || candidate.startsWith(`${baseUrl}#`);
  });
  if (existing?.id) {
    const patch = { active: true };
    // 已经打开的收藏库也要接住侧栏当前现场；更新 URL 会让它重新初始化，
    // 比在两个页面之间额外维护一条临时消息链更可靠。
    if ((existing.url || existing.pendingUrl) !== url) patch.url = url;
    await chrome.tabs.update(existing.id, patch);
    if (existing.windowId) await chrome.windows.update(existing.windowId, { focused: true });
  } else {
    await chrome.tabs.create({ url });
  }
}

// 在网页里提取标题 / 摘要 / 封面 / 图标（会被注入到页面执行，必须自包含）。
// ⚠️ 性能红线：读 naturalWidth/Height 会触发布局重排，图片多的页面（信息流、图库）
// 若遍历全部图片会把主线程卡到几十秒，进而把整个批量收藏拖死。
// 所以这里一律「限量扫描」：图片最多看前 80 张，段落最多看前 200 个，够用就停。
//
// ⚠️ 单页应用（SPA）陷阱 —— 以 YouTube 为例（已实测确认）：
// 体积较大的网页执行代码已移到 content-metadata.js，仅在实际使用时注入目标网页。

// 体积较大的网页执行代码已移到 content-translation.js，仅在实际使用时注入目标网页。
