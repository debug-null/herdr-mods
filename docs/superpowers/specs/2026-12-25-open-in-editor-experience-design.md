# Open in Editor 弹窗体验优化设计

## 意图与原因

`mods/open-in-editor` 是 scm 布局顶栏「编辑器」入口对应的弹出面板，用于在空间所在机器上打开当前项目根目录。当前实现能用，但体验生硬：

- 编辑器清单只写死了 6 个候选（Cursor、VS Code、Zed、Antigravity、VS Code Insiders、Windsurf），mac-mini 上实际安装的 Kiro、Qoder、Xcode 以及本机的 Qoder、Trae、Xcode 都检测不到。
- 探测按候选逐个串行执行多条 shell（`command -v`、`test -x`、`test -d`），首次打开或远程机器上等待明显，且 30 分钟缓存过期后没有复用旧结果。
- 弹窗尺寸三处不一致（`mod.json` 280×220、`tabs-history` 300×240、视图内部动态高度）；打开没有入场动效；路径标题被截断。
- 没有搜索过滤、键盘选择、加载态；点击后弹窗立即关闭，成败只能看 toast。

## 目标

- 打开时呈现原生 GPU 淡入 + 轻微上浮动效，整体像一张完整的浮动卡片。
- 覆盖主流 macOS 代码编辑器与 IDE，使用一次批量 shell 探测，保留旧缓存做即时展示和后台刷新。
- 键盘优先：自动聚焦筛选框，支持输入过滤、↑/↓ 选择、Enter 打开、Esc 关闭；点击行仍然直接打开。
- 状态清楚：加载中、无匹配、无支持编辑器都有明确文案；标题显示项目名 + 完整路径，不再挤成一行。

## 非目标

- 不改变入口位置与「打开当前空间项目根目录」的核心行为。
- 不引入系统级「其他应用…」选择器，不处理终端编辑器（Vim/Neovim 等）。
- 不修改 Herdr 宿主或依赖未安装的沙箱能力。

## 实现方案

改动集中在 `mods/open-in-editor/cache.js`、`main.js`、`mod.json`、`mods/tabs-history/main.js`。

### 1. 批量编辑器探测

维护一份声明式编辑器目录，每项包含 `id`、`name`、图标、`commands`、`paths`、`apps`、关键词。目录扩展为：

- 通用/现代编辑器：VS Code、VS Code Insiders、VSCodium、Cursor、Windsurf、Antigravity、Zed、Kiro、Qoder、Qoder CN、Trae、Trae CN、TRAE SOLO CN。
- IDE 与专用编辑器：Xcode、IntelliJ IDEA、WebStorm、PyCharm、GoLand、CLion、PhpStorm、RubyMine、Rider、DataGrip、RustRover、Aqua、Fleet、Android Studio。
- 轻量/原生编辑器：Sublime Text、Nova、BBEdit、TextMate、CotEditor、MacVim。

探测脚本由目录动态生成，一次 `sh -lc` 调用中批量检查每个候选的 CLI 与 `.app` 路径（`/Applications`、`~/Applications`、`/Applications/Utilities`、JetBrains Toolbox、Setapp），以制表符分隔输出命中的 `id/bin/app`。返回对象保持原结构 `{id, name, icon, tint, bin, app, appOk}`，同时兼容旧缓存数据。

保留 30 分钟 TTL 与 `warm` 预热副本；弹窗打开先展示缓存，并在后台刷新一次（预热副本仍按 TTL 节流，避免频繁探测）。探测失败时保留旧列表，不覆盖缓存。

内置 `icons/` 缺少合适图标时，使用 mod 自带 SVG（`mods/open-in-editor/icons/{vscode,kiro,xcode,zed}.svg`）以 `image()` 渲染全彩图标，其余沿用 `tinted svg` 或通用代码图标。

### 2. 卡片与入场动效

`tabs-history` 打开弹窗与 `mod.json` 统一为 `320×380`，使用 `frame: "none"`，由 mod 自绘 8px 内边距 + 圆角卡片（`popover` 背景、边框、`shadow_lg`）。首次渲染 `shown=false`（`opacity: 0`、相对 `top: 7px`），挂载后 `cx.timer.after(16)` 切到 `shown=true`，由 `.transition("opacity", {duration: 160, easing: "ease-out"})` 与 `.spring("top", {response: 170, damping: 0.9})` 完成淡入上浮；不使用轮询计时器。

### 3. 交互

- 初始化创建 `InputState` 搜索框（筛选器自动聚焦），`on("change")` 更新查询并重置选中项。
- 根节点 `track_focus` + `on_key_down` 处理 `up`/`down`（循环选择）、`enter`/`cmd-enter`/`ctrl-enter`（打开当前选中）、`escape`（关闭 overlay）；列表使用 `ScrollHandle.scroll_to_item` 跟随选中项。
- 列表行显示图标、名称、可选「最近」标记；鼠标悬停高亮，单击直接打开，不改变原有快捷路径。
- 头部展示项目名、机器标签、完整路径（截断 + tooltip），刷新中显示小 spinner。
- 加载中/无匹配/无编辑器三态在列表区内展示；底部一行快捷键提示。
- 保持 `last` 按机器记忆、打开时更新排序与 toast 行为；打开操作加重复点击保护。

## 约束与验证

- 只修改仓库内相关 mod 文件；同步到 `~/.config/herdr-app/mods/` 验证，不触碰其它无关本地改动。
- 验证：Node 仿真测试覆盖批量探测脚本、解析、缓存读写、编辑器排序与关键词过滤；真实探测本机与 mac-mini 应分别发现更多已安装编辑器；`herdr-app check`、`herdr-app status`、截图确认弹窗外观与交互。
