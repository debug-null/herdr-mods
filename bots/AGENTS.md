# bots — herdr-app 常驻个人 Bot 系统

**一个 Bot = 固定名字 + SOUL.md / MEMORY.md + 一个主终端。** Bot 不再有话题、聊天驱动或连接器；
对话就是 Bot 家目录下那个真实终端里跑的 Agent CLI（`home-<bot_id>`），协作由 `bots/collab.py` 负责。

- 主库：`~/.config/herdr-app/data/bots.db`（SQLite WAL）
- Bot 家目录：`~/.config/herdr-app/bots/<bot_id>/`，内含 `SOUL.md`、`MEMORY.md`（人设与记忆，可手改）
  和托管文件 `AGENTS.md` / `CLAUDE.md` / `bot.json`（由 `db.write_bot_home` 重写，勿手改）
- 主终端标签：`herdr.bot=<id>`；协作还用到 `herdr.bot_from` / `bot_wait`（问答配对）、
  `herdr.bot_owner` / `bot_title` / `bot_state`（支线状态）

## CLI：`herdr-bot`（已软链至 `~/.local/bin/herdr-bot`）

```bash
# 管理
herdr-bot templates | ls | bundle [--json]          # 模板 / Bot 列表 / 一次打包
herdr-bot show <bot_id> [--json]                    # Bot 详情 + 人设 + 文件清单
herdr-bot create --name "幕僚长" --template chief --agent opencode [--machine mac-mini]
herdr-bot update <bot_id> [--name/--agent/--model/--effort/--avatar/--color/--machine]
herdr-bot delete <bot_id>                           # 移入 bots/.trash/，可恢复
herdr-bot mark-read <bot_id>
herdr-bot persona-get <bot_id> [--json]
herdr-bot persona-set <bot_id> [--soul/--memory/--stdin-json]
herdr-bot tidy-memory <bot_id>                      # MEMORY.md 去重，重复项归档 memory/archive.md
herdr-bot orca-list | import-orca <id> [--force] | import-orca-all   # 导入 ~/.orca/bots

# 协作（实现在 bots/collab.py；目前只支持本机 Bot，machine 非空会报错）
herdr-bot open <bot> [--focus]                      # 打开主终端，没启动就启动并接回原会话
herdr-bot peers                                     # 各 Bot 名字、职责、状态
herdr-bot ask <bot> "<问题>"                         # 问另一个 Bot；文本用 - 表示从 stdin 读
herdr-bot reply <bot> "<答案>"                       # 回复提问（只能在 Bot 自己的终端里用）
herdr-bot spawn --title "短标题" [--cwd 项目路径] [--write] "<完整任务>"   # 派支线
herdr-bot follow <标题或地址> "<补充>"               # 给还开着的支线补充要求 / 返工
herdr-bot tasks                                     # 还开着的支线和状态
herdr-bot report [--blocked] [--option "选项"] "<结论>"   # 支线回报（只能在支线终端里用）
herdr-bot answer <log_id> "<答复>"                  # 回答支线带选项的提问（界面上也能点）
herdr-bot restart <bot>                             # 重启 Bot 主终端，接着原会话，让新 MCP / 模型生效
herdr-bot sync                                      # 把各 Bot 当前会话 id 记回库
herdr-bot refresh                                   # 重写所有 Bot 的托管文件

# 这个 Bot 自己的 MCP 与定时任务（记录在库 / Bot 家目录，不影响别的 Bot）
herdr-bot mcp ls <bot>                              # 列出自有 MCP（含 enabled 状态）
herdr-bot mcp add <bot> [--name 名字] "<https://… 或 启动命令>"   # 例如 "KEY=x npx -y some-server"
herdr-bot mcp on|off|rm <bot> <名字>
herdr-bot schedule ls <bot>
herdr-bot schedule add <bot> [--cron "分 时 日 月 周" | --daily "HH:MM"] "<要做的事>"
herdr-bot schedule rm <bot> <job_id>
```

## 支线规则

- **Bot 是管家，支线是独立 Agent**：支线是另开的终端里的完整 Agent CLI，不是 Bot 自带的 subagent。写代码、排查类的活自动派，小事 Bot 自己做；Bot 的 `skills/` 清单随任务附给支线。规则写在 `db.collab_section`。
- **默认只读**；主人要求修改代码时加 `--write`。同一项目同时只允许一个 `--write` 支线。
- 支线看不到主对话，`task` 里要写完整目标、范围和验收标准；`--cwd` 必须是项目目录，不能是 Bot 家目录。
- 完成后支线自己跑一次 `herdr-bot report "…"`，卡住用 `--blocked`，回报即结束、不等待。
- `ask` / `reply` / `spawn` 在 Bot 终端里运行时按 `HC_TERMINAL_ID` 自动识别身份；`spawn` 也可用 `--owner` 显式指定派发者。
