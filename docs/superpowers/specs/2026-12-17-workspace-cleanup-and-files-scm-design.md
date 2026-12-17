# Herdr 工作台整理与「文件 + 更改」一体化重构设计

日期：2026-12-17

## 1. 背景与意图

当前 `scm` 布局下存在四个体验痛点：
1. **顶栏右侧入口严重拥挤**：并排摆放 10 个按钮（快捷动作 + 编辑器 + 文件 + 更改 + Routing + 历史 + 网页 + 动作 + 图片 + 技能），挤压了左侧标签页空间。
2. **「文件」与「更改」割裂**：在文件树中看不到 Git 变更状态，审改动和看完整文件需要在顶栏来回切换两个面板。
3. **冗余与废弃模块堆积**：`skills` 已不再需要；`image-annotate` / `actions` / `web` 几乎不常驻右侧面板；仓库与本机 `~/.config/herdr-app/mods/` 中残留大量 `*-edited` 目录、与官方冲突的 `mods/spaces` 以及已淘汰的 `status-usage` / `main-usage.json`。
4. **左侧栏底部偏高**：`Settings`、`+ Add machine`、`Scheduler`、`Mobile Relay` 竖排 4 行，压缩了 Spaces 和 Agents 列表的可用高度。

本次改造的目标是：**把「文件 + 更改」合二为一、把顶栏瘦身到高频核心入口、清掉不需要的插件与历史残骸、收紧左侧栏底部，并让仓库与本机配置保持单一事实源。**

## 2. 目标、非目标与反目标

### 目标（Goals）
- **合并文件与更改面板**：在 `mods/files-md/` 内拆分模块化代码，提供一个统一的「文件 / 更改」工作区。
- **顶栏瘦身**：顶栏右侧常驻精简为 `编辑器`、`文件 (N)`、`历史`、`Routing` 和一个 `⋯` 更多面板下拉菜单（收起 `网页`、`动作`、`图片批注`）。
- **彻底移除 `skills` UI 插件**：清理 `scm.json`、`tabs-history`、`status-pro`、`keybinds`、`keys.json` 及仓库/本机 `mods/skills/`。
- **收紧左侧栏底部**：将 `sched-entry` 和 `mobile-relay-entry` 并排放在一行（`34px`），不修改官方 `workspace-chrome`。
- **清理残骸并双向对齐**：删除仓库和本机所有 `*-edited*`、冲突的 `mods/spaces`、已淘汰的 `status-usage` / `main-usage.json` / `changes-scm`；把本机在用的 `routing`、`menu-actions`、最新版 `tabs-history` 和 `scm.json` 同步回仓库并修正 `install.sh`。

### 非目标（Non-goals）
- 不改造 `board`、`sched`、`history`、`routing`、`mobile-relay`、`web`、`actions`、`image-annotate` 的内部业务功能。
- 不删除 `web` 与 `herdr-web-browser*`，保留在 `⋯` 菜单按需打开。
- 不删除仓库根目录下的 `skills/herdr-sched` 与 `skills/herdr-board`（供 AI Agent 使用的 skill 定义，非 UI 面板）。

### 反目标（Anti-goals）
- 不把近 2000 行代码塞进单个 `main.js`。
- 不修改官方 shipped mods（`installed.json` 中的 24 个 mod）。
- 不覆盖丢本机现有的置顶快捷动作、`routing`、`menu-actions` 与 `link_handlers`。
- 不在未经用户明确要求的情况下执行 `git commit`。

## 3. 备选方案对比

| 方案 | 概要 | 权衡 | 结论 |
|---|---|---|---|
| **方案 A（采用）**：合入口 + 内部分段 + 树上标态 | 在 `mods/files-md/` 内重构为 `main.js` + `files.js` + `scm.js`；顶部 `文件 \| 更改 (N)` 分段；树上标 Git 状态与拖拽路径；更改页保留完整暂存/提交/子模块/浮动 Diff | 顶栏立刻瘦身、保留完整 Git review 体验、文件与 Diff 双向打通、不留重复 mod 目录 | **采用** |
| **方案 B**：保持拆开，只给文件树加 Git 标态 | 顶栏继续同时放「文件」和「更改」 | 改动最小，但不解决顶栏拥挤和双面板割裂 | 放弃 |
| **方案 C**：纯文件树内嵌 Git（取消独立更改列表） | 仅保留文件树 + “仅看更改”过滤 | 无法清晰表达同文件同时存在 staged/unstaged，跨深层目录 review 体验差 | 放弃 |

## 4. 核心设计

### 4.1 `mods/files-md/` 模块化合并架构

目录结构：
- `mods/files-md/main.js`：主 `View` 外壳，负责模式分流（主面板 / `props().diff` 浮动 Diff 窗 / `props().confirm` 丢弃确认框）、上下文同步、`watchFolder` 共享监听、顶部分段栏与仓库头部操作栏、跨子页跳转、子页记忆与 `shared("files-scm.summary")` 同步。
- `mods/files-md/files.js`：文件树懒加载、跨项目内容/文件名搜索（`rg` 优先，`grep` 降级）、代码/Markdown 预览、文件内 `⌘F` 查找与独立 Markdown 窗格。
- `mods/files-md/scm.js`：Git 状态采集（含 `READ` 只读防锁参数、子模块递归 `gitlinks`/`submoduleFlags`/`insideSubmodule`）、`statusMap` / `dirtyDirs` 索引构建、`stage`/`unstage`/`discard`/`commit`（含 push/sync 与子模块先提交）/`gitOp`、Diff 解析与虚拟列表渲染。
- 图标：将原 `changes-scm` 使用的 `braces.svg`、`code.svg`、`ellipsis.svg`、`hash.svg`、`image.svg`、`sync.svg` 合并到 `mods/files-md/` 目录，消除跨 mod 资产引用。

关键交互：
1. **顶部栏（单行紧凑 `40px`）**：
   - 左侧分段开关：`文件` | `更改`（有未提交变更时显示计数徽章，如 `更改 5`）。
   - 右侧仓库区（当前目录在 Git 仓库内时显示）：分支徽章（`branch ↑a↓b`）、获取按钮（`↻`）、更多菜单按钮（`⋯`，展开 Fetch / Pull / Push / 全部暂存 / 丢弃全部更改 / 刷新）。
2. **文件子页增强**：
   - 接入 `scm.statusMap` 与 `scm.dirtyDirs`：改动文件右侧显示彩色状态字母（`M`/`A`/`?`/`D`/`U`/`R`）；含改动的父目录右侧显示状态圆点。
   - **点文件行**：打开全文预览（源码 Editor 或 Markdown 预览）；若该文件有 Git 变更，预览顶栏显示 `Diff` 按钮，一键弹出浮动 Diff 窗。
   - **点状态字母**：不离开文件树，直接弹出该文件的浮动 Diff 窗（同时存在 staged/unstaged 时优先展示 unstaged）。
   - **拖拽路径**：文件行和目录行绑定 `.drag_paths([absPath], { on: this.on })`，可直接拖入终端插入路径。
3. **更改子页增强**：
   - 完整保留 `changes-scm` 全部能力：多行 Commit 输入框（`⌘Enter` 提交）、提交拆分按钮（提交 / 提交并推送 / 提交并同步）、`暂存的更改` / `更改` 双分组、子模块递归显示与操作、点击行弹出复用型浮动 Diff 窗（`mod: "files-md", key: "changes-diff"`）、危险操作确认弹窗。
   - 每行新增「查看文件」小按钮（非已删除文件且非 gitlink 指针时显示），一键切到「文件」子页并打开该文件全文。
4. **状态记忆与顶栏角标**：
   - 按 `space.id` 在 `localStorage` 记住上次停在 `"files"` 还是 `"changes"`。
   - 刷新完 Git 状态后写入 `setShared("files-scm.summary", { key, count })`；`tabs-history` 仅在 `key` 匹配当前上下文且 `count > 0` 时在「文件」按钮旁展示数字角标。
   - 兼容历史记忆：若 `tabs-history` 读到旧记忆 `panels[spaceId] === "changes"`，自动迁移为打开 `"files"` 面板，并通过 `setShared("files-scm.targetSubtab", { spaceId, tab: "changes", seq })` 让面板自动切到「更改」子页。

### 4.2 顶栏瘦身（`mods/tabs-history/`）

- 保留本机现有的 **顶栏置顶快捷动作**（`actions.items` + 响应式 `barWidth` 折算）。
- 右侧面板区精简为 5 个入口：
  - `编辑器`（保持打开 `open-in-editor` popup）
  - `文件`（含变更角标，切 `panel-body -> files`）
  - `历史`（切 `panel-body -> history`）
  - `Routing`（切 `panel-body -> routing`）
  - `⋯`（更多工具按钮）：
    - 点击弹出紧凑菜单（`openOverlay({ mod: "tabs-history", kind: "popup", props: { moreMenu: true, activePanel } })`），列出：`网页`、`动作`、`图片批注`。
    - 当右侧面板正打开上述低频工具之一时，该按钮高亮并直接显示当前面板名（如 `网页 ▾`），提示当前状态；点击菜单内已激活项会关闭右侧面板，点击其他项会切换。
- 移除顶栏的独立 `更改`、`网页`、`动作`、`图片`、`技能` 按钮。

### 4.3 左侧栏底部收紧

- 在 `layouts/scm.json` 中将 `sched-entry` 和 `mobile-relay-entry` 放入同一个 `type: "row"`, `size: { px: 34 }` 容器，各自 `size: { weight: 1 }`，立省 34px 高度。
- 微调 `mods/sched-entry/main.js` 与 `mods/mobile-relay-entry/main.js`：
  - 宽栏（`>= 160px`）：单行紧凑按钮（`[时钟] 定时 [计数] •` | `• Relay`），悬停 tooltip 显示完整中英文状态。
  - 窄栏（`< 160px`）：各占一半宽度居中展示图标与状态点，保留 tooltip。

### 4.4 彻底移除 `skills` 与仓库/本机清理

- 移除 `skills` 引用：
  - `layouts/scm.json`：移除 `panel-body` 中的 `skills` block。
  - `mods/tabs-history/main.js`：从 `enabled` 中移除 `"skills"`。
  - `mods/status-pro/main.js` & `mod.json`：移除 `skills` 命令、底栏「技能」按钮与 `openSkills()`。
  - `mods/keybinds/main.js`：移除 `status-pro.skills` 说明。
  - `keys.json`（仓库及本机）：移除 `"cmd-shift-s": "status-pro.skills"`。
- 清理冗余目录：
  - 仓库删除：`mods/agents-edited`、`mods/pane-edited`、`mods/spaces-edited`、`mods/spaces`、`mods/status-usage`、`mods/skills`、`mods/changes-scm`、`layouts/main-usage.json`。
  - 本机 `~/.config/herdr-app/` 删除：所有 `mods/*-edited*`、`mods/skills`、`mods/changes-scm`、`mods/status-usage`、`layouts/main-usage.json`。
- 同步对齐：
  - 将本机活跃的 `mods/routing/`、`mods/menu-actions/` 同步入仓库。
  - 更新仓库 `layouts/scm.json`、`install.sh`（过滤安全检查、更新提示文案）与 `README.md`。

## 5. 技术约束与验证标准

- **GPUI 渲染避坑**：多子元素严禁 `.child(a, b)`（静默丢第二个参数），一律链式 `.child()` 或 `.children([...])`；条件元素过滤 `null/undefined`；`t.surface` 卡片必须加 `.border_1().border_color(t.border)`；`init()` 中用 `if (checking()) return;` 挡住副作用。
- **验证闭环（全部必过）**：
  1. 对所有改动过的 mod（`files-md`、`tabs-history`、`status-pro`、`sched-entry`、`mobile-relay-entry`、`keybinds`）逐一执行 `herdr-app check ~/.config/herdr-app/mods/<name>`，确保退出码 0 且无渲染错误。
  2. `herdr-app status` 检查当前布局为 `scm` 且 `errors` 为空。
  3. 使用 `herdr-app shot` 对主窗口、文件树（带 Git 标态）、更改子页（带 Commit/分组）、`⋯` 更多菜单以及收紧后的左侧栏底部进行真机截图，并逐张读图核验排版、对比度、截断与交互状态。
