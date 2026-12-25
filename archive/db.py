#!/usr/bin/env python3
"""SQLite WAL storage for Herdr session archives, audit events, and lifecycle state."""

from __future__ import annotations

import json
import os
import secrets
import sqlite3
import time
from typing import Any

SCHEMA_VERSION = "1"
DEFAULT_MAX_ARCHIVED = 200

SCHEMA_SQL = """
CREATE TABLE IF NOT EXISTS meta (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS archives (
  id           TEXT PRIMARY KEY,
  kind         TEXT NOT NULL CHECK (kind IN ('space', 'tab', 'pane')),
  machine      TEXT,
  space_id     TEXT NOT NULL,
  space_name   TEXT NOT NULL,
  space_named  INTEGER NOT NULL DEFAULT 0,
  tab_id       TEXT,
  tab_name     TEXT,
  tab_named    INTEGER NOT NULL DEFAULT 0,
  tab_order    INTEGER,
  title        TEXT NOT NULL,
  layout_json  TEXT,
  state        TEXT NOT NULL CHECK (state IN ('archived', 'restoring', 'restored', 'discarded')),
  archived_at  INTEGER NOT NULL,
  restored_at  INTEGER,
  discarded_at INTEGER,
  summary      TEXT
);

CREATE TABLE IF NOT EXISTS archive_terminals (
  id                 INTEGER PRIMARY KEY AUTOINCREMENT,
  archive_id         TEXT NOT NULL REFERENCES archives(id) ON DELETE CASCADE,
  tab_id             TEXT NOT NULL,
  tab_name           TEXT NOT NULL DEFAULT '',
  tab_named          INTEGER NOT NULL DEFAULT 0,
  tab_order          INTEGER NOT NULL DEFAULT 0,
  pane_key           TEXT NOT NULL,
  cwd                TEXT,
  argv_json          TEXT,
  agent              TEXT,
  session_id         TEXT,
  session_confidence TEXT NOT NULL CHECK (session_confidence IN ('exact', 'label', 'argv', 'inferred', 'none')),
  resume_cmd_json    TEXT,
  transcript_path    TEXT,
  title              TEXT,
  restored_addr      TEXT
);

CREATE TABLE IF NOT EXISTS archive_events (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  archive_id   TEXT NOT NULL,
  action       TEXT NOT NULL CHECK (action IN ('archive', 'restore_start', 'restore_done', 'restore_fail', 'discard')),
  payload_json TEXT NOT NULL,
  created_at   INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS session_lifecycle (
  host           TEXT NOT NULL,
  agent          TEXT NOT NULL,
  session_id     TEXT NOT NULL,
  state          TEXT NOT NULL CHECK (state IN ('live', 'archived', 'closed', 'deleted')),
  archive_id     TEXT,
  cwd            TEXT,
  last_exit_at   INTEGER,
  exit_reason    TEXT,
  last_argv_json TEXT,
  pinned_at      INTEGER,
  deleted_at     INTEGER,
  updated_at     INTEGER NOT NULL,
  PRIMARY KEY (host, agent, session_id)
);

CREATE INDEX IF NOT EXISTS idx_archives_state_at ON archives(state, archived_at DESC);
CREATE INDEX IF NOT EXISTS idx_archive_terminals_aid ON archive_terminals(archive_id, tab_order, id);
CREATE INDEX IF NOT EXISTS idx_archive_events_aid ON archive_events(archive_id, id);
CREATE INDEX IF NOT EXISTS idx_lifecycle_state ON session_lifecycle(state);
"""


def now_ms() -> int:
    return int(time.time() * 1000)


def host_key(machine: str | None) -> str:
    m = (machine or "").strip()
    return m if m and m != "local" else "local"


def default_db_path() -> str:
    explicit = os.environ.get("HERDR_ARCHIVE_DB")
    if explicit:
        return os.path.expanduser(explicit)
    app_home = os.environ.get("HERDR_APP_HOME") or os.path.expanduser(
        "~/.config/herdr-app"
    )
    return os.path.join(os.path.expanduser(app_home), "data", "history-archive.db")


def _json_dumps(val: Any) -> str | None:
    if val is None:
        return None
    if isinstance(val, str):
        return val
    return json.dumps(val, ensure_ascii=False)


def _json_loads(raw: str | None) -> Any:
    if raw is None or raw == "":
        return None
    try:
        return json.loads(raw)
    except ValueError:
        return raw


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
    with conn:
        conn.execute(
            "INSERT OR IGNORE INTO meta(key, value) VALUES ('schema_version', ?)",
            (SCHEMA_VERSION,),
        )
    return conn


def _hydrate_terminal(row: sqlite3.Row) -> dict[str, Any]:
    argv = _json_loads(row["argv_json"])
    resume_cmd = _json_loads(row["resume_cmd_json"])
    return {
        "id": row["id"],
        "archive_id": row["archive_id"],
        "tab_id": row["tab_id"],
        "tab_name": row["tab_name"],
        "tab_named": bool(row["tab_named"]),
        "tab_order": row["tab_order"],
        "pane_key": row["pane_key"],
        "cwd": row["cwd"],
        "argv": argv,
        "argv_json": row["argv_json"],
        "agent": row["agent"],
        "session_id": row["session_id"],
        "session_confidence": row["session_confidence"],
        "resume_cmd": resume_cmd,
        "resume_cmd_json": row["resume_cmd_json"],
        "transcript_path": row["transcript_path"],
        "title": row["title"],
        "restored_addr": row["restored_addr"],
    }


def _hydrate_archive(row: sqlite3.Row, terminals: list[dict[str, Any]]) -> dict[str, Any]:
    return {
        "id": row["id"],
        "kind": row["kind"],
        "machine": row["machine"],
        "space_id": row["space_id"],
        "space_name": row["space_name"],
        "space_named": bool(row["space_named"]),
        "tab_id": row["tab_id"],
        "tab_name": row["tab_name"],
        "tab_named": bool(row["tab_named"]),
        "tab_order": row["tab_order"],
        "title": row["title"],
        "layout": _json_loads(row["layout_json"]),
        "layout_json": row["layout_json"],
        "state": row["state"],
        "archived_at": row["archived_at"],
        "restored_at": row["restored_at"],
        "discarded_at": row["discarded_at"],
        "summary": row["summary"],
        "terminals": terminals,
    }


def get_archive(conn: sqlite3.Connection, archive_id: str) -> dict[str, Any] | None:
    row = conn.execute(
        "SELECT * FROM archives WHERE id = ?", (archive_id,)
    ).fetchone()
    if not row:
        return None
    trows = conn.execute(
        "SELECT * FROM archive_terminals WHERE archive_id = ? ORDER BY tab_order ASC, id ASC",
        (archive_id,),
    ).fetchall()
    return _hydrate_archive(row, [_hydrate_terminal(r) for r in trows])


def list_archives(
    conn: sqlite3.Connection, state: str | None = None
) -> list[dict[str, Any]]:
    if state:
        rows = conn.execute(
            "SELECT * FROM archives WHERE state = ? ORDER BY archived_at DESC, id DESC",
            (state,),
        ).fetchall()
        if not rows:
            return []
        trows = conn.execute(
            """
            SELECT t.*
              FROM archive_terminals t
              JOIN archives a ON a.id = t.archive_id
             WHERE a.state = ?
             ORDER BY t.tab_order ASC, t.id ASC
            """,
            (state,),
        ).fetchall()
    else:
        rows = conn.execute(
            "SELECT * FROM archives ORDER BY archived_at DESC, id DESC"
        ).fetchall()
        if not rows:
            return []
        trows = conn.execute(
            "SELECT * FROM archive_terminals ORDER BY tab_order ASC, id ASC"
        ).fetchall()

    by_aid: dict[str, list[dict[str, Any]]] = {r["id"]: [] for r in rows}
    for tr in trows:
        aid = tr["archive_id"]
        if aid in by_aid:
            by_aid[aid].append(_hydrate_terminal(tr))
    return [_hydrate_archive(r, by_aid[r["id"]]) for r in rows]


def _default_max_keep() -> int:
    raw = os.environ.get("HERDR_ARCHIVE_CAP")
    if raw and raw.strip().isdigit():
        return max(1, int(raw.strip()))
    return DEFAULT_MAX_ARCHIVED


def create_archive(
    conn: sqlite3.Connection,
    archive: dict[str, Any],
    terminals: list[dict[str, Any]],
    *,
    max_keep: int | None = None,
) -> dict[str, Any]:
    ts = int(archive.get("archived_at") or now_ms())
    aid = archive.get("id") or f"ar{secrets.token_hex(6)}"
    machine = archive.get("machine") or None
    if machine == "local":
        machine = None
    host = host_key(machine)
    layout_raw = (
        archive["layout_json"]
        if isinstance(archive.get("layout_json"), str)
        else _json_dumps(
            archive.get("layout_json")
            if "layout_json" in archive
            else archive.get("layout")
        )
    )

    with conn:
        conn.execute(
            """
            INSERT INTO archives (
              id, kind, machine, space_id, space_name, space_named,
              tab_id, tab_name, tab_named, tab_order, title, layout_json,
              state, archived_at, summary
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'archived', ?, ?)
            """,
            (
                aid,
                archive["kind"],
                machine,
                archive["space_id"],
                archive["space_name"],
                1 if archive.get("space_named") else 0,
                archive.get("tab_id"),
                archive.get("tab_name"),
                1 if archive.get("tab_named") else 0,
                archive.get("tab_order"),
                archive["title"],
                layout_raw,
                ts,
                archive.get("summary"),
            ),
        )

        for idx, term in enumerate(terminals):
            argv_raw = (
                term["argv_json"]
                if isinstance(term.get("argv_json"), str)
                else _json_dumps(term.get("argv"))
            )
            resume_raw = (
                term["resume_cmd_json"]
                if isinstance(term.get("resume_cmd_json"), str)
                else _json_dumps(term.get("resume_cmd"))
            )
            conn.execute(
                """
                INSERT INTO archive_terminals (
                  archive_id, tab_id, tab_name, tab_named, tab_order, pane_key,
                  cwd, argv_json, agent, session_id, session_confidence,
                  resume_cmd_json, transcript_path, title, restored_addr
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    aid,
                    term["tab_id"],
                    term.get("tab_name") or "",
                    1 if term.get("tab_named") else 0,
                    int(term.get("tab_order") or 0),
                    term.get("pane_key") or f"p{idx}",
                    term.get("cwd"),
                    argv_raw,
                    term.get("agent"),
                    term.get("session_id"),
                    term.get("session_confidence") or "none",
                    resume_raw,
                    term.get("transcript_path"),
                    term.get("title"),
                    term.get("restored_addr"),
                ),
            )

            sid = term.get("session_id")
            agent = term.get("agent")
            if sid and agent and agent != "shell":
                # Supersede any older still-'archived' rows covering the exact same (machine, agent, session_id)
                old_aids = [
                    r[0]
                    for r in conn.execute(
                        """
                        SELECT DISTINCT a.id
                          FROM archives a
                          JOIN archive_terminals t ON t.archive_id = a.id
                         WHERE a.state = 'archived'
                           AND a.id != ?
                           AND COALESCE(a.machine, '') = COALESCE(?, '')
                           AND t.agent = ?
                           AND t.session_id = ?
                        """,
                        (aid, machine, agent, sid),
                    ).fetchall()
                ]
                for old_aid in old_aids:
                    conn.execute(
                        "UPDATE archives SET state = 'discarded', discarded_at = ? WHERE id = ?",
                        (ts, old_aid),
                    )

                conn.execute(
                    """
                    INSERT INTO session_lifecycle (
                      host, agent, session_id, state, archive_id, cwd,
                      last_exit_at, exit_reason, last_argv_json, updated_at
                    ) VALUES (?, ?, ?, 'archived', ?, ?, ?, 'archived', ?, ?)
                    ON CONFLICT(host, agent, session_id) DO UPDATE SET
                      state = 'archived',
                      archive_id = excluded.archive_id,
                      deleted_at = NULL,
                      cwd = COALESCE(excluded.cwd, session_lifecycle.cwd),
                      last_exit_at = excluded.last_exit_at,
                      exit_reason = 'archived',
                      last_argv_json = COALESCE(excluded.last_argv_json, session_lifecycle.last_argv_json),
                      updated_at = excluded.updated_at
                    """,
                    (host, agent, sid, aid, term.get("cwd"), ts, argv_raw, ts),
                )

        conn.execute(
            "INSERT INTO archive_events (archive_id, action, payload_json, created_at) VALUES (?, 'archive', ?, ?)",
            (
                aid,
                json.dumps(
                    {
                        "kind": archive["kind"],
                        "machine": machine,
                        "terminal_count": len(terminals),
                    },
                    ensure_ascii=False,
                ),
                ts,
            ),
        )

        # Rolling capacity eviction: keep at most `cap` items in 'archived' state
        cap = max_keep if max_keep is not None else _default_max_keep()
        if cap > 0:
            overflow_rows = conn.execute(
                """
                SELECT id FROM archives
                 WHERE state = 'archived'
                 ORDER BY archived_at DESC, id DESC
                 LIMIT -1 OFFSET ?
                """,
                (cap,),
            ).fetchall()
            for ov in overflow_rows:
                ov_id = ov["id"]
                conn.execute(
                    "UPDATE archives SET state = 'discarded', discarded_at = ? WHERE id = ?",
                    (ts, ov_id),
                )
                conn.execute(
                    """
                    UPDATE session_lifecycle
                       SET state = 'closed',
                           archive_id = NULL,
                           updated_at = ?
                     WHERE archive_id = ? AND state = 'archived'
                    """,
                    (ts, ov_id),
                )

    rec = get_archive(conn, aid)
    assert rec is not None
    return rec


def rollback_archive(conn: sqlite3.Connection, archive_id: str, reason: str) -> None:
    ts = now_ms()
    with conn:
        conn.execute(
            """
            UPDATE session_lifecycle
               SET state = 'live',
                   archive_id = NULL,
                   exit_reason = NULL,
                   updated_at = ?
             WHERE archive_id = ? AND state = 'archived'
            """,
            (ts, archive_id),
        )
        conn.execute("DELETE FROM archives WHERE id = ?", (archive_id,))


def mark_restoring(conn: sqlite3.Connection, archive_id: str) -> None:
    ts = now_ms()
    with conn:
        conn.execute(
            "UPDATE archives SET state = 'restoring' WHERE id = ?", (archive_id,)
        )
        conn.execute(
            "INSERT INTO archive_events (archive_id, action, payload_json, created_at) VALUES (?, 'restore_start', ?, ?)",
            (archive_id, json.dumps({}, ensure_ascii=False), ts),
        )


def record_restored_addr(
    conn: sqlite3.Connection, terminal_row_id: int, addr: str
) -> None:
    with conn:
        conn.execute(
            "UPDATE archive_terminals SET restored_addr = ? WHERE id = ?",
            (addr, terminal_row_id),
        )


def mark_restored(conn: sqlite3.Connection, archive_id: str) -> None:
    ts = now_ms()
    with conn:
        conn.execute(
            "UPDATE archives SET state = 'restored', restored_at = ? WHERE id = ?",
            (ts, archive_id),
        )
        conn.execute(
            """
            UPDATE session_lifecycle
               SET state = 'live',
                   archive_id = NULL,
                   updated_at = ?
             WHERE archive_id = ? AND state != 'deleted'
            """,
            (ts, archive_id),
        )
        conn.execute(
            "INSERT INTO archive_events (archive_id, action, payload_json, created_at) VALUES (?, 'restore_done', ?, ?)",
            (archive_id, json.dumps({"restored_at": ts}, ensure_ascii=False), ts),
        )


def mark_restore_failed(
    conn: sqlite3.Connection, archive_id: str, error: str
) -> None:
    ts = now_ms()
    with conn:
        conn.execute(
            "UPDATE archives SET state = 'archived' WHERE id = ? AND state = 'restoring'",
            (archive_id,),
        )
        conn.execute(
            "INSERT INTO archive_events (archive_id, action, payload_json, created_at) VALUES (?, 'restore_fail', ?, ?)",
            (archive_id, json.dumps({"error": error}, ensure_ascii=False), ts),
        )


def discard_archive(
    conn: sqlite3.Connection, archive_id: str, tombstone: bool = False
) -> None:
    ts = now_ms()
    with conn:
        conn.execute(
            "UPDATE archives SET state = 'discarded', discarded_at = ? WHERE id = ?",
            (ts, archive_id),
        )
        if tombstone:
            conn.execute(
                """
                UPDATE session_lifecycle
                   SET state = 'deleted',
                       archive_id = NULL,
                       deleted_at = COALESCE(deleted_at, ?),
                       updated_at = ?
                 WHERE archive_id = ?
                """,
                (ts, ts, archive_id),
            )
        else:
            conn.execute(
                """
                UPDATE session_lifecycle
                   SET state = 'closed',
                       archive_id = NULL,
                       updated_at = ?
                 WHERE archive_id = ? AND state = 'archived'
                """,
                (ts, archive_id),
            )
        conn.execute(
            "INSERT INTO archive_events (archive_id, action, payload_json, created_at) VALUES (?, 'discard', ?, ?)",
            (
                archive_id,
                json.dumps({"tombstone": bool(tombstone)}, ensure_ascii=False),
                ts,
            ),
        )


def prune_archives(
    conn: sqlite3.Connection, older_than_days: int | None = None
) -> int:
    ts = now_ms()
    with conn:
        if older_than_days is not None and older_than_days > 0:
            cutoff = ts - int(older_than_days) * 86400 * 1000
            rows = conn.execute(
                "SELECT id FROM archives WHERE state = 'archived' AND archived_at < ?",
                (cutoff,),
            ).fetchall()
        else:
            rows = conn.execute(
                "SELECT id FROM archives WHERE state = 'archived'"
            ).fetchall()
        for r in rows:
            aid = r["id"]
            conn.execute(
                "UPDATE archives SET state = 'discarded', discarded_at = ? WHERE id = ?",
                (ts, aid),
            )
            conn.execute(
                """
                UPDATE session_lifecycle
                   SET state = 'closed',
                       archive_id = NULL,
                       updated_at = ?
                 WHERE archive_id = ? AND state = 'archived'
                """,
                (ts, aid),
            )
    return len(rows)


def set_tombstone(
    conn: sqlite3.Connection,
    host: str,
    agent: str,
    session_id: str,
    deleted: bool,
) -> None:
    ts = now_ms()
    norm_host = host_key(host)
    with conn:
        if deleted:
            conn.execute(
                """
                INSERT INTO session_lifecycle (
                  host, agent, session_id, state, deleted_at, updated_at
                ) VALUES (?, ?, ?, 'deleted', ?, ?)
                ON CONFLICT(host, agent, session_id) DO UPDATE SET
                  state = 'deleted',
                  archive_id = NULL,
                  deleted_at = excluded.deleted_at,
                  updated_at = excluded.updated_at
                """,
                (norm_host, agent, session_id, ts, ts),
            )
        else:
            conn.execute(
                """
                UPDATE session_lifecycle
                   SET state = CASE WHEN archive_id IS NOT NULL THEN 'archived' ELSE 'closed' END,
                       deleted_at = NULL,
                       updated_at = ?
                 WHERE host = ? AND agent = ? AND session_id = ?
                """,
                (ts, norm_host, agent, session_id),
            )


def list_events(conn: sqlite3.Connection, archive_id: str) -> list[dict[str, Any]]:
    rows = conn.execute(
        "SELECT * FROM archive_events WHERE archive_id = ? ORDER BY id ASC",
        (archive_id,),
    ).fetchall()
    return [
        {
            "id": r["id"],
            "archive_id": r["archive_id"],
            "action": r["action"],
            "payload": _json_loads(r["payload_json"]),
            "created_at": r["created_at"],
        }
        for r in rows
    ]


def list_lifecycle(conn: sqlite3.Connection) -> list[dict[str, Any]]:
    rows = conn.execute(
        "SELECT * FROM session_lifecycle ORDER BY updated_at DESC"
    ).fetchall()
    return [
        {
            "host": r["host"],
            "agent": r["agent"],
            "session_id": r["session_id"],
            "state": r["state"],
            "archive_id": r["archive_id"],
            "cwd": r["cwd"],
            "last_exit_at": r["last_exit_at"],
            "exit_reason": r["exit_reason"],
            "last_argv": _json_loads(r["last_argv_json"]),
            "pinned_at": r["pinned_at"],
            "deleted_at": r["deleted_at"],
            "updated_at": r["updated_at"],
        }
        for r in rows
    ]
