"""Bot collaboration on top of herdr-core: open, ask, reply, spawn, report.

Everything is stateless on purpose. herdr-core already owns terminals, parents,
status and message delivery; this module only adds stable bot names, the task
wording, and the labels the sidebar reads:

  herdr.bot=<id>           a bot's own terminal
  herdr.bot_from=<id>@<ms> it is answering that bot
  herdr.bot_wait=<id>@<ms> it waits for that bot's answer
  herdr.bot_owner=<id>     a side task, and the bot that sent it out
  herdr.bot_title=<text>   the side task's title
  herdr.bot_state=done|blocked|trust
"""

from __future__ import annotations

import importlib.util
import json
import os
import re
import secrets
import shutil
import sqlite3
import subprocess
import time
from typing import Any

try:
    from bots import db, extras  # type: ignore
except ImportError:  # pragma: no cover - standalone CLI layout
    import db  # type: ignore
    import extras  # type: ignore

SHELLS = {"zsh", "bash", "sh", "fish", "nu", "dash", "ksh"}
LABEL_TTL_MS = 30 * 60 * 1000
TRUST_RE = re.compile(r"do you trust", re.I)


_EXIT_KINDS = {
    3: "not_found",
    7: "needs_target",
    9: "blocked",
    10: "status_mismatch",
    11: "finished",
}


class CollabError(RuntimeError):
    pass


class CoreError(CollabError):
    def __init__(
        self,
        message: str,
        *,
        kind: str | None = None,
        returncode: int = 1,
        hint: str | None = None,
        raw: str = "",
    ) -> None:
        super().__init__(message)
        self.kind = kind
        self.returncode = returncode
        self.hint = hint
        self.raw = raw


def _parse_core_error(stderr: str, stdout: str, returncode: int, bin_name: str) -> CoreError:
    raw = (stderr or stdout or "").strip()
    kind: str | None = None
    hint: str | None = None
    message = ""
    if raw:
        try:
            payload = json.loads(raw)
        except ValueError:
            payload = None
        if isinstance(payload, dict) and isinstance(payload.get("error"), dict):
            err = payload["error"]
            kind = str(err.get("kind") or "") or None
            message = str(err.get("message") or "").strip()
            hint = str(err.get("hint") or "").strip() or None
    if not kind:
        kind = _EXIT_KINDS.get(returncode)
    if message and hint:
        full_msg = f"{message}（{hint}）"
    elif message:
        full_msg = message
    else:
        full_msg = raw or f"{bin_name} exit {returncode}"
    return CoreError(full_msg, kind=kind, returncode=returncode, hint=hint, raw=raw)


def _find_bin(name: str, env: str) -> str:
    fallback = os.path.expanduser(f"~/.local/bin/{name}")
    return os.environ.get(env) or shutil.which(name) or fallback


def _run(argv: list[str], timeout: int = 60) -> str:
    try:
        r = subprocess.run(argv, capture_output=True, text=True, timeout=timeout)
    except (OSError, subprocess.SubprocessError) as exc:
        raise CollabError(f"{os.path.basename(argv[0])} 无法运行：{exc}") from exc
    if r.returncode != 0:
        raise _parse_core_error(
            r.stderr or "", r.stdout or "", r.returncode, os.path.basename(argv[0])
        )
    return r.stdout


def hc(*args: str, timeout: int = 90) -> str:
    return _run([_find_bin("herdr-core", "HERDR_CORE_BIN"), *args], timeout)


def hc_send(
    addr: str,
    text: str,
    *,
    force: bool = False,
    if_status: str | None = None,
    wait: bool = False,
    timeout: int = 90,
) -> dict[str, Any]:
    args = ["send", addr, text]
    if force:
        args.append("--force")
    if if_status:
        args += ["--if", if_status]
    if wait:
        args.append("--wait")
    out = hc(*args, timeout=timeout).strip()
    try:
        return json.loads(out) if out else {}
    except ValueError:
        return {}


def app_do(cmd: str, **kwargs: Any) -> dict[str, Any]:
    argv = [_find_bin("herdr-app", "HERDR_APP_BIN"), "do", cmd]
    for key, value in kwargs.items():
        if value is not None:
            argv += [f"--{key}", value if isinstance(value, str) else json.dumps(value)]
    out = _run(argv, 45).strip()
    return json.loads(out) if out else {}


def get_terminal(addr: str) -> dict[str, Any] | None:
    try:
        return json.loads(hc("get", addr, "--json"))
    except (CollabError, ValueError):
        return None


def set_labels(addr: str, **labels: str) -> None:
    """Best effort: labels only feed the sidebar."""
    try:
        hc("label", addr, *(f"herdr.{k}={v}" for k, v in labels.items()))
    except CollabError:
        pass


def label_target(value: str | None, now_ms: int | None = None) -> str | None:
    """`<id>@<ms>` -> id, or None once it is stale."""
    if not value:
        return None
    bot_id, _, at = value.partition("@")
    now = now_ms if now_ms is not None else db.now_ms()
    return bot_id if at.isdigit() and now - int(at) < LABEL_TTL_MS else None


def launch_argv(
    agent: str, *, model: str | None = None, effort: str | None = None, session_id: str | None = None, task: str | None = None,
    mcp: list[str] | None = None,
) -> list[str]:
    """argv for an interactive agent; every CLI takes its first message differently."""
    agent = (agent or "opencode").strip().lower()
    model = model if model and model != "default" else None
    effort = (effort or "").strip() or None
    argv = [agent]
    if agent == "codex":
        argv.append("--no-daemon")
    argv += list(mcp or [])
    if agent == "codex" and session_id:
        argv += ["resume"]
    if model:
        argv += ["-m" if agent == "codex" else "--model", model]
    if effort:
        if agent == "claude":
            argv += ["--effort", effort]
        elif agent in ("omp", "pi"):
            argv += ["--thinking", effort]
    if session_id:
        argv += {
            "opencode": ["--session", session_id],
            "pi": ["--session", session_id],
            "codex": [session_id],
        }.get(agent, ["--resume", session_id])
    if task and agent in ("claude", "pi") and (mcp or task.startswith("-")):
        argv.append("--")
    if task:
        argv += {"devin": ["--", task], "opencode": ["--prompt", task]}.get(agent, [task])
    return argv


def resolve_bot(conn: sqlite3.Connection, ref: str) -> dict[str, Any]:
    bots = db.list_bots(conn)
    key = ref.strip().lstrip("@").casefold()
    for pick in (
        [b for b in bots if key in (b["id"].casefold(), b["name"].casefold())],
        [b for b in bots if key and key in b["name"].casefold()],
    ):
        if len(pick) == 1:
            return pick[0]
    names = "、".join(f"{b['name']}({b['id']})" for b in bots) or "（暂无 Bot）"
    raise CollabError(f"找不到唯一匹配「{ref}」的 Bot。可选：{names}")


def _home(bot: dict[str, Any]) -> str:
    return os.path.join(db.default_bots_root(), bot["id"])


def _require_local(bot: dict[str, Any]) -> None:
    if bot.get("machine"):
        raise CollabError(f"「{bot['name']}」在远端 {bot['machine']}，协作命令目前只支持本机 Bot")


def find_home_terminal(bot: dict[str, Any]) -> dict[str, Any] | None:
    """The bot's live main terminal."""
    home = os.path.realpath(_home(bot))
    fallback = None
    for t in json.loads(hc("ls", "--json", "--label", f"herdr.bot={bot['id']}")).get("terminals", []):
        if t.get("state") != "live" or os.path.realpath(t.get("cwd") or "") != home:
            continue
        full = get_terminal(t["address"])
        labels = (full or {}).get("labels") or {}
        if labels.get("herdr.bot") != bot["id"]:
            continue
        if labels.get("herdr.bot_chat") in (None, f"home-{bot['id']}"):
            return full
        fallback = fallback or full
    return fallback


def agent_running(term: dict[str, Any]) -> bool:
    """False once the agent exited and only its shell is left."""
    if term.get("state") == "finished":
        return False
    status = (term.get("status") or {}).get("state")
    if status in ("idle", "working", "blocked", "done", "error"):
        return True
    argv = (term.get("foreground") or {}).get("argv") or []
    name = os.path.basename(argv[0]).lstrip("-") if argv else ""
    return bool(name) and name not in SHELLS


def _resolver():
    here = os.path.dirname(os.path.realpath(__file__))
    path = os.path.join(os.path.dirname(here), "archive", "resolve.py")
    spec = importlib.util.spec_from_file_location("herdr_archive_resolve", path)
    if not spec or not spec.loader or not os.path.isfile(path):
        return None
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def remember_session(conn: sqlite3.Connection, bot: dict[str, Any], term: dict[str, Any]) -> None:
    """Keep the exact session id, so a closed bot resumes instead of forgetting."""
    try:
        mod = _resolver()
        found = mod.resolve_terminal(term) if mod else {}
    except Exception:
        return
    sid = found.get("session_id")
    if sid and found.get("session_confidence") == "exact" and found.get("agent") == bot["agent"]:
        db.bind_chat_session(conn, f"home-{bot['id']}", session_id=sid)


def sync_sessions(conn: sqlite3.Connection) -> None:
    for bot in db.list_bots(conn):
        term = None if bot.get("machine") else find_home_terminal(bot)
        if term and agent_running(term):
            remember_session(conn, bot, term)


def _rules_sha(bot: dict[str, Any]) -> str:
    return db.sha256_text(db._read_text(os.path.join(_home(bot), "AGENTS.md"), ""))


def _rules_notice(conn: sqlite3.Connection, bot: dict[str, Any]) -> str:
    """Agents read AGENTS.md once per conversation: tell an older one that it changed.

    `bot_chats.soul_sha` holds the version the conversation was last told about.
    """
    chat = db.get_chat(conn, f"home-{bot['id']}") or {}
    if chat.get("soul_sha") == _rules_sha(bot):
        return ""
    return (
        f"【系统】你的说明已更新，请先读一遍 {os.path.join(_home(bot), 'AGENTS.md')}，"
        "之后以新版为准（旧版里的命令已作废）。"
    )


def _mark_rules_seen(conn: sqlite3.Connection, bot: dict[str, Any]) -> None:
    with conn:
        conn.execute(
            "UPDATE bot_chats SET soul_sha = ? WHERE id = ?", (_rules_sha(bot), f"home-{bot['id']}")
        )


def tell_rules_changed(conn: sqlite3.Connection, bot: dict[str, Any]) -> bool:
    """After the owner edits a running bot: pass the change on now."""
    term = None if bot.get("machine") else find_home_terminal(bot)
    notice = _rules_notice(conn, bot)
    if not term or not agent_running(term) or not notice:
        return False
    hc_send(term["address"], notice + "读完只回一句“已更新”。")
    _mark_rules_seen(conn, bot)
    return True


def _accept_home_trust(addr: str) -> None:
    """A bot's home is a folder Herdr wrote itself, so its trust prompt can be answered."""
    for _ in range(16):
        try:
            if TRUST_RE.search(hc("read", addr, "--lines", "0")):
                hc("keys", addr, "enter")
                return
        except CollabError:
            return
        if ((get_terminal(addr) or {}).get("status") or {}).get("state"):
            return
        time.sleep(0.5)


READY_PROMPT_RE = re.compile(r"(Ask anything|Ask Devin|^[❯›❭>]\s)", re.M)


def _wait_agent(addr: str, timeout: float = 20.0) -> dict[str, Any]:
    """Prove the launched agent is running and briefly wait until its TUI is ready."""
    deadline = time.time() + timeout
    while time.time() < deadline:
        term = get_terminal(addr)
        if term and term.get("state") == "finished":
            try:
                tail = hc("read", addr, "--lines", "12").strip()
            except CollabError:
                tail = ""
            if tail:
                raise CollabError(f"Agent 启动后就退出了：\n{tail}")
            break
        if term and term.get("state") == "live" and agent_running(term):
            status = (term.get("status") or {}).get("state")
            if status == "error":
                try:
                    tail = hc("read", addr, "--lines", "12").strip()
                except CollabError:
                    tail = ""
                raise CollabError(f"Agent 启动报错：\n{tail}" if tail else "Agent 启动报错")
            if status in ("working", "done", "idle", "blocked"):
                return term
            # If the agent has not reported status yet, give its TUI up to 2s to draw a prompt
            # so an immediate `hc send` is not swallowed during startup.
            for _ in range(4):
                try:
                    screen = hc("read", addr, "--lines", "12")
                except CollabError:
                    break
                if READY_PROMPT_RE.search(screen or ""):
                    break
                time.sleep(0.5)
                latest = get_terminal(addr)
                if latest and latest.get("state") == "finished":
                    tail = (screen or "").strip()
                    raise CollabError(
                        f"Agent 启动后就退出了：\n{tail}"
                        if tail
                        else "终端开了但 Agent 没跑起来——多半是模型名或启动参数不认"
                    )
                latest_status = ((latest or {}).get("status") or {}).get("state")
                if latest_status == "error":
                    tail = (screen or "").strip()
                    raise CollabError(f"Agent 启动报错：\n{tail}" if tail else "Agent 启动报错")
                if latest_status in ("working", "done", "idle", "blocked"):
                    return latest
            return term
        time.sleep(0.5)
    raise CollabError(
        "终端开了但 Agent 没跑起来——多半是模型名或启动参数不认；"
        "用 herdr-bot update <bot> --model/--agent 改正后重试"
    )


def bot_terminals(bot: dict[str, Any]) -> list[dict[str, Any]]:
    """Live terminals that belong to this bot: its own and the side tasks it sent out."""
    seen: set[str] = set()
    out = []
    for label in (f"herdr.bot={bot['id']}", f"herdr.bot_owner={bot['id']}"):
        for t in json.loads(hc("ls", "--json", "--label", label)).get("terminals", []):
            addr = t.get("address")
            if t.get("state") != "live" or not addr or addr in seen:
                continue
            seen.add(addr)
            full = get_terminal(addr) or {}
            labels = full.get("labels") or {}
            if labels.get("herdr.bot") == bot["id"] or labels.get("herdr.bot_owner") == bot["id"]:
                out.append(full)
    return out


def close_bot(conn: sqlite3.Connection, bot: dict[str, Any]) -> dict[str, Any]:
    """Deleting a bot must take its space and terminals down with it."""
    if bot.get("machine"):
        return {"closed": []}
    chat = db.get_chat(conn, f"home-{bot['id']}") or {}
    space = chat.get("space_id")
    live_spaces = {s["id"] for s in _app_spaces()}
    closed: list[str] = []
    if space and space in live_spaces:
        try:
            app_do("space.close", id=space, confirmed=True)
            return {"closed": [space]}
        except CollabError:
            pass
    for term in bot_terminals(bot):
        try:
            hc("kill", term["address"])
            closed.append(term["address"])
        except CollabError:
            pass
    return {"closed": closed}


def _reveal_inspector() -> None:
    """Show the Bot command ribbon when focusing a bot space."""
    try:
        app_do("layout.show", id="bot-ribbon")
    except CollabError:
        pass


def open_bot(
    conn: sqlite3.Connection, bot: dict[str, Any], *, task: str | None = None, focus: bool = False
) -> dict[str, Any]:
    """Make sure the bot's main terminal runs; `task` is delivered either way."""
    _require_local(bot)
    term = find_home_terminal(bot)
    if term and agent_running(term):
        remember_session(conn, bot, term)
        if task:
            try:
                hc_send(
                    term["address"],
                    "\n\n".join(x for x in (_rules_notice(conn, bot), task) if x),
                )
            except CoreError as exc:
                if exc.kind == "blocked":
                    raise CoreError(
                        f"「{bot['name']}」当前正停在确认弹窗（blocked），暂时无法接收消息；请先切进它的终端确认",
                        kind="blocked",
                        returncode=exc.returncode,
                        hint=exc.hint,
                        raw=exc.raw,
                    ) from exc
                raise
            _mark_rules_seen(conn, bot)
        place = _place(term, created=False)
        if focus:
            try:
                if place.get("space"):
                    app_do("space.select", id=place["space"])
                if place.get("tab"):
                    app_do("tab.select", id=place["tab"])
            except CollabError:
                pass
            _reveal_inspector()
        return place

    chat = db.get_chat(conn, f"home-{bot['id']}") or {}
    started = chat.get("session_started") and chat.get("session_id")
    if not started:
        db.forget_chat_session(conn, f"home-{bot['id']}")
    notice = _rules_notice(conn, bot) if started else ""
    if notice and not task:
        notice += "读完只回一句“已更新”。"
    task = "\n\n".join(x for x in (notice, task) if x) or None
    argv = launch_argv(
        bot["agent"],
        model=bot.get("model"),
        effort=bot.get("effort"),
        session_id=chat.get("session_id") if started else None,
        task=task,
        mcp=extras.mcp_flags(bot["agent"], _home(bot)),
    )
    if term:
        import shlex

        hc_send(term["address"], shlex.join(argv))
        _accept_home_trust(term["address"])
        _mark_rules_seen(conn, bot)
        _wait_agent(term["address"])
        place = _place(term, created=False)
        if focus:
            try:
                if place.get("space"):
                    app_do("space.select", id=place["space"])
                if place.get("tab"):
                    app_do("tab.select", id=place["tab"])
            except CollabError:
                pass
            _reveal_inspector()
        return place

    space = next((s["id"] for s in _app_spaces() if s["id"] == chat.get("space_id")), None)
    place = {"folder": _home(bot), "argv": argv, "focus": focus}
    made = (
        app_do("tab.new", name="主对话", space=space, **place)
        if space
        else app_do("space.new", name=bot["name"], tab="主对话", machine="", **place)
    )
    addr = made.get("terminal")
    if not addr:
        raise CollabError("Herdr 没有返回新终端的地址")
    set_labels(addr, bot=bot["id"], bot_chat=f"home-{bot['id']}")
    db.bind_chat_terminal(
        conn, f"home-{bot['id']}", space_id=made.get("space"), tab_id=made.get("tab"), terminal_addr=addr
    )
    _accept_home_trust(addr)
    _mark_rules_seen(conn, bot)
    _wait_agent(addr)
    if focus:
        _reveal_inspector()
    return {"terminal": addr, "space": made.get("space"), "tab": made.get("tab"), "created": True}


def _place(term: dict[str, Any], *, created: bool) -> dict[str, Any]:
    labels = term.get("labels") or {}
    return {
        "terminal": term["address"],
        "space": labels.get("herdr.space"),
        "tab": labels.get("herdr.tab"),
        "created": created,
    }


def caller() -> dict[str, Any] | None:
    addr = os.environ.get("HC_TERMINAL_ID")
    return get_terminal(addr) if addr else None


def calling_bot(conn: sqlite3.Connection, term: dict[str, Any] | None) -> dict[str, Any] | None:
    bot_id = ((term or {}).get("labels") or {}).get("herdr.bot")
    return db.get_bot(conn, bot_id) if bot_id else None


def _waits_on(conn: sqlite3.Connection, start: dict[str, Any], goal: str) -> bool:
    """Does `start` wait, directly or through others, for `goal`?"""
    seen: set[str] = set()
    bot: dict[str, Any] | None = start
    while bot and bot["id"] not in seen:
        seen.add(bot["id"])
        term = find_home_terminal(bot)
        nxt = label_target(((term or {}).get("labels") or {}).get("herdr.bot_wait"))
        if nxt == goal:
            return True
        bot = db.get_bot(conn, nxt) if nxt else None
    return False


def answer(conn: sqlite3.Connection, log_id: int, text: str) -> dict[str, Any]:
    """The owner's decision goes straight to the side task that asked."""
    entry = extras.log_get(conn, log_id)
    if not entry or entry["state"] != "blocked":
        raise CollabError("这件事已经处理过了")
    side_term = get_terminal(entry["terminal"])
    silent = ((side_term or {}).get("labels") or {}).get("herdr.bot_silent") == "1"
    out = follow(conn, entry["terminal"], f"主人的决定：{text.strip()}", owner=entry["bot_id"])
    notified_owner = False
    if not silent:
        bot = db.get_bot(conn, entry["bot_id"])
        term = find_home_terminal(bot) if bot else None
        if term and agent_running(term):
            try:
                hc_send(
                    term["address"],
                    f"【知会】主人已直接答复支线「{entry['title']}」：{text.strip()}。不用再转达，等它回报。",
                )
                notified_owner = True
            except CollabError:
                notified_owner = False
    return {**out, "notified_owner": notified_owner}


def restart(conn: sqlite3.Connection, bot: dict[str, Any]) -> dict[str, Any]:
    """Same conversation, fresh process: picks up MCP servers and model."""
    _require_local(bot)
    term = find_home_terminal(bot)
    if term:
        if (term.get("status") or {}).get("state") == "working":
            raise CollabError(f"{bot['name']}正在干活，等它停下再重启")
        if agent_running(term):
            remember_session(conn, bot, term)
        hc("kill", term["address"])
        time.sleep(1.5)
    return open_bot(conn, bot, focus=True)


def ask(conn: sqlite3.Connection, ref: str, text: str, *, scheduled: bool = False) -> dict[str, Any]:
    target = resolve_bot(conn, ref)
    term = None if scheduled else caller()
    me = calling_bot(conn, term)
    if me and me["id"] == target["id"]:
        raise CollabError("不能问自己")
    if me and _waits_on(conn, target, me["id"]):
        raise CollabError(
            f"「{target['name']}」正在等你的回答，请用 herdr-bot reply {target['id']} \"…\"，不要反问"
        )
    if me:
        head, back = f"【{me['name']} 提问】", f'herdr-bot reply {me["id"]} "答案"'
    elif term:
        head, back = "【主人的另一个终端提问】", f'herdr-core send {term["address"]} "答案"'
    else:
        head, back = "【定时任务】" if scheduled else "", ""
    body = f"{head}{text.strip()}" + (f"\n\n查清后回复一次：{back}" if back else "")
    out = open_bot(conn, target, task=body)
    if me and term:
        at = db.now_ms()
        set_labels(out["terminal"], bot_from=f"{me['id']}@{at}")
        set_labels(term["address"], bot_wait=f"{target['id']}@{at}")
    return {"to": target["name"], "terminal": out["terminal"], "started_bot": out["created"]}


def reply(conn: sqlite3.Connection, ref: str, text: str) -> dict[str, Any]:
    target = resolve_bot(conn, ref)
    term = caller()
    me = calling_bot(conn, term)
    if not me or not term:
        raise CollabError("reply 只能在 Bot 自己的终端里使用")
    out = open_bot(conn, target, task=f"【{me['name']} 回复】{text.strip()}")
    extras.log_add(conn, me["id"], "reply", f"回答{target['name']}", state="done", summary=text.strip())
    set_labels(term["address"], bot_from="")
    set_labels(out["terminal"], bot_wait="")
    return {"to": target["name"], "terminal": out["terminal"]}


def _skills_text(bot: dict[str, Any]) -> str:
    """The bot's own skills, so whoever does the work can use them too."""
    root, rows = os.path.join(_home(bot), "skills"), []
    for sk in db.list_bot_skills(db.default_bots_root(), bot["id"]):
        folder = os.path.join(root, sk["name"], "SKILL.md")
        path = folder if os.path.isfile(folder) else os.path.join(root, f"{sk['name']}.md")
        rows.append(f"- {sk['name']}：{sk['description'][:120]}（{path}）")
    return "\n\n可用技能（任务匹配或被点名时，先读对应文件再动手）：\n" + "\n".join(rows) if rows else ""


_PRIORITY_MEM_RE = re.compile(r"\b(Rule|Prefers|Decided)\s*[:：]", re.I)


def _shared_project_context(folder: str, bot_id: str = "") -> str:
    """Attach confirmed shared project card, pins, top memories, and workspace/global USER.md when present."""
    mem_store = db._load_memory_store()
    if mem_store is None:
        return ""
    try:
        mem_root = db._memory_root_for(db.default_bots_root())
        db_path = mem_store.default_db_path(mem_root)
        parts: list[str] = []
        user = mem_store.read_user_profile(mem_root, cwd=folder)
        if mem_store._is_meaningful_md(user.get("content", ""), ("# USER", "# OWNER")):
            parts.append(f"USER PROFILE ({user['source']}):\n{mem_store._tail_text(user['content'], 800)}")
        if os.path.isfile(db_path):
            conn = mem_store.connect(db_path)
            try:
                card = mem_store.card_get(conn, folder)
                card_block = mem_store.format_project_card_block(card)
                if card_block:
                    parts.append(card_block)
                pins_block = mem_store.format_pinned_refs_block((card or {}).get("pins") or [])
                if pins_block:
                    parts.append(pins_block)
                top_block = mem_store.format_top_memories_block(conn, project=folder, bot_id=bot_id)
                if top_block:
                    parts.append(top_block)
            finally:
                conn.close()
        return ("\n\n" + "\n\n".join(parts)) if parts else ""
    except Exception:
        return ""


def _memory_rules_text(bot: dict[str, Any]) -> str:
    """Carry the bot's distilled rules and preferences into side tasks."""
    raw = db._read_text(os.path.join(_home(bot), "MEMORY.md"), "")
    primary: list[str] = []
    other: list[str] = []
    for line in raw.splitlines():
        m = re.match(r"^\s*[-*]\s+(.+)$", line)
        if not m:
            continue
        item = f"- {m.group(1).strip()}"
        if _PRIORITY_MEM_RE.search(m.group(1)):
            primary.append(item)
        else:
            other.append(item)
    rows: list[str] = []
    total = 0
    for item in (primary + other)[:12]:
        if total + len(item) > 1200:
            break
        rows.append(item)
        total += len(item) + 1
    if not rows:
        return ""
    return f"\n\n来自「{bot['name']}」的长期规则与偏好（动手时遵守）：\n" + "\n".join(rows)


def side_task_prompt(
    owner: str, title: str, task: str, *, write: bool, skills: str = "", memory: str = ""
) -> str:
    scope = (
        "可以修改这个目录里的代码，但不要提交、推送或切换分支；"
        "动手前先看 git status，已有的未提交改动是别人的，不要覆盖或还原；改完要实际验证"
        if write
        else "只读：不要修改任何文件，不要提交、推送或切换分支"
    )
    return (
        f"你是「{owner}」派出的支线，标题：{title}\n\n{task.strip()}{memory}{skills}\n\n"
        "规则：\n"
        f"- {scope}。\n"
        "- 只做这一件事，不要再启动其他 agent 或派支线。\n"
        "- 完成后运行一次：herdr-bot report \"结论\"。写清结果、依据（文件:行号）和没核实的部分；"
        "内容很长就写进 /tmp 下的文件，只回报要点和路径。\n"
        "- 卡住或需要主人决定时运行：herdr-bot report --blocked \"一句话说清要决定什么\"；"
        "有明确选项就加 --option \"选项一\" --option \"选项二\"，主人会在界面上直接点。\n"
        "- 回报后结束，不要等待。之后如果又收到补充要求，做完再回报一次。"
    )


def _side_task_name(bot_id: str, title: str) -> str:
    """Build a valid herdr-core terminal name (`^[a-z0-9][a-z0-9_-]{0,31}$`)."""
    bot_slug = re.sub(r"[^a-z0-9_-]+", "-", (bot_id or "").lower()).strip("-_")[:12] or "bot"
    title_slug = re.sub(r"[^a-z0-9]+", "-", (title or "").lower()).strip("-")[:12]
    suffix = secrets.token_hex(2)
    parts = [p for p in (bot_slug, title_slug, suffix) if p]
    name = "-".join(parts)[:32].rstrip("-_")
    if not name or not name[0].isalnum():
        name = f"b-{suffix}"
    return name


def spawn(
    conn: sqlite3.Connection,
    *,
    title: str,
    task: str,
    cwd: str | None = None,
    owner: str | None = None,
    agent: str | None = None,
    model: str | None = None,
    write: bool = False,
    include_memory: bool = True,
    notify_owner: bool = True,
) -> dict[str, Any]:
    term = caller()
    bot = resolve_bot(conn, owner) if owner else calling_bot(conn, term)
    if not bot:
        raise CollabError("请在 Bot 的终端里派支线，或用 --owner 指定派发者")
    _require_local(bot)
    folder = os.path.realpath(os.path.expanduser(cwd or os.getcwd()))
    if not os.path.isdir(folder):
        raise CollabError(f"目录不存在：{folder}")
    if folder == os.path.realpath(_home(bot)):
        raise CollabError("支线要在项目目录里干活，请用 --cwd 指定项目路径")
    clean_title = " ".join((title or "").split())[:40]
    if not clean_title:
        first_line = next((ln.strip() for ln in (task or "").splitlines() if ln.strip()), "")
        clean_title = " ".join(first_line.split())[:24] or "支线"
    title = clean_title
    if write:
        busy = next((k for k in side_tasks() if k["write"] and k["working"] and _overlap(k["cwd"], folder)), None)
        if busy:
            raise CollabError(
                f"支线「{busy['title']}」正在改这个项目，同时改会互相覆盖。"
                f"相关的活用 herdr-bot follow \"{busy['title']}\" \"…\"，不相关的等它做完"
            )
    home = open_bot(conn, bot)
    chosen = db._check_agent(agent or bot["agent"])
    chosen_model = db._check_model(model) if model is not None else (bot.get("model") if chosen == bot["agent"] else None)
    argv = launch_argv(
        chosen,
        model=chosen_model,
        effort=bot.get("effort") if chosen == bot["agent"] else None,
        task=side_task_prompt(
            bot["name"],
            title,
            task,
            write=write,
            skills=_skills_text(bot),
            memory=(_memory_rules_text(bot) + _shared_project_context(folder, bot_id=bot["id"])) if include_memory else "",
        ),
        mcp=extras.mcp_flags(chosen, _home(bot)),
    )
    labels = {
        "bot_owner": bot["id"],
        "bot_title": title,
        "space": home.get("space"),
        "bot_write": "1" if write else "",
        "bot_silent": "" if notify_owner else "1",
    }
    task_name = _side_task_name(bot["id"], title)

    def _build_run_args(name: str | None) -> list[str]:
        args = ["run", "--bg", "--json", "--outlive-parent", "--parent", home["terminal"], "--cwd", folder]
        if not notify_owner:
            args.append("--no-notify")
        if name:
            args += ["--name", name]
        args += [x for k, v in labels.items() if v for x in ("--label", f"herdr.{k}={v}")]
        args += ["--", *argv]
        return args

    try:
        made = json.loads(hc(*_build_run_args(task_name)))
    except CoreError as exc:
        if exc.kind == "name_taken":
            task_name = None
            made = json.loads(hc(*_build_run_args(None)))
        else:
            raise
    addr = made["address"]
    actual_name = made.get("name") or task_name
    extras.log_add(conn, bot["id"], "task", title, cwd=folder, terminal=addr)
    note = _watch_start(addr)
    _name_tab(addr, title)
    if not note.get("needs_owner") and not note.get("ready"):
        _wait_agent(addr)
    out: dict[str, Any] = {"title": title, "terminal": addr, "cwd": folder, "write": write}
    if actual_name:
        out["name"] = actual_name
    if note.get("needs_owner"):
        out["needs_owner"] = note["needs_owner"]
    return out


def _overlap(a: str, b: str) -> bool:
    a, b = os.path.realpath(a), os.path.realpath(b)
    return os.path.commonpath([a, b]) in (a, b)


def side_tasks(owner: str | None = None) -> list[dict[str, Any]]:
    """Live side tasks, of one bot or of all."""
    ls_args = ["ls", "--json", *(["--label", f"herdr.bot_owner={owner}"] if owner else [])]
    out = []
    for t in json.loads(hc(*ls_args)).get("terminals", []):
        if t.get("state") != "live":
            continue
        term = get_terminal(t["address"]) or {}
        labels = term.get("labels") or {}
        if not labels.get("herdr.bot_owner") or (owner and labels["herdr.bot_owner"] != owner):
            continue
        status = (term.get("status") or {}).get("state")
        mark = labels.get("herdr.bot_state")
        out.append(
            {
                "title": labels.get("herdr.bot_title") or "支线",
                "terminal": t["address"],
                "name": term.get("name") or t.get("name"),
                "owner": labels["herdr.bot_owner"],
                "cwd": t.get("cwd") or "",
                "write": labels.get("herdr.bot_write") == "1",
                "working": status in ("working", "blocked") or (not mark and status != "done"),
                "state": {"blocked": "卡住", "trust": "等主人确认信任"}.get(mark or "")
                or ("等主人确认" if status == "blocked" else "进行中" if status == "working" else "已回报" if mark == "done" else "已停下"),
            }
        )
    return out


def _pick_side_task(conn: sqlite3.Connection, ref: str, owner: str | None = None) -> dict[str, Any]:
    bot = resolve_bot(conn, owner) if owner else calling_bot(conn, caller())
    tasks = side_tasks(bot["id"] if bot else None)
    key = ref.strip().casefold()
    pick = [
        k for k in tasks
        if key in (k["terminal"].casefold(), (k.get("name") or "").casefold(), k["title"].casefold())
    ]
    pick = pick or [
        k for k in tasks
        if key and (key in k["title"].casefold() or key in (k.get("name") or "").casefold())
    ]
    if len(pick) != 1:
        names = "、".join(f"「{k['title']}」({k['terminal']})" for k in tasks) or "没有还开着的支线"
        raise CollabError(f"找不到唯一匹配「{ref}」的支线：{names}。已关闭的请重新 spawn，并写清之前做到哪")
    return pick[0]


def follow(conn: sqlite3.Connection, ref: str, text: str, owner: str | None = None) -> dict[str, Any]:
    """More instructions for a side task that is already there."""
    task = _pick_side_task(conn, ref, owner)
    try:
        hc_send(task["terminal"], f"【补充要求】{text.strip()}\n\n做完再运行一次 herdr-bot report。")
    except CoreError as exc:
        if exc.kind == "blocked":
            raise CoreError(
                f"支线「{task['title']}」正停在权限/确认弹窗（blocked），无法直接发消息；请先切进该终端确认后再试",
                kind="blocked",
                returncode=exc.returncode,
                hint=exc.hint,
                raw=exc.raw,
            ) from exc
        if exc.kind in ("finished", "not_found"):
            raise CoreError(
                f"支线「{task['title']}」已退出，无法继续发消息；请重新 spawn",
                kind=exc.kind,
                returncode=exc.returncode,
                hint=exc.hint,
                raw=exc.raw,
            ) from exc
        raise
    set_labels(task["terminal"], bot_state="")
    extras.log_task_state(conn, task["terminal"], "working")
    return {"title": task["title"], "terminal": task["terminal"]}


def stop(
    conn: sqlite3.Connection, ref: str, *, owner: str | None = None, kill: bool = False
) -> dict[str, Any]:
    """Interrupt a side task's current turn, or kill and remove it with `kill=True`."""
    task = _pick_side_task(conn, ref, owner)
    if kill:
        hc("kill", task["terminal"])
        try:
            hc("rm", task["terminal"])
        except CollabError:
            pass
        extras.log_task_state(conn, task["terminal"], "done", "已手动停止")
        return {"title": task["title"], "terminal": task["terminal"], "action": "kill"}
    raw = hc("interrupt", task["terminal"], "--json").strip()
    try:
        parsed = json.loads(raw) if raw else {}
    except ValueError:
        parsed = {}
    return {"title": task["title"], "terminal": task["terminal"], "action": "interrupt", "result": parsed}


def _app_spaces() -> list[dict[str, Any]]:
    return json.loads(_run([_find_bin("herdr-app", "HERDR_APP_BIN"), "ls"], 30)).get("spaces", [])


def _name_tab(addr: str, title: str) -> None:
    """An adopted terminal carries no tab label, so look its tab up in the layout."""
    try:
        for space in _app_spaces():
            for tab in space.get("tabs", []):
                if any(t.get("terminal") == addr for t in tab.get("terminals", [])):
                    app_do("tab.rename", id=tab["id"], name=title)
                    return
    except (CollabError, ValueError):
        pass


def _watch_start(addr: str) -> dict[str, Any]:
    """Catch launch failure, ready status, or trust/blocked prompts via OSC 7501."""
    for _ in range(12):
        time.sleep(0.5)
        term = get_terminal(addr) or {}
        if term.get("state") == "finished":
            try:
                tail = hc("read", addr, "--lines", "12").strip()
            except CollabError:
                tail = ""
            raise CollabError(f"支线启动后就退出了：\n{tail}" if tail else "支线启动后就退出了")
        status = (term.get("status") or {}).get("state")
        if status in ("working", "done", "idle"):
            return {"ready": True}
        if status == "error":
            try:
                tail = hc("read", addr, "--lines", "12").strip()
            except CollabError:
                tail = ""
            raise CollabError(f"支线启动报错：\n{tail}" if tail else "支线启动报错")
        if status == "blocked":
            try:
                screen = hc("read", addr, "--lines", "0")
            except CollabError:
                screen = ""
            if TRUST_RE.search(screen or ""):
                set_labels(addr, bot_state="trust")
                return {"needs_owner": "这个目录第一次使用该 agent，需要主人在支线终端里确认信任后才会开始"}
            set_labels(addr, bot_state="blocked")
            return {"needs_owner": "支线启动时停在确认弹窗（blocked），需要主人在支线终端里确认"}
        try:
            screen = hc("read", addr, "--lines", "0")
        except CollabError:
            screen = ""
        if TRUST_RE.search(screen or ""):
            set_labels(addr, bot_state="trust")
            return {"needs_owner": "这个目录第一次使用该 agent，需要主人在支线终端里确认信任后才会开始"}
    return {}


def report(
    conn: sqlite3.Connection, text: str, *, blocked: bool = False, options: list[str] | None = None
) -> dict[str, Any]:
    term = caller()
    labels = (term or {}).get("labels") or {}
    if not term or not labels.get("herdr.bot_owner"):
        raise CollabError("report 只能在支线终端里使用")
    owner = resolve_bot(conn, labels["herdr.bot_owner"])
    title = labels.get("herdr.bot_title") or "支线"
    state = "卡住了，需要处理" if blocked else "已完成"
    new_state = "blocked" if blocked else "done"
    silent = labels.get("herdr.bot_silent") == "1"
    extras.log_task_state(conn, term["address"], new_state, text.strip(), options)
    set_labels(term["address"], bot_state=new_state)
    if not silent:
        try:
            open_bot(conn, owner, task=f"【支线「{title}」{state}】{text.strip()}")
        except CollabError as exc:
            if (isinstance(exc, CoreError) and exc.kind == "blocked") or "blocked" in str(exc):
                raise CoreError(
                    f"结论已记录，但派发者「{owner['name']}」当前正停在确认弹窗（blocked），消息暂未送达",
                    kind="blocked",
                    returncode=exc.returncode if isinstance(exc, CoreError) else 9,
                    hint=exc.hint if isinstance(exc, CoreError) else None,
                    raw=exc.raw if isinstance(exc, CoreError) else str(exc),
                ) from exc
            raise
    return {"reported_to": owner["name"], "title": title, "notified": not silent}


def peers(conn: sqlite3.Connection) -> list[dict[str, Any]]:
    out = []
    for bot in db.list_bots(conn):
        term = None if bot.get("machine") else find_home_terminal(bot)
        live = bool(term and agent_running(term))
        status = ((term or {}).get("status") or {}).get("state") if live else None
        out.append(
            {
                "id": bot["id"],
                "name": bot["name"],
                "role": db.bot_role(_home(bot)),
                "status": status or ("idle" if live else "未启动，问它时会自动启动"),
            }
        )
    return out
