# bots — herdr-app 跨机常驻个人 Bot 系统（终端原生）

主数据库位于 `~/.config/herdr-app/data/bots.db`（SQLite WAL），每个 Bot 的人设与记忆位于 `~/.config/herdr-app/bots/<bot_id>/{SOUL.md, MEMORY.md, AGENTS.md, CLAUDE.md, PEERS.md}`。支持本机与 SSH 远端（如 `mac-mini`）运行 OpenCode、Claude Code、Devin、OMP、Codex 与 Pi。

> **Bot 就是终端。** Bot 拥有自己的 Herdr **空间**（工作目录 = Bot 家目录），每个话题是空间里的**真实标签页**，
> Agent CLI 就跑在该标签页的**真实终端**里。对话不再由 mod 画布重绘，消息一律走 Herdr 自己的 `hc send`。

## 对象映射

| Bot 概念 | Herdr 原生对象 |
|---|---|
| Bot | space（名字 = Bot 名，folder = `~/.config/herdr-app/bots/<id>/`） |
| 话题 | 该 space 里的 tab（原生标签栏可见） |
| 会话 | tab 里的 terminal（标签 `herdr.bot=<id>`、`herdr.bot_chat=<chat_id>`） |
| 人设 / 记忆 | `SOUL.md` / `MEMORY.md` / 托管 `AGENTS.md` / `CLAUDE.md`（Agent 自动加载） |
| 给 Bot 发消息 | `hc send <terminal> "<text>"` |
| Bot ↔ Bot | `hc send <对方 terminal>`，地址见 `PEERS.md` |
| 状态 | `agents()` / `terminals()[].status`（Agent 自报 OSC 7501） |

## CLI：`herdr-bot`

已软链至 `~/.local/bin/herdr-bot`：

```bash
# 查看可用模板与已有 Bot
herdr-bot templates [--json]
herdr-bot ls [--json]
herdr-bot show <bot_id> [--json]

# 创建本机或跨机 Bot
herdr-bot create --name "幕僚长" --template chief --agent opencode
herdr-bot create --name "远端巡检" --template inspector --agent omp --machine mac-mini

# 管理同一 Bot 下的多个话题对话（共享 SOUL.md / MEMORY.md）
herdr-bot chat-new <bot_id> --title "鉴权改造专项"
herdr-bot chat-select <bot_id> <chat_id>
herdr-bot chat-archive <bot_id> <chat_id>

# 启动一个真实终端所需的全部参数（直接喂给 space.new / tab.new --argv）
herdr-bot launch <bot_id> [--chat <chat_id>] --json
# 记录话题与真实 space / tab / terminal 的绑定关系
herdr-bot bind <bot_id> --chat <chat_id> --space <sp> --tab <tb> --terminal <t7> --json

# 查看 / 更新人设与记忆（自动刷新托管 AGENTS.md / CLAUDE.md）
herdr-bot persona-get <bot_id> --json
herdr-bot persona-set <bot_id> --memory "# MEMORY..."

# 删除 Bot（安全移入 ~/.config/herdr-app/bots/.trash/）
herdr-bot delete <bot_id>

# 查看/导入 ~/.orca/bots 中已有的 Orca Bot（只复制 SOUL.md / MEMORY.md / memory/ / skills/，不改原目录）
herdr-bot orca-list [--json]
herdr-bot import-orca <orca_id> [--force] --json
herdr-bot import-orca-all --json

# 右侧 Bot 边栏的连接器、记忆维护与自动化计划开关
herdr-bot connector-add <bot_id> --kind feishu|telegram|wecom|slack|github|webhook --name "飞书" --json
herdr-bot connector-update <connector_id> --status connected|disabled|needs_auth --json
herdr-bot connector-remove <connector_id> --json
herdr-bot tidy-memory <bot_id> --json
herdr-bot update <bot_id> --look-around on|off --tidy-memory on|off --json
herdr-bot show <bot_id> [--chat <chat_id>] --json
```

## Herdr GPUI 集成

- `mods/bots`：左侧栏顶部 `Bots` 卡片列表（20 个真实 Orca 吉祥物、真实终端地址、支线话题缩进、导入弹窗、弹簧新建弹窗）。
  点击 Bot = 创建/选中它的**真实空间与标签页**；底部快速发送框 = `hc send`。
  命令：`bots.open` / `bots.exit` / `bots.right` / `bots.tab:<tab>` / `bots.sub:<soul|memory|skills>` /
  `bots.soul-edit:on|off` / `bots.chat-<bot_id>` / `bots.topic:<chat_id>` / `bots.send:<text>` / `bots.activate` /
  `bots.import` / `bots.new` / `bots.bump`。
- `mods/bots/runtime.js`：终端原生运行时（`ensureChatTerminal` / `activateChat` / `sendToChat` / `syncPeers`）。
- `mods/bot-chat`：只剩**右侧 Bot 配置面板**（主页 / 灵魂与记忆 / 连接器 / 话题 / 文件 / 设置 + 42px 活动栏）。
  话题页签列出真实标签页与终端地址，点击即 `tab.select`，新建即 `tab.new`。
- Bot 的空间 / 标签页 / Agent 现在都是真的，因此 **Spaces / Tabs / Agents / 已归档 一律正常显示**，不再隐藏。
