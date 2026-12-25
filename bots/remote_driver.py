#!/usr/bin/env python3
"""Standalone Python 3.9+ multi-agent driver for Herdr Bots (local & remote SSH).

Zero external or relative imports so this single file can be synced to remote
machines (`~/.config/herdr-app/bots/remote_driver.py`).
"""

from __future__ import annotations

from datetime import datetime
import glob
import hashlib
import json
import os
import re
import secrets
import sqlite3
import sys
import textwrap
from typing import Any

HC_TAG_RE = re.compile(r'^\s*<hc\b[^>]*>([\s\S]*)</hc>\s*$')
PASTED_TAG_RE = re.compile(
    r'^\s*<pasted_content\b[^>]*>\n?([\s\S]*?)\n?</pasted_content[^>]*>\s*$'
)
PERSONA_NOTE_RE = re.compile(
    r"^\[系统参考：主人刚刚更新了你的人设或记忆文件[\s\S]*?\]\s*(?:### 最新[\s\S]*?```\s*)+",
    re.MULTILINE,
)
DEVIN_CWD_RE = re.compile(r"Current workspace directories:\s*(?:\n|\\n)\s*(.+?) \(cwd\)")


def _ms(ts: Any) -> int:
    if ts is None:
        return 0
    if isinstance(ts, (int, float)):
        return int(ts if ts > 1e12 else ts * 1000)
    try:
        return int(
            datetime.fromisoformat(str(ts).replace("Z", "+00:00")).timestamp() * 1000
        )
    except ValueError:
        return 0


def _one_line(val: Any, limit: int = 160) -> str:
    s = " ".join(str(val or "").split()).strip()
    return s if len(s) <= limit else s[: limit - 1] + "…"


def _plain_preview(val: Any, limit: int = 140) -> str:
    s = str(val or "")
    s = re.sub(r"\[([^\]]+)\]\([^)]+\)", r"\1", s)
    s = re.sub(r"(\*\*|__)(.+?)\1", r"\2", s)
    s = re.sub(r"`([^`]+)`", r"\1", s)
    s = re.sub(r"^\s*#{1,6}\s+", "", s, flags=re.MULTILINE)
    return _one_line(s, limit)


def _norm_dir(p: str | None) -> str | None:
    return os.path.normpath(os.path.expanduser(p)) if p else None


def unwrap_hc_text(raw: str | None) -> tuple[str, bool]:
    s = str(raw or "")
    was_hc = False
    m = HC_TAG_RE.match(s)
    if m:
        s = m.group(1)
        was_hc = True
    mp = PASTED_TAG_RE.match(s)
    if mp:
        s = mp.group(1)
    # Strip internal persona-sync header if present before user message
    s = PERSONA_NOTE_RE.sub("", s).strip()
    return s, was_hc


def _is_noise_user_text(text: str) -> bool:
    t = text.lstrip()
    return (
        not t
        or t.startswith("<")
        or t.startswith("# AGENTS.md")
        or t.startswith("Caveat:")
        or t.startswith("[Request interrupted")
    )


def _tool_detail(args: Any) -> str:
    if isinstance(args, str):
        try:
            args = json.loads(args)
        except ValueError:
            return _one_line(args, 140)
    if isinstance(args, dict):
        for k in (
            "command",
            "cmd",
            "file_path",
            "path",
            "pattern",
            "query",
            "url",
            "description",
            "prompt",
        ):
            if args.get(k):
                v = args[k]
                return _one_line(" ".join(v) if isinstance(v, list) else v, 140)
    return ""


def build_launch_argv(
    *,
    agent: str,
    session_id: str | None = None,
    is_new: bool = False,
    model: str | None = None,
    effort: str | None = None,
    transcript_ref: str | None = None,
) -> list[str]:
    ag = (agent or "opencode").strip().lower()
    m = (model or "").strip() or None
    ef = (effort or "").strip() or None

    if ag == "claude":
        argv = ["claude"]
        if m and m != "default":
            argv += ["--model", m]
        if ef and ef != "default":
            argv += ["--effort", ef]
        if session_id:
            argv += ["--session-id" if is_new else "--resume", session_id]
        return argv

    if ag == "opencode":
        argv = ["opencode"]
        if m and m != "default":
            argv += ["--model", m]
        if session_id and not is_new:
            argv += ["--session", session_id]
        return argv

    if ag == "devin":
        argv = ["devin"]
        if session_id and not is_new:
            argv += ["--resume", session_id]
        return argv

    if ag == "omp":
        argv = ["omp"]
        if m and m != "default":
            argv.append(f"--model={m}")
        if session_id and not is_new:
            argv += ["--resume", session_id]
        return argv

    if ag == "codex":
        argv = ["codex", "--no-daemon"]
        if session_id and not is_new:
            argv.append("resume")
            if m and m != "default":
                argv += ["-m", m]
            argv.append(session_id)
            return argv
        if m and m != "default":
            argv += ["-m", m]
        return argv

    if ag == "pi":
        argv = ["pi"]
        if m and m != "default":
            argv += ["--model", m]
        ref = transcript_ref or session_id
        if ref and not is_new:
            argv += ["--session", ref]
        return argv

    return [ag]


class _TurnAccumulator:
    def __init__(self) -> None:
        self.messages: list[dict[str, Any]] = []
        self.last_final_text: str = ""

    def add_user(self, msg_id: str, raw_text: str, ts: int) -> None:
        clean, _ = unwrap_hc_text(raw_text)
        if _is_noise_user_text(clean):
            return
        self.messages.append(
            {"id": msg_id, "role": "user", "text": clean, "tools": [], "time": ts}
        )

    def add_assistant_part(
        self,
        msg_id: str,
        ts: int,
        *,
        text: str = "",
        tool_name: str | None = None,
        tool_args: Any = None,
    ) -> None:
        cur = (
            self.messages[-1]
            if (self.messages and self.messages[-1]["role"] == "assistant")
            else None
        )
        if cur is None:
            cur = {
                "id": msg_id,
                "role": "assistant",
                "text": "",
                "tools": [],
                "time": ts,
                "_after_tool": "",
            }
            self.messages.append(cur)
        if tool_name:
            cur["tools"].append({"name": tool_name, "detail": _tool_detail(tool_args)})
            cur["_after_tool"] = ""
        if text and text.strip():
            t = text.strip()
            cur["text"] = f"{cur['text']}\n\n{t}" if cur["text"] else t
            cur["_after_tool"] = (
                f"{cur['_after_tool']}\n\n{t}" if cur["_after_tool"] else t
            )
            cur["time"] = ts or cur["time"]

    def finalize(self) -> tuple[list[dict[str, Any]], str]:
        out: list[dict[str, Any]] = []
        last_preview = ""
        for m in self.messages:
            if m["role"] == "assistant":
                after = m.pop("_after_tool", "").strip()
                body = m["text"].strip()
                if not body and not m["tools"]:
                    continue
                cand = after or body
                if cand:
                    last_preview = _plain_preview(cand, 140)
                elif m["tools"]:
                    last_preview = f"调用了 {len(m['tools'])} 个工具"
            out.append(m)
        return out, last_preview


# ── OpenCode (SQLite session_v2 + session_message + session_part) ──


def _opencode_dbs(user_home: str) -> list[str]:
    root = os.path.join(user_home, ".local", "share", "opencode")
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


def _read_opencode(
    bot_home: str,
    session_id: str | None,
    transcript_ref: str | None,
    user_home: str,
    exclude_sids: set[str],
) -> dict[str, Any]:
    norm_bhome = _norm_dir(bot_home)
    picked_db: str | None = None
    picked_sid: str | None = session_id

    if transcript_ref and transcript_ref.startswith("opencode:") and transcript_ref.count(":") >= 2:
        _, db_cand, sid_cand = transcript_ref.split(":", 2)
        if os.path.isfile(db_cand):
            picked_db = db_cand
            picked_sid = picked_sid or sid_cand

    dbs = [picked_db] if picked_db else _opencode_dbs(user_home)
    for db_path in dbs:
        if not db_path or not os.path.isfile(db_path):
            continue
        try:
            con = sqlite3.connect(f"file:{db_path}?mode=ro", uri=True, timeout=2.5)
        except sqlite3.Error:
            continue
        try:
            tables = {
                r[0]
                for r in con.execute(
                    "SELECT name FROM sqlite_master WHERE type='table'"
                ).fetchall()
            }
            stbl = (
                "session_v2"
                if "session_v2" in tables
                else ("session" if "session" in tables else None)
            )
            if not stbl:
                continue

            if not picked_sid:
                cols = {
                    c[1] for c in con.execute(f"PRAGMA table_info({stbl})").fetchall()
                }
                p_clause = (
                    "WHERE (parent_id IS NULL OR parent_id = '')"
                    if "parent_id" in cols
                    else ""
                )
                rows = con.execute(
                    f"SELECT id, directory, time_updated FROM {stbl} {p_clause} ORDER BY time_updated DESC LIMIT 30"
                ).fetchall()
                for sid, directory, _ in rows:
                    if sid in exclude_sids:
                        continue
                    if norm_bhome and _norm_dir(directory) == norm_bhome:
                        picked_sid = str(sid)
                        picked_db = db_path
                        break
            else:
                exists = con.execute(
                    f"SELECT 1 FROM {stbl} WHERE id = ? LIMIT 1", (picked_sid,)
                ).fetchone()
                if exists:
                    picked_db = db_path

            if not picked_sid or picked_db != db_path:
                continue

            acc = _TurnAccumulator()
            parts_by_msg: dict[str, list[tuple[str, str, int]]] = {}
            if "session_part" in tables:
                for mid, ptype, pdata, pts in con.execute(
                    "SELECT message_id, type, data, time_created FROM session_part WHERE session_id = ? ORDER BY time_created ASC, ordinal ASC",
                    (picked_sid,),
                ).fetchall():
                    parts_by_msg.setdefault(str(mid), []).append(
                        (str(ptype), str(pdata or "{}"), int(pts or 0))
                    )

            if "session_message" in tables:
                mrows = con.execute(
                    "SELECT id, type, data, time_created FROM session_message WHERE session_id = ? ORDER BY seq ASC, time_created ASC",
                    (picked_sid,),
                ).fetchall()
                for mid, mtype, mdata, mts in mrows:
                    mid_s = str(mid)
                    ts_i = int(mts or 0)
                    try:
                        payload = json.loads(mdata) if isinstance(mdata, str) else {}
                    except ValueError:
                        payload = {}
                    if mtype == "user":
                        utext = payload.get("text") or ""
                        if not utext and isinstance(payload.get("content"), list):
                            utext = "\n".join(
                                p.get("text", "")
                                for p in payload["content"]
                                if isinstance(p, dict) and p.get("text")
                            )
                        acc.add_user(mid_s, utext, ts_i)
                    elif mtype == "assistant":
                        mparts = parts_by_msg.get(mid_s)
                        if mparts:
                            for ptype, pdata_s, pts in mparts:
                                try:
                                    pobj = json.loads(pdata_s)
                                except ValueError:
                                    pobj = {}
                                if ptype == "text" and pobj.get("text"):
                                    acc.add_assistant_part(
                                        mid_s, pts or ts_i, text=str(pobj["text"])
                                    )
                                elif ptype == "tool":
                                    acc.add_assistant_part(
                                        mid_s,
                                        pts or ts_i,
                                        tool_name=str(
                                            pobj.get("name") or pobj.get("tool") or "tool"
                                        ),
                                        tool_args=(pobj.get("state") or {}).get("input")
                                        or pobj.get("input"),
                                    )
                        else:
                            for p in payload.get("content") or []:
                                if not isinstance(p, dict):
                                    continue
                                if p.get("type") == "text" and p.get("text"):
                                    acc.add_assistant_part(
                                        mid_s, ts_i, text=str(p["text"])
                                    )
                                elif p.get("type") == "tool":
                                    acc.add_assistant_part(
                                        mid_s,
                                        ts_i,
                                        tool_name=str(
                                            p.get("tool") or p.get("name") or "tool"
                                        ),
                                        tool_args=(p.get("state") or {}).get("input")
                                        or p.get("input"),
                                    )

            messages, preview = acc.finalize()
            return {
                "session_id": picked_sid,
                "transcript_ref": f"opencode:{db_path}:{picked_sid}",
                "messages": messages,
                "last_preview": preview,
            }
        except sqlite3.Error:
            pass
        finally:
            con.close()

    return {
        "session_id": session_id,
        "transcript_ref": transcript_ref,
        "messages": [],
        "last_preview": "",
    }


# ── Claude Code (.claude/projects/<slug>/*.jsonl) ──


def _claude_slug(folder: str) -> str:
    return "".join(c if c.isalnum() else "-" for c in os.path.normpath(folder))


def _read_claude(
    bot_home: str,
    session_id: str | None,
    transcript_ref: str | None,
    user_home: str,
    exclude_sids: set[str],
) -> dict[str, Any]:
    path = transcript_ref if (transcript_ref and os.path.isfile(transcript_ref)) else None
    sid = session_id

    proj_dir = os.path.join(user_home, ".claude", "projects", _claude_slug(bot_home))
    if not path and sid:
        direct = os.path.join(proj_dir, f"{sid}.jsonl")
        if os.path.isfile(direct):
            path = direct
        else:
            hits = glob.glob(
                os.path.join(user_home, ".claude", "projects", "*", f"{sid}.jsonl")
            )
            if hits:
                path = hits[0]

    if not path and os.path.isdir(proj_dir):
        candidates = sorted(
            glob.glob(os.path.join(proj_dir, "*.jsonl")),
            key=lambda p: os.path.getmtime(p),
            reverse=True,
        )
        for cand in candidates:
            csid = os.path.splitext(os.path.basename(cand))[0]
            if csid not in exclude_sids:
                sid, path = csid, cand
                break

    if not path or not os.path.isfile(path):
        return {
            "session_id": sid,
            "transcript_ref": transcript_ref,
            "messages": [],
            "last_preview": "",
        }

    acc = _TurnAccumulator()
    with open(path, "r", encoding="utf-8", errors="replace") as f:
        for idx, line in enumerate(f):
            try:
                d = json.loads(line)
            except ValueError:
                continue
            typ = d.get("type")
            if typ not in ("user", "assistant") or d.get("isSidechain") or d.get("isMeta"):
                continue
            ts = _ms(d.get("timestamp"))
            mid = str(d.get("uuid") or f"m{idx}")
            content = (d.get("message") or {}).get("content")
            if typ == "user":
                if isinstance(content, str):
                    acc.add_user(mid, content, ts)
                elif isinstance(content, list):
                    utext = "\n".join(
                        p.get("text", "")
                        for p in content
                        if isinstance(p, dict) and p.get("type") == "text" and p.get("text")
                    )
                    if utext:
                        acc.add_user(mid, utext, ts)
            elif typ == "assistant":
                if isinstance(content, str):
                    acc.add_assistant_part(mid, ts, text=content)
                elif isinstance(content, list):
                    for p in content:
                        if not isinstance(p, dict):
                            continue
                        k = p.get("type")
                        if k == "text" and p.get("text"):
                            acc.add_assistant_part(mid, ts, text=str(p["text"]))
                        elif k == "tool_use":
                            acc.add_assistant_part(
                                mid,
                                ts,
                                tool_name=str(p.get("name") or "tool"),
                                tool_args=p.get("input"),
                            )

    messages, preview = acc.finalize()
    return {
        "session_id": sid or os.path.splitext(os.path.basename(path))[0],
        "transcript_ref": path,
        "messages": messages,
        "last_preview": preview,
    }


# ── Devin (.local/share/devin/cli/transcripts/*.json) ──


def _devin_text(msg: Any) -> str:
    if isinstance(msg, str):
        return msg
    if isinstance(msg, list):
        return "\n".join(
            p.get("text", "")
            for p in msg
            if isinstance(p, dict) and p.get("type", "text") == "text" and p.get("text")
        )
    return ""


def _read_devin(
    bot_home: str,
    session_id: str | None,
    transcript_ref: str | None,
    user_home: str,
    exclude_sids: set[str],
) -> dict[str, Any]:
    tx_dir = os.path.join(user_home, ".local", "share", "devin", "cli", "transcripts")
    path = transcript_ref if (transcript_ref and os.path.isfile(transcript_ref)) else None
    sid = session_id

    if not path and sid:
        cand = os.path.join(tx_dir, f"{sid}.json")
        if os.path.isfile(cand):
            path = cand

    norm_bhome = _norm_dir(bot_home)
    if not path and os.path.isdir(tx_dir):
        files = sorted(
            glob.glob(os.path.join(tx_dir, "*.json")),
            key=lambda p: os.path.getmtime(p),
            reverse=True,
        )
        for cand in files[:40]:
            csid = os.path.splitext(os.path.basename(cand))[0]
            if csid in exclude_sids:
                continue
            try:
                with open(cand, "r", encoding="utf-8", errors="replace") as f:
                    head = f.read(32768)
                m = DEVIN_CWD_RE.search(head)
                if m and _norm_dir(m.group(1).strip()) == norm_bhome:
                    sid, path = csid, cand
                    break
            except OSError:
                continue

    if not path or not os.path.isfile(path):
        return {
            "session_id": sid,
            "transcript_ref": transcript_ref,
            "messages": [],
            "last_preview": "",
        }

    try:
        with open(path, "r", encoding="utf-8", errors="replace") as f:
            data = json.load(f)
    except (OSError, ValueError):
        return {
            "session_id": sid,
            "transcript_ref": path,
            "messages": [],
            "last_preview": "",
        }

    acc = _TurnAccumulator()
    for idx, step in enumerate(data.get("steps") or []):
        src = step.get("source")
        ts = _ms(step.get("timestamp"))
        txt = _devin_text(step.get("message"))
        if src == "user" and txt:
            acc.add_user(f"d{idx}", txt, ts)
        elif src == "agent" and txt and not txt.lstrip().startswith("<"):
            acc.add_assistant_part(f"d{idx}", ts, text=txt)

    messages, preview = acc.finalize()
    return {
        "session_id": sid or data.get("session_id") or os.path.splitext(os.path.basename(path))[0],
        "transcript_ref": path,
        "messages": messages,
        "last_preview": preview,
    }


# ── Codex / Pi / OMP JSONL fallback ──


def _read_codex(
    bot_home: str,
    session_id: str | None,
    transcript_ref: str | None,
    user_home: str,
    exclude_sids: set[str],
) -> dict[str, Any]:
    path = transcript_ref if (transcript_ref and os.path.isfile(transcript_ref)) else None
    sid = session_id
    norm_bhome = _norm_dir(bot_home)

    if not path:
        files = sorted(
            glob.glob(os.path.join(user_home, ".codex", "sessions", "*", "*", "*", "*.jsonl")),
            key=lambda p: os.path.getmtime(p),
            reverse=True,
        )
        for cand in files[:40]:
            try:
                with open(cand, "r", encoding="utf-8", errors="replace") as f:
                    first = json.loads(f.readline() or "{}")
            except (OSError, ValueError):
                continue
            p = first.get("payload") or {}
            csid = p.get("id") or p.get("session_id")
            if sid and csid == sid:
                path = cand
                break
            if not sid and csid and csid not in exclude_sids and _norm_dir(p.get("cwd")) == norm_bhome:
                sid, path = str(csid), cand
                break

    if not path or not os.path.isfile(path):
        return {"session_id": sid, "transcript_ref": transcript_ref, "messages": [], "last_preview": ""}

    acc = _TurnAccumulator()
    with open(path, "r", encoding="utf-8", errors="replace") as f:
        for idx, line in enumerate(f):
            try:
                d = json.loads(line)
            except ValueError:
                continue
            if d.get("type") != "response_item":
                continue
            ts = _ms(d.get("timestamp"))
            p = d.get("payload") or {}
            k = p.get("type")
            if k == "message" and p.get("role") in ("user", "assistant"):
                content = p.get("content")
                txt = (
                    content
                    if isinstance(content, str)
                    else "\n".join(
                        x.get("text", "")
                        for x in (content or [])
                        if isinstance(x, dict) and x.get("text")
                    )
                )
                if p["role"] == "user":
                    acc.add_user(f"cx{idx}", txt, ts)
                else:
                    acc.add_assistant_part(f"cx{idx}", ts, text=txt)
            elif k in ("function_call", "custom_tool_call", "local_shell_call"):
                acc.add_assistant_part(
                    f"cx{idx}",
                    ts,
                    tool_name=str(p.get("name") or "shell"),
                    tool_args=p.get("arguments") or p.get("input") or p.get("action"),
                )

    messages, preview = acc.finalize()
    return {"session_id": sid, "transcript_ref": path, "messages": messages, "last_preview": preview}


def _read_pi_or_omp(
    agent: str,
    bot_home: str,
    session_id: str | None,
    transcript_ref: str | None,
    user_home: str,
    exclude_sids: set[str],
) -> dict[str, Any]:
    path = transcript_ref if (transcript_ref and os.path.isfile(transcript_ref)) else None
    sid = session_id
    norm_bhome = _norm_dir(bot_home)

    roots = [
        os.path.join(user_home, ".omp", "agent", "sessions"),
        os.path.join(user_home, ".omp", "sessions"),
        os.path.join(user_home, ".pi", "agent", "sessions"),
    ]
    if not path:
        all_files: list[str] = []
        for r in roots:
            if os.path.isdir(r):
                all_files.extend(glob.glob(os.path.join(r, "**", "*.jsonl"), recursive=True))
        all_files.sort(key=lambda p: os.path.getmtime(p), reverse=True)
        for cand in all_files[:50]:
            try:
                with open(cand, "r", encoding="utf-8", errors="replace") as f:
                    first = json.loads(f.readline() or "{}")
            except (OSError, ValueError):
                continue
            csid = first.get("id")
            ccwd = first.get("cwd")
            if sid and (csid == sid or (csid and str(csid).startswith(sid)) or sid in os.path.basename(cand)):
                path = cand
                sid = str(csid or sid)
                break
            if not sid and csid and csid not in exclude_sids and _norm_dir(ccwd) == norm_bhome:
                sid, path = str(csid), cand
                break

    if not path or not os.path.isfile(path):
        return {"session_id": sid, "transcript_ref": transcript_ref, "messages": [], "last_preview": ""}

    acc = _TurnAccumulator()
    with open(path, "r", encoding="utf-8", errors="replace") as f:
        for idx, line in enumerate(f):
            try:
                d = json.loads(line)
            except ValueError:
                continue
            if d.get("type") != "message":
                continue
            ts = _ms(d.get("timestamp"))
            msg = d.get("message") or {}
            role = msg.get("role")
            content = msg.get("content")
            if role == "user":
                txt = (
                    content
                    if isinstance(content, str)
                    else "\n".join(
                        x.get("text", "")
                        for x in (content or [])
                        if isinstance(x, dict) and x.get("text")
                    )
                )
                acc.add_user(f"p{idx}", txt, ts)
            elif role == "assistant":
                if isinstance(content, str):
                    acc.add_assistant_part(f"p{idx}", ts, text=content)
                elif isinstance(content, list):
                    for part in content:
                        if not isinstance(part, dict):
                            continue
                        pt = part.get("type")
                        if pt == "text" and part.get("text"):
                            acc.add_assistant_part(f"p{idx}", ts, text=str(part["text"]))
                        elif pt in ("toolCall", "tool_use", "tool"):
                            acc.add_assistant_part(
                                f"p{idx}",
                                ts,
                                tool_name=str(part.get("name") or part.get("tool") or "tool"),
                                tool_args=part.get("arguments") or part.get("input"),
                            )

    messages, preview = acc.finalize()
    return {"session_id": sid, "transcript_ref": path, "messages": messages, "last_preview": preview}


def read_chat_transcript(
    *,
    agent: str,
    bot_home: str,
    session_id: str | None = None,
    transcript_ref: str | None = None,
    user_home: str | None = None,
    exclude_sids: list[str] | set[str] | None = None,
) -> dict[str, Any]:
    uhome = os.path.expanduser(user_home or "~")
    bhome = os.path.expanduser(bot_home)
    excl = set(exclude_sids or [])
    ag = (agent or "opencode").strip().lower()

    if ag == "opencode":
        return _read_opencode(bhome, session_id, transcript_ref, uhome, excl)
    if ag == "claude":
        return _read_claude(bhome, session_id, transcript_ref, uhome, excl)
    if ag == "devin":
        return _read_devin(bhome, session_id, transcript_ref, uhome, excl)
    if ag == "codex":
        return _read_codex(bhome, session_id, transcript_ref, uhome, excl)
    if ag in ("pi", "omp"):
        return _read_pi_or_omp(ag, bhome, session_id, transcript_ref, uhome, excl)
    return {"session_id": session_id, "transcript_ref": transcript_ref, "messages": [], "last_preview": ""}


def inspect_blocked_prompt(screen: str | None) -> dict[str, Any] | None:
    if not screen or not screen.strip():
        return None
    lines = [ln.rstrip() for ln in screen.splitlines()]
    asked_idx = next(
        (
            i
            for i in range(len(lines) - 1, -1, -1)
            if re.search(r"(Do you want to .+\?|Allow .+\?|确认.+\?)", lines[i])
        ),
        None,
    )
    if asked_idx is None:
        tail = "\n".join(ln for ln in lines[-12:] if ln.strip()).strip()
        if not tail:
            return None
        return {
            "id": hashlib.sha256(tail.encode("utf-8")).hexdigest()[:16],
            "text": tail[:400],
            "cursor": None,
            "approve_idx": None,
            "deny_idx": None,
            "options": [],
        }

    options: list[str] = []
    cursor: int | None = None
    end = asked_idx + 1
    while end < len(lines):
        m = re.match(r"^\s*(❯|>|\*)?\s*(\d+)\.\s+(.+)$", lines[end])
        if not m:
            break
        if m.group(1):
            cursor = len(options)
        options.append(m.group(3).strip())
        end += 1

    top = next(
        (i for i in range(asked_idx, -1, -1) if re.match(r"^\s*[─━]{12,}", lines[i])),
        max(0, asked_idx - 6),
    )
    body_lines = [
        re.sub(r"[╌─━]{12,}", "", ln)
        for ln in lines[(top + 1 if top < asked_idx else top) : asked_idx + 1]
    ]
    body = textwrap.dedent("\n".join(body_lines)).strip()
    stable = re.sub(r"block this request in \S+", "", body)
    ask_id = hashlib.sha256("\n".join([stable, *options]).encode("utf-8")).hexdigest()[:16]

    approve_idx = next(
        (i for i, opt in enumerate(options) if opt in ("Yes", "Allow", "允许", "是")),
        None,
    )
    deny_idx = next(
        (i for i, opt in enumerate(options) if re.match(r"^(No|Deny|拒绝|否)\b", opt)),
        None,
    )
    return {
        "id": ask_id,
        "text": body[:500],
        "cursor": cursor,
        "approve_idx": approve_idx,
        "deny_idx": deny_idx,
        "options": options,
    }


def write_remote_bot_home(payload: dict[str, Any]) -> dict[str, str]:
    bot_id = str(payload["bot_id"]).strip()
    if not re.match(r"^[a-z0-9][a-z0-9-]{0,19}$", bot_id):
        raise ValueError(f"invalid bot_id: {bot_id}")
    app_home = os.path.expanduser(
        os.environ.get("HERDR_APP_HOME") or "~/.config/herdr-app"
    )
    bots_root = os.path.join(app_home, "bots")
    bdir = os.path.join(bots_root, bot_id)
    os.makedirs(os.path.join(bdir, "memory"), exist_ok=True)

    root_files = payload.get("root_files") or {}
    for rname in ("RULES.md", "OWNER.md"):
        if isinstance(root_files.get(rname), str):
            target = os.path.join(bots_root, rname)
            tmp = f"{target}.tmp.{os.getpid()}.{secrets.token_hex(2)}"
            with open(tmp, "w", encoding="utf-8") as f:
                f.write(root_files[rname])
            os.replace(tmp, target)

    files = payload.get("files") or {}
    for fname in ("SOUL.md", "MEMORY.md", "AGENTS.md", "CLAUDE.md", "bot.json"):
        if isinstance(files.get(fname), str):
            target = os.path.join(bdir, fname)
            tmp = f"{target}.tmp.{os.getpid()}.{secrets.token_hex(2)}"
            with open(tmp, "w", encoding="utf-8") as f:
                f.write(files[fname])
            os.replace(tmp, target)

    return {"home": bdir}


def main(argv: list[str] | None = None) -> int:
    args = argv if argv is not None else sys.argv[1:]
    cmd = args[0] if args else "ping"
    if cmd == "ping":
        sys.stdout.write('{"ok": true}\n')
        return 0
    if cmd == "transcript":
        req = json.loads(sys.stdin.read() or "{}")
        bhome = req.get("bot_home") or os.path.expanduser(
            f"~/.config/herdr-app/bots/{req['bot_id']}"
        )
        res = read_chat_transcript(
            agent=req.get("agent") or "opencode",
            bot_home=bhome,
            session_id=req.get("session_id"),
            transcript_ref=req.get("transcript_ref"),
            user_home=req.get("user_home"),
            exclude_sids=req.get("exclude_sids"),
        )
        sys.stdout.write(json.dumps(res, ensure_ascii=False) + "\n")
        return 0
    if cmd == "write-home":
        req = json.loads(sys.stdin.read() or "{}")
        res = write_remote_bot_home(req)
        sys.stdout.write(json.dumps(res, ensure_ascii=False) + "\n")
        return 0
    if cmd == "inspect-ask":
        raw = sys.stdin.read()
        res = inspect_blocked_prompt(raw)
        sys.stdout.write(json.dumps(res, ensure_ascii=False) + "\n")
        return 0
    if cmd == "launch-argv":
        req = json.loads(sys.stdin.read() or "{}")
        argv_out = build_launch_argv(
            agent=req.get("agent") or "opencode",
            session_id=req.get("session_id"),
            is_new=bool(req.get("is_new")),
            model=req.get("model"),
            effort=req.get("effort"),
            transcript_ref=req.get("transcript_ref"),
        )
        sys.stdout.write(json.dumps({"argv": argv_out}, ensure_ascii=False) + "\n")
        return 0
    sys.stderr.write(f"remote_driver: unknown subcommand {cmd}\n")
    return 2


if __name__ == "__main__":
    raise SystemExit(main())
