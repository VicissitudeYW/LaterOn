(() => {
  "use strict";

  const status = document.querySelector("#pickerStatus");
  const batchId = new URL(location.href).searchParams.get("batchId") || "";

  async function send(message) {
    try { return await chrome.runtime.sendMessage(message); }
    catch { return null; }
  }

  function showError(message) {
    status.textContent = message || "项目选择器无法打开，请关闭此标签页后重试。";
  }

  async function start() {
    if (!batchId) {
      showError("项目选择请求无效，请关闭此标签页后重试。");
      return;
    }
    if (typeof window.openFolderPicker !== "function") {
      showError("项目选择器资源未能加载，请刷新或关闭此标签页后重试。");
      return;
    }
    const response = await send({ type: "GET_BATCH_PICKER", batchId });
    if (!response?.ok || !response.payload) {
      showError(response?.error || "项目选择请求已过期，请关闭此标签页后重试。");
      return;
    }
    const data = response.payload;
    document.documentElement.lang = data.language === "en" ? "en" : "zh-CN";
    window.openFolderPicker({
      ...data,
      onCreateProject: async (name) => (await send({ type: "CREATE_PROJECT", name }))?.project || null,
      onPick: (projectId) => send({ type: "CONFIRM_BATCH_SAVE", batchId, projectId }),
      onCancel: () => send({ type: "CANCEL_BATCH_SAVE", batchId })
    });
    status.hidden = true;
  }

  start().catch((error) => showError(String(error?.message || error)));
})();
