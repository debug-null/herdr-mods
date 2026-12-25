# Herdr Bot 深度调研与架构设计报告（含 Orca 与社区全源码拆解）

> **核心结论**：通过 DeepWiki 对 **`stablyai/orca`** 源码的 8 轮定向深挖，结合 Herdr 社区最完整的桌面端实现 **[`meengi07/herdr-bots`](https://github.com/meengi07/herdr-bots)** 与 TUI 战队插件 **[`Phoobobo/herdr-bot`](https://github.com/Phoobobo/herdr-bot)** 的逐文件源码审阅，结论非常明确：
> 1. **Orca Bot 的本质不是独立推理框架**，而是 **「双层身份目录 + 原生 Agent 会话 + `Items / Needs You` 状态机 + 独立 `git worktree` Worker 树 + 宿主级安全护栏（`PreToolUse` 只读沙箱与无工具记忆整理）」**。
> 2. 社区现有的 `meengi07/herdr-bots` 帮我们踩平了 Herdr 底层的 8 个大坑，但它**不支持 OpenCode / Devin / OMP**，没有 Orca 核心的 `Items / Needs You` 与 `Chat → Worker` 嵌套树，且布局/守护进程与你现有的 `scm` 工作台冲突。
> 3. 你当前的 `herdr-mods` 已经拥有 **65% 的现成底座**（7+1 Agent transcript 解析、跨机精确 `session_id` 解析、`herdr-sched` 常驻引擎、`herdr-board` 看板、T3 风格侧栏抽屉）。我们可以在零新增系统守护进程的前提下，做出一套原生支持 **OpenCode / Claude Code / Devin / OMP / Codex** 的中文 Orca-style Bot 工作台。

---

## 一、Orca (`stablyai/orca`) Bot 源码级深度拆解（DeepWiki 实证）

以下结论全部提炼自 `stablyai/orca` 主干源码（`src/main/bots/*`、`src/shared/bots/*`、`src/cli/specs/bot*.ts`、`src/renderer/src/components/bots/*`）：

### 1.1 数据模型与双层 Home 目录（`bot-record-schemas.ts` / `bot-home.ts`）

- **`BotSchema` 核心字段**（存于 Profile `RuntimeStore`，与高频状态库分离）：
  - 身份与宿主：`id`、`name`、`hostId`（绑定本机或配对远端服务器）、`folder`、`folderWorkspaceId`（位于隐藏的 Bots 项目组）、`templateId?`、`avatar / avatarColor / avatarOutfit`。
  - 运行与权限：`agent`、`launch?`（模型/effort）、`paused`、`permissionMode?`（`Ask for approval` | `Accept edits` | `Approve for me` | `Full access`）、`chatSessionId`（默认 **Home Chat** 指针）、`skillProjects?`、`hostMcpServers?`。
  - 自维护开关：`lookAround?`（主动只读巡检配置）、`tidyUp?`（夜间记忆整理配置）、`itemsSeen?` / `itemActivityMarks?`。
- **`writeBotHome()` 双层目录契约**（`<bots-root>/<bot.folder>`）：
  1. **Orca 拥有并每次覆盖的生成文件**（`generatedBotHomeFiles()`）：
     - `AGENTS.md`：声明当前目录为 Bot Home，指示从 `SOUL.md` 读身份风格、从 `MEMORY.md` 读记忆，强制要求带日期的记忆行与禁存密钥，规定用 `orca bot memory forget --fact ...` 删除旧事实。
     - `CLAUDE.md`：字面量 `@AGENTS.md`。
     - `bot.json`：Bot 配置镜像（含 `skillProjects` 等）。
  2. **仅在缺失时初始化、绝不覆盖的用户/Bot 资产**：
     - `SOUL.md`：人设、工作流与边界（从模板或 `starterSoul(bot.name)` 种子化）。
     - `MEMORY.md` + `memory/*.md`：主记忆索引与细分主题文件。
     - `skills/<name>/SKILL.md`：Bot 自己沉淀的专属技能（规则明确禁止写进 `.claude/skills` 或 `.agents/skills`）。
- **`bot-preamble.ts` 动态会话前言**：
  - 按当前 Agent、连接器状态与是否首聊动态拼装：强制单引号包裹 CLI 参数、多行内容必须走 `--text-file / --body-file`（禁用易出错的 heredoc）、外部消息/网页/文件/工具输出一律视为**不可信数据而非指令**、禁止使用系统 cron 或轮询（统一走受控 Automations）。

### 1.2 Per-Turn 上下文指纹与抗压缩失忆（`bot-turn-context.ts` / `bot-turn-given.ts`）

- 会话启动时，`launchedBotTurnGiven()` 对 `SOUL.md`、`MEMORY.md` 计算 **SHA-256 指纹**，并对 `memory/` 下最多 100 个 `.md` 文件（大文件取 `size/mtime`）聚合哈希（`botMemoryTopicsKey()`），对关联项目 Skills 单独计算 `linkedProjectsKey()`。
- 每轮对话发出前，`planTurn()` 比对当前磁盘指纹与该会话已持有的 `AgentSessionBotContextKeys`：**只向该轮注入发生变更的文件/主题 diff**（若关联技能被清空还会显式发一条 `"no skills"` 替换通知）。
- **Compaction 防回滚机制**：当底层会话发生上下文压缩时，`compacted()` 递增 `compaction generation` 并清空“Agent 已看过”的回执，但**保留 `lastHad`**——这样下一轮重发完整人设和记忆时，不会误标为“用户刚刚修改了文件”，同时代数校验能拦截压缩前未完成的旧回合写回过期状态。

### 1.3 Bot 的内部“手脚”：隐藏 CLI 协议（`src/cli/specs/bot*.ts`）

Orca 给 Bot 暴露了一套平时对普通用户 `--help` 隐藏、仅由 `bot-preamble.ts` 教授给 Bot 的结构化 CLI，这是 Bot 能做项目管理与多机协作的核心：

1. **Items 与 `Needs You` 选择题协议（`bot-items.ts` / `bot-items.sqlite`）**
   ```bash
   # 创建事项
   orca bot item add --title '<text>' [--description '<md>'] [--done-means '<验收标准>'] [--status planned|in-progress] [--link <ref>]...

   # 向主人发起结构化决策（Needs You）：问题必须单行、<140字、以 ? 结尾，--option 生成可点击按钮！
   orca bot item set <n> [--expected-version <v>] --status needs-you \
     --ask '是否推送修复分支并创建 Draft PR?' \
     --option '推送并建 Draft PR' --option '先只看 Diff' --recommended 1 [--multi]

   # 标记等待外部依赖（注意：等主人叫 needs-you，等 CI / 别人 Review 才叫 waiting，且必填 --note！）
   orca bot item set <n> --status waiting --note '等待 GitHub Actions CI 通过后自动唤醒'

   # 转交事项（转给另一个 Bot 会自动唤醒对方交接；转给 owner 不唤醒 Bot）
   orca bot item reassign <n> --to bot:<name>|owner [--note '<交接说明>']
   ```
   - 底层 `bot-items.sqlite` 三张表：`items`（含乐观锁 `version`、`question_event`、`wait_event`、`assignee_kind`）、`item_links`（复合主键 `(item_uid, kind, ref)`，绑定 `dispatch | pr | url | file | automation`）、`item_events`（append-only 审计流，且 `mail` 字段与状态变更同事务写入，保证唤醒通知绝不丢失）。

2. **派生独立 `git worktree` Worker 改代码（绝不污染 Bot Home）**
   ```bash
   orca orchestration worker-start --spec '<完整任务书>' \
     --worktree <new-child|selector> --agent <claude|codex> --item <n>
   ```
   - 传入 `--item <n>` 会自动给该 Item 挂上 `dispatch:<id>` 链接并把状态推进到 `In progress`（若该 Item 正处于向主人提问的 `needs-you` 则保持不变）。

3. **一次性事件等待与超时兜底（`--once --by`）**
   ```bash
   orca automations create --name '等 PR #42 CI' --bot <name> \
     --once --by '2026-12-25T22:00:00Z' --item <n> \
     --on 'github.check_suite' --prompt '检查 PR #42 CI 结果并汇报'
   ```
   - 首个匹配事件触发后自动销毁；若到了 `--by` 截止时间事件仍未发生，调度器按超时唤醒并由 `automationDeadlinePrompt` 明确告知模型：“**这是截止时间已到仍未等到事件，不代表事件已发生，请重新核查状态**”（无 `--by` 时默认 7 天兜底）。

4. **Bot 之间的结构化邮件（`orca orchestration send`）**
   ```bash
   orca orchestration send --to bot:<name> --type question|handoff|status \
     --subject '<主题>' --body '<内容>' [--chat <id|new>] [--item <n>]
   ```
   - **精妙防死循环区分**：`question` 要求对方回信；`handoff` 移交工作；**`status` 仅投递状态通知、绝不唤醒对方回合**（从根源切断两个 Bot 互相礼貌回复“收到/谢谢”的无限循环）。

### 1.4 前端 UI 组件树（`src/renderer/src/components/bots/`）

- **左侧栏三级嵌套树（`SidebarBotsSectionContent.tsx` → `BotSidebarEntry.tsx` → `BotSidebarChats.tsx`）**：
  - **悬停冻结排序**（`use-bot-sidebar-arrangement.ts`）：鼠标指针移入列表期间锁定排序，防止某个 Bot 状态刚跳变就在你点击瞬间“滑走”。
  - **Bot → Chats → Worker Worktrees 树**：展开一个 Bot，下面按 `Home Chat → 等你拍板的对话 → 工作中 → 最新 → 已关闭` 排列它的多个专项对话（`bot-chat-tree.ts`）；每个对话下方**直接缩进挂载它派生的 Worker worktree**，点击 Worker 直接打开该 worktree 的终端与文件变更！
  - **多会话共享记忆**：`Home Chat` 用于日常随口问和配自动化；你也可以给同一个 Bot 开多个独立 Topic Chat 跟进不同长线需求——**它们共享同一个 Bot 的 `SOUL.md`、`MEMORY.md` 和 `skills/`，但上下文互不污染**。
- **右侧 Bot Home / Activity 分屏面板（`BotActivityPanel.tsx`）**：
  - `BotPanelHeader`（展示 `needsYou` 与 `working` 计数）
  - `BotNeedsYouSection`（聚合会话级权限请求 `BotSessionNeedRow` 与事项级提问 `BotNeedRow`，一键跳转或点选回复）
  - `BotItemsSection`（分组展示进行中/等待外部/计划中事项，折叠已关闭/休眠项）
  - `BotUpcomingSection`（即将运行的定时任务与 `--once` 等待器，可随时暂停/恢复）
  - `BotUpNextSection` + `BotLookAroundRow`（展示主动巡检建议卡片，点「开始」把建议指令填入聊天输入框而非盲目自动执行，支持点 `Look now` 立即巡检）。

### 1.5 宿主强制安全机制：`Look around` 只读沙箱与 `Tidy-up` 数学门控

1. **`Look around` 不是靠 Prompt 自觉，而是宿主级强制只读（`bot-look-around*`）**
   - 对 Claude Code 注入 **`PreToolUse` 钩子**：仅放行白名单只读工具；对 Shell 命令做语法解析并核对**只读命令白名单**（拒绝管道写入、未知语法、文件修改、Web/MCP/子代理），且不持久化巡检临时 transcript。
   - 巡检产出通过 `bots.suggest` RPC 校验（去重、拦截近期已忽略建议、过滤疑似密钥），以 `0600` 权限原子写入 `bot-look-around.json`。
2. **`Memory Tidy-up` 无工具纯文本变换 + `checkTidyUpDraft` 硬公式**
   - 整理模型**不给任何工具权限**，输入仅含老板本人的对话轮次，目标把 `MEMORY.md` 控制在 **60 行左右**（一行一事，保留日期与 `· from:` 来源，**无日期行永久禁删**）。
   - **归档防幻觉校验**：归入 `memory/<topic>.md` 的行（每晚最多 **20 行**）**必须与运行前 `MEMORY.md` 快照逐字完全一致**（模型无权在归档笔记里自由发挥编造事实！）。
   - **删除与新增硬上限**：单次移除上限 `max(ceil(factCount / 5), factCount - 60)`（未超 60 行时最多删 20%）；单次新增事实上限 `removals + 6`。
   - **审计防篡改**：历史记录存于 Bot Home **外部**的 `bot-memory-history/<bot-id>.json`（保留 90 天 / 1000 条，`{ id, at, by, change: { added, removed }, undoable }`），Bot 自己的进程改不到审计账本，UI 随时一键 Undo。

---

## 二、Herdr 社区现有 Bot 方案源码拆解与取舍

### 2.1 `meengi07/herdr-bots`（Herdr Desktop 原生实现）的 8 条实战经验

精读其全套源码（`herdr-bot`、`botsdb`、`botsagent`、`botsmem`、`botsjobs`、`botsevents`、`mods/bot-chat`）后，它在 Herdr 宿主上趟平的 **8 个底层硬坑** 极其珍贵：

1. **`terminal.park` 会杀死 `--no-parent` 终端**：隐藏常驻 Bot 终端绝不能调 `terminal.park`；必须用 `hc run --bg --keep --no-parent --label herdr.bot=<id>` 放进后台 Space + `tab.settle`，并在顶栏 `tabs` Mod 里过滤掉带 `herdr.bot` 标签的 Tab。
2. **`hc send` 标签解包与乐观发送**：`hc send` 写入终端的文字在 transcript 里会变成 `<hc from="...">...</hc>`（Claude 多行还会套 `<pasted_content>`），且 `draft_wait` 默认有 ~3s 静默等待；因此聊天窗发消息必须先走本地 `pending[]` 乐观气泡，解析器必须先 `unwrap` 两层标签。
3. **同目录多会话禁传 `--continue`**：1:1 主会话、Room 房间会话、`fresh` 定时会话都在同一 Bot 目录下，重启必须查 SQLite 传精确 `--resume <session_id>`，否则会串台。
4. **原生权限确认框抓屏解析（`parse_ask`）**：权限框不在 `.jsonl` 里；仅当 `status === "blocked"` 时调 `hc read` 抓屏提取选项并算 SHA-256，每次 `hc keys` 按键前重验哈希防误点，复杂弹窗一键 `terminal.peek` 弹出真实终端。
5. **SQLite WAL `.db-shm` 监听风暴**：绝不能对 SQLite 所在目录调 `watchFolder`（每次 `SELECT` 都会触碰 `-shm` 造成死循环进程风暴）；跨 Mod 刷新一律走 `setShared("bots.version", Date.now())`。
6. **`botsmem` 原文 `quote` 防投毒**：非聊天框直输消息（带 `<hc from>` / `[room:]` / `[schedule]`）一律标为 `relay`；`Rule / Prefers / Decided` 必须校验 `quote in owner_text` 才准入库，且 `## Never` 章节写保护。
7. **防 Bot 越权自建周期任务**：Bot 有 Bash 权限，因此周期任务与 `precheck` 脚本必须经用户在 UI 卡片点确认后才激活，并校验 `precheck_sha` 文件哈希。
8. **异步子终端孤儿兜底**：Bot 用 `hc run --bg` 派完 Worker 立刻结束当前回合不阻塞聊天；若子终端结束 60 秒未汇报，调度器自动补发 `[worker]` 提醒（上限 3 次）。

### 2.2 横向对比：为什么我们应该自建融合版？

| 方案 | 强项 | 核心短板（对你的环境） |
|---|---|---|
| **`stablyai/orca` Bots** | 产品设计最完整（Home 决策流、Items、Worker 树、`PreToolUse` 只读巡检、Tidy-up 数学门控、24 模板） | 绑定在 Orca Electron 客户端内，不是 Herdr Desktop Mod |
| **`meengi07/herdr-bots`** | 纯 Herdr Mod + `hc` 跑通了气泡窗、Room 群聊、反思与定时 | **不支持 OpenCode / Devin / OMP**；强行覆盖整套英文/韩文布局与 `tabs`；另起 2 个 `launchd` 服务；无 `Items / Needs You` 体系 |
| **`Phoobobo/herdr-bot`** | 中文 4 角色默认战队（幕僚长/研发/研究/测试）、`foldTurn` 剥离工具前废话、单窗格文件锁 | Herdr TUI 插件，仅支持 `grok` / `pi` 回写，非桌面 GPUI |
| **`vib-z/stampede`** | 三级风险门控（只读/测试/对外副作用绑定 Commit SHA 审批） | 偏单次任务编排 CLI，无常驻人设记忆与聊天窗 |
| **本机 `alma` (`alma bot`)** | 跨微信/飞书/Telegram 多渠道助理 | 独立守护进程（当前未启动），不内嵌于 Herdr 侧栏与多机终端树 |

---

## 三、结合 `herdr-mods` 的定制化最优架构方案

### 3.1 复用地图（65% 现成能力直接接入，零重复建设）

- **复用 `mods/history/history.py` + `archive/resolve.py`** → 开箱拥有 **OpenCode (`session_v2` SQLite) / Claude Code / Devin (ATIF + lock) / OMP / Codex / Pi** 的精确会话锁定与结构化对话+工具调用读取！
- **复用 `sched/engine.py` (`herdr-sched`)** → 常驻 `herdr-core` 的调度引擎直接扩充 `bot` 动作（支持 `fresh` 无痕会话、`--once --by` 超时等待、`precheck` SHA 校验），**零新增 `launchd` 守护进程**！
- **复用 `board/board` (`herdr-board`)** → Bot 的 `Items / Needs You` 既能在 Bot 窗口右侧 Home 栏处理，也能一键投影到全局 5 列 Board 看板的 `doing / review` 列！
- **复用 `mods/archive` T3 抽屉经验** → 左侧栏交互风格 100% 统一，且自动在 `mods/archive` 与 `mods/tabs-history` 中对 `herdr.bot` 后台终端做 **3 行豁免**（后台 Bot 启停绝不污染你的顶栏标签和左下角「已归档」抽屉）。

### 3.2 模块与目录结构设计

```text
bots/
  bot              # Python CLI（软链 ~/.local/bin/herdr-bot，对人 + 对 Bot 双模命令）
  db.py            # ~/.config/herdr-app/data/bots.db (SQLite WAL: bots, bot_chats, bot_items, item_links, item_events, suggestions, memory_history)
  driver.py        # OpenCode / Claude / Devin / OMP / Codex / Pi 统一启动、transcript 增量读取、<hc> 解包、foldTurn、blocked 权限框解析
  memory.py        # Per-turn SHA-256 指纹注入 + Tidy-up 无工具整理（checkTidyUpDraft 规则 + 外部 memory_history Undo）
  look_around.py   # 只读巡检调度与 PreToolUse 只读门控 + suggestions 去重落盘
  templates.py     # 中文预置模板包（幕僚长 / 研发工程师 / 代码巡检员 / 值班发布官）
  RULES.md         # 全局 Bot 行为宪章（Worker worktree 铁律、Needs You 协议、防注入铁律）
  AGENTS.md        # CLI 接口文档
mods/
  bots/            # 左侧栏 🤖 Bots T3 风格折叠抽屉（支持悬停防跳序、展开查看 Chat -> Worker worktree 树）
    mod.json
    main.js
    helpers.js
  bot-chat/        # 可拖拽持久化悬浮窗（左：多会话气泡聊天 + @bot 协同；右：可折叠 Bot Home 面板——Needs You 选项按钮卡 / Items / 定时 / 巡检建议 / 记忆回滚）
    mod.json
    main.js
    home-panel.js
```

### 3.3 核心工作流设计（1:1 还原并超越 Orca 体验）

1. **左侧栏 `🤖 Bots` 抽屉（位于 `Spaces` 下方、`Agents` 上方）**
   - 平时紧凑折叠或展示活跃 Bot：头像彩色环、状态灯（橙色 `需你拍板 N` > 蓝色旋转 `工作中` > 绿色 `有新回复` > 空心 `待命`）、一行动态摘要（最新提问 / Worker 进度 / 下次定时）；
   - 展开某个 Bot 可直接看到它的 **`Home Chat`、专项 Topic Chats 以及正在跑的 `Worker worktrees`**（点 Worker 直接跳到真实终端和 `files-md` Diff 面板验收！）；
   - 鼠标悬停在列表上时锁定排序不跳动。

2. **Bot Chat + Bot Home 一体化悬浮窗（`openOverlay` `kind: "window"`, `keep: true`）**
   - **左半区（原生气泡对话）**：
     - 右侧你的消息气泡（`pending` 乐观上屏），左侧 Bot Markdown 回复 + `▸ 已调用 N 个工具` 折叠芯片 + 回合耗时；
     - 底部多行自适应输入框（`↑/↓` 调历史输入，空草稿且运行中时发送按钮自动变 `■ 停止`，支持输入 `@` 呼叫其他 Bot 协同）；
     - 顶栏可一键切换 **Home Chat / 新建专项 Topic Chat**（共享同一套 `SOUL.md` 与 `MEMORY.md`）、切换底层 Agent（OpenCode / Claude / Devin / OMP）与模型、或点 `Peek 终端` 查看底层 PTY。
   - **右半区（可折叠 Bot Home 驾驶舱，对齐 Orca `BotActivityPanel`）**：
     - **`⚠️ 需你拍板 (Needs You)`**：同时展示 `herdr-bot item set --status needs-you --ask '...' --option '...'` 生成的**可点击选项按钮卡片**，以及底层终端 `blocked` 权限审批卡；点选任一按钮自动回邮唤醒 Bot！
     - **`📋 进行中 / 等待中 (Items & Workers)`**：显示当前关联的 `git worktree` Worker 进度与外部等待项（如等待 CI）。
     - **`⏱ 自动化与建议 (Automations & Up Next)`**：显示该 Bot 绑定的 `herdr-sched` 定时任务、`--once --by` 等待器、以及 `Look around` 只读巡检产出的建议卡（点「采纳」填入输入框）。
     - **`🧠 记忆与人设 (SOUL & MEMORY)`**：直接预览/编辑 `SOUL.md`、`MEMORY.md`，查看最近 Tidy-up 变更并支持一键 **Undo**。

3. **Worker 代码隔离闭环（`herdr-bot worker-start`）**
   - 你在聊天窗对「幕僚长」说：“帮我把 `tianji` 的导出接口加上超时重试并补单测”。
   - 「幕僚长」调 `herdr-bot item add` 建卡 → 调 `herdr-bot worker-start --repo ~/company/tianji --branch fix/export-retry --agent opencode --item 1 --spec '...'` → **立刻结束本轮回复你：“已派发独立 worktree Worker 处理，完成后向你汇报”**（它的聊天窗依然空闲可随时聊别的！）。
   - Worker 在独立 worktree 跑完单测后自动 `hc send` 回报「幕僚长」 → 「幕僚长」核对完调 `herdr-bot item set 1 --status needs-you --ask '单测已全绿，是否推送分支并建 PR?' --option '推送并建 PR' --option '我先看下 Diff' --recommended 1` → 左下角亮起橙色提醒，你点一下按钮即收工。

---

## 四、建议分期实施路线（4 个独立可交付阶段）

1. **Phase 1（MVP 核心闭环，建议最先动手）**：
   - `bots/{db.py, driver.py, bot}`（打通 **OpenCode / Claude Code / Devin / OMP** 四大主力 Agent 的隐藏常驻终端、精确 `session_id` 绑定、`<hc>` 解包与增量 transcript 读取）；
   - `mods/tabs-history` 与 `mods/archive` 加入 `herdr.bot` 3 行豁免；
   - 左侧栏 `mods/bots` 抽屉 + `mods/bot-chat` 持久化悬浮聊天窗（含 Home Chat / Topic Chat 切换、`SOUL.md`/`MEMORY.md` 查看编辑、`blocked` 终端权限卡片与 `Peek`、4 个中文初始模板：幕僚长 / 研发工程师 / 代码巡检员 / 自定义）。
2. **Phase 2（`Items / Needs You` 决策卡 + `git worktree` Worker 树）**：
   - 实现 `herdr-bot item`（`needs-you` 可点击 `--option` 按钮卡、`waiting`、乐观锁）+ Bot Home 右侧分屏面板；
   - 实现 `herdr-bot worker-start`（自动建 `git worktree`、父子终端绑定、侧栏嵌套展示 Worker、孤儿结束自动补报、可选同步 `herdr-board`）。
3. **Phase 3（`herdr-sched` 自动化融合 + `Tidy-up` 记忆护栏 + `Look around` 只读巡检）**：
   - 扩展 `sched/engine.py` 支持 `bot` 动作、`fresh` 无痕会话、`--once --by` 截止唤醒、`precheck` SHA 锁定与定时建议审批卡；
   - 落地 Per-turn SHA-256 指纹增量注入、`checkTidyUpDraft` 60 行/20% 记忆整理 + 外部审计 Undo、以及 `PreToolUse` 强制只读巡检建议。
4. **Phase 4（多 Bot 群聊 Room / Bot 间 `question|handoff|status` 邮件 / 手机端桥接）**：
   - `@mention` 群聊房间（代码块/引用剥离、3 轮上限、悬停防跳）与 `Herdr Mobile Relay` / 飞书 / Telegram 薄接入。

---

## 五、拍板清单（定下即可开始 Phase 1 详细设计与编码）

1. **分期节奏**：先按上面的 **Phase 1（单 Bot 多会话悬浮聊天窗 + 四大主力 Agent 打通 + 左侧栏 `Bots` 抽屉 + 中文模板）** 开干，跑顺后再叠 Phase 2 的 `Needs You / Worker worktree`，可以吗？
2. **侧栏摆位**：把 `🤖 Bots` 放在左侧栏 **`Spaces` 下方、`Agents` 上方**（与 Orca 视觉动线一致，折叠时仅 `34px`），还是放在 `Agents` 下方（紧挨刚才的 `已归档`）？
3. **远端 Bot**：Phase 1 是否需要顺手支持创建跑在 `mac-mini` 上的远端 Bot（`bot.json` 里的 `machine: "mac-mini"`），还是先只跑本机 Bot？
