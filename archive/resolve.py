#!/usr/bin/env python3
"""Deterministic cross-machine session_id resolver and resume command sanitizer.

Standalone stdlib-only script so it can run locally or be synced to remote SSH
machines (`~/.config/herdr-app/archive/resolve.py`).
"""

from __future__ import annotations

from datetime import datetime
import glob
import json
import os
import re
import sqlite3
import subprocess
import sys
from typing import Any, Callable

SHELL_RE = re.compile(r"^-?(zsh|bash|sh|fish|nu|dash|ksh|tcsh|csh)$")
DEVIN_CWD_RE = re.compile(r"Current workspace directories:\s*\n\s+(.+?) \(cwd\)")
ALMA_LABEL_RE = re.compile(r"^([a-zA-Z0-9_-]+):id:(.+)$")

AGENT_ALIASES = {
    "claude": "claude",
    "claude-code": "claude",
    "opencode": "opencode",
    "devin": "devin",
    "omp": "omp",
    "oh-my-pi": "omp",
    "codex": "codex",
    "pi": "pi",
    "cursor": "cursor",
    "cursor-agent": "cursor",
    "antigravity": "antigravity",
    "agy": "antigravity",
}

KNOWN_AGENTS = set(AGENT_ALIASES.values())

STRIP_BOOL_FLAGS = {
    "-c",
    "--continue",
    "--fork-session",
    "--from-claude",
    "--from-codex",
    "--from-agy",
}

SESSION_VALUE_FLAGS = {
    "-r",
    "--resume",
    "-s",
    "--session",
    "--session-id",
    "--conversation",
    "--restore",
}

STRIP_VALUE_FLAGS = SESSION_VALUE_FLAGS | {
    "--fork",
    "-p",
    "--prompt",
}

KNOWN_BOOL_FLAGS = {
    "--dangerously-skip-permissions",
    "--allow-dangerously-skip-permissions",
    "--verbose",
    "--ide",
    "--strict-mcp-config",
    "--yolo",
    "--approve-for-me",
    "--allow-all-tools",
    "--no-daemon",
    "--prewalk",
    "--no-prewalk",
    "--plan-yolo",
    "--allow-home",
    "--no-session",
    "--no-tools",
    "--no-judge",
    "--thinking",
    "--no-thinking",
    "--print",
    "--auto",
    "--standalone",
}


def _basename(cmd: str | None) -> str:
    if not cmd:
        return ""
    return os.path.basename(cmd.rstrip("/"))


def normalize_agent(app: str | None, argv: list[str] | None, fg_name: str | None) -> str:
    for candidate in (app, _basename(argv[0]) if argv else None, fg_name):
        if not candidate:
            continue
        low = candidate.strip().lower()
        if low in AGENT_ALIASES:
            return AGENT_ALIASES[low]
        if SHELL_RE.match(low):
            return "shell"
    return "shell" if not argv else "other"


def default_get_children(pid: int) -> list[int]:
    try:
        p = subprocess.run(
            ["pgrep", "-P", str(pid)],
            capture_output=True,
            text=True,
            timeout=3,
        )
        if p.returncode != 0:
            return []
        return [int(x) for x in p.stdout.split() if x.strip().isdigit()]
    except (OSError, subprocess.SubprocessError, ValueError):
        return []


def default_get_proc_start(pid: int) -> float | None:
    try:
        p = subprocess.run(
            ["ps", "-o", "lstart=", "-p", str(pid)],
            capture_output=True,
            text=True,
            timeout=3,
        )
        raw = " ".join(p.stdout.strip().split())
        if p.returncode != 0 or not raw:
            return None
        for fmt in ("%a %b %d %H:%M:%S %Y", "%c"):
            try:
                return datetime.strptime(raw, fmt).timestamp()
            except ValueError:
                continue
    except (OSError, subprocess.SubprocessError):
        pass
    return None


def _extract_argv_session(argv: list[str] | None) -> str | None:
    if not argv:
        return None
    args = list(argv[1:])
    if args and args[0] in ("resume", "agent"):
        if args[0] == "resume" and len(args) >= 2 and not args[1].startswith("-"):
            return args[1]
        args = args[1:]
    for i, tok in enumerate(args):
        if "=" in tok:
            flag, val = tok.split("=", 1)
            if flag in SESSION_VALUE_FLAGS and val:
                return val
        elif tok in SESSION_VALUE_FLAGS and i + 1 < len(args):
            nxt = args[i + 1]
            if nxt and not nxt.startswith("-"):
                return nxt
    return None


def sanitize_resume_cmd(
    agent: str,
    argv: list[str] | None,
    session_id: str | None,
    transcript_path: str | None = None,
) -> list[str] | None:
    if agent == "shell":
        return None
    if agent == "other":
        return list(argv) if argv else None

    raw_args = list((argv or [])[1:])
    if agent == "codex" and raw_args and raw_args[0] == "resume":
        raw_args = raw_args[1:]
    elif agent == "cursor" and raw_args and raw_args[0] == "agent":
        raw_args = raw_args[1:]

    kept: list[str] = []
    i = 0
    while i < len(raw_args):
        tok = raw_args[i]
        if tok in STRIP_BOOL_FLAGS:
            i += 1
            continue
        if "=" in tok and tok.startswith("-"):
            flag, _ = tok.split("=", 1)
            if flag in STRIP_VALUE_FLAGS:
                i += 1
                continue
            kept.append(tok)
            i += 1
            continue
        if tok in STRIP_VALUE_FLAGS:
            if i + 1 < len(raw_args) and not raw_args[i + 1].startswith("-"):
                i += 2
            else:
                i += 1
            continue
        if tok.startswith("-"):
            kept.append(tok)
            if (
                tok not in KNOWN_BOOL_FLAGS
                and i + 1 < len(raw_args)
                and not raw_args[i + 1].startswith("-")
            ):
                kept.append(raw_args[i + 1])
                i += 2
            else:
                i += 1
            continue
        # Positional startup prompt or session positional argument -> drop
        i += 1

    if agent == "claude":
        tail = ["--resume", session_id] if session_id else ["--continue"]
        return ["claude", *kept, *tail]
    if agent == "opencode":
        tail = ["--session", session_id] if session_id else []
        return ["opencode", *kept, *tail]
    if agent == "devin":
        tail = ["--resume", session_id] if session_id else []
        return ["devin", *kept, *tail]
    if agent == "omp":
        tail = ["--resume", session_id] if session_id else ["--continue"]
        return ["omp", *kept, *tail]
    if agent == "codex":
        if session_id:
            return ["codex", "resume", *kept, session_id]
        return ["codex", *kept]
    if agent == "pi":
        ref = transcript_path or session_id
        tail = ["--session", ref] if ref else []
        return ["pi", *kept, *tail]
    if agent == "cursor":
        tail = ["--resume", session_id] if session_id else []
        return ["cursor", "agent", *kept, *tail]
    if agent == "antigravity":
        tail = ["--conversation", session_id] if session_id else []
        return ["agy", *kept, *tail]
    return list(argv) if argv else None


def _opencode_db_paths(home: str) -> list[str]:
    root = os.path.join(home, ".local", "share", "opencode")
    if not os.path.isdir(root):
        return []
    dbs = [
        os.path.join(root, n)
        for n in os.listdir(root)
        if n.endswith(".db") and not n.endswith("-wal") and not n.endswith("-shm")
    ]
    dbs.sort(
        key=lambda p: (
            0 if os.path.basename(p) == "opencode.db" else 1,
            -os.path.getsize(p) if os.path.exists(p) else 0,
        )
    )
    return dbs


def _resolve_opencode_db(
    home: str, cwd: str | None, raw_title: str | None
) -> tuple[str | None, str | None]:
    t = (raw_title or "").strip()
    if t.upper().startswith("OC |"):
        t = t[4:].strip()
    if not t or t.lower() == "opencode":
        return None, None
    norm_cwd = _norm_dir(cwd)
    for db_path in _opencode_db_paths(home):
        try:
            con = sqlite3.connect(f"file:{db_path}?mode=ro", uri=True, timeout=2.0)
        except sqlite3.Error:
            continue
        try:
            tables = {
                r[0]
                for r in con.execute(
                    "SELECT name FROM sqlite_master WHERE type='table'"
                ).fetchall()
            }
            for tbl in ("session_v2", "session"):
                if tbl not in tables:
                    continue
                cols = {
                    c[1] for c in con.execute(f"PRAGMA table_info({tbl})").fetchall()
                }
                parent_clause = "AND (parent_id IS NULL OR parent_id = '')" if "parent_id" in cols else ""
                rows = con.execute(
                    f"SELECT id, directory FROM {tbl} WHERE title = ? {parent_clause} ORDER BY time_updated DESC LIMIT 10",
                    (t,),
                ).fetchall()
                if not rows:
                    continue
                if norm_cwd:
                    for sid, directory in rows:
                        if _norm_dir(directory) == norm_cwd:
                            return str(sid), f"opencode:{db_path}:{sid}"
                sid = str(rows[0][0])
                return sid, f"opencode:{db_path}:{sid}"
        except sqlite3.Error:
            pass
        finally:
            con.close()
    return None, None


def _find_claude_transcript(home: str, sid: str) -> str | None:
    pattern = os.path.join(home, ".claude", "projects", "*", f"{sid}.jsonl")
    hits = glob.glob(pattern)
    return hits[0] if hits else None


def _first_claude_user_text(tx_path: str) -> str | None:
    try:
        with open(tx_path, "r", encoding="utf-8", errors="replace") as f:
            for idx, line in enumerate(f):
                if idx > 150:
                    break
                try:
                    d = json.loads(line)
                except ValueError:
                    continue
                if d.get("type") == "custom-title" and d.get("customTitle"):
                    return str(d["customTitle"]).strip()[:120]
                if d.get("type") == "ai-title" and d.get("aiTitle"):
                    return str(d["aiTitle"]).strip()[:120]
                if d.get("type") == "user" and not d.get("isMeta") and not d.get("isSidechain"):
                    content = (d.get("message") or {}).get("content")
                    text = ""
                    if isinstance(content, str):
                        text = content
                    elif isinstance(content, list):
                        text = " ".join(
                            p.get("text", "")
                            for p in content
                            if isinstance(p, dict) and p.get("type") == "text"
                        )
                    text = " ".join(text.split()).strip()
                    if text and not text.startswith("<") and not text.startswith("# AGENTS.md"):
                        return text[:120]
    except OSError:
        pass
    return None


def _resolve_claude_pid(
    home: str, pid: int | None
) -> tuple[str | None, str | None, str | None]:
    if not pid or not str(pid).isdigit():
        return None, None, None
    meta_path = os.path.join(home, ".claude", "sessions", f"{pid}.json")
    try:
        with open(meta_path, "r", encoding="utf-8") as f:
            data = json.load(f)
        sid = data.get("sessionId")
        meta_name = data.get("name")
    except (OSError, ValueError):
        return None, None, None
    if not sid or not isinstance(sid, str):
        return None, None, None
    tx = _find_claude_transcript(home, sid)
    if not tx:
        return None, None, None
    picked_name = (
        str(meta_name).strip()[:120]
        if isinstance(meta_name, str) and meta_name.strip()
        else _first_claude_user_text(tx)
    )
    return sid, tx, picked_name


def _devin_transcript_cwd(tx_path: str) -> str | None:
    try:
        with open(tx_path, "r", encoding="utf-8", errors="replace") as f:
            head = f.read(32768)
        m = DEVIN_CWD_RE.search(head)
        if m:
            return m.group(1).strip()
        f_data = json.loads(head) if head.endswith("}") else None
        if f_data:
            for step in f_data.get("steps") or []:
                if step.get("source") == "system":
                    msg = step.get("message") or ""
                    if isinstance(msg, str):
                        mm = DEVIN_CWD_RE.search(msg)
                        if mm:
                            return mm.group(1).strip()
    except (OSError, ValueError):
        pass
    return None


def _norm_dir(p: str | None) -> str | None:
    return os.path.normpath(p) if p else None


def _resolve_devin_pid(
    home: str,
    pid: int | None,
    fg_cwd: str | None,
    get_children: Callable[[int], list[int]],
    get_proc_start: Callable[[int], float | None],
) -> tuple[str | None, str | None]:
    if not pid or not str(pid).isdigit():
        return None, None
    pid_int = int(pid)
    target_pids = {str(pid_int)}
    for cpid in get_children(pid_int):
        target_pids.add(str(cpid))

    locks_dir = os.path.join(home, ".local", "share", "devin", "cli", "session_locks")
    tx_dir = os.path.join(home, ".local", "share", "devin", "cli", "transcripts")
    if not os.path.isdir(locks_dir):
        return None, None

    proc_start = get_proc_start(pid_int)
    norm_fg = _norm_dir(fg_cwd)
    candidates: list[tuple[bool, float, str, str]] = []

    try:
        entries = os.scandir(locks_dir)
    except OSError:
        return None, None

    with entries:
        for entry in entries:
            if not entry.name.endswith(".lock") or not entry.is_file():
                continue
            try:
                st = entry.stat()
                if st.st_size > 64:
                    continue
                with open(entry.path, "r", encoding="utf-8", errors="replace") as f:
                    lock_pid = f.read().strip()
            except OSError:
                continue
            if lock_pid not in target_pids:
                continue
            slug = entry.name[:-5]
            tx_path = os.path.join(tx_dir, f"{slug}.json")
            if not os.path.isfile(tx_path):
                continue
            if proc_start is not None and st.st_mtime < proc_start - 5.0:
                continue
            tx_cwd = _norm_dir(_devin_transcript_cwd(tx_path))
            cwd_ok = bool(norm_fg and tx_cwd and norm_fg == tx_cwd)
            dist = abs(st.st_mtime - proc_start) if proc_start is not None else 0.0
            candidates.append((cwd_ok, -dist if proc_start is not None else st.st_mtime, slug, tx_path))

    if not candidates:
        return None, None

    if len(candidates) == 1:
        _, _, slug, tx_path = candidates[0]
        return slug, tx_path

    cwd_matched = [c for c in candidates if c[0]]
    if len(cwd_matched) == 1:
        _, _, slug, tx_path = cwd_matched[0]
        return slug, tx_path
    if cwd_matched and proc_start is not None:
        cwd_matched.sort(key=lambda x: x[1], reverse=True)
        _, _, slug, tx_path = cwd_matched[0]
        return slug, tx_path

    return None, None


def _infer_by_cwd(home: str, agent: str, cwd: str | None) -> tuple[str | None, str | None]:
    norm_fg = _norm_dir(cwd)
    if not norm_fg:
        return None, None
    if agent == "devin":
        tx_dir = os.path.join(home, ".local", "share", "devin", "cli", "transcripts")
        best: tuple[float, str, str] | None = None
        for path in glob.glob(os.path.join(tx_dir, "*.json")):
            try:
                mtime = os.path.getmtime(path)
            except OSError:
                continue
            if best and mtime <= best[0]:
                continue
            if _norm_dir(_devin_transcript_cwd(path)) == norm_fg:
                slug = os.path.splitext(os.path.basename(path))[0]
                best = (mtime, slug, path)
        if best:
            return best[1], best[2]
    return None, None


def resolve_terminal(
    hc_info: dict[str, Any],
    *,
    home: str | None = None,
    get_children: Callable[[int], list[int]] | None = None,
    get_proc_start: Callable[[int], float | None] | None = None,
) -> dict[str, Any]:
    home_dir = os.path.expanduser(home or "~")
    children_fn = get_children or default_get_children
    start_fn = get_proc_start or default_get_proc_start

    fg = hc_info.get("foreground") or {}
    argv = fg.get("argv") if isinstance(fg.get("argv"), list) else None
    cwd = fg.get("cwd") or hc_info.get("cwd") or None
    fg_pid = fg.get("pid")
    fg_name = fg.get("name")
    status = hc_info.get("status") if isinstance(hc_info.get("status"), dict) else {}
    app = status.get("app")
    state = status.get("state")

    agent = normalize_agent(app, argv, fg_name)

    session_id: str | None = None
    confidence = "none"
    tx_path: str | None = None
    session_title: str | None = None

    # 1. records (exact)
    records = hc_info.get("records")
    if isinstance(records, dict) and records:
        picked_sid = None
        for r_sid, meta in records.items():
            r_app = meta.get("app") if isinstance(meta, dict) else None
            if r_app and normalize_agent(r_app, None, None) == agent:
                picked_sid = r_sid
                break
        if not picked_sid:
            picked_sid = next(iter(records.keys()))
        if picked_sid:
            session_id = str(picked_sid)
            confidence = "exact"
            meta = records.get(picked_sid) or {}
            if isinstance(meta, dict):
                if meta.get("title"):
                    session_title = str(meta["title"]).strip()
                if (agent == "shell" or agent == "other") and meta.get("app"):
                    agent = normalize_agent(meta.get("app"), argv, fg_name)

    # 2. labels (label)
    if not session_id:
        labels = hc_info.get("labels")
        if isinstance(labels, dict):
            alma = labels.get("alma.session")
            if isinstance(alma, str):
                m = ALMA_LABEL_RE.match(alma.strip())
                if m:
                    lbl_agent = normalize_agent(m.group(1), None, None)
                    if lbl_agent in KNOWN_AGENTS:
                        agent = lbl_agent
                    session_id = m.group(2).strip()
                    confidence = "label"
            elif isinstance(labels.get("herdr.session"), str) and labels["herdr.session"].strip():
                session_id = labels["herdr.session"].strip()
                confidence = "label"

    # 3. argv explicit flag (argv)
    if not session_id and agent in KNOWN_AGENTS:
        argv_sid = _extract_argv_session(argv)
        if argv_sid:
            session_id = argv_sid
            confidence = "argv"
            if agent == "pi" and os.path.isfile(os.path.expanduser(argv_sid)):
                tx_path = os.path.expanduser(argv_sid)

    # 4. Agent-specific PID lookup (exact)
    if not session_id and agent == "claude":
        sid, tx, cname = _resolve_claude_pid(home_dir, fg_pid)
        if sid:
            session_id, tx_path, confidence = sid, tx, "exact"
            if cname:
                session_title = cname
    elif not session_id and agent == "devin":
        sid, tx = _resolve_devin_pid(home_dir, fg_pid, cwd, children_fn, start_fn)
        if sid:
            session_id, tx_path, confidence = sid, tx, "exact"
    elif not session_id and agent == "opencode":
        sid, tx = _resolve_opencode_db(
            home_dir, cwd, hc_info.get("title") or status.get("title")
        )
        if sid:
            session_id, tx_path, confidence = sid, tx, "exact"

    # 5. Heuristic fallback (inferred)
    if not session_id and agent in KNOWN_AGENTS:
        sid, tx = _infer_by_cwd(home_dir, agent, cwd)
        if sid:
            session_id, tx_path, confidence = sid, tx, "inferred"

    if session_id and not tx_path and agent == "claude":
        tx_path = _find_claude_transcript(home_dir, session_id)
    elif session_id and not tx_path and agent == "opencode":
        dbs = _opencode_db_paths(home_dir)
        if dbs:
            tx_path = f"opencode:{dbs[0]}:{session_id}"
    elif session_id and not tx_path and agent == "devin":
        cand = os.path.join(
            home_dir, ".local", "share", "devin", "cli", "transcripts", f"{session_id}.json"
        )
        if os.path.isfile(cand):
            tx_path = cand

    needs_confirm = False
    confirm_reason: str | None = None
    if state in ("working", "blocked"):
        needs_confirm = True
        confirm_reason = f"智能体 {agent} 处于 {state} 状态"
    elif agent == "other":
        needs_confirm = True
        cmd_preview = " ".join((argv or [fg_name or "program"])[:3])
        confirm_reason = f"活跃进程将被终止: {cmd_preview}"

    resume_cmd = sanitize_resume_cmd(agent, argv, session_id, tx_path)

    raw_title = (hc_info.get("title") or status.get("title") or "").strip()
    generic = raw_title.lower() in {"", "claude", "claude code", "opencode", "devin", "codex", "omp", "pi", "cursor", "agy", "zsh", "bash", "sh"}
    final_title = (session_title if (generic and session_title) else raw_title) or session_title or fg_name or ""

    return {
        "address": hc_info.get("address"),
        "agent": agent,
        "session_id": session_id,
        "session_confidence": confidence,
        "transcript_path": tx_path,
        "cwd": cwd,
        "argv": argv,
        "resume_cmd": resume_cmd,
        "title": final_title,
        "needs_confirm": needs_confirm,
        "confirm_reason": confirm_reason,
    }


def main() -> int:
    raw = sys.stdin.read().strip()
    if not raw:
        sys.stdout.write("[]\n")
        return 0
    payload = json.loads(raw)
    home_override = os.environ.get("HERDR_RESOLVE_HOME")
    if isinstance(payload, list):
        out = [resolve_terminal(item, home=home_override) for item in payload]
    elif isinstance(payload, dict):
        out = resolve_terminal(payload, home=home_override)
    else:
        raise ValueError("expected JSON object or array")
    sys.stdout.write(json.dumps(out, ensure_ascii=False) + "\n")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
