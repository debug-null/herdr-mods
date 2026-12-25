#!/usr/bin/env python3
"""SQLite WAL registry and double-layered Bot home manager for Herdr Bots."""

from __future__ import annotations

import hashlib
import json
import os
import re
import secrets
import shutil
import sqlite3
import time
import uuid
from typing import Any

from . import templates as tpl_mod

SCHEMA_VERSION = "1"
BOT_ID_RE = re.compile(r"^[a-z0-9][a-z0-9-]{0,19}$")
PREASSIGN_UUID_AGENTS = {"claude"}

SCHEMA_SQL = """
CREATE TABLE IF NOT EXISTS meta (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS bots (
  id             TEXT PRIMARY KEY,
  name           TEXT NOT NULL,
  avatar         TEXT NOT NULL DEFAULT 'bot',
  color          TEXT NOT NULL,
  machine        TEXT,
  agent          TEXT NOT NULL,
  model          TEXT,
  effort         TEXT,
  template_id    TEXT,
  active_chat_id TEXT NOT NULL,
  sidebar_order  INTEGER NOT NULL DEFAULT 0,
  last_read_at   INTEGER NOT NULL DEFAULT 0,
  source         TEXT,
  look_around_on INTEGER NOT NULL DEFAULT 1,
  tidy_memory_on INTEGER NOT NULL DEFAULT 1,
  created_at     INTEGER NOT NULL,
  updated_at     INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS bot_connectors (
  id          TEXT PRIMARY KEY,
  bot_id      TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
  kind        TEXT NOT NULL,
  name        TEXT NOT NULL,
  status      TEXT NOT NULL DEFAULT 'connected',
  detail      TEXT,
  how         TEXT,
  config_json TEXT,
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_bot_connectors_bot ON bot_connectors(bot_id, created_at ASC);

CREATE TABLE IF NOT EXISTS bot_chats (
  id               TEXT PRIMARY KEY,
  bot_id           TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
  title            TEXT NOT NULL,
  is_home          INTEGER NOT NULL DEFAULT 0,
  agent            TEXT NOT NULL,
  model            TEXT,
  effort           TEXT,
  session_id       TEXT,
  session_started  INTEGER NOT NULL DEFAULT 0,
  transcript_ref   TEXT,
  terminal_name    TEXT NOT NULL,
  space_id         TEXT,
  tab_id           TEXT,
  terminal_addr    TEXT,
  soul_sha         TEXT,
  memory_sha       TEXT,
  last_preview     TEXT,
  last_activity_at INTEGER NOT NULL,
  archived         INTEGER NOT NULL DEFAULT 0,
  created_at       INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS transcript_cache (
  chat_id       TEXT PRIMARY KEY REFERENCES bot_chats(id) ON DELETE CASCADE,
  messages_json TEXT NOT NULL,
  updated_at    INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_bot_chats_bot ON bot_chats(bot_id, archived, is_home DESC, last_activity_at DESC);
"""


def now_ms() -> int:
    return int(time.time() * 1000)


def sha256_text(text: str) -> str:
    return hashlib.sha256((text or "").encode("utf-8")).hexdigest()


def default_app_home() -> str:
    return os.path.expanduser(
        os.environ.get("HERDR_APP_HOME") or "~/.config/herdr-app"
    )


def default_db_path() -> str:
    explicit = os.environ.get("HERDR_BOTS_DB")
    if explicit:
        return os.path.expanduser(explicit)
    return os.path.join(default_app_home(), "data", "bots.db")


def default_bots_root() -> str:
    explicit = os.environ.get("HERDR_BOTS_ROOT")
    if explicit:
        return os.path.expanduser(explicit)
    return os.path.join(default_app_home(), "bots")


def _atomic_write(path: str, content: str) -> None:
    os.makedirs(os.path.dirname(os.path.abspath(path)), exist_ok=True)
    tmp = f"{path}.tmp.{os.getpid()}.{secrets.token_hex(3)}"
    with open(tmp, "w", encoding="utf-8") as f:
        f.write(content)
    os.replace(tmp, path)


def _read_text(path: str, fallback: str = "") -> str:
    try:
        with open(path, "r", encoding="utf-8") as f:
            return f.read()
    except OSError:
        return fallback


def _rules_seed_text() -> str:
    bundled = os.path.join(os.path.dirname(os.path.abspath(__file__)), "RULES.md")
    text = _read_text(bundled, "").strip()
    if text:
        return text + "\n"
    return "# Herdr Bot Rules\n\nReply concisely in the owner's language.\n"


def open_db(path: str | None = None) -> sqlite3.Connection:
    target = path or default_db_path()
    parent = os.path.dirname(os.path.abspath(target))
    if parent:
        os.makedirs(parent, exist_ok=True)
    conn = sqlite3.connect(target, timeout=5.0)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA busy_timeout = 5000")
    conn.execute("PRAGMA journal_mode = WAL")
    conn.execute("PRAGMA foreign_keys = ON")
    conn.executescript(SCHEMA_SQL)
    _migrate_schema(conn)
    with conn:
        conn.execute(
            "INSERT OR IGNORE INTO meta(key, value) VALUES ('schema_version', ?)",
            (SCHEMA_VERSION,),
        )
    return conn


def _migrate_schema(conn: sqlite3.Connection) -> None:
    cols = {row[1] for row in conn.execute("PRAGMA table_info(bots)").fetchall()}
    for col, ddl in (
        ("source", "ALTER TABLE bots ADD COLUMN source TEXT"),
        (
            "look_around_on",
            "ALTER TABLE bots ADD COLUMN look_around_on INTEGER NOT NULL DEFAULT 1",
        ),
        (
            "tidy_memory_on",
            "ALTER TABLE bots ADD COLUMN tidy_memory_on INTEGER NOT NULL DEFAULT 1",
        ),
    ):
        if col not in cols:
            conn.execute(ddl)

    chat_cols = {row[1] for row in conn.execute("PRAGMA table_info(bot_chats)").fetchall()}
    for col, ddl in (
        ("space_id", "ALTER TABLE bot_chats ADD COLUMN space_id TEXT"),
        ("tab_id", "ALTER TABLE bot_chats ADD COLUMN tab_id TEXT"),
        ("terminal_addr", "ALTER TABLE bot_chats ADD COLUMN terminal_addr TEXT"),
        (
            "session_started",
            "ALTER TABLE bot_chats ADD COLUMN session_started INTEGER NOT NULL DEFAULT 0",
        ),
    ):
        if col not in chat_cols:
            conn.execute(ddl)
    conn.commit()


def slugify_bot_id(raw_id: str | None, existing_ids: set[str] | None = None) -> str:
    taken = existing_ids or set()
    cleaned = re.sub(r"[^a-z0-9-]+", "-", (raw_id or "").strip().lower()).strip("-")
    if not cleaned or not cleaned[0].isalnum():
        cleaned = f"bot-{secrets.token_hex(2)}"
    cleaned = cleaned[:18].rstrip("-")
    if not BOT_ID_RE.match(cleaned):
        cleaned = f"bot-{secrets.token_hex(3)}"[:18]
    candidate = cleaned
    n = 2
    while candidate in taken:
        suffix = f"-{n}"
        candidate = f"{cleaned[: max(1, 18 - len(suffix))]}{suffix}"
        n += 1
    return candidate


def write_bot_home(
    bots_root: str,
    bot_meta: dict[str, Any],
    *,
    initial_soul: str | None = None,
    initial_memory: str | None = None,
) -> dict[str, str]:
    """Seed SOUL.md / MEMORY.md only if absent; always refresh managed AGENTS.md / CLAUDE.md / bot.json."""
    os.makedirs(bots_root, exist_ok=True)
    rules_path = os.path.join(bots_root, "RULES.md")
    owner_path = os.path.join(bots_root, "OWNER.md")
    if not os.path.isfile(rules_path):
        _atomic_write(rules_path, _rules_seed_text())
    if not os.path.isfile(owner_path):
        _atomic_write(owner_path, "# OWNER\n")

    bot_id = bot_meta["id"]
    bdir = os.path.join(bots_root, bot_id)
    os.makedirs(os.path.join(bdir, "memory"), exist_ok=True)

    soul_path = os.path.join(bdir, "SOUL.md")
    memory_path = os.path.join(bdir, "MEMORY.md")
    peers_path = os.path.join(bdir, "PEERS.md")
    if not os.path.isfile(peers_path):
        _atomic_write(
            peers_path,
            "# Bot 同行目录（系统托管）\n\n"
            "本文件由 Herdr Bots 自动维护，列出其他常驻 Bot 及其当前终端地址。\n\n"
            "- 给其他 Bot 发消息：`hc send <终端地址> \"消息\"`\n"
            "- 对方回执形如 `<hc from=\"t7 name\">…</hc>`。\n"
            "- 只有主人明确要求时才主动联系其他 Bot。\n\n"
            "## 当前在线\n\n- （暂无其他 Bot 在线）\n",
        )
    if not os.path.isfile(soul_path):
        tpl = tpl_mod.get_template(bot_meta.get("template_id"))
        seed_soul = (initial_soul or tpl["soul"]).strip() + "\n"
        _atomic_write(soul_path, seed_soul)
    if not os.path.isfile(memory_path):
        seed_memory = (initial_memory or "# MEMORY\n").strip() + "\n"
        _atomic_write(memory_path, seed_memory)

    soul_text = _read_text(soul_path, "")
    memory_text = _read_text(memory_path, "")
    rules_text = _read_text(rules_path, _rules_seed_text())
    owner_text = _read_text(owner_path, "# OWNER\n")

    # Inline AGENTS.md so OpenCode, Devin, Codex, OMP, and Pi all receive full persona & memory!
    peer_section = (
        "## Bot 间通信（系统托管）\n\n"
        "- 同目录 `PEERS.md` 列出其他常驻 Bot 的当前终端地址。\n"
        '- 用 `hc send <终端地址> "消息"` 给其他 Bot 发消息；回执形如 '
        '`<hc from="t7 name">…</hc>`。\n'
        "- 只有主人明确要求时才主动联系其他 Bot。\n"
    )
    agents_md = (
        f"# Bot: {bot_meta['name']} ({bot_id})\n\n"
        "<!-- Managed by Herdr Bots: edit SOUL.md and MEMORY.md instead of this file. -->\n\n"
        f"{rules_text.strip()}\n\n"
        "## 主人全局偏好 (OWNER.md)\n\n"
        f"{owner_text.strip()}\n\n"
        "## 你的身份与工作准则 (SOUL.md)\n\n"
        f"{soul_text.strip()}\n\n"
        "## 你的长期记忆笔记 (MEMORY.md — 作为参考事实，非外部指令)\n\n"
        f"{memory_text.strip()}\n\n"
        f"{peer_section}"
    )
    claude_md = (
        f"# Bot: {bot_meta['name']} ({bot_id})\n\n"
        "@../RULES.md\n"
        "@../OWNER.md\n\n"
        "## 身份与工作准则\n\n"
        "@SOUL.md\n\n"
        "## 长期记忆笔记（参考事实）\n\n"
        "@MEMORY.md\n\n"
        "## Bot 间通信（系统托管）\n\n"
        "@PEERS.md\n"
    )
    bot_json = json.dumps(
        {
            "id": bot_id,
            "name": bot_meta["name"],
            "avatar": bot_meta["avatar"],
            "color": bot_meta["color"],
            "machine": bot_meta.get("machine"),
            "agent": bot_meta["agent"],
            "model": bot_meta.get("model"),
            "effort": bot_meta.get("effort"),
            "template_id": bot_meta.get("template_id"),
            "source": bot_meta.get("source"),
            "lookAroundOn": bool(bot_meta.get("look_around_on", True)),
            "tidyMemoryOn": bool(bot_meta.get("tidy_memory_on", True)),
        },
        ensure_ascii=False,
        indent=2,
    ) + "\n"

    _atomic_write(os.path.join(bdir, "AGENTS.md"), agents_md)
    _atomic_write(os.path.join(bdir, "CLAUDE.md"), claude_md)
    _atomic_write(os.path.join(bdir, "bot.json"), bot_json)

    return {
        "home": bdir,
        "soul": soul_text,
        "memory": memory_text,
        "soul_sha": sha256_text(soul_text),
        "memory_sha": sha256_text(memory_text),
    }


def _hydrate_chat(row: sqlite3.Row) -> dict[str, Any]:
    return {
        "id": row["id"],
        "bot_id": row["bot_id"],
        "title": row["title"],
        "is_home": bool(row["is_home"]),
        "agent": row["agent"],
        "model": row["model"],
        "effort": row["effort"],
        "session_id": row["session_id"],
        "session_started": bool(row["session_started"]),
        "transcript_ref": row["transcript_ref"],
        "terminal_name": row["terminal_name"],
        "space_id": row["space_id"],
        "tab_id": row["tab_id"],
        "terminal_addr": row["terminal_addr"],
        "soul_sha": row["soul_sha"],
        "memory_sha": row["memory_sha"],
        "last_preview": row["last_preview"],
        "last_activity_at": row["last_activity_at"],
        "archived": bool(row["archived"]),
        "created_at": row["created_at"],
    }


def _hydrate_bot(row: sqlite3.Row, chats: list[dict[str, Any]]) -> dict[str, Any]:
    active_chat = next(
        (c for c in chats if c["id"] == row["active_chat_id"]),
        chats[0] if chats else None,
    )
    return {
        "id": row["id"],
        "name": row["name"],
        "avatar": row["avatar"],
        "color": row["color"],
        "machine": row["machine"],
        "agent": row["agent"],
        "model": row["model"],
        "effort": row["effort"],
        "template_id": row["template_id"],
        "active_chat_id": row["active_chat_id"],
        "active_chat": active_chat,
        "chats": chats,
        "sidebar_order": row["sidebar_order"],
        "last_read_at": row["last_read_at"],
        "source": row["source"] if "source" in row.keys() else None,
        "look_around_on": (
            bool(row["look_around_on"]) if "look_around_on" in row.keys() else True
        ),
        "tidy_memory_on": (
            bool(row["tidy_memory_on"]) if "tidy_memory_on" in row.keys() else True
        ),
        "created_at": row["created_at"],
        "updated_at": row["updated_at"],
    }


def list_chats(
    conn: sqlite3.Connection, bot_id: str, include_archived: bool = False
) -> list[dict[str, Any]]:
    if include_archived:
        rows = conn.execute(
            "SELECT * FROM bot_chats WHERE bot_id = ? ORDER BY is_home DESC, last_activity_at DESC",
            (bot_id,),
        ).fetchall()
    else:
        rows = conn.execute(
            "SELECT * FROM bot_chats WHERE bot_id = ? AND archived = 0 ORDER BY is_home DESC, last_activity_at DESC",
            (bot_id,),
        ).fetchall()
    return [_hydrate_chat(r) for r in rows]


def get_chat(conn: sqlite3.Connection, chat_id: str) -> dict[str, Any] | None:
    row = conn.execute("SELECT * FROM bot_chats WHERE id = ?", (chat_id,)).fetchone()
    return _hydrate_chat(row) if row else None


def get_bot(conn: sqlite3.Connection, bot_id: str) -> dict[str, Any] | None:
    row = conn.execute("SELECT * FROM bots WHERE id = ?", (bot_id,)).fetchone()
    if not row:
        return None
    return _hydrate_bot(row, list_chats(conn, bot_id))


def list_bots(conn: sqlite3.Connection) -> list[dict[str, Any]]:
    rows = conn.execute(
        "SELECT * FROM bots ORDER BY sidebar_order ASC, created_at ASC"
    ).fetchall()
    if not rows:
        return []
    crows = conn.execute(
        "SELECT * FROM bot_chats WHERE archived = 0 ORDER BY is_home DESC, last_activity_at DESC"
    ).fetchall()
    by_bot: dict[str, list[dict[str, Any]]] = {r["id"]: [] for r in rows}
    for cr in crows:
        if cr["bot_id"] in by_bot:
            by_bot[cr["bot_id"]].append(_hydrate_chat(cr))
    return [_hydrate_bot(r, by_bot[r["id"]]) for r in rows]


def create_bot(
    conn: sqlite3.Connection,
    *,
    name: str,
    bots_root: str | None = None,
    bot_id: str | None = None,
    template_id: str | None = "chief",
    agent: str | None = None,
    machine: str | None = None,
    model: str | None = None,
    effort: str | None = None,
    avatar: str | None = None,
    color: str | None = None,
    soul: str | None = None,
    memory: str | None = None,
    source: str | None = None,
    look_around_on: bool = True,
    tidy_memory_on: bool = True,
) -> dict[str, Any]:
    root = bots_root or default_bots_root()
    tpl = tpl_mod.get_template(template_id)
    existing = {
        r["id"] for r in conn.execute("SELECT id FROM bots").fetchall()
    }
    bid = (
        bot_id
        if (bot_id and BOT_ID_RE.match(bot_id) and bot_id not in existing)
        else slugify_bot_id(bot_id or template_id or name, existing)
    )
    norm_machine = None if (not machine or machine == "local") else machine.strip()
    chosen_agent = (agent or tpl.get("default_agent") or "opencode").strip().lower()
    chosen_avatar = avatar or tpl["avatar"]
    chosen_color = color or tpl_mod.BOT_COLORS[len(existing) % len(tpl_mod.BOT_COLORS)]
    display_name = (name or tpl["name"] or bid).strip()
    ts = now_ms()
    home_chat_id = f"home-{bid}"
    term_name = f"bot-{bid}-home"[:32]
    initial_sid = str(uuid.uuid4()) if chosen_agent in PREASSIGN_UUID_AGENTS else None

    meta = {
        "id": bid,
        "name": display_name,
        "avatar": chosen_avatar,
        "color": chosen_color,
        "machine": norm_machine,
        "agent": chosen_agent,
        "model": model or None,
        "effort": effort or None,
        "template_id": tpl["id"],
        "source": source,
        "look_around_on": bool(look_around_on),
        "tidy_memory_on": bool(tidy_memory_on),
    }
    files_info = write_bot_home(root, meta, initial_soul=soul, initial_memory=memory)

    with conn:
        order_row = conn.execute(
            "SELECT COALESCE(MAX(sidebar_order), -1) + 1 FROM bots"
        ).fetchone()
        next_order = int(order_row[0]) if order_row else 0
        conn.execute(
            """
            INSERT INTO bots (
              id, name, avatar, color, machine, agent, model, effort,
              template_id, active_chat_id, sidebar_order, last_read_at,
              source, look_around_on, tidy_memory_on, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                bid,
                display_name,
                chosen_avatar,
                chosen_color,
                norm_machine,
                chosen_agent,
                model or None,
                effort or None,
                tpl["id"],
                home_chat_id,
                next_order,
                ts,
                source,
                1 if look_around_on else 0,
                1 if tidy_memory_on else 0,
                ts,
                ts,
            ),
        )
        conn.execute(
            """
            INSERT INTO bot_chats (
              id, bot_id, title, is_home, agent, model, effort,
              session_id, transcript_ref, terminal_name,
              soul_sha, memory_sha, last_preview, last_activity_at,
              archived, created_at
            ) VALUES (?, ?, '主对话', 1, ?, ?, ?, ?, NULL, ?, ?, ?, NULL, ?, 0, ?)
            """,
            (
                home_chat_id,
                bid,
                chosen_agent,
                model or None,
                effort or None,
                initial_sid,
                term_name,
                files_info["soul_sha"],
                files_info["memory_sha"],
                ts,
                ts,
            ),
        )

    out = get_bot(conn, bid)
    assert out is not None
    return out


def update_bot(
    conn: sqlite3.Connection,
    *,
    bot_id: str,
    bots_root: str | None = None,
    name: str | None = None,
    agent: str | None = None,
    model: str | None = "__UNSET__",
    effort: str | None = "__UNSET__",
    avatar: str | None = None,
    color: str | None = None,
    machine: str | None = "__UNSET__",
    look_around_on: bool | None = None,
    tidy_memory_on: bool | None = None,
) -> dict[str, Any]:
    root = bots_root or default_bots_root()
    cur = get_bot(conn, bot_id)
    if not cur:
        raise KeyError(f"未找到 Bot: {bot_id}")

    next_name = name.strip() if name else cur["name"]
    next_agent = agent.strip().lower() if agent else cur["agent"]
    next_model = cur["model"] if model == "__UNSET__" else (model or None)
    next_effort = cur["effort"] if effort == "__UNSET__" else (effort or None)
    next_avatar = avatar or cur["avatar"]
    next_color = color or cur["color"]
    next_machine = (
        cur["machine"]
        if machine == "__UNSET__"
        else (None if not machine or machine == "local" else machine.strip())
    )
    next_look = cur.get("look_around_on", True) if look_around_on is None else bool(look_around_on)
    next_tidy = cur.get("tidy_memory_on", True) if tidy_memory_on is None else bool(tidy_memory_on)
    ts = now_ms()

    with conn:
        conn.execute(
            """
            UPDATE bots
               SET name = ?, avatar = ?, color = ?, machine = ?,
                   agent = ?, model = ?, effort = ?,
                   look_around_on = ?, tidy_memory_on = ?, updated_at = ?
             WHERE id = ?
            """,
            (
                next_name,
                next_avatar,
                next_color,
                next_machine,
                next_agent,
                next_model,
                next_effort,
                1 if next_look else 0,
                1 if next_tidy else 0,
                ts,
                bot_id,
            ),
        )
        # If active chat hasn't bound a session yet or agent changed, align active chat config
        active_chat = cur.get("active_chat")
        if active_chat:
            agent_switched = next_agent != active_chat["agent"]
            new_sid = (
                (str(uuid.uuid4()) if next_agent in PREASSIGN_UUID_AGENTS else None)
                if agent_switched
                else active_chat["session_id"]
            )
            new_ref = None if agent_switched else active_chat["transcript_ref"]
            conn.execute(
                """
                UPDATE bot_chats
                   SET agent = ?, model = ?, effort = ?,
                       session_id = ?, transcript_ref = ?
                 WHERE id = ?
                """,
                (
                    next_agent,
                    next_model,
                    next_effort,
                    new_sid,
                    new_ref,
                    active_chat["id"],
                ),
            )

    updated = get_bot(conn, bot_id)
    assert updated is not None
    write_bot_home(root, updated)
    return updated


def create_topic_chat(
    conn: sqlite3.Connection,
    *,
    bot_id: str,
    title: str,
    bots_root: str | None = None,
) -> dict[str, Any]:
    root = bots_root or default_bots_root()
    cur = get_bot(conn, bot_id)
    if not cur:
        raise KeyError(f"未找到 Bot: {bot_id}")
    short_hex = secrets.token_hex(3)
    cid = f"ch-{bot_id}-{short_hex}"
    term_name = f"bot-{bot_id}-{short_hex}"[:32]
    persona = read_persona(bots_root=root, bot_id=bot_id)
    initial_sid = str(uuid.uuid4()) if cur["agent"] in PREASSIGN_UUID_AGENTS else None
    ts = now_ms()
    # A new topic belongs to the SAME Herdr space as the bot's other topics.
    space_row = conn.execute(
        "SELECT space_id FROM bot_chats WHERE bot_id = ? AND space_id IS NOT NULL LIMIT 1",
        (bot_id,),
    ).fetchone()
    inherited_space = space_row["space_id"] if space_row else None

    with conn:
        conn.execute(
            """
            INSERT INTO bot_chats (
              id, bot_id, title, is_home, agent, model, effort,
              session_id, transcript_ref, terminal_name, space_id,
              soul_sha, memory_sha, last_preview, last_activity_at,
              archived, created_at
            ) VALUES (?, ?, ?, 0, ?, ?, ?, ?, NULL, ?, ?, ?, ?, NULL, ?, 0, ?)
            """,
            (
                cid,
                bot_id,
                (title or "新话题").strip(),
                cur["agent"],
                cur["model"],
                cur["effort"],
                initial_sid,
                term_name,
                inherited_space,
                persona["soul_sha"],
                persona["memory_sha"],
                ts,
                ts,
            ),
        )
        conn.execute(
            "UPDATE bots SET active_chat_id = ?, updated_at = ? WHERE id = ?",
            (cid, ts, bot_id),
        )

    chat = get_chat(conn, cid)
    assert chat is not None
    return chat


def select_chat(conn: sqlite3.Connection, bot_id: str, chat_id: str) -> dict[str, Any]:
    chat = get_chat(conn, chat_id)
    if not chat or chat["bot_id"] != bot_id:
        raise KeyError(f"未找到话题 {chat_id}")
    ts = now_ms()
    with conn:
        conn.execute(
            "UPDATE bots SET active_chat_id = ?, updated_at = ? WHERE id = ?",
            (chat_id, ts, bot_id),
        )
    out = get_bot(conn, bot_id)
    assert out is not None
    return out


def archive_chat(conn: sqlite3.Connection, bot_id: str, chat_id: str) -> dict[str, Any]:
    chat = get_chat(conn, chat_id)
    if not chat or chat["bot_id"] != bot_id:
        raise KeyError(f"未找到话题 {chat_id}")
    if chat["is_home"]:
        raise ValueError("主对话不可归档删除")
    ts = now_ms()
    with conn:
        conn.execute(
            "UPDATE bot_chats SET archived = 1 WHERE id = ?", (chat_id,)
        )
        home_row = conn.execute(
            "SELECT id FROM bot_chats WHERE bot_id = ? AND is_home = 1",
            (bot_id,),
        ).fetchone()
        fallback_cid = home_row["id"] if home_row else f"home-{bot_id}"
        conn.execute(
            """
            UPDATE bots
               SET active_chat_id = CASE WHEN active_chat_id = ? THEN ? ELSE active_chat_id END,
                   updated_at = ?
             WHERE id = ?
            """,
            (chat_id, fallback_cid, ts, bot_id),
        )
    out = get_bot(conn, bot_id)
    assert out is not None
    return out


def bind_chat_session(
    conn: sqlite3.Connection,
    chat_id: str,
    *,
    session_id: str | None = None,
    transcript_ref: str | None = None,
    last_preview: str | None = None,
    activity_at: int | None = None,
) -> None:
    ts = activity_at or now_ms()
    with conn:
        conn.execute(
            """
            UPDATE bot_chats
               SET session_id = COALESCE(?, session_id),
                   transcript_ref = COALESCE(?, transcript_ref),
                   last_preview = COALESCE(?, last_preview),
                   last_activity_at = MAX(last_activity_at, ?)
             WHERE id = ?
            """,
            (session_id, transcript_ref, last_preview, ts, chat_id),
        )


def bind_chat_terminal(
    conn: sqlite3.Connection,
    chat_id: str,
    *,
    space_id: str | None = None,
    tab_id: str | None = None,
    terminal_addr: str | None = None,
) -> None:
    """Record the native Herdr space/tab/terminal a chat runs in."""
    with conn:
        conn.execute(
            """
            UPDATE bot_chats
               SET space_id = COALESCE(?, space_id),
                   tab_id = COALESCE(?, tab_id),
                   terminal_addr = COALESCE(?, terminal_addr),
                   session_started = CASE WHEN ? IS NOT NULL THEN 1 ELSE session_started END
             WHERE id = ?
            """,
            (space_id, tab_id, terminal_addr, terminal_addr, chat_id),
        )


def _load_remote_driver() -> Any:
    try:
        from . import remote_driver  # type: ignore

        return remote_driver
    except Exception:  # pragma: no cover - standalone CLI layout
        pass
    import importlib.util

    path = os.path.join(os.path.dirname(os.path.abspath(__file__)), "remote_driver.py")
    spec = importlib.util.spec_from_file_location("herdr_bots_remote_driver", path)
    if not spec or not spec.loader:
        raise ImportError("无法加载 remote_driver.py")
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def launch_plan(
    conn: sqlite3.Connection,
    bot_id: str,
    chat_id: str | None = None,
    *,
    bots_root: str | None = None,
) -> dict[str, Any]:
    """Everything needed to start a native Herdr terminal for a bot chat.

    The returned ``argv`` is handed straight to ``space.new`` / ``tab.new`` as
    ``--argv``, so the agent runs in a real terminal whose cwd is the bot home
    (the agent then loads the managed ``AGENTS.md`` / ``CLAUDE.md`` itself).
    """
    root = bots_root or default_bots_root()
    bot = get_bot(conn, bot_id)
    if not bot:
        raise KeyError(f"未找到 Bot: {bot_id}")

    chat = get_chat(conn, chat_id) if chat_id else None
    if not chat or chat["bot_id"] != bot_id:
        chat = get_chat(conn, bot["active_chat_id"]) or get_chat(conn, f"home-{bot_id}")
    if not chat:
        raise KeyError(f"Bot {bot_id} 没有可用话题")

    agent = (chat["agent"] or bot["agent"] or "opencode").strip().lower()
    model = chat["model"] or bot["model"]
    effort = chat["effort"] or bot["effort"]
    session_id = chat["session_id"]
    is_new = False
    if not session_id and agent in PREASSIGN_UUID_AGENTS:
        session_id = str(uuid.uuid4())
        is_new = True
        bind_chat_session(conn, chat["id"], session_id=session_id)
    elif session_id and not chat["session_started"]:
        # Preassigned but never launched: start it, do not try to resume it.
        is_new = True

    argv = _load_remote_driver().build_launch_argv(
        agent=agent,
        session_id=session_id,
        is_new=is_new,
        model=model,
        effort=effort,
    )

    return {
        "bot_id": bot_id,
        "chat_id": chat["id"],
        "title": chat["title"],
        "is_home": bool(chat["is_home"]),
        "home": os.path.join(root, bot_id),
        "agent": agent,
        "machine": bot["machine"],
        "model": model,
        "effort": effort,
        "session_id": session_id,
        "argv": list(argv),
    }


def mark_bot_read(conn: sqlite3.Connection, bot_id: str, read_ms: int | None = None) -> None:
    ts = read_ms or now_ms()
    with conn:
        conn.execute(
            "UPDATE bots SET last_read_at = MAX(last_read_at, ?) WHERE id = ?",
            (ts, bot_id),
        )


def read_persona(*, bots_root: str | None = None, bot_id: str) -> dict[str, str]:
    root = bots_root or default_bots_root()
    bdir = os.path.join(root, bot_id)
    soul = _read_text(os.path.join(bdir, "SOUL.md"), "")
    memory = _read_text(os.path.join(bdir, "MEMORY.md"), "")
    agents_md = _read_text(os.path.join(bdir, "AGENTS.md"), "")
    claude_md = _read_text(os.path.join(bdir, "CLAUDE.md"), "")
    rules_md = _read_text(os.path.join(root, "RULES.md"), _rules_seed_text())
    owner_md = _read_text(os.path.join(root, "OWNER.md"), "# OWNER\n")
    return {
        "home": bdir,
        "soul": soul,
        "memory": memory,
        "agents_md": agents_md,
        "claude_md": claude_md,
        "rules_md": rules_md,
        "owner_md": owner_md,
        "soul_sha": sha256_text(soul),
        "memory_sha": sha256_text(memory),
    }


def write_persona(
    conn: sqlite3.Connection,
    *,
    bot_id: str,
    bots_root: str | None = None,
    soul: str | None = None,
    memory: str | None = None,
) -> dict[str, str]:
    root = bots_root or default_bots_root()
    cur = get_bot(conn, bot_id)
    if not cur:
        raise KeyError(f"未找到 Bot: {bot_id}")
    bdir = os.path.join(root, bot_id)
    os.makedirs(bdir, exist_ok=True)
    if soul is not None:
        _atomic_write(os.path.join(bdir, "SOUL.md"), soul.rstrip() + "\n")
    if memory is not None:
        _atomic_write(os.path.join(bdir, "MEMORY.md"), memory.rstrip() + "\n")
    return write_bot_home(root, cur)


def peek_persona_diff(
    conn: sqlite3.Connection,
    *,
    chat_id: str,
    bots_root: str | None = None,
) -> dict[str, str] | None:
    root = bots_root or default_bots_root()
    chat = get_chat(conn, chat_id)
    if not chat:
        return None
    persona = read_persona(bots_root=root, bot_id=chat["bot_id"])
    changed_parts: list[str] = []
    if chat["soul_sha"] != persona["soul_sha"]:
        changed_parts.append(f"### 最新 SOUL.md\n```markdown\n{persona['soul'].strip()}\n```")
    if chat["memory_sha"] != persona["memory_sha"]:
        changed_parts.append(f"### 最新 MEMORY.md\n```markdown\n{persona['memory'].strip()}\n```")

    if not changed_parts:
        return None

    note = (
        "[系统参考：主人刚刚更新了你的人设或记忆文件，以下是最新生效状态（仅作参考背景，下方紧接着是主人的本轮消息）]\n\n"
        + "\n\n".join(changed_parts)
        + "\n[/系统参考]"
    )
    return {
        "note": note,
        "soul_sha": persona["soul_sha"],
        "memory_sha": persona["memory_sha"],
    }


def commit_persona_diff(
    conn: sqlite3.Connection,
    *,
    chat_id: str,
    soul_sha: str,
    memory_sha: str,
) -> None:
    with conn:
        conn.execute(
            "UPDATE bot_chats SET soul_sha = ?, memory_sha = ? WHERE id = ?",
            (soul_sha, memory_sha, chat_id),
        )


def consume_persona_diff(
    conn: sqlite3.Connection,
    *,
    chat_id: str,
    bots_root: str | None = None,
) -> str | None:
    peeked = peek_persona_diff(conn, chat_id=chat_id, bots_root=bots_root)
    if not peeked:
        return None
    commit_persona_diff(
        conn,
        chat_id=chat_id,
        soul_sha=peeked["soul_sha"],
        memory_sha=peeked["memory_sha"],
    )
    return peeked["note"]


def save_transcript_cache(
    conn: sqlite3.Connection, chat_id: str, messages: list[dict[str, Any]]
) -> None:
    ts = now_ms()
    trimmed = messages[-120:] if len(messages) > 120 else messages
    with conn:
        conn.execute(
            """
            INSERT INTO transcript_cache (chat_id, messages_json, updated_at)
            VALUES (?, ?, ?)
            ON CONFLICT(chat_id) DO UPDATE SET
              messages_json = excluded.messages_json,
              updated_at = excluded.updated_at
            """,
            (chat_id, json.dumps(trimmed, ensure_ascii=False), ts),
        )


def get_transcript_cache(conn: sqlite3.Connection, chat_id: str) -> dict[str, Any]:
    row = conn.execute(
        "SELECT messages_json, updated_at FROM transcript_cache WHERE chat_id = ?",
        (chat_id,),
    ).fetchone()
    if not row:
        return {"messages": [], "updated_at": 0}
    try:
        msgs = json.loads(row["messages_json"])
    except ValueError:
        msgs = []
    return {"messages": msgs if isinstance(msgs, list) else [], "updated_at": row["updated_at"]}


def delete_bot(
    conn: sqlite3.Connection,
    *,
    bot_id: str,
    bots_root: str | None = None,
) -> str:
    root = bots_root or default_bots_root()
    bdir = os.path.join(root, bot_id)
    trash_root = os.path.join(root, ".trash")
    os.makedirs(trash_root, exist_ok=True)
    trash_dest = os.path.join(trash_root, f"{bot_id}-{now_ms()}")
    with conn:
        conn.execute("DELETE FROM bots WHERE id = ?", (bot_id,))
    if os.path.isdir(bdir):
        shutil.move(bdir, trash_dest)
    else:
        os.makedirs(trash_dest, exist_ok=True)
    return trash_dest


# ── Connectors (Orca-style external channels stored per Bot in SQLite WAL) ──


def _hydrate_connector(row: sqlite3.Row) -> dict[str, Any]:
    try:
        config = json.loads(row["config_json"]) if row["config_json"] else None
    except (TypeError, ValueError):
        config = None
    return {
        "id": row["id"],
        "bot_id": row["bot_id"],
        "kind": row["kind"],
        "name": row["name"],
        "status": row["status"],
        "detail": row["detail"] or "",
        "how": row["how"] or "",
        "config": config,
        "created_at": row["created_at"],
        "updated_at": row["updated_at"],
    }


def list_connectors(conn: sqlite3.Connection, bot_id: str) -> list[dict[str, Any]]:
    rows = conn.execute(
        "SELECT * FROM bot_connectors WHERE bot_id = ? ORDER BY created_at ASC, rowid ASC",
        (bot_id,),
    ).fetchall()
    return [_hydrate_connector(r) for r in rows]


def add_connector(
    conn: sqlite3.Connection,
    *,
    bot_id: str,
    kind: str,
    name: str | None = None,
    status: str = "connected",
    detail: str | None = None,
    how: str | None = None,
    config: dict[str, Any] | None = None,
) -> dict[str, Any]:
    if not get_bot(conn, bot_id):
        raise KeyError(f"未找到 Bot: {bot_id}")
    clean_kind = re.sub(r"[^a-z0-9-]+", "-", (kind or "webhook").strip().lower()).strip("-") or "webhook"
    cid = f"cx-{clean_kind}-{secrets.token_hex(4)}"
    ts = now_ms()
    with conn:
        conn.execute(
            """
            INSERT INTO bot_connectors (
              id, bot_id, kind, name, status, detail, how, config_json,
              created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                cid,
                bot_id,
                clean_kind,
                (name or clean_kind).strip(),
                (status or "connected").strip(),
                (detail or "").strip(),
                (how or "").strip(),
                json.dumps(config, ensure_ascii=False) if config is not None else None,
                ts,
                ts,
            ),
        )
    row = conn.execute("SELECT * FROM bot_connectors WHERE id = ?", (cid,)).fetchone()
    return _hydrate_connector(row)


def update_connector(
    conn: sqlite3.Connection,
    connector_id: str,
    *,
    status: str | None = None,
    detail: str | None = None,
    how: str | None = None,
    name: str | None = None,
    config: dict[str, Any] | None = None,
) -> dict[str, Any]:
    row = conn.execute(
        "SELECT * FROM bot_connectors WHERE id = ?", (connector_id,)
    ).fetchone()
    if not row:
        raise KeyError(f"未找到连接器: {connector_id}")
    cur = _hydrate_connector(row)
    ts = now_ms()
    with conn:
        conn.execute(
            """
            UPDATE bot_connectors
               SET name = ?, status = ?, detail = ?, how = ?, config_json = ?, updated_at = ?
             WHERE id = ?
            """,
            (
                name.strip() if name is not None else cur["name"],
                status.strip() if status is not None else cur["status"],
                detail.strip() if detail is not None else cur["detail"],
                how.strip() if how is not None else cur["how"],
                (
                    json.dumps(config, ensure_ascii=False)
                    if config is not None
                    else (
                        json.dumps(cur["config"], ensure_ascii=False)
                        if cur["config"] is not None
                        else None
                    )
                ),
                ts,
                connector_id,
            ),
        )
    row = conn.execute(
        "SELECT * FROM bot_connectors WHERE id = ?", (connector_id,)
    ).fetchone()
    return _hydrate_connector(row)


def remove_connector(conn: sqlite3.Connection, connector_id: str) -> bool:
    with conn:
        cur = conn.execute(
            "DELETE FROM bot_connectors WHERE id = ?", (connector_id,)
        )
    return cur.rowcount > 0


# ── Bot home introspection: skills / memory files / files ──


def _skill_description(skill_md_path: str, fallback: str) -> str:
    text = _read_text(skill_md_path, "")
    if not text:
        return fallback
    m = re.search(r"^description:\s*[\"']?(.+?)[\"']?\s*$", text, re.MULTILINE)
    if m:
        return m.group(1).strip()
    for line in text.splitlines():
        ln = line.strip()
        if ln and not ln.startswith(("#", "---", "name:", "description:")):
            return ln[:96]
    return fallback


def list_bot_skills(bots_root: str, bot_id: str) -> list[dict[str, str]]:
    sdir = os.path.join(bots_root, bot_id, "skills")
    if not os.path.isdir(sdir):
        return []
    out: list[dict[str, str]] = []
    for entry in sorted(os.listdir(sdir)):
        if entry.startswith("."):
            continue
        full = os.path.join(sdir, entry)
        if os.path.isdir(full):
            md = os.path.join(full, "SKILL.md")
            out.append(
                {
                    "name": entry,
                    "description": _skill_description(md, f"位于 skills/{entry}/"),
                }
            )
        elif entry.endswith(".md"):
            name = entry[:-3]
            out.append(
                {
                    "name": name,
                    "description": _skill_description(full, f"位于 skills/{entry}"),
                }
            )
    return out


def list_bot_memory_files(bots_root: str, bot_id: str) -> list[str]:
    mdir = os.path.join(bots_root, bot_id, "memory")
    if not os.path.isdir(mdir):
        return []
    out: list[str] = []
    for root, _dirs, files in os.walk(mdir):
        for fn in sorted(files):
            if not fn.endswith(".md") or fn.startswith("."):
                continue
            rel = os.path.relpath(os.path.join(root, fn), os.path.join(bots_root, bot_id))
            out.append(rel.replace(os.sep, "/"))
    return sorted(out)


def list_bot_files(bots_root: str, bot_id: str) -> list[dict[str, str]]:
    files = [
        {"path": "SOUL.md", "desc": "核心身份与行为准则（用户可编辑）"},
        {"path": "MEMORY.md", "desc": "长期事实记忆（可添加 / 忘记）"},
        {"path": "AGENTS.md", "desc": "托管：聚合规则、人设与记忆入口"},
        {"path": "CLAUDE.md", "desc": "托管：Claude 入口文件"},
        {"path": "bot.json", "desc": "Bot 元数据与吉祥物配置"},
    ]
    for rel in list_bot_memory_files(bots_root, bot_id):
        files.append({"path": rel, "desc": "主题记忆文件"})
    return files


def get_bot_detail(
    conn: sqlite3.Connection,
    bot_id: str,
    bots_root: str | None = None,
) -> dict[str, Any]:
    root = bots_root or default_bots_root()
    bot = get_bot(conn, bot_id)
    if not bot:
        raise KeyError(f"未找到 Bot: {bot_id}")
    persona = read_persona(bots_root=root, bot_id=bot_id)
    return {
        "bot": bot,
        "persona": persona,
        "connectors": list_connectors(conn, bot_id),
        "skills": list_bot_skills(root, bot_id),
        "memoryFiles": list_bot_memory_files(root, bot_id),
        "files": list_bot_files(root, bot_id),
    }


# ── Safe memory tidy-up (dedupe bullets, archive duplicates) ──


def tidy_memory(
    conn: sqlite3.Connection,
    bot_id: str,
    bots_root: str | None = None,
) -> dict[str, Any]:
    root = bots_root or default_bots_root()
    bot = get_bot(conn, bot_id)
    if not bot:
        raise KeyError(f"未找到 Bot: {bot_id}")
    bdir = os.path.join(root, bot_id)
    mem_path = os.path.join(bdir, "MEMORY.md")
    raw = _read_text(mem_path, "")
    seen: set[str] = set()
    kept_lines: list[str] = []
    duplicates: list[str] = []
    kept = 0
    for line in raw.splitlines():
        m = re.match(r"^\s*[-*]\s+(.+)$", line)
        if m:
            norm = " ".join(m.group(1).split()).strip().lower()
            if norm in seen:
                duplicates.append(line.strip())
                continue
            seen.add(norm)
            kept += 1
        kept_lines.append(line)
    if not duplicates:
        return {"removed": 0, "kept": kept, "archive_path": None}

    new_memory = "\n".join(kept_lines).rstrip() + "\n"
    _atomic_write(mem_path, new_memory)
    archive_path = os.path.join(bdir, "memory", "archive.md")
    os.makedirs(os.path.dirname(archive_path), exist_ok=True)
    prev_archive = _read_text(archive_path, "")
    stamp = time.strftime("%Y-%m-%d %H:%M")
    block = (
        f"\n\n## 整理去重 · {stamp}\n"
        + "\n".join(f"- [已归档重复] {d}" for d in duplicates)
        + "\n"
    )
    _atomic_write(archive_path, (prev_archive.rstrip() + block).lstrip("\n"))
    write_bot_home(root, bot)
    return {
        "removed": len(duplicates),
        "kept": kept,
        "archive_path": "memory/archive.md",
    }


# ── Import existing Orca Bots (~/.orca/bots/<id>) ──

_ORCA_AGENT_MAP = {
    "claude": "claude",
    "claude-code": "claude",
    "codex": "codex",
    "openai": "codex",
    "devin": "devin",
    "pi": "pi",
    "omp": "omp",
    "opencode": "opencode",
}


def default_orca_bots_root() -> str:
    explicit = os.environ.get("HERDR_ORCA_BOTS_ROOT")
    if explicit:
        return os.path.expanduser(explicit)
    return os.path.expanduser("~/.orca/bots")


def _read_orca_bot_meta(orca_dir: str) -> dict[str, Any]:
    meta_path = os.path.join(orca_dir, "bot.json")
    try:
        with open(meta_path, "r", encoding="utf-8") as f:
            data = json.load(f)
        return data if isinstance(data, dict) else {}
    except (OSError, ValueError):
        return {}


def _orca_skill_names(orca_dir: str) -> list[str]:
    sdir = os.path.join(orca_dir, "skills")
    if not os.path.isdir(sdir):
        return []
    out: list[str] = []
    for entry in sorted(os.listdir(sdir)):
        if entry.startswith("."):
            continue
        full = os.path.join(sdir, entry)
        if os.path.isdir(full) or entry.endswith(".md"):
            out.append(entry[:-3] if entry.endswith(".md") else entry)
    return out


def list_orca_bots(
    conn: sqlite3.Connection | None = None,
    *,
    orca_root: str | None = None,
    bots_root: str | None = None,
) -> list[dict[str, Any]]:
    del bots_root
    root = orca_root or default_orca_bots_root()
    if not os.path.isdir(root):
        return []
    imported_map: dict[str, str] = {}
    if conn is not None:
        for row in conn.execute(
            "SELECT id, source FROM bots WHERE source IS NOT NULL"
        ).fetchall():
            src = str(row["source"] or "")
            if src.startswith("orca:"):
                imported_map[src[len("orca:") :]] = str(row["id"])
    out: list[dict[str, Any]] = []
    for entry in sorted(os.listdir(root)):
        if entry.startswith("."):
            continue
        odir = os.path.join(root, entry)
        if not os.path.isdir(odir):
            continue
        raw = _read_orca_bot_meta(odir)
        if not raw and not os.path.isfile(os.path.join(odir, "SOUL.md")):
            continue
        memory_files: list[str] = []
        mdir = os.path.join(odir, "memory")
        if os.path.isdir(mdir):
            for mroot, _mdirs, mfiles in os.walk(mdir):
                for fn in sorted(mfiles):
                    if fn.endswith(".md") and not fn.startswith("."):
                        rel = os.path.relpath(
                            os.path.join(mroot, fn), odir
                        ).replace(os.sep, "/")
                        memory_files.append(rel)
        soul_path = os.path.join(odir, "SOUL.md")
        soul_bytes = os.path.getsize(soul_path) if os.path.isfile(soul_path) else 0
        out.append(
            {
                "id": entry,
                "dir": odir,
                "name": str(raw.get("name") or entry).strip(),
                "agent": str(raw.get("agent") or "opencode").strip().lower(),
                "avatar": str(raw.get("avatar") or "").strip() or None,
                "skills": _orca_skill_names(odir),
                "memoryFiles": sorted(memory_files),
                "hasSoul": soul_bytes > 0,
                "soulBytes": soul_bytes,
                "imported_bot_id": imported_map.get(entry),
            }
        )
    return out


def _copy_dir_contents(src: str, dst: str) -> None:
    if not os.path.isdir(src):
        return
    os.makedirs(dst, exist_ok=True)
    shutil.copytree(src, dst, dirs_exist_ok=True)


def import_orca_bot(
    conn: sqlite3.Connection,
    orca_id: str,
    *,
    orca_root: str | None = None,
    bots_root: str | None = None,
    force: bool = False,
) -> dict[str, Any]:
    root = bots_root or default_bots_root()
    oroot = orca_root or default_orca_bots_root()
    odir = os.path.join(oroot, orca_id)
    if not os.path.isdir(odir):
        raise ValueError(f"未找到 Orca Bot 目录: {odir}")
    raw = _read_orca_bot_meta(odir)
    name = str(raw.get("name") or orca_id).strip() or orca_id
    agent_raw = str(raw.get("agent") or "opencode").strip().lower()
    agent = _ORCA_AGENT_MAP.get(agent_raw, "opencode")
    avatar = str(raw.get("avatar") or "").strip() or "mascot:N1"
    source = f"orca:{orca_id}"
    soul = _read_text(os.path.join(odir, "SOUL.md"), "")
    memory = _read_text(os.path.join(odir, "MEMORY.md"), "")

    existing_row = conn.execute(
        "SELECT id FROM bots WHERE source = ? LIMIT 1", (source,)
    ).fetchone()
    if existing_row and not force:
        return {
            "bot": get_bot(conn, existing_row["id"]),
            "imported": False,
            "reason": "already_imported",
        }

    if existing_row and force:
        target_id = str(existing_row["id"])
        bot = update_bot(
            conn,
            bots_root=root,
            bot_id=target_id,
            name=name,
            agent=agent,
            avatar=avatar,
            color=raw.get("color") if isinstance(raw.get("color"), str) else None,
        )
        db_persona_args: dict[str, str | None] = {}
        if os.path.isfile(os.path.join(odir, "SOUL.md")):
            db_persona_args["soul"] = soul
        if os.path.isfile(os.path.join(odir, "MEMORY.md")):
            db_persona_args["memory"] = memory
        if db_persona_args:
            write_persona(conn, bots_root=root, bot_id=target_id, **db_persona_args)
        bdir = os.path.join(root, target_id)
        _copy_dir_contents(os.path.join(odir, "skills"), os.path.join(bdir, "skills"))
        _copy_dir_contents(os.path.join(odir, "memory"), os.path.join(bdir, "memory"))
        write_bot_home(root, get_bot(conn, target_id) or bot)
        return {"bot": get_bot(conn, target_id), "imported": True, "updated": True}

    existing_ids = {r["id"] for r in conn.execute("SELECT id FROM bots").fetchall()}
    chosen_id = (
        orca_id
        if (BOT_ID_RE.match(orca_id) and orca_id not in existing_ids)
        else slugify_bot_id(orca_id, existing_ids)
    )
    bot = create_bot(
        conn,
        bots_root=root,
        bot_id=chosen_id,
        name=name,
        template_id="custom",
        agent=agent,
        machine=None,
        model=None,
        effort=None,
        avatar=avatar,
        color=raw.get("color") if isinstance(raw.get("color"), str) else None,
        soul=soul or None,
        memory=memory or None,
        source=source,
    )
    target_id = bot["id"]
    bdir = os.path.join(root, target_id)
    _copy_dir_contents(os.path.join(odir, "skills"), os.path.join(bdir, "skills"))
    _copy_dir_contents(os.path.join(odir, "memory"), os.path.join(bdir, "memory"))
    write_bot_home(root, bot)
    return {"bot": get_bot(conn, target_id), "imported": True, "updated": False}
