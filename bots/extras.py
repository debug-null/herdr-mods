"""What a bot has besides its persona: a work log, its own MCP servers, its schedule."""

from __future__ import annotations

import json
import os
import re
import shlex
import shutil
import sqlite3
import subprocess
from typing import Any

try:
    from bots import db  # type: ignore
except ImportError:  # pragma: no cover - standalone CLI layout
    import db  # type: ignore

LOG_KEEP = 100
NAME_RE = re.compile(r"[^A-Za-z0-9_-]+")


# ── Work log ──


def ensure_log(conn: sqlite3.Connection) -> None:
    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS bot_log (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          bot_id TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
          kind TEXT NOT NULL,
          title TEXT NOT NULL,
          state TEXT NOT NULL,
          summary TEXT NOT NULL DEFAULT '',
          options TEXT NOT NULL DEFAULT '[]',
          cwd TEXT,
          terminal TEXT,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        )
        """
    )


def log_add(
    conn: sqlite3.Connection,
    bot_id: str,
    kind: str,
    title: str,
    *,
    state: str = "working",
    summary: str = "",
    cwd: str | None = None,
    terminal: str | None = None,
) -> int:
    ensure_log(conn)
    ts = db.now_ms()
    with conn:
        cur = conn.execute(
            "INSERT INTO bot_log (bot_id, kind, title, state, summary, cwd, terminal, created_at, updated_at)"
            " VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
            (bot_id, kind, title, state, summary, cwd, terminal, ts, ts),
        )
        conn.execute(
            "DELETE FROM bot_log WHERE bot_id = ? AND id NOT IN"
            " (SELECT id FROM bot_log WHERE bot_id = ? ORDER BY id DESC LIMIT ?)",
            (bot_id, bot_id, LOG_KEEP),
        )
    return int(cur.lastrowid or 0)


def log_task_state(
    conn: sqlite3.Connection,
    terminal: str,
    state: str,
    summary: str | None = None,
    options: list[str] | None = None,
) -> None:
    """Moves the newest entry of a side task's terminal on."""
    ensure_log(conn)
    with conn:
        conn.execute(
            "UPDATE bot_log SET state = ?, summary = COALESCE(?, summary), options = ?, updated_at = ?"
            " WHERE id = (SELECT id FROM bot_log WHERE terminal = ? AND kind = 'task' ORDER BY id DESC LIMIT 1)",
            (state, summary, json.dumps(options or [], ensure_ascii=False), db.now_ms(), terminal),
        )


def log_list(conn: sqlite3.Connection, bot_id: str, limit: int = 30) -> list[dict[str, Any]]:
    ensure_log(conn)
    rows = conn.execute(
        "SELECT * FROM bot_log WHERE bot_id = ? ORDER BY updated_at DESC LIMIT ?", (bot_id, limit)
    ).fetchall()
    return [{**dict(r), "options": json.loads(r["options"] or "[]")} for r in rows]


def log_recent(conn: sqlite3.Connection, limit: int = 30) -> list[dict[str, Any]]:
    ensure_log(conn)
    rows = conn.execute(
        """
        SELECT l.*, b.name AS bot_name
        FROM bot_log l
        LEFT JOIN bots b ON b.id = l.bot_id
        ORDER BY l.updated_at DESC
        LIMIT ?
        """,
        (limit,),
    ).fetchall()
    return [{**dict(r), "options": json.loads(r["options"] or "[]")} for r in rows]


def log_get(conn: sqlite3.Connection, log_id: int) -> dict[str, Any] | None:
    ensure_log(conn)
    row = conn.execute("SELECT * FROM bot_log WHERE id = ?", (log_id,)).fetchone()
    return dict(row) if row else None


def log_delete_bot(conn: sqlite3.Connection, bot_id: str) -> None:
    ensure_log(conn)
    with conn:
        conn.execute("DELETE FROM bot_log WHERE bot_id = ?", (bot_id,))


# ── MCP servers of one bot: `<home>/mcp.json`, written out in each agent's own format ──


def _mcp_path(home: str) -> str:
    return os.path.join(home, "mcp.json")


def mcp_list(home: str) -> list[dict[str, Any]]:
    try:
        return list(json.loads(db._read_text(_mcp_path(home), "[]")))
    except ValueError:
        return []


def _write_private(path: str, data: Any) -> None:
    os.makedirs(os.path.dirname(path), exist_ok=True)
    db._atomic_write(path, json.dumps(data, ensure_ascii=False, indent=2) + "\n")
    os.chmod(path, 0o600)  # a command may carry a key


def parse_server(text: str, name: str | None = None) -> dict[str, Any]:
    """`https://host/mcp` or `KEY=value npx -y some-server`."""
    text = text.strip()
    if re.match(r"https?://", text):
        hostport = re.sub(r"^https?://", "", text).split("/")[0]
        host, _, port = hostport.partition(":")
        if host in ("127.0.0.1", "localhost", "0.0.0.0"):
            guess = f"local-{port}" if port.isdigit() else "local"
        elif re.fullmatch(r"\d+(?:\.\d+){3}", host):
            guess = f"ip-{host.replace('.', '-')}"
        else:
            parts = [p for p in host.split(".") if p not in ("www", "mcp", "api", "com", "cn", "ai", "io", "app", "dev")]
            guess = parts[-1] if parts else host
        server = {"url": text}
    else:
        words = shlex.split(text)
        env = {}
        while words and re.match(r"^[A-Za-z_][A-Za-z0-9_]*=", words[0]):
            key, _, value = words.pop(0).partition("=")
            env[key] = value
        if not words:
            raise ValueError("请填写 MCP 的网址或启动命令")
        server = {"command": words[0], "args": words[1:], **({"env": env} if env else {})}
        package = next((w for w in words[1:] if not w.startswith("-")), words[0])
        guess = re.sub(r"@[\d.]+$|@latest$", "", package).split("/")[-1]
    clean = NAME_RE.sub("-", name or guess).strip("-")
    if not clean:
        raise ValueError("请给这个 MCP 起一个英文名字")
    return {"name": clean, "enabled": True, **server}


def mcp_save(home: str, servers: list[dict[str, Any]]) -> None:
    _write_private(_mcp_path(home), servers)
    write_agent_mcp(home)


def _plain(server: dict[str, Any], **extra: Any) -> dict[str, Any]:
    return {k: server[k] for k in ("url", "command", "args", "env") if k in server} | extra


def write_agent_mcp(home: str) -> None:
    if not os.path.isfile(_mcp_path(home)):
        return
    on = [s for s in mcp_list(home) if s.get("enabled")]
    _write_private(
        os.path.join(home, ".devin", "mcp_config.json"),
        {"mcpServers": {s["name"]: _plain(s, **({"transport": "http"} if "url" in s else {})) for s in on}},
    )
    _write_private(
        os.path.join(home, ".mcp.json"),
        {"mcpServers": {s["name"]: _plain(s, **({"type": "http"} if "url" in s else {})) for s in on}},
    )
    _write_private(
        os.path.join(home, "opencode.json"),
        {
            "$schema": "https://opencode.ai/config.json",
            "mcp": {
                s["name"]: {"type": "remote", "url": s["url"], "enabled": True}
                if "url" in s
                else {
                    "type": "local",
                    "command": [s["command"], *s.get("args", [])],
                    "environment": s.get("env", {}),
                    "enabled": True,
                }
                for s in on
            },
        },
    )


def mcp_flags(agent: str, home: str) -> list[str]:
    """For agents that take MCP servers on the command line, wherever they run."""
    on = [s for s in mcp_list(home) if s.get("enabled")]
    if not on:
        return []
    if agent in ("claude", "pi"):
        return ["--mcp-config", os.path.join(home, ".mcp.json")]
    if agent == "codex":
        out = []
        for s in on:
            for key in ("url", "command", "args"):
                if key in s:
                    out += ["-c", f"mcp_servers.{s['name']}.{key}={json.dumps(s[key], ensure_ascii=False)}"]
            env = s.get("env")
            if isinstance(env, dict) and env:
                for ek, ev in sorted(env.items()):
                    out += ["-c", f"mcp_servers.{s['name']}.env.{ek}={json.dumps(str(ev), ensure_ascii=False)}"]
        return out
    return []


def mcp_inherited(agent: str) -> list[str]:
    """Names only, from the agent's own user config."""
    path, key = {
        "devin": ("~/.config/devin/mcp_config.json", "mcpServers"),
        "claude": ("~/.claude.json", "mcpServers"),
        "opencode": ("~/.config/opencode/opencode.json", "mcp"),
    }.get(agent, ("", ""))
    names: set[str] = set()
    # Devin reads Claude Code's user servers too.
    for file in [path] + (["~/.claude.json"] if agent == "devin" else []):
        try:
            names |= set((json.loads(db._read_text(os.path.expanduser(file), "{}") if file else "{}").get(key) or {}).keys())
        except (ValueError, AttributeError):
            pass
    return sorted(names)


# ── Schedule: ordinary herdr-sched jobs, named after the bot ──


def _sched(*args: str) -> str:
    exe = shutil.which("herdr-sched") or os.path.expanduser("~/.local/bin/herdr-sched")
    r = subprocess.run([exe, *args], capture_output=True, text=True, timeout=20)
    if r.returncode != 0:
        raise ValueError((r.stderr or r.stdout).strip() or "herdr-sched 失败")
    return r.stdout.strip()


def _job_prefix(bot_id: str) -> str:
    return f"bot:{bot_id}:"


def daily_cron(at: str) -> str:
    m = re.fullmatch(r"([01]?\d|2[0-3])[:：]([0-5]\d)", at.strip())
    if not m:
        raise ValueError("时间写成 09:00 这样")
    return f"{int(m[2])} {int(m[1])} * * *"


def when_text(schedule: dict[str, Any]) -> str:
    cron = str(schedule.get("cron") or "")
    m = re.fullmatch(r"(\d+) (\d+) \* \* \*", cron)
    if m:
        return f"每天 {int(m[2]):02d}:{int(m[1]):02d}"
    return cron or "定时"


def schedule_add(bot_id: str, text: str, cron: str) -> str:
    text = " ".join(text.split())
    if not text:
        raise ValueError("请写要做什么")
    exe = os.path.expanduser("~/.local/bin/herdr-bot")
    cmd = f"{shlex.quote(exe)} ask --scheduled {shlex.quote(bot_id)} {shlex.quote(text)}"
    return _sched("add", "--name", _job_prefix(bot_id) + text, "--cron", cron, "--cmd", cmd, "--notify", "err")


def schedule_list(bot_id: str) -> list[dict[str, Any]]:
    jobs_path = os.path.join(db.default_app_home(), "sched", "jobs.json")
    try:
        with open(jobs_path, "r", encoding="utf-8") as fh:
            data = json.load(fh)
        jobs = [x.get("job") or x for x in (data.get("jobs") or []) if isinstance(x, dict)]
    except (ValueError, OSError):
        return []
    prefix = _job_prefix(bot_id)
    return [
        {"id": j["id"], "text": j["name"][len(prefix):], "when": when_text(j.get("schedule") or j)}
        for j in jobs
        if str(j.get("name") or "").startswith(prefix)
    ]


def schedule_remove(job_id: str) -> None:
    _sched("rm", job_id)


def schedule_clear_bot(bot_id: str) -> int:
    removed = 0
    for j in schedule_list(bot_id):
        try:
            schedule_remove(j["id"])
            removed += 1
        except (ValueError, OSError, subprocess.SubprocessError):
            pass
    return removed
