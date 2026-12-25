# Herdr Bot Phase 1（跨机单 Bot 闭环）设计规格

## 意图与原因

在 `herdr-mods` 的 `scm` 工作台中落地类 Orca 的常驻个人 Bot 第一阶段（MVP）：让用户可以在左侧栏最上方随时创建和唤醒绑定在**本机或远端机器（如 `mac-mini`）**上的长期个人 Bot，每个 Bot 拥有独立持久化的 `SOUL.md` 与 `MEMORY.md`、支持多个共享记忆的话题对话（Home Chat + Topic Chats），并通过独立可拖拽悬浮聊天窗像即时通讯软件一样异步交互，同时完全不污染现有的项目 `Spaces`、顶栏 `Tabs` 和左下角 `已归档` 抽屉。

## 目标

- **左侧栏最上方入口**：在 `layouts/scm.json` 左侧栏 `brand` 正下方（`Board` 与 `Spaces` 上方）挂载 T3 风格可折叠 `🤖 Bots` 模块（折叠或空状态高 `36px`，展开自适应最高 `210px`，支持悬停防跳序、状态灯、最新回复一行预览与 `+` 新建）。
- **原生跨机运行（`local` + SSH 远端如 `mac-mini`）**：所有 Bot 的主记录（`data/bots.db`）与人设记忆源文件（`bots/<id>/{SOUL.md, MEMORY.md}`）统一保存在本机，远端离线时仍可查看历史消息与编辑人设；远端在线时自动同步身份文件与零依赖 `remote_driver.py`，通过 `hc run --on <machine>` 在远端托管常驻终端并增量拉取对话。
- **主力 Agent 全打通**：首发支持 **OpenCode**、**Claude Code**、**Devin**、**OMP**（并兼容 Codex / Pi），统一处理 `<hc from="...">` 与 `<pasted_content>` 标签剥离及工具调用折叠。
- **完整悬浮聊天体验（`mods/bot-chat`）**：
  - `openOverlay({ kind: "window", key: "bot-chat-<id>", keep: true })` 可拖拽常驻悬浮窗；
  - 支持同一 Bot 下的 **Home 主对话 + 多个专项话题对话（Topic Chats）**（均用精确 `session_id` 绑定，严禁 `--continue` 串台）；
  - 乐观发送气泡（消除 `hc send` 3 秒静默延迟感）、多行输入框（`Enter` 发送、`Shift+Enter` 换行、`↑/↓` 历史回溯、运行中空草稿一键 `■` 中断）；
  - 原生 `blocked` 权限阻塞检测卡片（展示终端尾部提示，支持一键 `terminal.peek` 弹出真实终端处理及标准 `Yes/No` 快捷按键）；
  - 窗口内直接查看与编辑保存 `SOUL.md` / `MEMORY.md`，保存后按 SHA-256 指纹在下一轮对话自动附带变更说明，无需重启进程。
- **4 个中文开箱模板**：`幕僚长`、`研发助手`、`代码巡检员`、`空白自定义`。
- **后台无痕隔离**：不使用 `terminal.park`（避免杀死 `--no-parent` 终端）；采用专用后台 Space + `tab.settle`，并在 `mods/spaces-icons`、`mods/tabs-history`、`mods/archive` 中对 `herdr.bot` 终端与承载 Space 做完全隐藏/豁免。

## 非目标（按用户决策明确排除或延后）

- **不做 `git worktree` Worker 自动派生**（用户明确指定最后再考虑，未来若做也必须作为显式可选项）。
- Phase 1 不包含多 Bot 群聊房间（Room `@mention`）、后台定时任务融合、夜间自动 LLM 记忆压缩（Tidy-up）与外部 IM（飞书/Slack/Telegram）接入。

## 反目标

- **后台 Bot 终端绝不能污染用户的项目 `Spaces` 列表、顶栏 `Tabs` 标签条或左下角 `📦 已归档` 抽屉**。
- **绝不因监听 SQLite 目录触发 `.db-shm` 进程风暴**（跨 Mod 状态同步统一走 `shared("bots.version")`）。
- **远端机器（如 `mac-mini`）断连或超时时，绝不能卡死左侧栏或阻塞本地查看/编辑 Bot**。
- **绝不使用 `--continue` 恢复 Bot 会话**（防止同一 Bot 目录下不同 Topic Chat 互相串台）。

## 实现方案对比与选型

1. **方案 A（未选）：移植改造 `meengi07/herdr-bots`**
   - 原因：不支持 OpenCode / Devin / OMP，不支持跨机（源码写死过滤掉含 `/` 的远端终端），且强依赖替换整套布局和 `launchd`。
2. **方案 B（未选）：不留常驻终端，每次发消息临时跑 `claude -p / opencode --prompt` 单轮命令**
   - 原因：每次冷启动 MCP 与上下文极慢（5~15 秒），且无法保留交互式 TUI 状态与 `terminal.peek` 接管能力。
3. **方案 C（选定）：本机 SQLite 主控 + 跨机同步 `remote_driver.py` + 隐藏常驻 `hc` 终端 + `mods/bots`（左上方抽屉）& `mods/bot-chat`（持久化悬浮窗）**
   - 优势：响应快、跨机离线韧性强、通吃全部主力 Agent、与现有 `scm` 模块零冲突。

## 模块与数据设计

### 1. 目录与文件结构

```text
bots/
  bot                # Python CLI（软链 ~/.local/bin/herdr-bot：create/ls/show/start/stop/send/chats/transcript/set-soul/set-memory）
  db.py              # ~/.config/herdr-app/data/bots.db (SQLite WAL)
  remote_driver.py   # 零依赖 Python 3.9+ 单文件驱动（可同步至远端）：启动 Agent、读取增量 transcript、剥离 <hc> 标签、抓取 blocked 终端询问
  templates.py       # 4 套中文初始模板（幕僚长 / 研发助手 / 代码巡检员 / 空白自定义）
  RULES.md           # 全局共享基础规则（不含强制 worktree 要求）
  AGENTS.md          # CLI 说明文档
mods/
  bots/              # 左侧栏最上方 🤖 Bots 折叠抽屉 + 新建 Bot 弹窗
    mod.json
    main.js
    helpers.js
  bot-chat/          # 可拖拽悬浮聊天窗（对话 / Topic Chats / 人设记忆编辑 / 权限阻塞处理）
    mod.json
    main.js
    helpers.js
```

联动微调（每处 ≤ 5 行）：
- `layouts/scm.json`：在 `sidebar.children` 中 `brand` 之后、`board-entry` 之前插入 `bots-shelf`；
- `mods/spaces-icons/main.js`：隐藏内部承载空间 `__herdr_bots__`（或 `shared("bots.spaces")` 中的空间 ID）；
- `mods/tabs-history/main.js`：过滤掉 `terminals()` 中带 `labels["herdr.bot"]` 的后台 Tab；
- `mods/archive/controller.js`：跳过带 `labels["herdr.bot"]` 的终端，不写入归档。

### 2. SQLite Schema（`~/.config/herdr-app/data/bots.db`）

```sql
CREATE TABLE IF NOT EXISTS meta (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS bots (
  id             TEXT PRIMARY KEY,       -- slug: a-z0-9- (max 20)
  name           TEXT NOT NULL,          -- 中文显示名（如「幕僚长」）
  avatar         TEXT NOT NULL DEFAULT '🤖',
  color          TEXT NOT NULL,          -- Okabe-Ito 调色板
  machine        TEXT,                   -- NULL=本机, 或 'mac-mini' 等
  agent          TEXT NOT NULL,          -- 'opencode' | 'claude' | 'devin' | 'omp' | 'codex' | 'pi'
  model          TEXT,                   -- 可选模型覆盖
  effort         TEXT,                   -- 可选推理强度
  template_id    TEXT,
  active_chat_id TEXT NOT NULL,          -- 当前默认打开的 chat_id
  sidebar_order  INTEGER NOT NULL DEFAULT 0,
  last_read_at   INTEGER NOT NULL DEFAULT 0,
  created_at     INTEGER NOT NULL,
  updated_at     INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS bot_chats (
  id                TEXT PRIMARY KEY,    -- 'home-<bot>' 或 'ch-<hex>'
  bot_id            TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
  title             TEXT NOT NULL,       -- '主对话' 或话题名
  is_home           INTEGER NOT NULL DEFAULT 0,
  agent             TEXT NOT NULL,
  model             TEXT,
  effort            TEXT,
  session_id        TEXT,                -- 锁定的底层 Agent session_id
  transcript_ref    TEXT,                -- transcript 路径或 opencode:db:sid
  terminal_name     TEXT NOT NULL,       -- hc 终端唯一名: bot-<bot>-<short>
  soul_sha          TEXT,                -- 该会话上次已感知的 SOUL.md SHA-256
  memory_sha        TEXT,                -- 该会话上次已感知的 MEMORY.md SHA-256
  last_preview      TEXT,                -- 最后一条回复的一句话摘要
  last_activity_at  INTEGER NOT NULL,
  archived          INTEGER NOT NULL DEFAULT 0,
  created_at        INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS transcript_cache (
  chat_id       TEXT PRIMARY KEY REFERENCES bot_chats(id) ON DELETE CASCADE,
  messages_json TEXT NOT NULL,           -- 缓存最近 120 条解析后消息，供远端离线时秒开查看
  updated_at    INTEGER NOT NULL
);
```

### 3. 核心运行与跨机同步流

1. **创建 Bot（`herdr-bot create`）**：
   - 写入 `bots` 与默认 `home-<id>` 行（`bot_chats`），在本机 `~/.config/herdr-app/bots/<id>/` 生成 `SOUL.md`、`MEMORY.md`（若不存在）以及托管的 `AGENTS.md`、`CLAUDE.md`、`bot.json`，设置初始 `soul_sha` / `memory_sha`。
2. **启动与发送消息（`herdr-bot send <bot> --chat <chat_id> --text-file -`）**：
   - 检查目标 `machine` 是否在线；若为远端，先把 `remote_driver.py` 与该 Bot 的 `{AGENTS.md, CLAUDE.md, SOUL.md, MEMORY.md}` 增量同步（按 SHA-256 跳过未变文件）到远端 `~/.config/herdr-app/bots/<id>/`。
   - 比对当前 `SOUL.md` / `MEMORY.md` 的 SHA-256 与 `bot_chats.{soul_sha, memory_sha}`：若用户在 UI 里改过人设或记忆，自动在消息前拼上 `[系统提示：你的 SOUL.md / MEMORY.md 已更新为最新状态，请参考]` 与变更块，并更新记录的哈希。
   - 若该 `chat_id` 对应的 `hc` 终端（`terminal_name`）未处于 `live`：
     - 确保该机器的隐藏承载 Space 存在（记录于 `shared("bots.spaces")`），调用 `hc run --bg --keep --no-parent [--on machine] --name <terminal_name> --label herdr.bot=<bot_id> --label herdr.bot_chat=<chat_id> --label herdr.space=<hidden_space> --cwd <bot_home> ...` 启动对应 Agent（有 `session_id` 则精确 `--resume/--session`，新建且支持预分配 UUID 的如 Claude 则传 `--session-id <uuid>`，OpenCode/Devin 则在首轮落盘后由 `remote_driver.py` 精确回填锁定 `session_id`！），并对生成的后台 Tab 调 `tab.settle`。
   - 通过 `hc send` 投递文本。
3. **增量读取与离线缓存（`herdr-bot transcript <bot> [--chat <id>]`）**：
   - 调用本机或远端 `remote_driver.py` 读取该 `chat_id` 绑定的 transcript（自动剥离 `<hc from="...">` 与 `<pasted_content>`，聚合连续 assistant 工具调用为 `{ role, text, tools: [{name, detail}], time }`），同时刷新本地 `transcript_cache` 与 `bot_chats.last_preview`。
   - 若远端离线，直接返回 `transcript_cache` 中的缓存消息并标记 `offline: true`。

## 验证策略

- **Python 单元测试**：覆盖 `bots/db.py`（Bot/Topic Chat CRUD、SHA-256 变更检测、离线缓存）、`bots/remote_driver.py`（`<hc>` 与 `<pasted_content>` 标签剥离、OpenCode/Claude/Devin/OMP 启动参数生成与 transcript 解析、`blocked` 询问框解析与 Python 3.9 兼容性）、`bots/templates.py`。
- **Node 仿真测试**：覆盖 `mods/bots/helpers.js`（侧栏高度计算、悬停排序冻结、跨机离线状态展示）与 `mods/bot-chat/helpers.js`（乐观 `pending` 消息消重、工具芯片折叠模型），以及 `mods/archive` 对 `herdr.bot` 终端的豁免测试。
- **真机端到端验证**：在 `scm` 布局下用 `herdr-app check` 校验所有修改 Mod，真实创建一个 Bot、打开悬浮聊天窗发送消息完成一轮真实对话、切换编辑 `SOUL.md`、验证后台终端绝不出现在 `Spaces` / `Tabs` / `已归档` 中，并截图验收。
