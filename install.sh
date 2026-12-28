#!/usr/bin/env bash
# install.sh — 一键安装 / 同步全套 Herdr Desktop Mods、主题、CLI 与 Agent Skills
# 安全幂等：自动备份已有 keys.json / scm.json，且绝不覆盖已有的 jobs.json / tasks.json / prompts.json。
set -euo pipefail

SRC="$(cd "$(dirname "$0")" && pwd)"
APP="${HERDR_APP_HOME:-$HOME/.config/herdr-app}"
TS="$(date +%Y%m%d-%H%M%S)"
WITH_SETTINGS=0

for arg in "$@"; do
  case "$arg" in
    --with-settings) WITH_SETTINGS=1 ;;
  esac
done

echo "==> 目标目录: $APP"
mkdir -p "$APP/mods" "$APP/layouts" "$APP/themes" "$APP/sched" "$APP/board" "$APP/archive" "$APP/bots" "$APP/memory" "$APP/mobile" "$APP/data" "$APP/reflections/digests" "$HOME/.local/bin"

# 1. Backup existing scm.json & keys.json if present
[ -f "$APP/layouts/scm.json" ] && cp "$APP/layouts/scm.json" "$APP/layouts/scm.json.bak-$TS"
[ -f "$APP/keys.json" ] && cp "$APP/keys.json" "$APP/keys.json.bak-$TS"

# Keep only the 5 newest timestamped backups of each (hand-named ones are left alone)
for f in "$APP/layouts/scm.json" "$APP/keys.json"; do
  ls -1 "$f".bak-[0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9]-[0-9][0-9][0-9][0-9][0-9][0-9] 2>/dev/null \
    | sort -r | tail -n +6 | while IFS= read -r old; do rm -f "$old"; done || true
done

# 2. Sync mods, layouts, themes
echo "==> 同步 mods / layouts / themes..."
rsync -a --exclude='gpui-kit.d.ts' --exclude='jsconfig.json' --exclude='__pycache__' --exclude='*.pyc' --exclude='.DS_Store' \
  "$SRC/mods/" "$APP/mods/"
cp "$SRC/layouts/scm.json" "$APP/layouts/scm.json"
rsync -a "$SRC/themes/" "$APP/themes/"
cp "$SRC/keys.json" "$APP/keys.json"

if [ "$WITH_SETTINGS" = "1" ] || [ ! -f "$APP/settings.json" ]; then
  cp "$SRC/settings.json" "$APP/settings.json"
fi

# 3. Prompts default seed (preserve user edits if already present)
if [ ! -f "$APP/prompts.json" ] && [ -f "$SRC/prompts.json" ]; then
  cp "$SRC/prompts.json" "$APP/prompts.json"
fi

# 4. Backend CLIs & engines (preserve jobs.json / tasks.json / reflections/*.md)
echo "==> 同步 sched / board / reflections 引擎与 CLI..."
cp "$SRC/sched/engine.py" "$SRC/sched/sched" "$SRC/sched/AGENTS.md" "$APP/sched/"
chmod +x "$APP/sched/engine.py" "$APP/sched/sched"
[ -f "$APP/sched/jobs.json" ] || printf '{\n  "jobs": []\n}\n' > "$APP/sched/jobs.json"

cp "$SRC/board/board" "$SRC/board/AGENTS.md" "$APP/board/"
chmod +x "$APP/board/board"
[ -f "$APP/board/tasks.json" ] || printf '{\n  "version": 1,\n  "tasks": []\n}\n' > "$APP/board/tasks.json"

cp "$SRC/reflections/reflect.py" "$SRC/reflections/prompt.md" "$APP/reflections/"
chmod +x "$APP/reflections/reflect.py"

cp "$SRC/archive/archive" "$SRC/archive/db.py" "$SRC/archive/resolve.py" "$SRC/archive/AGENTS.md" "$APP/archive/"
chmod +x "$APP/archive/archive" "$APP/archive/resolve.py"

cp "$SRC/bots/bot" "$SRC/bots/db.py" "$SRC/bots/templates.py" "$SRC/bots/collab.py" "$SRC/bots/extras.py" "$SRC/bots/RULES.md" "$SRC/bots/AGENTS.md" "$APP/bots/"
chmod +x "$APP/bots/bot"

echo "==> 同步 memory (Herdr 共享记忆库 / 夜间整理 / MCP Server)..."
cp "$SRC/memory/store.py" "$SRC/memory/dream.py" "$SRC/memory/mcp_server.py" "$SRC/memory/herdr-mem" "$SRC/memory/AGENTS.md" "$APP/memory/"
chmod +x "$APP/memory/herdr-mem"

# Seed daily 03:00 Memory Sleep job idempotently (preserve all existing jobs)
python3 - "$APP/sched/jobs.json" "$HOME/.local/bin/herdr-mem" <<'PY'
import json, os, sys
jobs_path, cli_bin = sys.argv[1], sys.argv[2]
try:
    with open(jobs_path, "r", encoding="utf-8") as fh:
        data = json.load(fh)
    if not isinstance(data.get("jobs"), list):
        data["jobs"] = []
except (OSError, ValueError):
    data = {"jobs": []}
if not any(j.get("id") == "memory-sleep" for j in data["jobs"] if isinstance(j, dict)):
    data["jobs"].append({
        "id": "memory-sleep",
        "name": "夜间记忆整理",
        "enabled": True,
        "schedule": {"cron": "0 3 * * *"},
        "action": {
            "type": "exec",
            "cmd": f"{cli_bin} sleep --dream --trigger scheduled --if-due",
        },
        "timeout_sec": 300,
        "notify": "always",
    })
    tmp = f"{jobs_path}.tmp.{os.getpid()}"
    with open(tmp, "w", encoding="utf-8") as fh:
        json.dump(data, fh, ensure_ascii=False, indent=2)
        fh.write("\n")
    os.replace(tmp, jobs_path)
PY

echo "==> 同步 mobile (Herdr Mobile / Alma Relay 桥接与 PWA)..."
rsync -a --exclude='config.json' --exclude='logs' --exclude='.DS_Store' \
  "$SRC/mobile/" "$APP/mobile/"
chmod +x "$APP/mobile/herdr-mobile" "$APP/mobile/run-node.sh" "$APP/mobile/cli.mjs" "$APP/mobile/relay-deploy/verify-relay.mjs"

# 5. Symlink CLIs into ~/.local/bin
ln -sfn "$APP/sched/sched" "$HOME/.local/bin/herdr-sched"
ln -sfn "$APP/board/board" "$HOME/.local/bin/herdr-board"
ln -sfn "$APP/reflections/reflect.py" "$HOME/.local/bin/herdr-reflect"
ln -sfn "$APP/archive/archive" "$HOME/.local/bin/herdr-archive"
ln -sfn "$APP/bots/bot" "$HOME/.local/bin/herdr-bot"
ln -sfn "$APP/memory/herdr-mem" "$HOME/.local/bin/herdr-mem"
ln -sfn "$APP/mobile/herdr-mobile" "$HOME/.local/bin/herdr-mobile"

# 6. Install & symlink Agent Skills across Claude / Cursor / Codex
echo "==> 同步 Agent Skills (herdr-sched / herdr-board / herdr-mem)..."
mkdir -p "$HOME/.agents/skills" "$HOME/.claude/skills" "$HOME/.cursor/skills" "$HOME/.codex/skills"
for sk in herdr-sched herdr-board herdr-mem; do
  if [ -d "$SRC/skills/$sk" ]; then
    mkdir -p "$HOME/.agents/skills/$sk"
    cp "$SRC/skills/$sk/SKILL.md" "$HOME/.agents/skills/$sk/SKILL.md"
    ln -sfn "../../.agents/skills/$sk" "$HOME/.claude/skills/$sk"
    ln -sfn "../../.agents/skills/$sk" "$HOME/.cursor/skills/$sk"
    ln -sfn "../../.agents/skills/$sk" "$HOME/.codex/skills/$sk"
  fi
done

echo "==> 完成！请确认 Herdr 已切换到 scm 布局（⌘⇧L）。"
