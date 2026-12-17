# Herdr 工作台整理与「文件 + 更改」一体化重构 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 将 Herdr 工作台中的「文件（`files-md`）」与「更改（`changes-scm`）」合二为一并模块化重构，同时完成顶栏瘦身（含 `⋯` 更多菜单与未提交数角标）、左侧栏底部收紧、彻底移除 `skills` UI 插件、以及仓库与本机残骸清理和视觉打磨。

**Architecture:** 在 `mods/files-md/` 内按职责拆分为 `main.js`（外壳、模式分流、顶部分段与仓库头、子页记忆、共享状态同步）、`files.js`（目录树 + Git 状态着色 + 拖拽路径 + 跨项目搜索 + 文件预览与 Diff 跳转）、`scm.js`（Git 采集、子模块递归、暂存/丢弃/提交/同步、浮动 Diff 与确认框）。`mods/tabs-history/` 保留本机快捷动作并精简右侧面板为 4 常驻 + 1 个 `⋯` 下拉菜单；`layouts/scm.json` 将 `sched-entry` 与 `mobile-relay-entry` 并排至单行 `34px` 并移除 `changes`/`skills`。

**Tech Stack:** Herdr Desktop Mod API (`gpui-kit`, `gpui-base`, `herdr`), ES Modules, `herdr-app` CLI (`check`, `shot`, `status`, `do`).

**Spec:** `docs/superpowers/specs/2026-12-17-workspace-cleanup-and-files-scm-design.md`

## Global Constraints

- 严禁修改 `installed.json` 中的 24 个官方 shipped mods。
- GPUI 渲染铁律：绝不使用 `.child(a, b)` 多参数调用（会静默丢弃第二个参数），一律链式 `.child()` 或 `.children([...])`；条件子元素过滤 `null/undefined`；`t.surface` 卡片必须配合 `.border_1().border_color(t.border)`；所有 `init()` 中用 `if (checking()) return;` 挡住异步/定时器/网络副作用。
- 永不跨异步回调持有 `cx`，只在 `cx.spawn(async (cx) => ...)` 或回调参数里使用。
- 保留仓库根目录 `skills/herdr-sched` 与 `skills/herdr-board`（AI Agent 技能定义），只移除 `mods/skills` UI 插件。
- 不自动执行 `git add` / `git commit`（遵守全局 CLAUDE.md 规定）。
- 每个改动的 mod 必须同步到 `~/.config/herdr-app/mods/` 并通过 `herdr-app check`；最终必须用 `herdr-app shot` 真机截图逐张目视核验。

## Review Focus

- **非 Git 目录（或空文件夹 / 远程机器）**：在非 Git 目录下打开合并面板时，文件子页应正常浏览与搜索，顶部隐藏分支/同步按钮，更改子页展示居中友好的「不是 Git 仓库」空态，不抛错且不向顶栏写入残留角标。
- **同一文件同时存在暂存与未暂存修改**：文件树中应去重显示单行状态标记，点击状态标默认打开未暂存 Diff，更改子页中「暂存的更改」与「更改」双分组仍独立可操作且顶栏角标按去重文件数准确计数。
- **Space 切换与历史记忆迁移**：从旧版记忆过 `panels[spaceId] === "changes"` 的 Space 切换进入时，顶栏应自动打开 `files` 面板并切到「更改」子页；切换 Space 后不串仓库显示上一个仓库的角标数字。
- **子模块（Gitlink + 子模块内部改动）**：合并进 `scm.js` 后仍正确递归列出子模块内文件、标出父目录脏圆点，且 Diff / 暂存 / 丢弃 / 提交都在正确的 `gitDir` 执行。
- **侧栏折叠窄态（`< 160px`）与极窄顶栏**：`sched-entry` + `mobile-relay-entry` 并排放在 `34px` 行内，在 `268px` 正常宽和 `44px` 折叠窄栏下均不截断重叠；顶栏缩窄时置顶快捷动作自动收折，`⋯` 菜单弹窗在各状态正常开关。

---

### Task 1: 合并资产与抽取 `mods/files-md/scm.js`（Git 引擎、状态索引与更改视图）

**Files:**
- Copy icons: `mods/changes-scm/{braces,code,ellipsis,hash,image,sync}.svg` → `mods/files-md/`
- Create: `mods/files-md/scm.js`

**Interfaces:**
- Produces (named exports from `mods/files-md/scm.js`):
  - `READ`: readonly git flags array (`["--no-optional-locks", "-c", "core.fsmonitor=false", "-c", "diff.autoRefreshIndex=false"]`)
  - `fileIcon(path) -> [iconPath, tintKey]`（指向 `mods/files-md/*.svg` / `mods/workspace-chrome/file-text.svg`）
  - `statusColor(status, t) -> color`（统一 `A/?` 绿、`D/U` 红、`R` 蓝、`M/m` 橙黄）
  - `diffRows(lines) -> Array<{ kind, number?, text }>`
  - `diffLines(d) -> Promise<string[]>`
  - `fetchScmState({ cwd, on }) -> Promise<ScmSnapshot>`（返回 `{ isRepo, root, repo, branch, ahead, behind, hasHead, staged, files, limited, statusMap, dirtyDirs, totalCount }`）
  - `buildStatusIndex(staged, files) -> { statusMap, dirtyDirs, totalCount }`
  - `renderChangesView(host, t) -> Element`（渲染仓库折叠菜单、Commit 卡片区、暂存/未暂存分组列表与「查看文件 / 暂存 / 丢弃」行操作）
  - `renderDiffView(host, t) -> Element`（浮动 Diff 窗视图，含语法着色背景、行号与顶部统计）
  - `renderConfirmView(host, t) -> Element`（丢弃确认弹窗）

- [ ] **Step 1: 拷贝 SVG 图标到 `mods/files-md/`**

将 `mods/changes-scm/{braces,code,ellipsis,hash,image,sync}.svg` 复制到 `mods/files-md/`，保证 `files-md` 资产完全自包含（删除 `changes-scm` 后无断链图标）。

- [ ] **Step 2: 编写 `mods/files-md/scm.js`**

从原 `mods/changes-scm/main.js` 完整迁移并增强：
- 完整保留 `numstats`、`gitlinks`、`submoduleFlags`、`insideSubmodule`、`diffRows`、`diffLines`、`commit`（含子模块先提交与 push/sync）、`gitOp`、`stage`/`unstage`/`stageAll`/`unstageAll`、`discard`。
- 实现 `buildStatusIndex(staged, files)`：
  - `statusMap`: `Map<relPath, { status, stagedRow, unstagedRow, preferredRow, preferredStaged }>`，同时存在 staged/unstaged 时优先用 unstaged 展示并支持一键弹 Diff。
  - `dirtyDirs`: `Set<dirRelPath>`，为每条变更路径逐级加入所有祖先目录，供文件树在折叠目录上显示柔和圆点。
  - `totalCount`: 去重后的变更文件数（`statusMap.size`）。
- UI 打磨：
  - Commit 框卡片化（圆角 `8px`、聚焦 `t.accent` 边框、清晰主提交按钮 + 下拉箭头）。
  - 更改列表每行补一个「打开文件」小按钮（`!f.gitlink && f.status !== "D"` 时显示，点击调用 `host.openFileFromScm(f.path, cx)`），与 `+/-`、`×` 按钮保持统一 `20px` 触控热区与悬停反馈。
  - 非 Git 仓库或无未提交更改时展示居中的精致空态卡片（图标 + 主文案 + 副提示），不再贴左上角干瘪显示。

- [ ] **Step 3: 静态语法自检**

Run: `node --check /Users/user/github/herdr-mods/mods/files-md/scm.js`
Expected: 退出码 0，无语法错误。

---

### Task 2: 抽取并增强 `mods/files-md/files.js`（带 Git 状态与拖拽路径的文件树 + 搜索 + 预览）

**Files:**
- Create: `mods/files-md/files.js`

**Interfaces:**
- Consumes: `fileIcon`, `statusColor` from `./scm.js`
- Produces (named exports from `mods/files-md/files.js`):
  - `isMarkdown(path) -> boolean`
  - `splitPath(rel) -> { name, dir }`
  - `lineOffset(text, lineNumber) -> number`
  - `findInText(text, query, opts) -> Array<Match>`
  - `directory(path, on) -> Promise<Array<{ name, dir }>>`
  - `searchProject(root, on, query, mode, opts) -> Promise<SearchResult>`
  - `renderFilesSubtab(host, t) -> Element`（目录视图：搜索条 + 搜索结果 / 带 Git 状态标态与拖拽路径的目录树；文件视图：面包屑返回 + `Diff` 快捷按钮 + `⌘F` 查找 + Markdown 预览/源码 + 独立窗格打开）

- [ ] **Step 1: 编写 `mods/files-md/files.js`**

将原 `mods/files-md/main.js` 中的文件浏览、跨项目搜索、文件预览、Markdown 链接跳转与文件内查找逻辑抽取至 `files.js`，并加入三项关键体验升级：
1. **文件类型彩色图标 + Git 状态标态**：
   - 文件行使用 `fileIcon(rel)` 替代统一灰色图标，层次感立刻提升。
   - 若 `host.scm.statusMap.get(rel)` 存在：文件行右侧展示紧凑可点击状态徽章（`M`/`A`/`?`/`D`/`U`/`R`，带 `tooltip("点击查看 Diff")`），点击阻止冒泡并调用 `host.openDiff(entry.preferredRow, entry.preferredStaged, cx)` 直接弹出浮动 Diff 窗；文件名本身按状态色轻度着色（或保留清晰对比度 + 右侧状态胶囊）。
   - 若目录行在 `host.scm.dirtyDirs` 中：目录行右侧展示 `6px` 语义色圆点提示。
2. **原生路径拖拽**：
   - 每个文件行与目录行挂载 `.drag_paths([`${host.root}/${rel}`], { on: host.on ?? undefined })`，支持直接把文件/目录拖进终端插入路径。
3. **预览顶栏 `Diff` 快捷按钮**：
   - 打开某个文件查看全文时，若该文件存在于 `host.scm.statusMap` 中，顶部工具栏显示一个 `Diff` 胶囊按钮（带状态色点），点击直接弹出浮动 Diff 窗，实现「看全文 ↔ 审 Diff」无缝互跳。

- [ ] **Step 2: 静态语法自检**

Run: `node --check /Users/user/github/herdr-mods/mods/files-md/files.js`
Expected: 退出码 0，无语法错误。

---

### Task 3: 重构 `mods/files-md/main.js`（一体化外壳、分段切换、共享监听与角标广播）

**Files:**
- Modify: `mods/files-md/main.js`
- Modify: `mods/files-md/mod.json`

**Interfaces:**
- Consumes: `./scm.js`, `./files.js`
- Produces:
  - `shared("files-scm.summary")`: `{ key: string, count: number, isRepo: boolean, branch: string | null }`（供 `tabs-history` 顶栏显示「文件」变更角标）
  - Consumes `shared("files-scm.targetSubtab")`: `{ spaceId: string, tab: "files" | "changes", seq: number }`（供 `tabs-history` 迁移旧 `"changes"` 记忆时自动切子页）
  - Overlay modes via `props()`: `props().diff`（浮动 Diff 窗，`key: "changes-diff"`）、`props().confirm`（丢弃确认对话框）

- [ ] **Step 1: 重写 `mods/files-md/main.js`**

实现统一的 `FilesScm extends View`：
- 模式分流：`props().confirm` → `renderConfirmView`；`props().diff` → `renderDiffView`（复用浮动窗口 + 10s 自动刷新）；默认主面板。
- 统一 `location()` 与 `key()`：上下文变化时重置文件树、搜索态、SCM 状态与已打开的 Diff 浮窗，并行加载目录树与 Git 状态。
- 共享一次 `watchFolder(root)`（本地路径）：带轻量节流，文件变动后同时刷新展开的目录树与 Git 状态（严格遵守 `READ` 只读标志防止 `.git` 触发死循环），并辅以 10s SCM 定时刷新。
- 顶部 `40px` 精致头部栏：
  - 左侧：胶囊分段控件（`t.raised` 槽底 + 选中项 `t.surface` + `border_1`），含 `文件` 与 `更改`（`totalCount > 0` 时显示紧凑计数胶囊）。
  - 右侧（仅当 `scm.isRepo` 为 true 时显示）：分支芯片（`branch` + `↓b↑a`）、获取按钮（`↻`，同步时旋转）、仓库菜单按钮（`⋯`）。
- 子页记忆：按 `space.id` 读写 `localStorage["files-scm.subtabs"]`，并响应 `shared("files-scm.targetSubtab")` 一次性跳转请求。
- 更新 `mods/files-md/mod.json`（标题为 `"文件与更改"`，保留 `"name": "files"` 兼容布局 id）。

- [ ] **Step 2: 同步到本机并运行 `herdr-app check`**

Run: `rsync -a --exclude='gpui-kit.d.ts' --exclude='jsconfig.json' /Users/user/github/herdr-mods/mods/files-md/ ~/.config/herdr-app/mods/files-md/ && herdr-app check ~/.config/herdr-app/mods/files-md`
Expected: `herdr-app check` 退出码 0，无报错。

---

### Task 4: 顶栏瘦身与 `⋯` 更多菜单（`mods/tabs-history/`）

**Files:**
- Modify: `mods/tabs-history/main.js`（以本机 `~/.config/herdr-app/mods/tabs-history/main.js` 最新版为基线，完整保留置顶快捷动作与 `Routing`）
- Check/Sync: `mods/tabs-history/mod.json`

**Interfaces:**
- Consumes: `shared("files-scm.summary")`, `shared("actions.items")`, `shared("workspace.panels")`
- Produces: `setShared("files-scm.targetSubtab", { spaceId, tab, seq })`, overlay popup mode `props().moreMenu`

- [ ] **Step 1: 更新 `mods/tabs-history/main.js`**

- 保留本机现有的 `actions.json` 加载逻辑、响应式 `barWidth` 折算和置顶快捷动作按钮。
- 精简顶栏右侧面板按钮为 5 项：
  1. `编辑器`（`open-in-editor` popup）
  2. `文件`（绑定 `panel-body -> files`；当 `shared("files-scm.summary")` 的 `key` 与当前 Space 上下文一致且 `count > 0` 时，在文字右侧显示紧凑彩色数字角标）
  3. `历史`（`panel-body -> history`）
  4. `Routing`（`panel-body -> routing`）
  5. `⋯` 更多按钮（`moreMenu` popup）：
     - 下拉内列出：`网页`（`web`）、`动作`（`actions`）、`图片批注`（`images`），每项带图标、名称、简短副标签与当前激活勾号。
     - 当 `panel` 打开且 `body.active` 是 `web` / `actions` / `images` 之一时，`⋯` 按钮高亮并展示当前激活工具名（如 `网页 ▾`），方便识别；在菜单中点已激活项会隐藏面板，点其它项则切换过去并关闭弹窗。
- 历史面板记忆迁移：在 `syncPanel()` 中若旧记忆 `stored === "changes"`，自动改写为 `"files"` 并触发 `setShared("files-scm.targetSubtab", { spaceId: space.id, tab: "changes", seq: Date.now() })`；移除 `"skills"`。
- 视觉打磨：右侧工具组前加细分隔线，按钮间距与圆角统一，popup 面板带清晰 `border_1` 与分组标题「更多面板」。

- [ ] **Step 2: 同步到本机并运行 `herdr-app check`**

Run: `cp /Users/user/github/herdr-mods/mods/tabs-history/main.js ~/.config/herdr-app/mods/tabs-history/main.js && herdr-app check ~/.config/herdr-app/mods/tabs-history`
Expected: 退出码 0，无报错。

---

### Task 5: 左侧栏底部收紧与视觉统一（`sched-entry` & `mobile-relay-entry`）

**Files:**
- Modify: `mods/sched-entry/main.js`
- Modify: `mods/mobile-relay-entry/main.js`

- [ ] **Step 1: 统一并紧凑化 `sched-entry` 与 `mobile-relay-entry`**

解决截图中两者视觉风格不统一（圆角胶囊 vs 贴边满宽）的问题，使其并排在 `34px` 行内完美对齐：
- `mods/sched-entry/main.js`：
  - 宽栏（`>= 160px`）：左内边距 `8px`、右内边距 `3px`，内部 `h(26)` 圆角 `7px` 按钮，展示 `[时钟/旋转图标] 定时 [启用数]` + 右侧状态圆点，hover/active 态与侧栏一致，完整信息放 `tooltip`。
  - 窄栏（`< 160px`）：居中展示 `13px` 图标 + 右上角 `5px` 状态圆点，`tooltip` 保留。
- `mods/mobile-relay-entry/main.js`：
  - 宽栏（`>= 160px`）：左内边距 `3px`、右内边距 `8px`，与 `sched-entry` 对称的 `h(26)` 圆角 `7px` 按钮，展示 `状态圆点 + Relay`，`tooltip` 显示 `"Mobile Relay · 运行中 / 已停止"`，风格与 `sched-entry` 完全统一。
  - 窄栏（`< 160px`）：居中展示状态圆点/小信号图标 + `tooltip`。

- [ ] **Step 2: 同步到本机并运行 `herdr-app check`**

Run: `cp /Users/user/github/herdr-mods/mods/sched-entry/main.js ~/.config/herdr-app/mods/sched-entry/main.js && cp /Users/user/github/herdr-mods/mods/mobile-relay-entry/main.js ~/.config/herdr-app/mods/mobile-relay-entry/main.js && herdr-app check ~/.config/herdr-app/mods/sched-entry && herdr-app check ~/.config/herdr-app/mods/mobile-relay-entry`
Expected: 两个 check 均退出码 0。

---

### Task 6: 彻底移除 `skills` 引用、更新 `layouts/scm.json` 并清理仓库与本机残骸

**Files:**
- Modify: `mods/status-pro/main.js`（移除 `skills` 命令、`openSkills()` 与底栏「技能」按钮）
- Modify: `mods/keybinds/main.js`（移除 `status-pro.skills` 说明）
- Modify: `keys.json` & `~/.config/herdr-app/keys.json`（移除 `"cmd-shift-s": "status-pro.skills"`）
- Modify: `layouts/scm.json` & `~/.config/herdr-app/layouts/scm.json`（移除 `changes` 和 `skills` block；将 `sched-entry` + `mobile-relay-entry` 合并为同一 `row` 容器 `size: { px: 34 }`；完整保留 `routing`、`menu-actions`、`link_handlers`）
- Sync local → repo: `~/.config/herdr-app/mods/routing/` → `mods/routing/`, `~/.config/herdr-app/mods/menu-actions/` → `mods/menu-actions/`
- Delete in repo: `mods/skills`, `mods/changes-scm`, `mods/status-usage`, `mods/spaces`, `mods/agents-edited`, `mods/pane-edited`, `mods/spaces-edited`, `layouts/main-usage.json`
- Delete in `~/.config/herdr-app/`: `mods/*-edited*`, `mods/skills`, `mods/changes-scm`, `mods/status-usage`, `layouts/main-usage.json`
- Modify: `install.sh`, `README.md`

- [ ] **Step 1: 更新 `status-pro`、`keybinds` 与 `keys.json`**

移除所有 `skills` UI 面板引用并同步到 `~/.config/herdr-app/`，运行 `herdr-app check` 验证 `status-pro` 和 `keybinds`。

- [ ] **Step 2: 更新 `layouts/scm.json` 并同步本机活跃模块回仓库**

- 以本机 `~/.config/herdr-app/layouts/scm.json` 为基线更新仓库 `layouts/scm.json` 并回写本机：
  - `sidebar` 底部改为 `id: "sidebar-tools"`, `type: "row"`, `size: { px: 34 }`，内含 `sched-entry`（`weight: 1`）与 `mobile-relay-entry`（`weight: 1`）。
  - `panel-body` 移除 `changes` 和 `skills` 两个块。
- 将本机 `mods/routing` 与 `mods/menu-actions` 同步入仓库 `mods/`（排除缓存/临时文件）。

- [ ] **Step 3: 清理废弃目录并更新 `install.sh` 与 `README.md`**

- 删除仓库和本机的废弃/残骸目录（核对绝不触碰官方 24 个 shipped mods，且绝不触碰根目录 `skills/herdr-sched`、`skills/herdr-board`）。
- 更新 `install.sh`（移除 `main-usage.json` 拷贝）和 `README.md`（更新模块清单）。

- [ ] **Step 4: 全量校验 `herdr-app status` 与所有改动 mod**

Run: `herdr-app status && herdr-app check ~/.config/herdr-app/mods/files-md && herdr-app check ~/.config/herdr-app/mods/tabs-history && herdr-app check ~/.config/herdr-app/mods/status-pro && herdr-app check ~/.config/herdr-app/mods/sched-entry && herdr-app check ~/.config/herdr-app/mods/mobile-relay-entry && herdr-app check ~/.config/herdr-app/mods/keybinds`
Expected: `status` 显示 `layout: scm` 且 `errors` 为空；全部 `check` 返回退出码 0。

---

### Task 7: 真机视觉与交互全路径自测（`herdr-app shot` + `herdr-app do`）

**Files:**
- Verify live running Herdr window via `herdr-app do` & `herdr-app shot`

- [ ] **Step 1: 截图验证整体主界面 + 瘦身后顶栏 + 收紧后左侧栏底部 + 底栏**

切换到 `files` 面板并截屏 `/tmp/herdr-after-files.png`，用 `Read` 肉眼检查：
- 顶栏右侧是否只有 `编辑器`、`文件 (N)`、`历史`、`Routing`、`⋯`；
- 左侧栏底部 `定时` 和 `Relay` 是否对齐美观、风格统一；
- 底栏是否已无「技能」；
- 文件树是否带彩色文件图标 + Git 状态标 + 父目录脏圆点。

- [ ] **Step 2: 验证「更改」子页与双向互跳**

切换到「更改」子页（或通过测试截图验证）并截屏 `/tmp/herdr-after-changes.png`，检查：
- 顶部胶囊分段切换是否清晰、分支芯片/同步/更多菜单是否不挤压；
- Commit 输入框与按钮、暂存/未暂存列表、「查看文件」/暂存/丢弃按钮排版是否干净。

- [ ] **Step 3: 验证非 Git 目录 / 极端状态与回归相邻面板**

打开 `⋯` 菜单检查样式（或检查 `history`/`routing`/`web` 切换无异常），确认 `herdr-app status` 零错误。根据截图发现的任何视觉微瑕当场微调并复拍，直到全部完美。
