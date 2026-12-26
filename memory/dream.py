"""Nightly Memory Sleep / Dreaming consolidation engine for herdr-mem.

Combines deterministic cleanup (`store.sleep_cleanup`) with an optional headless
LLM synthesis/merge/card-propose pass inspired by Alma's 03:00 Memory Sleep cycle.
Zero external dependencies (stdlib only).
"""

from __future__ import annotations

import datetime as dt
import json
import os
import re
import sqlite3
import subprocess
from typing import Any, Callable

try:
    from memory import store  # type: ignore
except ImportError:  # pragma: no cover - standalone CLI layout
    import store  # type: ignore

MAX_ADD = 5
MAX_MERGE = 5
MAX_PROPOSALS = 3
MAX_NOTES_CHARS = 4000
MAX_REFLECT_CHARS = 4000
MAX_MEMORIES_IN_PROMPT = 60

_SECRET_RE = re.compile(
    r"(sk-[A-Za-z0-9_-]{16,}|ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|"
    r"Bearer\s+\S{12,}|"
    r"(?i:password|passwd|secret|api[_-]?key|access[_-]?token|auth[_-]?token)\s*[:=]\s*\S{6,})"
)


def _ensure_cli_path() -> None:
    extra = [
        os.path.expanduser("~/.local/bin"),
        "/opt/homebrew/bin",
        "/usr/local/bin",
    ]
    cur = os.environ.get("PATH", "")
    parts = cur.split(":") if cur else []
    for p in reversed(extra):
        if p not in parts:
            parts.insert(0, p)
    os.environ["PATH"] = ":".join(parts)


def _contains_secret(text: str) -> bool:
    return bool(_SECRET_RE.search(str(text or "")))


def _tail(text: str, limit: int) -> str:
    s = str(text or "").strip()
    if limit <= 0 or len(s) <= limit:
        return s
    return "…（已截取最新部分）\n" + s[-limit:]


def collect_dream_inputs(
    conn: sqlite3.Connection,
    root: str,
    *,
    today: dt.date | None = None,
    reflections_dir: str | None = None,
) -> dict[str, Any]:
    """Gather recent notes, reflection reports, active memories, and project cards."""
    day = today or dt.date.today()
    prev = day - dt.timedelta(days=1)

    notes_parts: list[str] = []
    for d in (day.isoformat(), prev.isoformat()):
        info = store.note_read(root, d)
        content = str(info.get("content") or "").strip()
        if store._is_meaningful_md(content, (f"# {d}",)):
            notes_parts.append(f"### {d}\n{content}")
    notes_text = _tail("\n\n".join(notes_parts), MAX_NOTES_CHARS)

    refl_base = reflections_dir or os.path.join(store.default_app_home(), "reflections")
    refl_parts: list[str] = []
    if os.path.isdir(refl_base):
        for d in (day.isoformat(), prev.isoformat()):
            p = os.path.join(refl_base, f"{d}.md")
            if os.path.isfile(p):
                txt = store._read_text(p, "").strip()
                if txt and "暂无有效的 Coding Agent 会话记录" not in txt:
                    refl_parts.append(f"### {d}\n{txt}")
    reflect_text = _tail("\n\n".join(refl_parts), MAX_REFLECT_CHARS)

    memories = store.list_memories(conn, limit=MAX_MEMORIES_IN_PROMPT, touch_access=False)
    cards = store.card_list(conn)
    has_material = bool(notes_text or reflect_text or len(memories) >= 2)
    return {
        "today": day.isoformat(),
        "yesterday": prev.isoformat(),
        "notes_text": notes_text,
        "reflect_text": reflect_text,
        "memories": memories,
        "cards": cards,
        "has_material": has_material,
    }


def build_dream_prompt(inputs: dict[str, Any]) -> str:
    compact_memories = [
        {
            "id": m["id"],
            "scope": m["scope"],
            "project": m["project"],
            "bot_id": m["bot_id"],
            "importance": int((m.get("metadata") or {}).get("importance") or 3),
            "durability": (m.get("metadata") or {}).get("durability") or "permanent",
            "content": m["content"],
        }
        for m in inputs.get("memories") or []
    ]
    compact_cards = [
        {
            "project": c["project"],
            "label": c["label"],
            "brief": c["brief"],
            "focus": c["focus"],
            "has_pending_proposal": bool(c.get("proposal")),
        }
        for c in inputs.get("cards") or []
    ]
    return (
        "你是 Herdr 共享记忆库的夜间整理（Memory Sleep / Dreaming）引擎。\n"
        "请基于近两日的笔记、反思报告、现有结构化记忆和项目卡片，做克制、高信噪比的夜间沉淀。\n"
        "\n"
        "严格要求：\n"
        "1. **只输出一个合法 JSON 对象**，不要解释文字，不要多余前后缀。\n"
        "2. 宁缺毋滥：若无真正值得长期保留的新结论，add 留空；若无明确重复/碎片，merge 留空；若项目主线无变化，card_proposals 留空。\n"
        "3. **严禁**写入密码、Token、API Key、临时调试流水或一次性日志。\n"
        f"4. 上限：add <= {MAX_ADD} 条，merge <= {MAX_MERGE} 组，card_proposals <= {MAX_PROPOSALS} 条。\n"
        "5. merge 时只能引用上方 existing_memories 里真实存在的 id，且 keep_id 不得出现在 archive_ids 中。\n"
        "6. card_proposals 仅作为待主人确认的提议，project 必须是已有项目绝对路径。\n"
        "\n"
        "输出 JSON Schema：\n"
        "{\n"
        '  "summary": "一句话中文总结本次整理结论",\n'
        '  "add": [\n'
        '    {"content": "长期结论", "scope": "global|project", "project": "项目绝对路径或空", "importance": 3, "durability": "permanent", "tags": ["tag"]}\n'
        "  ],\n"
        '  "merge": [\n'
        '    {"keep_id": "保留的mem_id", "archive_ids": ["冗余的mem_id"], "merged_content": "可选：融合后的更简洁表述，留空表示直接保留keep_id原内容", "reason": "合并依据"}\n'
        "  ],\n"
        '  "card_proposals": [\n'
        '    {"project": "项目绝对路径", "brief": "可选", "focus": "可选", "reason": "变更依据"}\n'
        "  ]\n"
        "}\n"
        "\n"
        f"## 现有项目卡片 (project_cards)\n{json.dumps(compact_cards, ensure_ascii=False, indent=2)}\n\n"
        f"## 现有结构化记忆 (existing_memories)\n{json.dumps(compact_memories, ensure_ascii=False, indent=2)}\n\n"
        f"## 近两日共享笔记\n{inputs.get('notes_text') or '（无）'}\n\n"
        f"## 近两日反思报告\n{inputs.get('reflect_text') or '（无）'}\n"
    )


def invoke_claude_dream(
    prompt: str,
    *,
    model: str | None = None,
    effort: str = "low",
    timeout: int = 180,
) -> str:
    """Run headless `claude -p` matching reflections/reflect.py conventions."""
    _ensure_cli_path()
    claude_bin = os.environ.get("CLAUDE_BIN", "claude")
    cmd = [
        claude_bin,
        "-p",
        "--no-session-persistence",
        "--tools", "",
        "--strict-mcp-config",
        "--disable-slash-commands",
        "--effort", effort,
    ]
    if model:
        cmd += ["--model", model]
    cmd.append("请严格按照 stdin 中的夜间整理指令，只输出一个合法 JSON 对象。")
    proc = subprocess.run(
        cmd,
        input=prompt,
        capture_output=True,
        text=True,
        timeout=timeout,
    )
    if proc.returncode != 0:
        detail = (proc.stderr or proc.stdout or "").strip()[:400]
        raise RuntimeError(f"claude -p failed (code {proc.returncode}): {detail}")
    lines = [ln for ln in (proc.stdout or "").splitlines() if not ln.startswith("[claude-code:")]
    text = "\n".join(lines).strip()
    if not text:
        raise RuntimeError("claude -p returned empty output")
    return text


def parse_dream_plan(raw_output: str) -> dict[str, Any]:
    s = str(raw_output or "").strip()
    s = re.sub(r"^```(?:json)?\s*|\s*```$", "", s).strip()
    try:
        data = json.loads(s)
    except ValueError:
        m = re.search(r"\{[\s\S]*\}", s)
        if not m:
            raise ValueError("LLM 输出未包含合法 JSON 对象")
        data = json.loads(m.group(0))
    if not isinstance(data, dict):
        raise ValueError("LLM 输出 JSON 必须是对象")
    return data


def apply_dream_plan(
    conn: sqlite3.Connection,
    plan: dict[str, Any],
    *,
    run_id: str | None = None,
    dry_run: bool = False,
) -> dict[str, Any]:
    """Validate and apply (or preview) LLM dream actions safely and reversibly."""
    summary = str(plan.get("summary") or "").strip()[:240]
    raw_add = plan.get("add") if isinstance(plan.get("add"), list) else []
    raw_merge = plan.get("merge") if isinstance(plan.get("merge"), list) else []
    raw_props = plan.get("card_proposals") if isinstance(plan.get("card_proposals"), list) else []

    existing_cards = {c["project"]: c for c in store.card_list(conn)}
    known_projects = set(existing_cards.keys())
    for r in conn.execute("SELECT DISTINCT project FROM memories WHERE project != ''").fetchall():
        known_projects.add(str(r["project"]))

    existing_mem_ids = {
        str(r["id"]) for r in conn.execute("SELECT id FROM memories").fetchall()
    }

    applied_add: list[dict[str, Any]] = []
    applied_merge: list[dict[str, Any]] = []
    applied_proposals: list[dict[str, Any]] = []
    skipped: list[dict[str, str]] = []

    # 1. Additions (capped, secret-filtered)
    for item in raw_add:
        if len(applied_add) >= MAX_ADD:
            break
        if not isinstance(item, dict):
            continue
        content = str(item.get("content") or "").strip()
        if not content:
            continue
        if _contains_secret(content):
            skipped.append({"kind": "add", "reason": "secret_detected"})
            continue
        scope = str(item.get("scope") or "global").strip().lower()
        if scope not in ("global", "project"):
            scope = "global"
        proj = str(item.get("project") or "").strip()
        if scope == "project" and not proj:
            skipped.append({"kind": "add", "reason": "missing_project_for_project_scope"})
            continue
        if scope == "global":
            proj = ""
        dur = str(item.get("durability") or "permanent").strip().lower()
        if dur not in store.VALID_DURABILITIES:
            dur = "permanent"
        try:
            imp = max(1, min(5, int(item.get("importance") or 3)))
        except (TypeError, ValueError):
            imp = 3
        tags = [str(t).strip() for t in (item.get("tags") or []) if str(t).strip()][:6]

        if dry_run:
            applied_add.append({
                "content": content,
                "scope": scope,
                "project": store.normalize_project(proj) if proj else "",
                "importance": imp,
                "durability": dur,
                "tags": tags,
            })
        else:
            res = store.add_memory(
                conn,
                content,
                project=proj,
                scope=scope,
                durability=dur,
                importance=imp,
                tags=tags,
                source="dream",
            )
            if not res.get("deduped"):
                applied_add.append(res)
                existing_mem_ids.add(res["id"])
            else:
                skipped.append({"kind": "add", "reason": "exact_dup"})

    # 2. Merges (100% reversible via memory_archive with reason="llm_merge")
    archived_seen: set[str] = set()
    for item in raw_merge:
        if len(applied_merge) >= MAX_MERGE:
            break
        if not isinstance(item, dict):
            continue
        keep_id = str(item.get("keep_id") or "").strip()
        raw_arch = item.get("archive_ids") if isinstance(item.get("archive_ids"), list) else []
        arch_ids = [
            str(aid).strip()
            for aid in raw_arch
            if str(aid).strip()
            and str(aid).strip() != keep_id
            and str(aid).strip() in existing_mem_ids
            and str(aid).strip() not in archived_seen
        ]
        if not arch_ids:
            continue
        merged_content = str(item.get("merged_content") or "").strip()
        if merged_content and _contains_secret(merged_content):
            skipped.append({"kind": "merge", "reason": "secret_detected"})
            continue

        keep_row = store.get_memory(conn, keep_id, touch_access=False) if keep_id else None
        if not keep_row and not merged_content:
            skipped.append({"kind": "merge", "reason": "invalid_keep_id"})
            continue

        if dry_run:
            applied_merge.append({
                "keep_id": keep_id,
                "archive_ids": arch_ids,
                "merged_content": merged_content,
                "reason": str(item.get("reason") or "llm_merge").strip(),
            })
            archived_seen.update(arch_ids)
            continue

        survivor_id = keep_id
        extra_to_archive = list(arch_ids)
        if merged_content:
            base = keep_row or store.get_memory(conn, arch_ids[0], touch_access=False)
            assert base is not None
            base_meta = base.get("metadata") or {}
            created = store.add_memory(
                conn,
                merged_content,
                project=base.get("project") or "",
                bot_id=base.get("bot_id") or "",
                scope=base.get("scope") or "global",
                durability=str(base_meta.get("durability") or "permanent"),
                importance=int(base_meta.get("importance") or 3),
                tags=list(base_meta.get("tags") or []),
                source="dream",
            )
            survivor_id = created["id"]
            if keep_row and keep_id != survivor_id and keep_id not in archived_seen:
                extra_to_archive.append(keep_id)

        actually_archived: list[str] = []
        for aid in extra_to_archive:
            if aid == survivor_id or aid in archived_seen:
                continue
            res = store.archive_memory(
                conn,
                aid,
                reason="llm_merge",
                run_id=run_id,
                merged_into=survivor_id,
            )
            if res is not None:
                archived_seen.add(aid)
                actually_archived.append(aid)
        if actually_archived:
            applied_merge.append({
                "survivor_id": survivor_id,
                "archived_ids": actually_archived,
                "merged_content": merged_content,
                "reason": str(item.get("reason") or "llm_merge").strip(),
            })

    # 3. Project card proposals (never auto-confirm!)
    for item in raw_props:
        if len(applied_proposals) >= MAX_PROPOSALS:
            break
        if not isinstance(item, dict):
            continue
        raw_proj = str(item.get("project") or "").strip()
        if not raw_proj:
            continue
        norm_proj = store.normalize_project(raw_proj)
        if norm_proj not in known_projects and not os.path.isdir(norm_proj):
            skipped.append({"kind": "card_proposal", "reason": "unknown_project"})
            continue
        brief = item.get("brief")
        focus = item.get("focus")
        brief_s = str(brief).strip() if brief is not None and str(brief).strip() else None
        focus_s = str(focus).strip() if focus is not None and str(focus).strip() else None
        if not brief_s and not focus_s:
            continue
        if (brief_s and _contains_secret(brief_s)) or (focus_s and _contains_secret(focus_s)):
            skipped.append({"kind": "card_proposal", "reason": "secret_detected"})
            continue
        cur_card = existing_cards.get(norm_proj)
        if cur_card:
            same_brief = (brief_s is None) or (brief_s == cur_card.get("brief"))
            same_focus = (focus_s is None) or (focus_s == cur_card.get("focus"))
            if same_brief and same_focus:
                skipped.append({"kind": "card_proposal", "reason": "noop"})
                continue
        reason = str(item.get("reason") or "夜间整理提议").strip()
        if dry_run:
            applied_proposals.append({
                "project": norm_proj,
                "brief": brief_s,
                "focus": focus_s,
                "reason": reason,
            })
        else:
            card = store.card_propose(
                conn,
                norm_proj,
                brief=brief_s,
                focus=focus_s,
                reason=reason,
                source="dream",
            )
            applied_proposals.append({
                "project": card["project"],
                "proposal": card.get("proposal"),
            })

    return {
        "summary": summary,
        "added": applied_add,
        "merged": applied_merge,
        "proposals": applied_proposals,
        "skipped": skipped,
        "counts": {
            "llm_added": len(applied_add),
            "llm_merged": sum(len(m.get("archived_ids") or m.get("archive_ids") or []) for m in applied_merge),
            "llm_proposals": len(applied_proposals),
        },
    }


def run_sleep_with_dream(
    conn: sqlite3.Connection,
    root: str,
    *,
    trigger: str = "manual",
    dream: bool = False,
    if_due: bool = False,
    daily_time: str = "03:00",
    ttl_days: int = store.DEFAULT_TTL_DAYS,
    archive_days: int = store.DEFAULT_ARCHIVE_DAYS,
    dry_run: bool = False,
    model: str | None = None,
    effort: str = "low",
    llm_fn: Callable[[str], str] | None = None,
    now: dt.datetime | None = None,
    now_local: dt.datetime | None = None,
    reflections_dir: str | None = None,
) -> dict[str, Any]:
    """Run deterministic sleep cleanup and optional LLM dreaming consolidation."""
    if if_due:
        due, reason = store.should_run_scheduled_sleep(conn, daily_time=daily_time, now_local=now_local)
        if not due:
            return {"skipped": True, "reason": reason, "trigger": trigger}

    if dry_run:
        inputs = collect_dream_inputs(conn, root, reflections_dir=reflections_dir)
        out: dict[str, Any] = {
            "dry_run": True,
            "trigger": trigger,
            "dream": dream,
            "has_material": inputs["has_material"],
        }
        if not dream:
            out["summary"] = "dry-run: 未开启 --dream，仅预览"
            return out
        if not inputs["has_material"]:
            out["summary"] = "材料不足，无需执行 LLM 整理"
            return out
        prompt = build_dream_prompt(inputs)
        caller = llm_fn or (lambda p: invoke_claude_dream(p, model=model, effort=effort))
        raw = caller(prompt)
        plan = parse_dream_plan(raw)
        out["plan"] = apply_dream_plan(conn, plan, dry_run=True)
        return out

    report = store.sleep_cleanup(
        conn,
        trigger=trigger,
        ttl_days=ttl_days,
        archive_days=archive_days,
        now=now,
    )
    if not dream:
        return report

    inputs = collect_dream_inputs(conn, root, reflections_dir=reflections_dir)
    if not inputs["has_material"]:
        store.update_sleep_run_llm(conn, report["id"], summary="无新材料，仅完成确定性清理")
        report["summary"] = "无新材料，仅完成确定性清理"
        return report

    try:
        prompt = build_dream_prompt(inputs)
        caller = llm_fn or (lambda p: invoke_claude_dream(p, model=model, effort=effort))
        raw = caller(prompt)
        plan = parse_dream_plan(raw)
        applied = apply_dream_plan(conn, plan, run_id=report["id"], dry_run=False)
        counts = applied["counts"]
        store.update_sleep_run_llm(
            conn,
            report["id"],
            llm_added=counts["llm_added"],
            llm_merged=counts["llm_merged"],
            llm_proposals=counts["llm_proposals"],
            summary=applied["summary"],
        )
        report.update(counts)
        report["summary"] = applied["summary"]
        report["dream_result"] = applied
    except Exception as exc:
        err_msg = f"dream: {exc}"
        store.update_sleep_run_llm(conn, report["id"], error=err_msg)
        report["llm_error"] = err_msg
    return report
