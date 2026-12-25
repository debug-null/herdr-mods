# bots — herdr-app 跨机常驻个人 Bot 系统

主数据库位于 `~/.config/herdr-app/data/bots.db`（SQLite WAL），每个 Bot 的人设与记忆位于 `~/.config/herdr-app/bots/<bot_id>/{SOUL.md, MEMORY.md}`。支持本机与 SSH 远端（如 `mac-mini`）运行 OpenCode、Claude Code、Devin、OMP、Codex 与 Pi。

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

## Herdr GPUI 三栏工作台

- `mods/bots`：左侧栏顶部 `Bots` 卡片列表（20 个真实 Orca 吉祥物、状态徽标、支线话题缩进、导入弹窗、弹簧新建弹窗），同时负责切换布局：Bot 模式显示 `bot-topbar` / `bot-workspace` / `bot-inspector` 并隐藏原项目 `tabs` / `main`；切回普通 Space 时无损恢复。
- `mods/bot-chat`：`mode=topbar` 为多话题标签栏 + `原生对话 / 底层终端` 切换；`mode=workspace` 为全尺寸原生会话画布（工具步骤折叠卡、内联权限审批、自动增高输入托盘、SOUL 感知）；`mode=inspector` 为最右侧 Bot 边栏（主页、灵魂与记忆、连接器、聊天、文件、设置 + 42px 活动栏）；`mode=new-topic` 为新建支线聊天弹窗。
- 后台 `herdr.bot` 终端由 `mods/spaces-icons`、`mods/tabs-history`、`mods/agents`、`mods/archive` 四处无痕隔离。
