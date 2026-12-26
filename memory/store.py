"""Shared memory store for Herdr Bots & Coding Agents (Alma 1:1 Phase 1).

Layers (no vector/embedding search in Phase 1):
  - Editable Markdown files under `<root>` (`~/.config/herdr-app/memory/`):
      USER.md                 Owner profile (workspace `<cwd>/USER.md` overrides global)
      MEMORY.md               Curated shared long-term memory
      memory/YYYY-MM-DD.md    Daily notes (only today + yesterday injected, tail-truncated)
      people/<name>.md        People profiles (on-demand only, not auto-injected)
  - SQLite WAL database `<root>/memory.db`:
      memories                Structured memories (scope: global | project | bot)
      memory_archive          Soft-deleted / deduped / expired records (reversible)
      memory_sleep_runs       Cleanup & dedup run audit log
      project_cards           Project brief/focus/resume (owner confirm vs agent propose) + pins
      reference_links         URI backlink / outlink / related graph
"""

from __future__ import annotations

import datetime as dt
import json
import os
import re
import sqlite3
import tempfile
import unicodedata
import uuid
from typing import Any

MAX_PINS = 32
DEFAULT_TAIL_CHARS = 1800
DEFAULT_TTL_DAYS = 30
DEFAULT_ARCHIVE_DAYS = 30
VALID_SCOPES = ("global", "project", "bot")
VALID_DURABILITIES = ("permanent", "temporary")

SAFE_NAME_RE = re.compile(r"[^A-Za-z0-9\u4e00-\u9fff._-]+")
DATE_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")

SCHEMA_SQL = """
CREATE TABLE IF NOT EXISTS memories (
  id         TEXT PRIMARY KEY,
  content    TEXT NOT NULL,
  metadata   TEXT NOT NULL,
  scope      TEXT NOT NULL DEFAULT 'global',
  project    TEXT NOT NULL DEFAULT '',
  bot_id     TEXT NOT NULL DEFAULT '',
  thread_id  TEXT,
  message_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_memories_scope_project ON memories (scope, project);
CREATE INDEX IF NOT EXISTS idx_memories_bot_id ON memories (bot_id);
CREATE INDEX IF NOT EXISTS idx_memories_updated_at ON memories (updated_at DESC);

CREATE TABLE IF NOT EXISTS memory_archive (
  id                  TEXT PRIMARY KEY,
  content             TEXT NOT NULL,
  metadata            TEXT NOT NULL,
  scope               TEXT NOT NULL DEFAULT 'global',
  project             TEXT NOT NULL DEFAULT '',
  bot_id              TEXT NOT NULL DEFAULT '',
  thread_id           TEXT,
  message_id          TEXT,
  original_created_at TEXT NOT NULL,
  original_updated_at TEXT NOT NULL,
  archived_at         TEXT NOT NULL,
  reason              TEXT NOT NULL,
  run_id              TEXT,
  merged_into         TEXT
);

CREATE INDEX IF NOT EXISTS idx_memory_archive_at ON memory_archive (archived_at DESC);

CREATE TABLE IF NOT EXISTS memory_sleep_runs (
  id               TEXT PRIMARY KEY,
  trigger          TEXT NOT NULL,
  status           TEXT NOT NULL,
  archived_exact   INTEGER NOT NULL DEFAULT 0,
  archived_expired INTEGER NOT NULL DEFAULT 0,
  purged_archive   INTEGER NOT NULL DEFAULT 0,
  llm_added        INTEGER NOT NULL DEFAULT 0,
  llm_merged       INTEGER NOT NULL DEFAULT 0,
  llm_proposals    INTEGER NOT NULL DEFAULT 0,
  summary          TEXT NOT NULL DEFAULT '',
  error            TEXT NOT NULL DEFAULT '',
  started_at       TEXT NOT NULL,
  finished_at      TEXT
);

CREATE TABLE IF NOT EXISTS project_cards (
  project      TEXT PRIMARY KEY,
  label        TEXT NOT NULL DEFAULT '',
  brief        TEXT NOT NULL DEFAULT '',
  focus        TEXT NOT NULL DEFAULT '',
  resume       TEXT NOT NULL DEFAULT '[]',
  pins         TEXT NOT NULL DEFAULT '[]',
  proposal     TEXT,
  updated_at   TEXT NOT NULL,
  confirmed_at TEXT
);

CREATE TABLE IF NOT EXISTS reference_links (
  id         TEXT PRIMARY KEY,
  from_uri   TEXT NOT NULL,
  to_uri     TEXT NOT NULL,
  to_kind    TEXT NOT NULL DEFAULT '',
  label      TEXT NOT NULL DEFAULT '',
  source     TEXT NOT NULL DEFAULT 'manual',
  created_at TEXT NOT NULL,
  UNIQUE(from_uri, to_uri, source)
);

CREATE INDEX IF NOT EXISTS idx_ref_links_from ON reference_links (from_uri);
CREATE INDEX IF NOT EXISTS idx_ref_links_to ON reference_links (to_uri);
"""


# ── Low-level helpers ──


def default_app_home() -> str:
    return os.path.expanduser(os.environ.get("HERDR_APP_HOME") or "~/.config/herdr-app")


def default_memory_root() -> str:
    env_dir = os.environ.get("HERDR_MEMORY_DIR")
    if env_dir:
        return os.path.expanduser(env_dir)
    return os.path.join(default_app_home(), "memory")


def default_db_path(root: str | None = None) -> str:
    return os.path.join(root or default_memory_root(), "memory.db")


def utc_now(now: dt.datetime | None = None) -> dt.datetime:
    if now is not None:
        return now.astimezone(dt.timezone.utc) if now.tzinfo else now.replace(tzinfo=dt.timezone.utc)
    return dt.datetime.now(dt.timezone.utc)


def iso_now(now: dt.datetime | None = None) -> str:
    return utc_now(now).isoformat().replace("+00:00", "Z")


def parse_iso(value: str | None) -> dt.datetime | None:
    if not value:
        return None
    s = str(value).strip()
    if s.endswith("Z"):
        s = s[:-1] + "+00:00"
    try:
        parsed = dt.datetime.fromisoformat(s)
        return parsed.astimezone(dt.timezone.utc) if parsed.tzinfo else parsed.replace(tzinfo=dt.timezone.utc)
    except ValueError:
        return None


def _atomic_write(path: str, content: str) -> None:
    parent = os.path.dirname(os.path.abspath(path))
    os.makedirs(parent, exist_ok=True)
    fd, tmp = tempfile.mkstemp(prefix=".tmp-", dir=parent)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            fh.write(content)
        os.replace(tmp, path)
    except Exception:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise


def _read_text(path: str, fallback: str = "") -> str:
    try:
        with open(path, "r", encoding="utf-8") as fh:
            return fh.read()
    except OSError:
        return fallback


def _is_meaningful_md(text: str, empty_headers: tuple[str, ...]) -> bool:
    stripped = text.strip()
    if not stripped:
        return False
    return stripped not in empty_headers


def normalize_content_key(content: str) -> str:
    """Alma exact-dup key: NFC normalize, collapse whitespace, trim."""
    nfc = unicodedata.normalize("NFC", str(content or ""))
    return re.sub(r"\s+", " ", nfc).strip()


def _safe_person_name(name: str) -> str:
    raw = str(name or "").strip()
    if not raw or "/" in raw or "\\" in raw or ".." in raw:
        raise ValueError(f"非法的人物名称：{name!r}")
    if raw.endswith(".md"):
        raw = raw[:-3]
    clean = SAFE_NAME_RE.sub("-", raw).strip(".-_")
    if not clean:
        raise ValueError(f"非法的人物名称：{name!r}")
    return clean[:64]


def _validate_date(date_str: str | None) -> str:
    if not date_str:
        return dt.date.today().isoformat()
    s = str(date_str).strip()
    if not DATE_RE.match(s):
        raise ValueError(f"日期格式必须为 YYYY-MM-DD：{date_str!r}")
    return s


def normalize_project(project_or_cwd: str | None) -> str:
    """Normalize project identifier; resolve git worktrees back to their main repo root."""
    if not project_or_cwd:
        return ""
    raw = str(project_or_cwd).strip()
    if not raw:
        return ""
    expanded = os.path.expanduser(raw)
    if os.path.isdir(expanded):
        real = os.path.realpath(expanded)
        git_file = os.path.join(real, ".git")
        if os.path.isfile(git_file):
            git_text = _read_text(git_file, "").strip()
            m = re.match(r"^gitdir:\s*(.+)$", git_text)
            if m:
                gitdir = m.group(1).strip()
                if not os.path.isabs(gitdir):
                    gitdir = os.path.normpath(os.path.join(real, gitdir))
                marker = f"{os.sep}.git{os.sep}worktrees{os.sep}"
                idx = gitdir.find(marker)
                if idx > 0:
                    return os.path.realpath(gitdir[:idx])
        return real
    if raw.startswith(("/", "~")):
        return os.path.normpath(expanded)
    return raw


def _project_label(project: str) -> str:
    if not project:
        return ""
    return os.path.basename(project.rstrip("/")) or project


def _project_uri(project: str) -> str:
    return f"herdr://project/{_project_label(project) or 'unknown'}"


def _new_id(prefix: str) -> str:
    return f"{prefix}_{uuid.uuid4().hex[:12]}"


def _load_json(raw: str | None, fallback: Any) -> Any:
    if not raw:
        return fallback
    try:
        return json.loads(raw)
    except ValueError:
        return fallback


# ── Layout & DB ──


def ensure_layout(root: str | None = None, *, migrate_owner_path: str | None = None) -> dict[str, str]:
    base = root or default_memory_root()
    daily_dir = os.path.join(base, "memory")
    people_dir = os.path.join(base, "people")
    os.makedirs(daily_dir, exist_ok=True)
    os.makedirs(people_dir, exist_ok=True)

    user_path = os.path.join(base, "USER.md")
    mem_path = os.path.join(base, "MEMORY.md")

    if not os.path.isfile(user_path):
        seed_user = "# USER\n"
        if migrate_owner_path and os.path.isfile(migrate_owner_path):
            old = _read_text(migrate_owner_path, "")
            if _is_meaningful_md(old, ("# OWNER", "# USER")):
                seed_user = old.strip() + "\n"
        _atomic_write(user_path, seed_user)

    if not os.path.isfile(mem_path):
        _atomic_write(mem_path, "# MEMORY\n")

    return {
        "root": base,
        "db": default_db_path(base),
        "user": user_path,
        "memory": mem_path,
        "daily_dir": daily_dir,
        "people_dir": people_dir,
    }


def connect(db_path: str | None = None) -> sqlite3.Connection:
    target = db_path or default_db_path()
    os.makedirs(os.path.dirname(os.path.abspath(target)), exist_ok=True)
    conn = sqlite3.connect(target)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA journal_mode=WAL")
    conn.execute("PRAGMA foreign_keys=ON")
    init_db(conn)
    return conn


def init_db(conn: sqlite3.Connection) -> None:
    conn.executescript(SCHEMA_SQL)
    existing_cols = {
        str(r["name"])
        for r in conn.execute("PRAGMA table_info(memory_sleep_runs)").fetchall()
    }
    migrations = (
        ("llm_added", "INTEGER NOT NULL DEFAULT 0"),
        ("llm_merged", "INTEGER NOT NULL DEFAULT 0"),
        ("llm_proposals", "INTEGER NOT NULL DEFAULT 0"),
        ("summary", "TEXT NOT NULL DEFAULT ''"),
    )
    for col, ddl in migrations:
        if col not in existing_cols:
            conn.execute(f"ALTER TABLE memory_sleep_runs ADD COLUMN {col} {ddl}")
    conn.commit()


# ── File Memory (1:1 Alma persona-context.ts) ──


def user_profile_path(root: str | None = None, cwd: str | None = None) -> str:
    base = root or default_memory_root()
    if cwd:
        ws_user = os.path.join(os.path.expanduser(cwd), "USER.md")
        if os.path.isfile(ws_user):
            return ws_user
    return os.path.join(base, "USER.md")


def read_user_profile(root: str | None = None, cwd: str | None = None) -> dict[str, str]:
    path = user_profile_path(root, cwd=cwd)
    base = root or default_memory_root()
    is_workspace = os.path.realpath(path) != os.path.realpath(os.path.join(base, "USER.md"))
    return {
        "path": path,
        "source": "workspace" if is_workspace else "global",
        "content": _read_text(path, "# USER\n"),
    }


def write_user_profile(root: str | None, content: str) -> str:
    paths = ensure_layout(root)
    text = str(content or "").strip()
    _atomic_write(paths["user"], (text if text else "# USER") + "\n")
    return paths["user"]


def people_list(root: str | None = None) -> list[dict[str, str]]:
    paths = ensure_layout(root)
    out: list[dict[str, str]] = []
    for fn in sorted(os.listdir(paths["people_dir"])):
        if not fn.endswith(".md"):
            continue
        p = os.path.join(paths["people_dir"], fn)
        if not os.path.isfile(p):
            continue
        out.append({"name": fn[:-3], "path": p})
    return out


def people_read(root: str | None, name: str) -> dict[str, str] | None:
    paths = ensure_layout(root)
    safe = _safe_person_name(name)
    p = os.path.join(paths["people_dir"], f"{safe}.md")
    if not os.path.isfile(p):
        return None
    return {"name": safe, "path": p, "content": _read_text(p, "")}


def people_write(root: str | None, name: str, content: str) -> dict[str, str]:
    paths = ensure_layout(root)
    safe = _safe_person_name(name)
    p = os.path.join(paths["people_dir"], f"{safe}.md")
    text = str(content or "").strip()
    _atomic_write(p, (text if text else f"# {safe}") + "\n")
    return {"name": safe, "path": p}


def people_append(root: str | None, name: str, text: str) -> dict[str, str]:
    paths = ensure_layout(root)
    safe = _safe_person_name(name)
    p = os.path.join(paths["people_dir"], f"{safe}.md")
    existing = _read_text(p, f"# {safe}\n").rstrip()
    line = str(text or "").strip()
    if not line:
        raise ValueError("追加内容不能为空")
    entry = line if line.startswith("-") else f"- {dt.date.today().isoformat()}: {line}"
    _atomic_write(p, f"{existing}\n{entry}\n")
    return {"name": safe, "path": p}


def people_delete(root: str | None, name: str) -> bool:
    paths = ensure_layout(root)
    safe = _safe_person_name(name)
    p = os.path.join(paths["people_dir"], f"{safe}.md")
    if not os.path.isfile(p):
        return False
    os.unlink(p)
    return True


def note_path(root: str | None = None, date_str: str | None = None, *, bot_home: str | None = None) -> str:
    d = _validate_date(date_str)
    if bot_home:
        return os.path.join(bot_home, "memory", f"{d}.md")
    base = root or default_memory_root()
    return os.path.join(base, "memory", f"{d}.md")


def note_read(root: str | None = None, date_str: str | None = None, *, bot_home: str | None = None) -> dict[str, str]:
    d = _validate_date(date_str)
    p = note_path(root, d, bot_home=bot_home)
    return {"date": d, "path": p, "content": _read_text(p, "")}


def note_append(
    root: str | None,
    text: str,
    *,
    date_str: str | None = None,
    bot_home: str | None = None,
    author: str = "",
) -> dict[str, str]:
    line = str(text or "").strip()
    if not line:
        raise ValueError("笔记内容不能为空")
    d = _validate_date(date_str)
    p = note_path(root, d, bot_home=bot_home)
    os.makedirs(os.path.dirname(p), exist_ok=True)
    existing = _read_text(p, f"# {d}\n").rstrip()
    prefix = f"[{author}] " if author else ""
    bullet = line if line.startswith("-") else f"- {prefix}{line}"
    _atomic_write(p, f"{existing}\n{bullet}\n")
    return {"date": d, "path": p}


def _tail_text(text: str, limit: int) -> str:
    s = text.strip()
    if limit <= 0 or len(s) <= limit:
        return s
    return "…（已截取最新部分）\n" + s[-limit:]


# ── Project Cards & Pinned References (1:1 Alma permission boundary) ──


def _hydrate_card(row: sqlite3.Row | None) -> dict[str, Any] | None:
    if not row:
        return None
    return {
        "project": row["project"],
        "label": row["label"] or _project_label(row["project"]),
        "uri": _project_uri(row["project"]),
        "brief": row["brief"] or "",
        "focus": row["focus"] or "",
        "resume": _load_json(row["resume"], []),
        "pins": _load_json(row["pins"], []),
        "proposal": _load_json(row["proposal"], None),
        "updated_at": row["updated_at"],
        "confirmed_at": row["confirmed_at"],
    }


def card_get(conn: sqlite3.Connection, project_or_cwd: str) -> dict[str, Any] | None:
    project = normalize_project(project_or_cwd)
    if not project:
        return None
    row = conn.execute("SELECT * FROM project_cards WHERE project = ?", (project,)).fetchone()
    return _hydrate_card(row)


def card_list(conn: sqlite3.Connection) -> list[dict[str, Any]]:
    rows = conn.execute("SELECT * FROM project_cards ORDER BY updated_at DESC").fetchall()
    return [c for c in (_hydrate_card(r) for r in rows) if c]


def _ensure_card_row(conn: sqlite3.Connection, project: str, label: str = "") -> None:
    now = iso_now()
    conn.execute(
        "INSERT OR IGNORE INTO project_cards (project, label, updated_at) VALUES (?, ?, ?)",
        (project, label or _project_label(project), now),
    )


def card_propose(
    conn: sqlite3.Connection,
    project_or_cwd: str,
    *,
    brief: str | None = None,
    focus: str | None = None,
    resume: list[dict[str, Any]] | None = None,
    reason: str = "",
    source: str = "agent",
    label: str = "",
) -> dict[str, Any]:
    project = normalize_project(project_or_cwd)
    if not project:
        raise ValueError("请指定 --project 或 --cwd")
    if brief is None and focus is None and resume is None:
        raise ValueError("至少提供 brief / focus / resume 之一")
    if not str(reason or "").strip():
        raise ValueError("propose 必须说明 --reason")
    proposal: dict[str, Any] = {"reason": str(reason).strip(), "source": source, "proposedAt": iso_now()}
    if brief is not None:
        proposal["brief"] = str(brief).strip()
    if focus is not None:
        proposal["focus"] = str(focus).strip()
    if resume is not None:
        proposal["resume"] = resume
    now = iso_now()
    with conn:
        _ensure_card_row(conn, project, label=label)
        conn.execute(
            "UPDATE project_cards SET proposal = ?, updated_at = ? WHERE project = ?",
            (json.dumps(proposal, ensure_ascii=False), now, project),
        )
    return card_get(conn, project) or {}


def card_set(
    conn: sqlite3.Connection,
    project_or_cwd: str,
    *,
    brief: str | None = None,
    focus: str | None = None,
    resume: list[dict[str, Any]] | None = None,
    label: str = "",
) -> dict[str, Any]:
    project = normalize_project(project_or_cwd)
    if not project:
        raise ValueError("请指定 --project 或 --cwd")
    now = iso_now()
    with conn:
        _ensure_card_row(conn, project, label=label)
        cur = conn.execute("SELECT * FROM project_cards WHERE project = ?", (project,)).fetchone()
        new_label = label or (cur["label"] if cur else "") or _project_label(project)
        new_brief = str(brief).strip() if brief is not None else (cur["brief"] if cur else "")
        new_focus = str(focus).strip() if focus is not None else (cur["focus"] if cur else "")
        new_resume = json.dumps(resume, ensure_ascii=False) if resume is not None else (cur["resume"] if cur else "[]")
        conn.execute(
            "UPDATE project_cards SET label = ?, brief = ?, focus = ?, resume = ?, proposal = NULL, updated_at = ?, confirmed_at = ? WHERE project = ?",
            (new_label, new_brief, new_focus, new_resume, now, now, project),
        )
    return card_get(conn, project) or {}


def card_confirm(conn: sqlite3.Connection, project_or_cwd: str) -> dict[str, Any]:
    card = card_get(conn, project_or_cwd)
    if not card or not card.get("proposal"):
        raise ValueError("该项目没有待确认的卡片提议")
    prop = card["proposal"]
    return card_set(
        conn,
        card["project"],
        brief=prop.get("brief") if "brief" in prop else None,
        focus=prop.get("focus") if "focus" in prop else None,
        resume=prop.get("resume") if "resume" in prop else None,
        label=card["label"],
    )


def card_reject(conn: sqlite3.Connection, project_or_cwd: str) -> dict[str, Any]:
    project = normalize_project(project_or_cwd)
    card = card_get(conn, project)
    if not card:
        raise ValueError("未找到该项目卡片")
    with conn:
        conn.execute("UPDATE project_cards SET proposal = NULL, updated_at = ? WHERE project = ?", (iso_now(), project))
    return card_get(conn, project) or {}


def pins_get(conn: sqlite3.Connection, project_or_cwd: str) -> list[dict[str, str]]:
    card = card_get(conn, project_or_cwd)
    return list(card.get("pins") or []) if card else []


def pins_add(conn: sqlite3.Connection, project_or_cwd: str, uri: str, label: str = "") -> list[dict[str, str]]:
    project = normalize_project(project_or_cwd)
    clean_uri = str(uri or "").strip()
    if not project or not clean_uri:
        raise ValueError("project 与 uri 不能为空")
    with conn:
        _ensure_card_row(conn, project)
        cur = conn.execute("SELECT pins FROM project_cards WHERE project = ?", (project,)).fetchone()
        pins: list[dict[str, str]] = _load_json(cur["pins"] if cur else "[]", [])
        pins = [p for p in pins if p.get("uri") != clean_uri]
        if len(pins) >= MAX_PINS:
            raise ValueError(f"每个项目最多置顶 {MAX_PINS} 条引用")
        pins.append({"uri": clean_uri, "label": str(label or clean_uri).strip()})
        conn.execute(
            "UPDATE project_cards SET pins = ?, updated_at = ? WHERE project = ?",
            (json.dumps(pins, ensure_ascii=False), iso_now(), project),
        )
    return pins


def pins_rm(conn: sqlite3.Connection, project_or_cwd: str, uri: str) -> list[dict[str, str]]:
    project = normalize_project(project_or_cwd)
    clean_uri = str(uri or "").strip()
    with conn:
        _ensure_card_row(conn, project)
        cur = conn.execute("SELECT pins FROM project_cards WHERE project = ?", (project,)).fetchone()
        pins = [p for p in _load_json(cur["pins"] if cur else "[]", []) if p.get("uri") != clean_uri]
        conn.execute(
            "UPDATE project_cards SET pins = ?, updated_at = ? WHERE project = ?",
            (json.dumps(pins, ensure_ascii=False), iso_now(), project),
        )
    return pins


def format_project_card_block(card: dict[str, Any] | None) -> str:
    if not card or not (card.get("brief") or card.get("focus") or card.get("resume")):
        return ""
    lines = [f'<project_card project="{card["label"]}" uri="{card["uri"]}">']
    if card.get("brief"):
        lines.append(f"What this project is: {card['brief']}")
    if card.get("focus"):
        lines.append(f"Current focus: {card['focus']}")
    resume = card.get("resume") or []
    if resume:
        lines.append("Resume from:")
        for item in resume:
            note = f" ({item['note']})" if item.get("note") else ""
            lines.append(f"- {item.get('label') or item.get('uri')} -> {item.get('uri')}{note}")
    lines.append("</project_card>")
    return "\n".join(lines)


def format_pinned_refs_block(pins: list[dict[str, str]]) -> str:
    if not pins:
        return ""
    lines = ["<referenced_objects>", "Project pins:"]
    for p in pins:
        lines.append(f"- {p.get('label') or p.get('uri')} -> {p.get('uri')}")
    lines.append("</referenced_objects>")
    return "\n".join(lines)


def select_top_memories(
    conn: sqlite3.Connection,
    *,
    project: str = "",
    bot_id: str = "",
    project_limit: int = 5,
    global_limit: int = 5,
    min_global_importance: int = 4,
    bot_limit: int = 3,
) -> dict[str, list[dict[str, Any]]]:
    """Select lean, deduplicated Top-N memories for prompt injection without touching access counts."""
    norm_project = normalize_project(project) if project else ""
    clean_bot = str(bot_id or "").strip()
    seen: set[str] = set()

    def _sort_key(row: sqlite3.Row) -> tuple[int, str]:
        meta = _load_json(row["metadata"], {})
        return (-int(meta.get("importance") or 3), row["updated_at"])

    def _sort_rows(rows: list[sqlite3.Row]) -> list[sqlite3.Row]:
        ordered = sorted(rows, key=lambda r: _sort_key(r)[0])
        grouped: list[sqlite3.Row] = []
        i = 0
        while i < len(ordered):
            imp = _sort_key(ordered[i])[0]
            j = i + 1
            while j < len(ordered) and _sort_key(ordered[j])[0] == imp:
                j += 1
            grouped.extend(sorted(ordered[i:j], key=lambda r: r["updated_at"], reverse=True))
            i = j
        return grouped

    def _pick(rows: list[sqlite3.Row], limit: int) -> list[dict[str, Any]]:
        if limit <= 0:
            return []
        picked: list[dict[str, Any]] = []
        for r in _sort_rows(rows):
            if r["id"] in seen:
                continue
            seen.add(r["id"])
            picked.append(_hydrate_memory(r))
            if len(picked) >= limit:
                break
        return picked

    project_items: list[dict[str, Any]] = []
    if norm_project and project_limit > 0:
        rows = conn.execute("SELECT * FROM memories WHERE project = ?", (norm_project,)).fetchall()
        project_items = _pick(rows, int(project_limit))

    global_items: list[dict[str, Any]] = []
    if global_limit > 0:
        rows = conn.execute("SELECT * FROM memories WHERE scope = 'global' AND project = ''").fetchall()
        eligible = [
            r
            for r in rows
            if int(_load_json(r["metadata"], {}).get("importance") or 3) >= int(min_global_importance)
        ]
        global_items = _pick(eligible, int(global_limit))

    bot_items: list[dict[str, Any]] = []
    if clean_bot and bot_limit > 0:
        rows = conn.execute(
            "SELECT * FROM memories WHERE scope = 'bot' AND bot_id = ?",
            (clean_bot,),
        ).fetchall()
        bot_items = _pick(rows, int(bot_limit))

    return {"project": project_items, "global": global_items, "bot": bot_items}


def format_top_memories_block(
    conn: sqlite3.Connection,
    *,
    project: str = "",
    bot_id: str = "",
    project_limit: int = 5,
    global_limit: int = 5,
    min_global_importance: int = 4,
    bot_limit: int = 3,
    max_item_chars: int = 240,
) -> str:
    """Format selected Top-N structured memories as a compact <shared_memories> block."""
    buckets = select_top_memories(
        conn,
        project=project,
        bot_id=bot_id,
        project_limit=project_limit,
        global_limit=global_limit,
        min_global_importance=min_global_importance,
        bot_limit=bot_limit,
    )
    if not (buckets["project"] or buckets["global"] or buckets["bot"]):
        return ""

    norm_project = normalize_project(project) if project else ""
    clean_bot = str(bot_id or "").strip()

    def _fmt_item(m: dict[str, Any]) -> str:
        meta = m.get("metadata") or {}
        imp = int(meta.get("importance") or 3)
        dur = str(meta.get("durability") or "permanent")
        text = " ".join(str(m.get("content") or "").split())
        if max_item_chars > 0 and len(text) > max_item_chars:
            text = text[: max_item_chars - 1] + "…"
        return f"- [★{imp}, {dur}] {text}"

    lines = ["<shared_memories>"]
    if buckets["project"]:
        lines.append(f"Project memories ({_project_label(norm_project)}):")
        lines.extend(_fmt_item(m) for m in buckets["project"])
    if buckets["global"]:
        lines.append(f"Global high-priority memories (★{int(min_global_importance)}+):")
        lines.extend(_fmt_item(m) for m in buckets["global"])
    if buckets["bot"]:
        lines.append(f"Bot memories ({clean_bot}):")
        lines.extend(_fmt_item(m) for m in buckets["bot"])
    lines.append("</shared_memories>")
    return "\n".join(lines)


def build_file_context(
    conn: sqlite3.Connection | None,
    root: str | None = None,
    *,
    cwd: str | None = None,
    bot_home: str | None = None,
    bot_id: str | None = None,
    tail_chars: int = DEFAULT_TAIL_CHARS,
    today: dt.date | None = None,
    include_top_memories: bool = True,
) -> str:
    """Build Alma-style prompt context (USER.md + MEMORY.md + today/yesterday notes + card + pins + top memories)."""
    base = root or default_memory_root()
    ensure_layout(base)
    day = today or dt.date.today()
    prev = day - dt.timedelta(days=1)

    blocks: list[str] = []
    user = read_user_profile(base, cwd=cwd)
    if _is_meaningful_md(user["content"], ("# USER", "# OWNER")):
        blocks.append(
            f"USER PROFILE ({user['source']}: {user['path']}):\n{_tail_text(user['content'], tail_chars)}"
        )

    global_mem_path = os.path.join(base, "MEMORY.md")
    global_mem = _read_text(global_mem_path, "")
    if _is_meaningful_md(global_mem, ("# MEMORY",)):
        blocks.append(
            f"LONG-TERM SHARED MEMORY ({global_mem_path}):\n{_tail_text(global_mem, tail_chars)}"
        )

    for label, d in (("Today's Notes", day.isoformat()), ("Yesterday's Notes", prev.isoformat())):
        global_note = _read_text(note_path(base, d), "")
        if _is_meaningful_md(global_note, (f"# {d}",)):
            blocks.append(f"## {label} ({d}, shared)\n{_tail_text(global_note, tail_chars)}")
        if bot_home:
            bot_note = _read_text(note_path(base, d, bot_home=bot_home), "")
            if _is_meaningful_md(bot_note, (f"# {d}",)):
                blocks.append(f"## {label} ({d}, bot)\n{_tail_text(bot_note, tail_chars)}")

    if conn is not None and cwd:
        card = card_get(conn, cwd)
        card_block = format_project_card_block(card)
        if card_block:
            blocks.append(card_block)
        pins_block = format_pinned_refs_block((card or {}).get("pins") or [])
        if pins_block:
            blocks.append(pins_block)

    if conn is not None and include_top_memories:
        top_block = format_top_memories_block(conn, project=cwd or "", bot_id=bot_id or "")
        if top_block:
            blocks.append(top_block)

    return "\n\n".join(blocks)


# ── Structured Memories CRUD + Archive + Sleep ──


def _hydrate_memory(row: sqlite3.Row) -> dict[str, Any]:
    meta = _load_json(row["metadata"], {})
    return {
        "id": row["id"],
        "content": row["content"],
        "metadata": meta,
        "scope": row["scope"],
        "project": row["project"],
        "project_label": _project_label(row["project"]) if row["project"] else "",
        "bot_id": row["bot_id"],
        "thread_id": row["thread_id"],
        "message_id": row["message_id"],
        "created_at": row["created_at"],
        "updated_at": row["updated_at"],
    }


def add_memory(
    conn: sqlite3.Connection,
    content: str,
    *,
    scope: str | None = None,
    project: str = "",
    bot_id: str = "",
    durability: str = "permanent",
    importance: int = 3,
    tags: list[str] | None = None,
    source: str = "manual",
    expires_at: str | None = None,
    ttl_days: int | None = None,
    thread_id: str | None = None,
    message_id: str | None = None,
    now: dt.datetime | None = None,
) -> dict[str, Any]:
    clean = str(content or "").strip()
    if not clean:
        raise ValueError("记忆内容不能为空")
    norm_project = normalize_project(project) if project else ""
    clean_bot = str(bot_id or "").strip()
    if scope is None:
        resolved_scope = "bot" if clean_bot else ("project" if norm_project else "global")
    else:
        resolved_scope = scope
    if resolved_scope not in VALID_SCOPES:
        raise ValueError(f"scope 必须是 {' | '.join(VALID_SCOPES)}")
    if durability not in VALID_DURABILITIES:
        raise ValueError(f"durability 必须是 {' | '.join(VALID_DURABILITIES)}")
    imp = max(1, min(5, int(importance)))

    ts_dt = utc_now(now)
    ts = iso_now(ts_dt)

    # Exact NFC dedup within (scope, project, bot_id)
    key = normalize_content_key(clean)
    rows = conn.execute(
        "SELECT * FROM memories WHERE scope = ? AND project = ? AND bot_id = ?",
        (resolved_scope, norm_project, clean_bot),
    ).fetchall()
    for r in rows:
        if normalize_content_key(r["content"]) == key:
            existing = _hydrate_memory(r)
            existing["deduped"] = True
            return existing

    resolved_expires = expires_at
    if durability == "temporary" and not resolved_expires and ttl_days is not None:
        resolved_expires = iso_now(ts_dt + dt.timedelta(days=int(ttl_days)))

    meta = {
        "source": source,
        "tags": [str(t).strip() for t in (tags or []) if str(t).strip()],
        "importance": imp,
        "durability": durability,
        "expiresAt": resolved_expires,
        "accessCount": 0,
        "lastAccessedAt": None,
        "originAnchors": [],
    }
    mem_id = _new_id("mem")
    with conn:
        conn.execute(
            """
            INSERT INTO memories (id, content, metadata, scope, project, bot_id, thread_id, message_id, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                mem_id,
                clean,
                json.dumps(meta, ensure_ascii=False),
                resolved_scope,
                norm_project,
                clean_bot,
                thread_id,
                message_id,
                ts,
                ts,
            ),
        )
    row = conn.execute("SELECT * FROM memories WHERE id = ?", (mem_id,)).fetchone()
    out = _hydrate_memory(row)
    out["deduped"] = False
    return out


def _touch_access(conn: sqlite3.Connection, row: sqlite3.Row, now: dt.datetime | None = None) -> dict[str, Any]:
    meta = _load_json(row["metadata"], {})
    meta["accessCount"] = int(meta.get("accessCount") or 0) + 1
    meta["lastAccessedAt"] = iso_now(now)
    with conn:
        conn.execute("UPDATE memories SET metadata = ? WHERE id = ?", (json.dumps(meta, ensure_ascii=False), row["id"]))
    item = _hydrate_memory(row)
    item["metadata"] = meta
    return item


def get_memory(conn: sqlite3.Connection, mem_id: str, *, touch_access: bool = True) -> dict[str, Any] | None:
    row = conn.execute("SELECT * FROM memories WHERE id = ?", (mem_id,)).fetchone()
    if not row:
        return None
    return _touch_access(conn, row) if touch_access else _hydrate_memory(row)


def list_memories(
    conn: sqlite3.Connection,
    *,
    project: str = "",
    bot_id: str = "",
    scope: str = "",
    include_other_projects: bool = True,
    limit: int = 30,
    touch_access: bool = False,
) -> list[dict[str, Any]]:
    norm_project = normalize_project(project) if project else ""
    clean_bot = str(bot_id or "").strip()
    clauses: list[str] = []
    params: list[Any] = []
    if scope:
        if scope not in VALID_SCOPES:
            raise ValueError(f"scope 必须是 {' | '.join(VALID_SCOPES)}")
        clauses.append("scope = ?")
        params.append(scope)
    if clean_bot:
        clauses.append("(bot_id = '' OR bot_id = ?)")
        params.append(clean_bot)
    if norm_project and not include_other_projects:
        clauses.append("(project = '' OR project = ?)")
        params.append(norm_project)

    where = f"WHERE {' AND '.join(clauses)}" if clauses else ""
    rows = conn.execute(f"SELECT * FROM memories {where}", params).fetchall()

    def rank(r: sqlite3.Row) -> tuple[int, int, str]:
        meta = _load_json(r["metadata"], {})
        imp = int(meta.get("importance") or 3)
        if norm_project:
            if r["project"] == norm_project:
                tier = 0
            elif r["scope"] == "global" or not r["project"]:
                tier = 1
            else:
                tier = 2
        else:
            tier = 0 if r["scope"] == "global" else (1 if r["scope"] == "project" else 2)
        # Negate importance so higher sorts first; updated_at string DESC via secondary sort below
        return (tier, -imp, r["updated_at"])

    ordered = sorted(rows, key=lambda r: (rank(r)[0], rank(r)[1]))
    # Stable sort descending on updated_at within same (tier, importance)
    grouped: list[sqlite3.Row] = []
    i = 0
    while i < len(ordered):
        k = (rank(ordered[i])[0], rank(ordered[i])[1])
        j = i + 1
        while j < len(ordered) and (rank(ordered[j])[0], rank(ordered[j])[1]) == k:
            j += 1
        grouped.extend(sorted(ordered[i:j], key=lambda r: r["updated_at"], reverse=True))
        i = j

    picked = grouped[: max(1, int(limit))]
    if touch_access:
        return [_touch_access(conn, r) for r in picked]
    return [_hydrate_memory(r) for r in picked]


def archive_memory(
    conn: sqlite3.Connection,
    mem_id: str,
    *,
    reason: str = "manual",
    run_id: str | None = None,
    merged_into: str | None = None,
    now: dt.datetime | None = None,
) -> dict[str, Any] | None:
    row = conn.execute("SELECT * FROM memories WHERE id = ?", (mem_id,)).fetchone()
    if not row:
        return None
    ts = iso_now(now)
    with conn:
        conn.execute(
            """
            INSERT OR REPLACE INTO memory_archive (
              id, content, metadata, scope, project, bot_id, thread_id, message_id,
              original_created_at, original_updated_at, archived_at, reason, run_id, merged_into
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                row["id"],
                row["content"],
                row["metadata"],
                row["scope"],
                row["project"],
                row["bot_id"],
                row["thread_id"],
                row["message_id"],
                row["created_at"],
                row["updated_at"],
                ts,
                reason,
                run_id,
                merged_into,
            ),
        )
        conn.execute("DELETE FROM memories WHERE id = ?", (mem_id,))
    return {"id": mem_id, "archived_at": ts, "reason": reason, "merged_into": merged_into}


def list_archive(conn: sqlite3.Connection, *, limit: int = 30) -> list[dict[str, Any]]:
    rows = conn.execute(
        "SELECT * FROM memory_archive ORDER BY archived_at DESC LIMIT ?", (max(1, int(limit)),)
    ).fetchall()
    out: list[dict[str, Any]] = []
    for r in rows:
        item = dict(r)
        item["metadata"] = _load_json(r["metadata"], {})
        out.append(item)
    return out


def restore_memory(conn: sqlite3.Connection, mem_id: str) -> dict[str, Any] | None:
    row = conn.execute("SELECT * FROM memory_archive WHERE id = ?", (mem_id,)).fetchone()
    if not row:
        return None
    now = iso_now()
    with conn:
        conn.execute(
            """
            INSERT OR REPLACE INTO memories (
              id, content, metadata, scope, project, bot_id, thread_id, message_id, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                row["id"],
                row["content"],
                row["metadata"],
                row["scope"],
                row["project"],
                row["bot_id"],
                row["thread_id"],
                row["message_id"],
                row["original_created_at"],
                now,
            ),
        )
        conn.execute("DELETE FROM memory_archive WHERE id = ?", (mem_id,))
    return get_memory(conn, mem_id, touch_access=False)


def _survivor_rank(row: sqlite3.Row) -> float:
    """Alma exact-dup survivor ranking formula."""
    meta = _load_json(row["metadata"], {})
    score = 0.0
    if meta.get("durability", "permanent") == "permanent":
        score += 1_000_000.0
    if row["scope"] == "global":
        score += 100_000.0
    score += int(meta.get("importance") or 3) * 1_000.0
    score += min(int(meta.get("accessCount") or 0), 10_000)
    updated = parse_iso(row["updated_at"])
    if updated is not None:
        score += int(updated.timestamp()) / 1e9
    return score


def sleep_cleanup(
    conn: sqlite3.Connection,
    *,
    trigger: str = "manual",
    ttl_days: int = DEFAULT_TTL_DAYS,
    archive_days: int = DEFAULT_ARCHIVE_DAYS,
    now: dt.datetime | None = None,
) -> dict[str, Any]:
    """Alma-style layered sleep cleanup: exact dedup -> temporary TTL expiry -> archive purge."""
    cur_dt = utc_now(now)
    run_id = _new_id("sleep")
    started = iso_now(cur_dt)
    archived_exact = 0
    archived_expired = 0
    purged_archive = 0

    with conn:
        conn.execute(
            "INSERT INTO memory_sleep_runs (id, trigger, status, started_at) VALUES (?, ?, 'running', ?)",
            (run_id, trigger, started),
        )

    try:
        # Pass 1: NFC exact dedup within (scope, project, bot_id)
        rows = conn.execute("SELECT * FROM memories").fetchall()
        buckets: dict[tuple[str, str, str, str], list[sqlite3.Row]] = {}
        for r in rows:
            key = (r["scope"], r["project"], r["bot_id"], normalize_content_key(r["content"]))
            buckets.setdefault(key, []).append(r)

        for group in buckets.values():
            if len(group) < 2:
                continue
            group.sort(key=_survivor_rank, reverse=True)
            survivor = group[0]
            for dup in group[1:]:
                archive_memory(conn, dup["id"], reason="exact_dup", run_id=run_id, merged_into=survivor["id"], now=cur_dt)
                archived_exact += 1

        # Pass 2: Temporary TTL expiration (respects accessCount == 0 unless explicit expiresAt passed)
        rows = conn.execute("SELECT * FROM memories").fetchall()
        for r in rows:
            meta = _load_json(r["metadata"], {})
            if meta.get("durability") != "temporary":
                continue
            exp_dt = parse_iso(meta.get("expiresAt"))
            created_dt = parse_iso(r["created_at"]) or cur_dt
            access_count = int(meta.get("accessCount") or 0)
            expired = False
            if exp_dt is not None and exp_dt <= cur_dt:
                expired = True
            elif (cur_dt - created_dt).total_seconds() > ttl_days * 86400 and access_count == 0:
                expired = True
            if expired:
                archive_memory(conn, r["id"], reason="expired", run_id=run_id, now=cur_dt)
                archived_expired += 1

        # Pass 3: Purge archive rows older than archive_days
        cutoff = iso_now(cur_dt - dt.timedelta(days=archive_days))
        with conn:
            cur = conn.execute("DELETE FROM memory_archive WHERE archived_at < ?", (cutoff,))
            purged_archive = int(cur.rowcount or 0)

        finished = iso_now(cur_dt)
        with conn:
            conn.execute(
                """
                UPDATE memory_sleep_runs
                SET status = 'done', archived_exact = ?, archived_expired = ?, purged_archive = ?, finished_at = ?
                WHERE id = ?
                """,
                (archived_exact, archived_expired, purged_archive, finished, run_id),
            )
    except Exception as exc:
        with conn:
            conn.execute(
                "UPDATE memory_sleep_runs SET status = 'failed', error = ?, finished_at = ? WHERE id = ?",
                (str(exc), iso_now(cur_dt), run_id),
            )
        raise

    return {
        "id": run_id,
        "trigger": trigger,
        "status": "done",
        "archived_exact": archived_exact,
        "archived_expired": archived_expired,
        "purged_archive": purged_archive,
        "llm_added": 0,
        "llm_merged": 0,
        "llm_proposals": 0,
        "summary": "",
        "started_at": started,
        "finished_at": finished,
    }


def last_sleep_run(conn: sqlite3.Connection) -> dict[str, Any] | None:
    row = conn.execute(
        "SELECT * FROM memory_sleep_runs ORDER BY started_at DESC LIMIT 1"
    ).fetchone()
    return dict(row) if row else None


def should_run_scheduled_sleep(
    conn: sqlite3.Connection,
    *,
    daily_time: str = "03:00",
    now_local: dt.datetime | None = None,
) -> tuple[bool, str]:
    """Alma-style wake catch-up gate: run once per local calendar day after daily_time."""
    cur = now_local if now_local is not None else dt.datetime.now().astimezone()
    if cur.tzinfo is None:
        cur = cur.replace(tzinfo=dt.datetime.now().astimezone().tzinfo)

    m = re.match(r"^(\d{1,2}):(\d{2})$", str(daily_time or "03:00").strip())
    if not m:
        raise ValueError(f"无效的 daily_time 格式（应为 HH:MM）：{daily_time}")
    hh, mm = int(m.group(1)), int(m.group(2))
    if not (0 <= hh <= 23 and 0 <= mm <= 59):
        raise ValueError(f"无效的 daily_time 时间：{daily_time}")

    if (cur.hour, cur.minute) < (hh, mm):
        return False, "before_daily_time"

    rows = conn.execute(
        "SELECT status, started_at FROM memory_sleep_runs ORDER BY started_at DESC LIMIT 40"
    ).fetchall()
    cur_utc = cur.astimezone(dt.timezone.utc)
    failed_today = 0
    for r in rows:
        st_dt = parse_iso(r["started_at"])
        if st_dt is None:
            continue
        st_local = st_dt.astimezone(cur.tzinfo)
        if st_local.date() != cur.date():
            continue
        status = str(r["status"] or "")
        if status == "done":
            return False, "already_done_today"
        if status == "running" and (cur_utc - st_dt).total_seconds() < 1800:
            return False, "already_running"
        if status == "failed":
            failed_today += 1
    if failed_today >= 3:
        return False, "backoff_after_3_failures"
    return True, "due"


def update_sleep_run_llm(
    conn: sqlite3.Connection,
    run_id: str,
    *,
    llm_added: int = 0,
    llm_merged: int = 0,
    llm_proposals: int = 0,
    summary: str = "",
    error: str = "",
) -> dict[str, Any] | None:
    row = conn.execute("SELECT * FROM memory_sleep_runs WHERE id = ?", (run_id,)).fetchone()
    if not row:
        return None
    prev_err = str(row["error"] or "").strip()
    new_err = f"{prev_err}; {error}".strip("; ") if error else prev_err
    with conn:
        conn.execute(
            """
            UPDATE memory_sleep_runs
            SET llm_added = ?, llm_merged = ?, llm_proposals = ?, summary = ?, error = ?
            WHERE id = ?
            """,
            (
                int(llm_added),
                int(llm_merged),
                int(llm_proposals),
                str(summary or "").strip(),
                new_err,
                run_id,
            ),
        )
    updated = conn.execute("SELECT * FROM memory_sleep_runs WHERE id = ?", (run_id,)).fetchone()
    return dict(updated) if updated else None


# ── Reference Links (1:1 Alma reference_links) ──


def ref_link(
    conn: sqlite3.Connection,
    from_uri: str,
    to_uri: str,
    *,
    label: str = "",
    to_kind: str = "",
    source: str = "manual",
) -> dict[str, Any]:
    f = str(from_uri or "").strip()
    t = str(to_uri or "").strip()
    if not f or not t:
        raise ValueError("from_uri 与 to_uri 不能为空")
    now = iso_now()
    link_id = _new_id("ref")
    with conn:
        conn.execute(
            """
            INSERT INTO reference_links (id, from_uri, to_uri, to_kind, label, source, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(from_uri, to_uri, source) DO UPDATE SET label = excluded.label, to_kind = excluded.to_kind
            """,
            (link_id, f, t, str(to_kind or "").strip(), str(label or "").strip(), source, now),
        )
    row = conn.execute(
        "SELECT * FROM reference_links WHERE from_uri = ? AND to_uri = ? AND source = ?",
        (f, t, source),
    ).fetchone()
    return dict(row)


def ref_unlink(conn: sqlite3.Connection, from_uri: str, to_uri: str) -> int:
    with conn:
        cur = conn.execute(
            "DELETE FROM reference_links WHERE from_uri = ? AND to_uri = ?",
            (str(from_uri or "").strip(), str(to_uri or "").strip()),
        )
        return int(cur.rowcount or 0)


def ref_backlinks(conn: sqlite3.Connection, uri: str) -> list[dict[str, Any]]:
    rows = conn.execute(
        "SELECT * FROM reference_links WHERE to_uri = ? ORDER BY created_at DESC",
        (str(uri or "").strip(),),
    ).fetchall()
    return [dict(r) for r in rows]


def ref_outlinks(conn: sqlite3.Connection, uri: str) -> list[dict[str, Any]]:
    rows = conn.execute(
        "SELECT * FROM reference_links WHERE from_uri = ? ORDER BY created_at DESC",
        (str(uri or "").strip(),),
    ).fetchall()
    return [dict(r) for r in rows]


def ref_related(conn: sqlite3.Connection, uri: str) -> list[dict[str, Any]]:
    u = str(uri or "").strip()
    rows = conn.execute(
        "SELECT * FROM reference_links WHERE from_uri = ? OR to_uri = ? ORDER BY created_at DESC",
        (u, u),
    ).fetchall()
    return [dict(r) for r in rows]


# ── Stats ──


def memory_stats(conn: sqlite3.Connection, root: str | None = None) -> dict[str, Any]:
    paths = ensure_layout(root)
    by_scope = {
        r["scope"]: r["cnt"]
        for r in conn.execute("SELECT scope, COUNT(*) AS cnt FROM memories GROUP BY scope").fetchall()
    }
    total = int(conn.execute("SELECT COUNT(*) FROM memories").fetchone()[0])
    archive_count = int(conn.execute("SELECT COUNT(*) FROM memory_archive").fetchone()[0])
    cards_count = int(conn.execute("SELECT COUNT(*) FROM project_cards").fetchone()[0])
    pending_proposals = int(
        conn.execute("SELECT COUNT(*) FROM project_cards WHERE proposal IS NOT NULL").fetchone()[0]
    )
    links_count = int(conn.execute("SELECT COUNT(*) FROM reference_links").fetchone()[0])
    sleep_runs = int(conn.execute("SELECT COUNT(*) FROM memory_sleep_runs").fetchone()[0])
    people_count = len(people_list(paths["root"]))
    daily_count = sum(1 for fn in os.listdir(paths["daily_dir"]) if fn.endswith(".md"))
    return {
        "root": paths["root"],
        "db": paths["db"],
        "memories": {"total": total, "byScope": by_scope},
        "archiveCount": archive_count,
        "projectCards": {"total": cards_count, "pendingProposals": pending_proposals},
        "referenceLinks": links_count,
        "sleepRuns": sleep_runs,
        "lastSleep": last_sleep_run(conn),
        "files": {
            "userBytes": os.path.getsize(paths["user"]) if os.path.isfile(paths["user"]) else 0,
            "memoryBytes": os.path.getsize(paths["memory"]) if os.path.isfile(paths["memory"]) else 0,
            "dailyNotes": daily_count,
            "people": people_count,
        },
    }


def memory_bundle(
    conn: sqlite3.Connection,
    root: str | None = None,
    *,
    cwd: str | None = None,
    limit: int = 50,
    today: dt.date | None = None,
) -> dict[str, Any]:
    """Single-call UI snapshot for the desktop Shared Memory panel."""
    paths = ensure_layout(root)
    day = today or dt.date.today()
    prev = day - dt.timedelta(days=1)
    norm_project = normalize_project(cwd) if cwd else ""

    people = []
    for item in people_list(paths["root"]):
        preview = _read_text(item["path"], "").strip()
        people.append({"name": item["name"], "path": item["path"], "preview": preview[:300]})

    links = [
        dict(r)
        for r in conn.execute("SELECT * FROM reference_links ORDER BY created_at DESC LIMIT 30").fetchall()
    ]

    cards = card_list(conn)
    if norm_project:
        cards.sort(key=lambda c: (0 if c["project"] == norm_project else 1, c["updated_at"]))

    return {
        "stats": memory_stats(conn, paths["root"]),
        "cwd": cwd or "",
        "project": norm_project,
        "projectLabel": _project_label(norm_project) if norm_project else "",
        "user": read_user_profile(paths["root"], cwd=cwd),
        "globalMemory": {"path": paths["memory"], "content": _read_text(paths["memory"], "# MEMORY\n")},
        "todayNote": note_read(paths["root"], day.isoformat()),
        "yesterdayNote": note_read(paths["root"], prev.isoformat()),
        "memories": list_memories(conn, project=norm_project, limit=limit, touch_access=False),
        "cards": cards,
        "people": people,
        "archive": list_archive(conn, limit=30),
        "links": links,
    }
