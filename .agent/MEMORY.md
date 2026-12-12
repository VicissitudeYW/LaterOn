# Active Tasks

- [x] 1. 修正网址去重：保留 hash 路由和业务参数，统一导入判重。
- [x] 2. 隔离保存批次：跨标签页确认与取消校验独立批次及来源。
- [x] 3. 完善数据保护：可关闭自动清理、短期回收站、串行导入和阅读位置备份。
- [x] 4. 统一侧栏与收藏库的搜索、排序和无结果提示。
- [x] 5. 按完整筛选结果全选，避免异步渲染漏选。
- [x] 6. 补齐项目图板和菜单的键盘导航、焦点恢复及筛选状态。
- [x] 7. 优化闲置开销：按需注入与事件处理，移除无关唤醒和扫描，验证千条规模。

# 历史决策与踩坑索引（L1 指针，格式：`[日期] 主题 -> commit <短哈希> | 文件:行`）

> 本仓库主线（`main`）与隔离工作区 `codex/single-save-project-picker` 各自有提交；下面注明来源，行号仅作提示。

- [2026-12-11] 去重保留文章身份并统一导入 -> commit c84539d | url-utils.js:26
- [2026-12-11] 来源标签及批次隔离 -> commit beaa54e | background.js
- [2026-12-11] 回收站、串行导入备份及设置补丁队列 -> commit ca0b52d | background.js
- [2026-12-11] 共享搜索排序及空态 -> commit 33a22ea | collection-view.js
- [2026-12-11] 完整结果全选及批量目标快照 -> commit edeff2c | library.js
- [2026-12-11] 图板、菜单键盘导航及焦点恢复 -> commit 3eb9eea | menu-ui.js
- [2026-12-12] 闲置与规模性能按需化 -> commit c6ca59c | reading-position-background.js
- [2026-12-12] 保存选择器隐私与性能 -> commit f90165b | background.js

- [2026-11-25] 接入 agent-coding：项目规则 + 任务记忆 -> commit 285c362 | AGENTS.md
- [2026-11-25] Bug：分组视图卡片显示所属分组（不再恒显"等待整理"）-> commit 87fb393（隔离分支）／主干 f00e375 | library.js
- [2026-11-25] 功能：添加网页时可选目标分组，默认「等待整理」，沿用现有浮层风格 -> commit 5688ef3（隔离分支）| sidepanel
- [2026-11-25] 样式：扩展字体统一 PingFang SC Medium（正文 500）-> commit 62dcf27（隔离分支）| *.css
- [2026-11-25] Bug：收藏库页面字体未继承（`extension_fonts.css` 直接设 body）-> commit 69dc394（隔离分支）| library.css

# 经验与交接（Agent 自主维护）

- **2026-12-11 去重切片**：保留 `#/`、`#!` 路由及 referenceId/ref 等参数，导入统一用 LaterOnUrl；既有用例及新增身份检查、语法/manifest 检查和独立审查通过。普通段落锚点仍忽略，未宣称浏览器验收。
- **2026-12-11 批次隔离切片**：按来源标签存储并串行消费批次，确认/取消校验 token 和 sender，旧注入不覆盖新浮层；标签关闭清理临时记录。9 组并发/来源/迟到注入模拟、单篇保存及并发保存回归通过；内部页注入失败清除 pending 是新预期，未做真实 Chrome 验收。
- **2026-12-11 数据保护切片**：删除先入 30 天回收站，可关闭自动清理，导入/恢复/备份与阅读位置走串行队列；设置统一按 patch 合并，避免并发覆盖开关。27 组数据模拟、设置页成功/失败 DOM 检查、既有回归与独立复核通过；导入拒绝系统项目 ID 和保留期回收站 ID 冲突，未做真实 Chrome 验收。
- **2026-12-11 列表体验切片**：收藏库与侧栏共用四字段搜索、四种排序和空态分类，支持清除筛选并回焦搜索。20 组规则（含 144 组合）、91 项双页面 DOM 模拟、5 个既有脚本及干净上下文复核通过；项目和归档搜索旧边界保留，未做真实 Chrome 验收。
- **2026-12-11 全选切片**：选择与批量操作使用完整筛选结果，切换条件取交集，图板过渡作废迟到补画；移动选择器也固定打开时的目标。15 组 VM 与 61 项 held-idle DOM 模拟通过（含 100/1000 条首批 48 张即全选）；既有 select-mode 仅回收站新文案断言不同，其余及 card-order 通过，未做真实 Chrome 验收。
- **2026-12-11 键盘可达性切片**：图板改原生按钮，项目/条目菜单支持 ContextMenu/Shift+F10、方向键环绕、Home/End 与 Escape/Tab 回焦；修正图板重绘、创建项目和弹窗关闭后的焦点丢失。62 项 a11y jsdom、菜单 9 规则、board-view/card-menu/filter-sync/sidepanel-link-actions/dialog 回归以及 manifest/脚本/语法/diff 检查通过；原生 Tab/屏幕阅读器/拖拽真实 Chrome 验收未做。
- **2026-12-12 闲置与规模性能切片**：阅读跟踪改为显式入口按需启动，后台不再常驻监听页面或轮询/扫描；维护使用单次 alarm，设置诊断按需刷新，图板分组与批量 CSS 缓存复用结果。1.65 秒 loading 注入仍能单次注入并确认 INIT；百标签公平性、闲置恢复和 1000/5000 条合成样本检查通过，manifest、19 个根 JS 语法及 diff 检查通过。普通浏览器地址栏、历史、书签和原生修饰键打开不启动跟踪；移除标签关闭监听后，未处理的保存批次 10 分钟后失效但不会立即物理清除，下次打开浮层时清除过期记录。四个调度 worker 不代表 Chrome API 在途并发最多四个。
- **2026-12-12 闲置复核**：空白隔离 Chromium 156 中，后台约 30 秒休眠、开关 3 个无关 HTTP 标签未唤醒。25 秒浏览器进程 CPU 时间有／无扩展分别约 59／54 毫秒；单轮对照不等于零开销，也不代替日用浏览器验收。
- **2026-12-12 保存选择器隐私与性能切片**：选择器迁移到扩展来源 `picker.html`，批次详情只由扩展页按 `batchId` 读取；确认/取消继续校验扩展来源、选择器标签和串行批次核销。项目计数与首张封面改为单遍索引，兼容自定义封面、`local://` 和旧图像格式；选择器标签关闭时按 session 索引即时清理批次。Manifest、19 个根 JS 语法、HTML 路径、diff 检查及隔离 Node 批次/重启/关闭模拟通过；独立审查通过，未做真实 Chrome 验收。

- **MV3 结构**：`manifest.json` 用 Manifest V3；`background.js` = service worker、`sidepanel.html` = side panel、`settings.html` = options。
- **语言**：默认 `zh_CN`，含 `_locales/zh_CN` 与 `_locales/en`。
- **分组选择**：`library.js` 的 `createCard` 填完选项后必须显式选 `item.projectId || ""`，否则 select 停在首项「等待整理」；未分组网页以空值继续显示「等待整理」。
- **单页添加语义**：默认复用现有浮层并传空项目；只有 `askFolderOnSingle === false && askFolderOnSingleOptIn === true` 才算明确关闭；设置读取、监听与后台必须一致；整窗入口仍用上次项目。
- **字体**：首选 PingFang SC、正文 500；网页内提示字体要声明在 Shadow 内部 `.box`，放 `:host` 会被宿主 div 覆盖；`resume` 的 font 简写不能把 `inherit` 混进具体值；library 页需显式 `font-family: inherit` 绕过 Chromium `extension_fonts.css`。
- **测试**：原始本地副本没有测试目录；fork 有 `tests/*.test.js`（DOM 依赖 jsdom），用仓库外临时依赖；模拟 Chrome API 的 Node 检查 ≠ 真实浏览器验收。`panel-fast-open` 用例须有上限等待实际写入，避免固定 40ms 读记录误报。
- **工作区**：origin = `https://github.com/VicissitudeYW/LaterOn.git`；继续开发用隔离工作区 `C:\Users\ADMIN\.codex\worktrees\lateron-save-project-picker\LaterOn`（分支 `codex/single-save-project-picker`）。用户要求直接更新 `main`，不建 PR。
