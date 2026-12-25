# Open in Editor 弹窗体验优化实现计划

> **面向 AI 代理的工作者：** 必需子技能：使用 executing-plans 逐任务实现此计划。步骤使用复选框（`- [ ]`）语法来跟踪进度。

**目标：** 让「编辑器」弹窗具备原生入场动效、更全的编辑器检测与键盘优先的筛选交互。

**架构：** `cache.js` 改为声明式编辑器目录 + 单次批量 shell 探测，继续复用 `shared()` 缓存；`main.js` 改为自绘无边框卡片，加入原生 opacity/top 入场动画、搜索框、键盘导航、加载/空状态；`tabs-history` 与 `mod.json` 统一弹窗尺寸为 320×380。

**技术栈：** Herdr mod（gpui-kit / gpui-base / herdr API）、POSIX sh。

**规格：** `docs/superpowers/specs/2026-12-25-open-in-editor-experience-design.md`

## 全局约束

- 只改动 `mods/open-in-editor/`、`mods/tabs-history/main.js` 与文档文件；不触碰其它无关本地修改。
- 不引入 `setTimeout`/`setInterval`；动效用 GPUI `transition`/`spring`，定时用 `cx.timer`。
- 保持 `shared("open-in-editor")` 缓存 schema 向后兼容。
- 所有修改需通过 `herdr-app check` 与实际截图验证；同步至 `~/.config/herdr-app/mods/` 仅复制修改文件。

## 审查重点（Review Focus）

- 远程机器 ssh 不可达时，探测抛错不能清空已有编辑器缓存，UI 应保留旧列表或显示明确错误。
- 筛选后无结果时，↑/↓/Enter 不应打开错误项或抛异常。
- 含空格/括号的应用名（如 `Visual Studio Code`、`TRAE SOLO CN`、`Antigravity (Powertools)`）路径必须正确引用。
- 未初始化/无 CLI 的 GUI-only 编辑器（如 Xcode、Kiro）仅凭 `.app` 也能被检测并 `open -a` 成功启动。
- 快速双击同一行或命令行重复触发时，不应重复启动编辑器进程。

## 任务 1：批量探测与完整编辑器目录

**文件：**
- 修改：`mods/open-in-editor/cache.js`

- [x] **步骤 1：** 重写 `editorCatalog()`，加入现有 6 个与 20+ 新编辑器/IDE（含多应用名变体与关键词）。
- [x] **步骤 2：** 实现 `buildProbeScript(catalog)` 与批量 `probeEditors(machine)`，一次 `sh -lc` 返回所有命中项；`probeEditors` 在 `exec` 失败时抛出错误。
- [x] **步骤 3：** 更新 `warmActiveSpace()`：并行解析目录与探测编辑器；探测失败不写入空列表覆盖旧缓存。
- [x] **步骤 4：** 用 Node mock 脚本验证脚本输出在本机和 mac-mini 上分别包含 Kiro/Qoder/Xcode 等预期项。

## 任务 2：弹窗 UI 与交互

**文件：**
- 修改：`mods/open-in-editor/main.js`
- 修改：`mods/open-in-editor/mod.json`
- 修改：`mods/tabs-history/main.js`（openOverlay 尺寸）

- [x] **步骤 1：** 统一尺寸为 320×380，`frame: "none"`；自绘卡片与入场 opacity/top 动画。
- [x] **步骤 2：** 加入搜索框、过滤列表、↑/↓/Enter/Esc 键盘导航与 `ScrollHandle` 跟随滚动。
- [x] **步骤 3：** 增加加载态、无匹配、无编辑器状态、项目名/路径头部、刷新 spinner、快捷键提示 footer。
- [x] **步骤 4：** 打开编辑器加重复点击保护；探测失败保留缓存。

## 任务 3：验证与同步

- [x] 运行 Node 仿真测试（探测、排序、过滤、缓存）。
- [x] `herdr-app check mods/open-in-editor` 与 `mods/tabs-history`。
- [x] 同步到 `~/.config/herdr-app/mods/`，打开弹窗截图确认样式与键盘交互，检查 `herdr-app status` 无错误。

## 实施记录与验证结果

- 编辑器目录最终 33 项：VS Code / Insiders / VSCodium、Cursor、Windsurf、Antigravity、Zed、Kiro、Qoder / Qoder CN、Trae / Trae CN / TRAE SOLO CN、Xcode、JetBrains 系列 12 项、Sublime Text、Nova、BBEdit、TextMate、CotEditor、MacVim。
- 新增 `mods/open-in-editor/icons/{vscode,kiro,xcode,zed}.svg`，供内置图标库没有合适图标的编辑器使用；其余沿用 `icons/`。
- 弹窗打开时先展示缓存，并始终在后台刷新一次（`warm` 预热副本仍按 TTL 节流），避免 TTL 内看不到新装编辑器。
- 键盘交互通过 Node 流程测试验证：初始化探测与缓存、筛选重置、↑↓ 循环、空列表安全、Esc 关闭、Enter/提交事件打开、CLI 失败回退 `open -a`、连点保护、探测失败保留旧列表。
- 真实环境验证：本机探测 9 个编辑器（Cursor、VS Code、Zed、Antigravity、Qoder、Qoder CN、Trae CN、TRAE SOLO CN、Xcode）；mac-mini 探测 7 个（Cursor、VS Code、Zed、Antigravity、Kiro、Qoder、Xcode）。本地与远程弹窗截图确认卡片、头部路径、搜索框、选中高亮、最近标记、滚动与图标显示正常；`herdr-app check` 与 `herdr-app status` errors=[]。
- 已同步至 `~/.config/herdr-app/mods/open-in-editor/`（含 `icons/`）与 `~/.config/herdr-app/mods/tabs-history/main.js`；未提交 git，保留其它无关工作区改动。
