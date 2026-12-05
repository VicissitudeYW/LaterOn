# Active Tasks

- （无未完成切片）

# 历史决策与踩坑索引（L1 指针，格式：`[日期] 主题 -> commit <短哈希> | 文件:行`）

> 本仓库主线（`main`）与隔离工作区 `codex/single-save-project-picker` 各自有提交；下面注明来源，行号仅作提示。

- [2026-11-25] 接入 agent-coding：项目规则 + 任务记忆 -> commit 285c362 | AGENTS.md
- [2026-11-25] Bug：分组视图卡片显示所属分组（不再恒显"等待整理"）-> commit 87fb393（隔离分支）／主干 f00e375 | library.js
- [2026-11-25] 功能：添加网页时可选目标分组，默认「等待整理」，沿用现有浮层风格 -> commit 5688ef3（隔离分支）| sidepanel
- [2026-11-25] 样式：扩展字体统一 PingFang SC Medium（正文 500）-> commit 62dcf27（隔离分支）| *.css
- [2026-11-25] Bug：收藏库页面字体未继承（`extension_fonts.css` 直接设 body）-> commit 69dc394（隔离分支）| library.css

# 经验与交接（Agent 自主维护）

- **MV3 结构**：`manifest.json` 用 Manifest V3；`background.js` = service worker、`sidepanel.html` = side panel、`settings.html` = options。
- **语言**：默认 `zh_CN`，含 `_locales/zh_CN` 与 `_locales/en`。
- **分组选择**：`library.js` 的 `createCard` 填完选项后必须显式选 `item.projectId || ""`，否则 select 停在首项「等待整理」；未分组网页以空值继续显示「等待整理」。
- **单页添加语义**：默认复用现有浮层并传空项目；只有 `askFolderOnSingle === false && askFolderOnSingleOptIn === true` 才算明确关闭；设置读取、监听与后台必须一致；整窗入口仍用上次项目。
- **字体**：首选 PingFang SC、正文 500；网页内提示字体要声明在 Shadow 内部 `.box`，放 `:host` 会被宿主 div 覆盖；`resume` 的 font 简写不能把 `inherit` 混进具体值；library 页需显式 `font-family: inherit` 绕过 Chromium `extension_fonts.css`。
- **测试**：原始本地副本没有测试目录；fork 有 `tests/*.test.js`（DOM 依赖 jsdom），用仓库外临时依赖；模拟 Chrome API 的 Node 检查 ≠ 真实浏览器验收。`panel-fast-open` 用例须有上限等待实际写入，避免固定 40ms 读记录误报。
- **工作区**：origin = `https://github.com/VicissitudeYW/LaterOn.git`；继续开发用隔离工作区 `C:\Users\ADMIN\.codex\worktrees\lateron-save-project-picker\LaterOn`（分支 `codex/single-save-project-picker`）。用户要求直接更新 `main`，不建 PR。