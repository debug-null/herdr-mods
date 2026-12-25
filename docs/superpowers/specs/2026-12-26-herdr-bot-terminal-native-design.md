# Herdr Bot 终端原生架构设计（v2）

> 取代 `2026-12-25-herdr-bot-phase1-design.md` 中的「悬浮聊天窗 / 画布」部分。
> 核心结论：**Bot 不是界面，Bot 就是终端。**

## 1. 问题

Phase 1 + Orca 三栏版把 Bot 做成了「界面」：

- `mods/bot-chat` 的 `workspace` 模式用 GPUI 画布重绘了一份聊天记录；
- 真正的 Agent 跑在一个**隐藏**的 `hc run --bg --no-parent` 终端里（标签 `herdr.bot`）；
- 该终端被 `mods/spaces-icons` / `mods/tabs-history` / `mods/agents` / `mods/archive` 四处「无痕隔离」。

用户点 Bot 之后「它好像不显示，弹出的内容好像是在另外一个纯终端里出来的」——因为它**真的**在另一个纯终端里。
这套结构「形似而不能用」：对话是二手重绘，权限审批要靠 `hc keys` 猜光标，跨机要额外同步 driver，
Agent 之间无法用 Herdr 自己的消息通道通信。

## 2. 原则

> 盒子本身就是终端的，不应该把它改成界面的。

Herdr 已经有一套原生的「空间 / 标签 / 终端 / 消息传递 / Agent」模型。Bot 应该落在这套模型里，而不是在旁边另造一套。

Herdr 官方对象与 Bot 概念的映射：

| Bot 概念 | Herdr 原生对象 | 说明 |
|---|---|---|
| Bot | **space** | 名字 = Bot 名；`folder` = Bot 家目录 `~/.config/herdr-app/bots/<id>/` |
| 话题对话 | **tab** | Bot space 里的真实标签页，原生标签栏可见可切换 |
| 一轮会话 | **terminal** | 真实终端，跑 Bot 的 Agent CLI，cwd = Bot 家目录 |
| 人设 / 记忆 | Bot 家目录文件 | `SOUL.md` / `MEMORY.md` / `AGENTS.md` / `CLAUDE.md` / `skills/` / `memory/` |
| 给 Bot 发消息 | `hc send <terminal> "<text>"` | Herdr 自己的消息传递 |
| Bot ↔ Bot 通信 | `hc send <对方 terminal>` | Agent 间通信，`<hc from="t7 name">` 回执 |
| Bot 状态 | `agents()` / `terminals()[].status` | Agent 自报 OSC 7501 状态，原生可信 |

因为 Agent 的 cwd 就是 Bot 家目录，`AGENTS.md`（OpenCode / Codex / Pi / OMP）与 `CLAUDE.md`（Claude Code）
会被 Agent **自动加载**——人设与记忆天然在终端上下文里，不需要再往首条消息里「注入人格」。

## 3. 架构

### 3.1 空间模型

- **Bot = space**：`space.new {name: Bot 名, folder: Bot 家目录, argv: [Agent CLI]}`。
  Herdr 自己给终端打 `herdr.space=<id>` / `herdr.tab=<id>` 标签并接管保活。
- **话题 = tab**：`tab.new {space: <bot space>, name: 话题标题, folder: Bot 家目录, argv: [Agent CLI]}`。
- **绑定**：创建后用 `hc label <terminal> herdr.bot=<bot_id> herdr.bot_chat=<chat_id>` 打标，
  这样 `terminals()` 里一次查询就能反查「哪个终端属于哪个 Bot 的哪个话题」，
  应用重启后依然有效（标签在 core 侧持久）。同时把 `space_id / tab_id / terminal_addr` 落库。

### 3.2 交互

| 用户动作 | 实现 |
|---|---|
| 点左栏 Bot | 找到（或创建）该 Bot 的 space + home tab → `space.select` + `tab.select` → **主区出现真实终端** |
| 点左栏话题 | `tab.select` 该真实标签页 |
| 话题「+」 | `tab.new`（真标签页），不是 overlay 弹窗 |
| 左栏快速发送 | `hc send <该 Bot 活终端> "<文本>"`（Herdr 原生消息传递） |
| 切到别的 Space | 正常切；Bot 的终端仍在后台活着（Herdr 自己的保活） |

### 3.3 Agent ↔ Agent 通信

每个 Bot 家目录新增托管文件 `PEERS.md`：

```markdown
# Bot 同行目录（系统托管）
- 天问 (codebridge) — 终端 t7b — 空间 幕僚长/主对话
- 幕僚长 (chief) — 终端 t4g — 空间 幕僚长/主对话
```

`AGENTS.md` 里追加托管小节：

```markdown
## Bot 间通信（系统托管）
- 用 `hc send <终端地址> "消息"` 给其他 Bot 发消息；地址见同目录 `PEERS.md`。
- 对方回执形如 `<hc from="t7 name">…</hc>`，读到后按同样方式回复。
- 只有主人明确要求时才主动联系其他 Bot。
```

同行目录在 Bot 集合或在线状态变化时刷新（本地直写，远端走 `exec on: machine`）。

### 3.4 布局（`layouts/scm.json`）

```
sidebar : brand / bots-shelf / board-entry / spaces / agents / archive / footer / tools
work    : tabs(原生标签栏) / work-body[ main(真实终端) | panel[ files routing history web actions images bot-inspector ] ] / status
```

**删除** `bot-topbar`、`bot-workspace` 两个节点（原画布与话题标签栏）。
`bot-inspector` 保留在右侧面板栈中，作为 Bot 的**配置面板**（人设 / 记忆 / 连接器 / 文件 / 设置），
不再承担任何对话渲染。

### 3.5 删除的东西

- `mods/bot-chat` 的 `workspace`（假画布）、`topbar`（假话题栏）、`new-topic`（假弹窗）三种模式；
- `mods/bot-chat/runtime.js` 里基于隐藏 `hc run --no-parent` 的终端拉起与转录抓取；
- 四处「无痕隔离」补丁（`spaces-icons` / `tabs-history` / `agents` / `archive`）：
  Bot 的 space / tab / agent 现在都是真的，应该正常显示。

## 4. 数据模型

`bot_chats` 新增三列（自动迁移）：

| 列 | 含义 |
|---|---|
| `space_id` | 该话题所在的 Herdr space id |
| `tab_id` | 该话题所在的 Herdr tab id |
| `terminal_addr` | 该话题绑定的终端地址（本地 `t7`，远端 `host/t7`） |

`bots.bot`（即 `herdr-bot`）新增两个子命令：

- `herdr-bot launch <bot_id> [--chat <chat_id>] --json`
  → `{home, argv, session_id, agent, machine, chat_id}`。`argv` 是可直接交给
  `space.new` / `tab.new` 的 Agent 启动参数：新会话预分配 session id
  （`claude --session-id <uuid>`、`opencode --session <uuid>`），旧会话用续跑参数。
- `herdr-bot bind <bot_id> --chat <chat_id> --space <id> --tab <id> --terminal <addr> --json`
  → 落库绑定关系。

## 5. 验收标准

1. 点左栏 Bot → 主区出现**真实终端**（Agent TUI），能直接打字交互；
2. 话题是**真实标签页**，出现在原生标签栏，可切换、可关闭；
3. 快速发送走 `hc send`，Agent 在真实终端里收到并回复；
4. 两个 Bot 之间可用 `hc send` 互发消息，终端内可见回执；
5. Bot 的 space / tab / agent 正常出现在 Spaces / Tabs / Agents 中（不再是隐藏后台进程）；
6. 退出 Bot 视图后普通 Space 的终端、标签、面板完全不受影响；
7. 41 个 Python 测试与 Node 测试全部通过，`herdr-app check` 通过。

## 6. 非目标

- 连接器的真实 OAuth / 平台桥接（仍然只是本地配置管理）；
- Bot 之间的自动编排（本次只提供通道与目录，不做调度）；
- 跨机 Bot 的远程 driver 同步链路暂时保留，但主链路改为 Herdr 原生 space/tab。
