"""Zero-dependency stdio MCP (JSON-RPC 2.0) server for Herdr shared memory (Phase 1)."""

from __future__ import annotations

import json
import sys
import traceback
from typing import Any

try:
    from memory import store  # type: ignore
except ImportError:  # pragma: no cover - standalone installed layout
    import store  # type: ignore

PROTOCOL_VERSION = "2024-11-05"

TOOLS: list[dict[str, Any]] = [
    {
        "name": "memory_context",
        "description": "获取共享记忆上下文（USER.md、全局 MEMORY.md、今天与昨天日笔记、项目卡片与置顶引用）。",
        "inputSchema": {
            "type": "object",
            "properties": {
                "cwd": {"type": "string", "description": "可选：项目目录路径"},
                "bot_id": {"type": "string", "description": "可选：Bot ID（附带该 Bot 的今日/昨日笔记）"},
            },
        },
    },
    {
        "name": "memory_list",
        "description": "按项目优先顺序列出结构化记忆（本项目 > 全局 > 其他项目）。第一期不包含向量/全文检索。",
        "inputSchema": {
            "type": "object",
            "properties": {
                "project": {"type": "string", "description": "可选：项目目录或名称"},
                "bot_id": {"type": "string", "description": "可选：Bot ID"},
                "scope": {"type": "string", "enum": ["global", "project", "bot"]},
                "limit": {"type": "integer", "default": 30},
            },
        },
    },
    {
        "name": "memory_add",
        "description": "新增一条结构化共享记忆（自动 NFC 去重）。不要写入密钥或临时任务进度。",
        "inputSchema": {
            "type": "object",
            "required": ["content"],
            "properties": {
                "content": {"type": "string"},
                "project": {"type": "string"},
                "bot_id": {"type": "string"},
                "durability": {"type": "string", "enum": ["permanent", "temporary"], "default": "permanent"},
                "importance": {"type": "integer", "minimum": 1, "maximum": 5, "default": 3},
                "tags": {"type": "array", "items": {"type": "string"}},
            },
        },
    },
    {
        "name": "memory_delete",
        "description": "将指定 ID 的记忆软删除至归档表（可恢复）。",
        "inputSchema": {
            "type": "object",
            "required": ["id"],
            "properties": {
                "id": {"type": "string"},
                "reason": {"type": "string", "default": "manual"},
            },
        },
    },
    {
        "name": "memory_note_append",
        "description": "向今天（或指定日期 YYYY-MM-DD）的共享日笔记或 Bot 私有日笔记追加一条记录。",
        "inputSchema": {
            "type": "object",
            "required": ["text"],
            "properties": {
                "text": {"type": "string"},
                "date": {"type": "string", "description": "YYYY-MM-DD，默认今天"},
                "bot_id": {"type": "string", "description": "可选：写入该 Bot 的私有日笔记"},
            },
        },
    },
    {
        "name": "project_card_get",
        "description": "读取指定项目的卡片（brief / focus / resume / pins / proposal）。",
        "inputSchema": {
            "type": "object",
            "properties": {
                "cwd": {"type": "string"},
                "project": {"type": "string"},
            },
        },
    },
    {
        "name": "project_card_propose",
        "description": "提议更新项目卡片（需主人在终端确认后才正式生效）。",
        "inputSchema": {
            "type": "object",
            "required": ["reason"],
            "properties": {
                "cwd": {"type": "string"},
                "project": {"type": "string"},
                "brief": {"type": "string"},
                "focus": {"type": "string"},
                "reason": {"type": "string"},
            },
        },
    },
    {
        "name": "ref_link",
        "description": "在两个 URI 对象之间建立双链关系。",
        "inputSchema": {
            "type": "object",
            "required": ["from_uri", "to_uri"],
            "properties": {
                "from_uri": {"type": "string"},
                "to_uri": {"type": "string"},
                "label": {"type": "string"},
                "kind": {"type": "string"},
            },
        },
    },
    {
        "name": "ref_backlinks",
        "description": "查询引用了指定 URI 的所有反向链接。",
        "inputSchema": {
            "type": "object",
            "required": ["uri"],
            "properties": {
                "uri": {"type": "string"},
            },
        },
    },
]


def _bot_home(bot_id: str | None) -> str | None:
    if not bot_id:
        return None
    import os

    candidate = os.path.join(store.default_app_home(), "bots", str(bot_id).strip())
    return candidate if os.path.isdir(candidate) else None


def _call_tool(name: str, args: dict[str, Any], root: str | None = None) -> tuple[Any, bool]:
    base = root or store.default_memory_root()
    store.ensure_layout(base)
    conn = store.connect(store.default_db_path(base))
    try:
        if name == "memory_context":
            text = store.build_file_context(
                conn,
                base,
                cwd=args.get("cwd"),
                bot_home=_bot_home(args.get("bot_id")),
                bot_id=args.get("bot_id"),
            )
            return text or "(暂无共享记忆)", False
        if name == "memory_list":
            items = store.list_memories(
                conn,
                project=args.get("project") or "",
                bot_id=args.get("bot_id") or "",
                scope=args.get("scope") or "",
                limit=int(args.get("limit") or 30),
                touch_access=True,
            )
            return items, False
        if name == "memory_add":
            res = store.add_memory(
                conn,
                args.get("content", ""),
                project=args.get("project") or "",
                bot_id=args.get("bot_id") or "",
                durability=args.get("durability") or "permanent",
                importance=int(args.get("importance") or 3),
                tags=args.get("tags") or [],
                source="mcp",
            )
            return res, False
        if name == "memory_delete":
            res = store.archive_memory(conn, args.get("id", ""), reason=args.get("reason") or "manual")
            if not res:
                return f"未找到记忆：{args.get('id')}", True
            return res, False
        if name == "memory_note_append":
            res = store.note_append(
                base,
                args.get("text", ""),
                date_str=args.get("date"),
                bot_home=_bot_home(args.get("bot_id")),
                author=args.get("bot_id") or "mcp",
            )
            return res, False
        if name == "project_card_get":
            target = args.get("project") or args.get("cwd") or ""
            card = store.card_get(conn, target)
            return card or {"project": store.normalize_project(target), "empty": True}, False
        if name == "project_card_propose":
            target = args.get("project") or args.get("cwd") or ""
            res = store.card_propose(
                conn,
                target,
                brief=args.get("brief"),
                focus=args.get("focus"),
                reason=args.get("reason") or "",
                source="mcp",
            )
            return res, False
        if name == "ref_link":
            res = store.ref_link(
                conn,
                args.get("from_uri", ""),
                args.get("to_uri", ""),
                label=args.get("label") or "",
                to_kind=args.get("kind") or "",
            )
            return res, False
        if name == "ref_backlinks":
            return store.ref_backlinks(conn, args.get("uri", "")), False
        return f"未知工具：{name}", True
    except Exception as exc:
        return str(exc), True
    finally:
        conn.close()


def handle_request(msg: dict[str, Any], root: str | None = None) -> dict[str, Any] | None:
    method = msg.get("method")
    msg_id = msg.get("id")
    params = msg.get("params") or {}

    if method == "notifications/initialized" or msg_id is None:
        return None

    if method == "initialize":
        return {
            "jsonrpc": "2.0",
            "id": msg_id,
            "result": {
                "protocolVersion": PROTOCOL_VERSION,
                "capabilities": {"tools": {}},
                "serverInfo": {"name": "herdr-mem", "version": "1.0.0"},
            },
        }
    if method == "ping":
        return {"jsonrpc": "2.0", "id": msg_id, "result": {}}
    if method == "tools/list":
        return {"jsonrpc": "2.0", "id": msg_id, "result": {"tools": TOOLS}}
    if method == "tools/call":
        name = params.get("name", "")
        arguments = params.get("arguments") or {}
        payload, is_err = _call_tool(name, arguments, root=root)
        text = payload if isinstance(payload, str) else json.dumps(payload, ensure_ascii=False, indent=2)
        return {
            "jsonrpc": "2.0",
            "id": msg_id,
            "result": {
                "content": [{"type": "text", "text": text}],
                "isError": is_err,
            },
        }
    return {
        "jsonrpc": "2.0",
        "id": msg_id,
        "error": {"code": -32601, "message": f"Method not found: {method}"},
    }


def _write_message(out: Any, resp: dict[str, Any], framed: bool) -> None:
    body = json.dumps(resp, ensure_ascii=False).encode("utf-8")
    if framed:
        out.write(f"Content-Length: {len(body)}\r\n\r\n".encode("ascii") + body)
    else:
        out.write(body + b"\n")
    out.flush()


def serve(root: str | None = None) -> int:
    stdin = sys.stdin.buffer
    stdout = sys.stdout.buffer
    while True:
        first = stdin.readline()
        if not first:
            break
        if first.strip() == b"":
            continue
        framed = first.lower().startswith(b"content-length:")
        try:
            if framed:
                length = int(first.split(b":", 1)[1].strip())
                while True:
                    hdr = stdin.readline()
                    if not hdr or hdr in (b"\r\n", b"\n"):
                        break
                raw = stdin.read(length)
            else:
                raw = first
            msg = json.loads(raw.decode("utf-8"))
            resp = handle_request(msg, root=root)
            if resp is not None:
                _write_message(stdout, resp, framed=framed)
        except Exception as exc:
            sys.stderr.write(f"herdr-mem mcp error: {exc}\n")
            traceback.print_exc(file=sys.stderr)
    return 0
