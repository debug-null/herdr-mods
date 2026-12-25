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
```
