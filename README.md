# herdr-mods

Personal [Herdr Desktop](https://herdr.dev) mod suite — 一套深度定制、全中文优化的 AI Coding Agent 桌面工作台套件（项目看板、后台定时任务、跨机每日会话反思、文件与 Git 更改一体化面板、图片插针批注、指令库、可视化快捷键墙与 6 套精调主题），开箱即可同步到任意 Mac。

Previously published alone: [`herdr-open-in-editor`](https://github.com/debug-null/herdr-open-in-editor) (now included under `mods/open-in-editor`).

## 包含模块

### 核心工作台（宽屏 / 侧栏 / 弹窗）

| 模块 | 说明 | 快捷入口 |
|---|---|---|
| `mods/bots` + `mods/bot-chat` | **跨机常驻个人 Bot 系统（终端原生）**：**Bot 就是终端**——每个 Bot 拥有自己的 Herdr **空间**（工作目录 = Bot 家目录 `~/.config/herdr-app/bots/<id>/`），每个话题是空间里的**真实标签页**，Agent CLI（OpenCode / Claude / Devin / OMP / Codex / Pi）就跑在该标签页的**真实终端**里，cwd 即 Bot 家目录，因此 Agent 自动加载托管的 `AGENTS.md` / `CLAUDE.md`（人设 + 记忆 + 同行目录），无需再向对话画布注入人格；左栏点 Bot = 直接切到那个空间与标签页，`⌘⇧M` 同理；**消息传递走 Herdr 自己的 `hc send`**（左栏快速发送框），**Bot 之间也用 `hc send` 互发**，地址由托管的 `PEERS.md` 维护；右侧 42px 活动栏为 **Bot 配置面板**：主页（待处理 / 人设记忆概览 / 连接器 / 定时巡视与整理记忆）· 灵魂与记忆（`SOUL.md` 阅读/编辑保存、`MEMORY.md` 事实添加与忘记、技能）· 连接器（飞书 / Telegram / 企业微信 / Slack / GitHub / Webhook 配置管理）· 话题（真实标签页，可新建 / 归档）· 文件预览 · 设置（20 个真实 Orca 吉祥物、Agent 切换、巡视与记忆维护开关、删除）；支持从 `~/.orca/bots` 一键非破坏性导入现有 Orca Bot | 左侧栏最上方 `Bots` · `⌘⇧M` |
| `mods/board` + `mods/board-entry` | **5 列项目看板（Trello 风格）**：灵感池 → 待开发 → 进行中 → 待验收 → 已完成；支持 GPU 弹簧物理拖拽跨列与排序、宽/半屏(3+2 网格)/窄屏自适应、行内回车极速建卡、实时同步活跃 Agent 会话、一键「立即/定时派给 Agent」 | 左侧栏顶部 `Board` · `⌘⇧K` 打开 · `⌘⇧I` 全局闪记 |
| `mods/sched` + `mods/sched-entry` | **后台定时任务系统**：常驻 `herdr-core` 引擎（关窗照跑）、支持 Shell / 发消息 / 启动新 Agent、12 条运行历史与输出查看、内置命令速查弹窗、常驻侧栏 Toast 告警 | 左侧栏底部 `定时` · `⌘⇧J` |
| `mods/mobile-relay` + `mods/mobile-relay-entry` | **Mobile Relay 状态与启动器**：与 `定时` 并排收紧在左侧栏底部一行 | 左侧栏底部 `Relay` |
| `mods/status-pro` | **增强底部状态栏**：macOS Dock 未回复红点 (`setBadge`) + 动态窗口标题 + 一键换肤浮窗 + 极简番茄专注计时器 + 指令库/快捷键入口 | 窗口底部状态栏 |
| `mods/prompts` | **高频 Prompt 指令库**：Raycast 风格搜索、分类筛选、键盘 `↑↓ + ↵` 一键发送给当前聚焦 Agent、增删改置顶（持久化 `prompts.json`） | `⌘⇧Y` · 状态栏 `指令库` |
| `mods/keybinds` | **中文可视化快捷键速查墙**：实时读取 `keys.json` 分区展示 macOS 立体键帽，支持搜索与点击直接执行 | `⌘⇧/` · 状态栏 `快捷键` |
| `mods/spaces-icons` | **真实项目图标侧栏**：自动发现 `.herdr/icon.*` / SVG / PNG / favicon，`.ico` 自动用 `sips` 转高清 64×64 PNG 缓存 | 左侧 `Spaces` 列表 |
| `mods/archive` | **无感会话归档抽屉（T3 风格）**：退出 Agent 或关闭标签页/窗格（`⌘W` / `×`）时自动归档有效会话并释放内存（自动忽略纯空 Shell），支持一键原位恢复、对话预览、搜索与 200 条滚动容量淘汰 | 左侧栏 `Agents` 下方 `已归档` · `⌘⇧A` |

### 右侧面板工具集（`panel-body`）

| 模块 | 说明 |
|---|---|
| `mods/files-md` + `mods/md-preview` | **文件与 Git 更改一体化面板**：顶部 `文件 \| 更改 (N)` 分段切换；目录树彩色文件图标 + Git 标态与父目录脏圆点 + 拖拽路径到终端 + 跨项目全文/文件名搜索 + 文件内查找高亮（`⌘F`）+ Markdown 预览 + 「仅更改」过滤；更改页支持暂存/丢弃/提交/Push/Sync、子模块递归、**多仓库检测（顶层 + 子模块 + 2 层内嵌套仓库，顶部仓库切换条，每个仓库独立暂存/提交）**、**树形 / 扁平视图切换**、**行内悬停显示 看文件 / 暂存 / 丢弃**、可折叠提交区、浮动 Diff 窗与「查看文件 ↔ 看 Diff」互跳、`[` / `]` 上下个文件导航与 Diff 内暂存切换 |
| `mods/history` | 跨机多 Agent 会话历史（Claude / Codex / Cursor / Devin / Pi / OpenCode / Antigravity），自动过滤 `claude-mem` 噪音、支持时间分组、全局天数切换、会话内搜索与纯对话切换、一键复制恢复命令 |
| `mods/routing` | 实时路由与分发右侧面板 |
| `mods/web` | 网页预览 & Chromium (`herdr-web-browser`) 联动面板（收于顶栏 `⋯` 更多菜单）：本机监听端口探测、前进后退、收藏书签、SPA 自动识别、一键发页面/截图给 Agent |
| `mods/actions` + `mods/menu-actions` | 工作区快捷动作面板（收于顶栏 `⋯` 更多菜单）、顶栏置顶一键执行按钮与终端右键快捷菜单 |
| `mods/image-annotate` | **图片预览 & 图上插针批注**（收于顶栏 `⋯` 更多菜单，并支持终端 `Cmd+点击` 图片路径触发）：自动发现最近截图/项目图片、支持拖入图片，点击任意位置插编号红针写意见，`⌘↵` 一键带精确坐标发回 Agent |
| `mods/tabs-history` | 精简顶栏标签页：支持置顶快捷动作、文件变更数角标、`文件 / 历史 / Routing` 常驻切换与 `⋯` 更多面板下拉 |
| `mods/open-in-editor` / `mods/better-alerts` | 在外部编辑器打开当前项目 / macOS 系统级 Agent 通知 |

### 6 套自定义主题（`themes/`）

- 浅色：`warm-paper`（纸墨暖白）、`matcha-mist`（抹茶晨雾）、`nord-snow`（北欧雪白）
- 深色：`tokyo-night`（东京夜）、`catppuccin-mocha`（摩卡猫布丁）、`rose-pine`（玫瑰松）

### 后台引擎、CLI 与 Agent Skills

- `herdr-sched`（`sched/sched` + `sched/engine.py`）：定时任务 CLI + 后台调度引擎
- `herdr-board`（`board/board`）：项目看板 CLI
- `herdr-archive`（`archive/archive` + `archive/db.py` + `archive/resolve.py`）：跨机确定性会话归档与生命周期 CLI（SQLite WAL）
- `herdr-bot`（`bots/bot` + `bots/db.py` + `bots/remote_driver.py` + `bots/templates.py`）：跨机常驻个人 Bot 与多话题会话/人设记忆管理 CLI（SQLite WAL）
- `herdr-reflect`（`reflections/reflect.py` + `reflections/prompt.md`）：跨机每日会话反思引擎（`claude -p --no-session-persistence`），自动将未收尾高优事项去重同步至 Board 看板
- `skills/herdr-sched`、`skills/herdr-board`：让 Claude Code / Cursor / Codex 在对话中自动识别并调用定时任务与看板

## 一键安装 / 同步到另一台 Mac

```bash
git clone https://github.com/debug-null/herdr-mods.git /tmp/herdr-mods
bash /tmp/herdr-mods/install.sh
```

> `install.sh` 会自动备份原有的 `layouts/scm.json` 与 `keys.json`，**不会覆盖**已有的 `sched/jobs.json`、`board/tasks.json`、`prompts.json` 或 `settings.json`（如需同步 `settings.json` 可加 `--with-settings`）。

安装后在 Herdr 中用 `⌘⇧L` 切换到 `scm` 布局即可生效。

## Notes

- 不提交 `shared.json`、`view.json`、`window.json`、`cache/`、`data/`、`sched/jobs.json`、`board/tasks.json`、`reflections/2026-*.md` 等运行态/隐私数据。
- `gpui-kit.d.ts` 与 `jsconfig.json` 由 Herdr 自动生成，已通过 `.gitignore` 忽略。

## License

MIT
