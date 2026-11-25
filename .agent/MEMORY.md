# Active Tasks
- [x] 完成 Agent-coding 规范接入：新增项目规则与任务记忆、验证并提交。

---

# 经验与交接（Agent 自主维护）
- `manifest.json` 使用 Manifest V3，配置 `background.js` 为 service worker、`sidepanel.html` 为 side panel、`settings.html` 为 options 页面。
- 默认语言为 `zh_CN`；仓库当前含 `_locales/zh_CN` 与 `_locales/en`。
- 根目录目前是原生 JS/CSS/HTML 扩展文件与静态图片；未发现 `package.json`、自动化测试配置或构建脚本。
- 本次只提交 Agent-coding 规则与流程文档；`git init` 前已有的扩展源文件保持未跟踪，后续如需纳入版本管理再单独提交。
