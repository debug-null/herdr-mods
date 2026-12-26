# memory — Herdr 共享记忆库（Alma 1:1 Phase 1）

默认根目录：`~/.config/herdr-app/memory/`（可通过 `HERDR_MEMORY_DIR` 覆盖）。第一期不包含向量/全文检索。

## 目录结构

```
~/.config/herdr-app/memory/
├── USER.md                # 主人画像（项目根目录有 USER.md 时优先覆盖全局）
├── MEMORY.md              # 跨 Bot / 跨项目共享长期记忆
├── memory/YYYY-MM-DD.md   # 按日笔记（注入上下文时只读今天 + 昨天）
├── people/<name>.md       # 人物档案（按需读取，不自动注入）
└── memory.db              # SQLite WAL：memories / memory_archive / memory_sleep_runs / project_cards / reference_links
```

## CLI：`herdr-mem`（软链至 `~/.local/bin/herdr-mem`）

```bash
herdr-mem init | stats [--json]
herdr-mem context [--cwd DIR] [--bot ID]
herdr-mem user show|set "<text>"|path
herdr-mem people ls|show <name>|set <name> "<text>"|append <name> "<text>"|rm <name>
herdr-mem note [YYYY-MM-DD] [--bot ID] [--append "<text>"]
herdr-mem add "<content>" [--project P|--cwd DIR] [--bot ID] [--permanent|--temporary] [--ttl-days N] [--importance 1..5] [--tags a,b]
herdr-mem ls [--project P|--cwd DIR] [--bot ID] [--scope global|project|bot] [--limit N]
herdr-mem get <id> | rm <id> [--reason R] | archive [--limit N] | restore <id>
herdr-mem sleep [--ttl-days 30] [--archive-days 30]
herdr-mem card ls|show|propose --reason "..." [--brief "..."] [--focus "..."] [--cwd DIR|--project P]
herdr-mem card set|confirm|reject [--cwd DIR|--project P]   # 仅限主人终端，Agent 终端拒绝
herdr-mem pin ls|add <uri> [--label L]|rm <uri> [--cwd DIR|--project P]
herdr-mem ref link <from_uri> <to_uri> [--label L] | unlink | backlinks <uri> | outlinks <uri> | related <uri>
herdr-mem mcp   # 启动 stdio MCP JSON-RPC 2.0 Server
```

## 挂载 MCP 给任意 Bot / Agent

```bash
herdr-bot mcp add <bot_id> --name herdr-mem "herdr-mem mcp"
```
