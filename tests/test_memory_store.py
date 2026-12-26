from __future__ import annotations

import datetime as dt
import json
import os
import subprocess
import sys
import tempfile
import unittest

REPO_ROOT = os.path.dirname(os.path.dirname(os.path.realpath(__file__)))
if REPO_ROOT not in sys.path:
    sys.path.insert(0, REPO_ROOT)

from memory import mcp_server, store  # noqa: E402

CLI = os.path.join(REPO_ROOT, "memory", "herdr-mem")


class TestMemoryStore(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory(prefix="herdr-mem-test-")
        self.root = os.path.join(self.tmp.name, "memory")
        self.owner = os.path.join(self.tmp.name, "OWNER.md")
        with open(self.owner, "w", encoding="utf-8") as fh:
            fh.write("# OWNER\n- 偏好中文简洁回复\n")
        self.paths = store.ensure_layout(self.root, migrate_owner_path=self.owner)
        self.conn = store.connect(self.paths["db"])

    def tearDown(self) -> None:
        self.conn.close()
        self.tmp.cleanup()

    def test_layout_migration_and_workspace_user_override(self) -> None:
        self.assertTrue(os.path.isfile(self.paths["user"]))
        self.assertIn("偏好中文简洁回复", store.read_user_profile(self.root)["content"])

        ws = os.path.join(self.tmp.name, "proj_a")
        os.makedirs(ws, exist_ok=True)
        with open(os.path.join(ws, "USER.md"), "w", encoding="utf-8") as fh:
            fh.write("# USER\n- 项目专属规则\n")
        info = store.read_user_profile(self.root, cwd=ws)
        self.assertEqual(info["source"], "workspace")
        self.assertIn("项目专属规则", info["content"])

        # People CRUD & path traversal guard
        store.people_write(self.root, "张三", "负责酒店后端")
        store.people_append(self.root, "张三", "本周休假")
        p = store.people_read(self.root, "张三")
        assert p is not None
        self.assertIn("本周休假", p["content"])
        self.assertEqual(len(store.people_list(self.root)), 1)
        with self.assertRaises(ValueError):
            store.people_write(self.root, "../evil", "nope")
        self.assertTrue(store.people_delete(self.root, "张三"))

    def test_memories_crud_dedup_project_rank_archive_restore(self) -> None:
        m_other = store.add_memory(self.conn, "其他项目规范", project="/tmp/other", importance=5)
        m_global = store.add_memory(self.conn, "全局 编码 规范", importance=3)
        m_same = store.add_memory(self.conn, "本仓库构建命令", project="/tmp/mine", importance=1)
        dup = store.add_memory(self.conn, "全局   编码\t规范", importance=5)
        self.assertTrue(dup["deduped"])
        self.assertEqual(dup["id"], m_global["id"])

        ordered = store.list_memories(self.conn, project="/tmp/mine")
        self.assertEqual([m["id"] for m in ordered], [m_same["id"], m_global["id"], m_other["id"]])

        fetched = store.get_memory(self.conn, m_same["id"], touch_access=True)
        assert fetched is not None
        self.assertEqual(fetched["metadata"]["accessCount"], 1)

        store.archive_memory(self.conn, m_other["id"], reason="manual")
        self.assertIsNone(store.get_memory(self.conn, m_other["id"], touch_access=False))
        self.assertEqual(len(store.list_archive(self.conn)), 1)

        restored = store.restore_memory(self.conn, m_other["id"])
        assert restored is not None
        self.assertEqual(restored["content"], "其他项目规范")

    def test_sleep_cleanup_survivor_rank_ttl_and_purge(self) -> None:
        now = dt.datetime(2026, 12, 26, 3, 0, tzinfo=dt.timezone.utc)
        old = now - dt.timedelta(days=40)

        # Two direct duplicate rows inserted manually to verify survivor ranking (permanent wins over temporary)
        m_temp = store.add_memory(self.conn, "临时占位", durability="temporary", importance=5, now=old)
        m_perm = store.add_memory(self.conn, "永久版本", durability="permanent", importance=1, now=old)
        self.conn.execute("UPDATE memories SET content = ? WHERE id IN (?, ?)", ("同一条规则", m_temp["id"], m_perm["id"]))
        self.conn.commit()

        # Expired temporary (unused > 30d) vs accessed temporary (> 30d, accessCount == 1 -> survives!)
        m_exp = store.add_memory(self.conn, "过期临时笔记", durability="temporary", now=old)
        m_kept = store.add_memory(self.conn, "常查临时笔记", durability="temporary", now=old)
        store.get_memory(self.conn, m_kept["id"], touch_access=True)

        # Old archive record (> 30d) gets purged
        m_old_arch = store.add_memory(self.conn, "旧归档", now=old)
        store.archive_memory(self.conn, m_old_arch["id"], reason="manual", now=old)

        report = store.sleep_cleanup(self.conn, ttl_days=30, archive_days=30, now=now)
        self.assertEqual(report["status"], "done")
        self.assertEqual(report["archived_exact"], 1)
        self.assertEqual(report["archived_expired"], 1)
        self.assertEqual(report["purged_archive"], 1)
        self.assertIsNotNone(store.get_memory(self.conn, m_perm["id"], touch_access=False))
        self.assertIsNone(store.get_memory(self.conn, m_temp["id"], touch_access=False))
        self.assertIsNone(store.get_memory(self.conn, m_exp["id"], touch_access=False))
        self.assertIsNotNone(store.get_memory(self.conn, m_kept["id"], touch_access=False))

    def test_project_cards_owner_guard_and_pin_cap(self) -> None:
        proj = "/tmp/herdr-card-test"
        card = store.card_propose(self.conn, proj, brief="Herdr 插件仓", focus="共享记忆", reason="初始整理")
        self.assertEqual(card["brief"], "")
        self.assertEqual(card["proposal"]["focus"], "共享记忆")

        # Agent shell must be rejected for card set/confirm/reject
        env = {**os.environ, "HERDR_MEMORY_DIR": self.root, "HC_TERMINAL_ID": "t99"}
        res = subprocess.run(
            [sys.executable, CLI, "card", "confirm", "--project", proj],
            env=env,
            capture_output=True,
            text=True,
        )
        self.assertNotEqual(res.returncode, 0)
        self.assertIn("propose", res.stderr)

        confirmed = store.card_confirm(self.conn, proj)
        self.assertEqual(confirmed["brief"], "Herdr 插件仓")
        self.assertIsNone(confirmed["proposal"])

        store.card_propose(self.conn, proj, focus="将被驳回", reason="测试")
        rejected = store.card_reject(self.conn, proj)
        self.assertIsNone(rejected["proposal"])
        self.assertEqual(rejected["focus"], "共享记忆")

        for i in range(store.MAX_PINS):
            store.pins_add(self.conn, proj, f"herdr://doc/{i}", label=f"Doc {i}")
        with self.assertRaises(ValueError):
            store.pins_add(self.conn, proj, "herdr://doc/overflow", label="Overflow")

    def test_reference_links_graph(self) -> None:
        store.ref_link(self.conn, "herdr://note/a", "herdr://doc/spec", label="规范")
        self.assertEqual(len(store.ref_backlinks(self.conn, "herdr://doc/spec")), 1)
        self.assertEqual(len(store.ref_outlinks(self.conn, "herdr://note/a")), 1)
        self.assertEqual(len(store.ref_related(self.conn, "herdr://doc/spec")), 1)
        self.assertEqual(store.ref_unlink(self.conn, "herdr://note/a", "herdr://doc/spec"), 1)
        self.assertEqual(store.ref_backlinks(self.conn, "herdr://doc/spec"), [])

    def test_file_context_only_today_yesterday_and_tail_limit(self) -> None:
        today = dt.date(2026, 12, 26)
        store.note_append(self.root, "很久之前的笔记", date_str="2026-12-20")
        store.note_append(self.root, "昨天的关键结论", date_str="2026-12-25")
        store.note_append(self.root, "X" * 300 + "今天的最新尾注", date_str="2026-12-26")

        ws = os.path.join(self.tmp.name, "myproj")
        os.makedirs(ws, exist_ok=True)
        store.card_set(self.conn, ws, brief="测试项目", focus="验收")
        store.pins_add(self.conn, ws, "herdr://doc/readme", label="README")

        ctx = store.build_file_context(self.conn, self.root, cwd=ws, tail_chars=120, today=today)
        self.assertNotIn("很久之前的笔记", ctx)
        self.assertIn("昨天的关键结论", ctx)
        self.assertIn("今天的最新尾注", ctx)
        self.assertIn("已截取最新部分", ctx)
        self.assertIn('<project_card project="myproj"', ctx)
        self.assertIn("<referenced_objects>", ctx)

    def test_mcp_stdio_end_to_end(self) -> None:
        env = {**os.environ, "HERDR_MEMORY_DIR": self.root}
        msgs = [
            {"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {}},
            {"jsonrpc": "2.0", "method": "notifications/initialized"},
            {"jsonrpc": "2.0", "id": 2, "method": "tools/list"},
            {"jsonrpc": "2.0", "id": 3, "method": "tools/call", "params": {"name": "memory_add", "arguments": {"content": "MCP 写入测试"}}},
            {"jsonrpc": "2.0", "id": 4, "method": "tools/call", "params": {"name": "memory_list", "arguments": {}}},
        ]
        stdin_data = "".join(json.dumps(m, ensure_ascii=False) + "\n" for m in msgs)
        proc = subprocess.run([sys.executable, CLI, "mcp"], input=stdin_data, text=True, capture_output=True, env=env)
        self.assertEqual(proc.returncode, 0, proc.stderr)
        lines = [json.loads(line) for line in proc.stdout.strip().splitlines() if line.strip()]
        self.assertEqual(len(lines), 4)
        self.assertEqual(lines[0]["result"]["serverInfo"]["name"], "herdr-mem")
        tool_names = [t["name"] for t in lines[1]["result"]["tools"]]
        self.assertIn("memory_add", tool_names)
        self.assertIn("project_card_propose", tool_names)
        self.assertFalse(lines[2]["result"]["isError"])
        self.assertIn("MCP 写入测试", lines[3]["result"]["content"][0]["text"])

        # Also test Content-Length framing helper directly
        resp = mcp_server.handle_request({"jsonrpc": "2.0", "id": 9, "method": "ping"}, root=self.root)
        assert resp is not None
        self.assertEqual(resp["result"], {})

    def test_memory_bundle_and_cli(self) -> None:
        ws = os.path.join(self.tmp.name, "bundle_proj")
        os.makedirs(ws, exist_ok=True)
        store.add_memory(self.conn, "面板实测记忆", project=ws, importance=4)
        store.card_propose(self.conn, ws, focus="测试提议", reason="面板测试")
        store.people_write(self.root, "李四", "前端负责人")
        store.ref_link(self.conn, "herdr://note/1", "herdr://doc/2", label="关联")

        bundle = store.memory_bundle(self.conn, self.root, cwd=ws)
        for key in ("stats", "user", "globalMemory", "todayNote", "yesterdayNote", "memories", "cards", "people", "archive", "links"):
            self.assertIn(key, bundle)
        self.assertEqual(bundle["stats"]["projectCards"]["pendingProposals"], 1)
        self.assertEqual(bundle["memories"][0]["content"], "面板实测记忆")
        self.assertEqual(bundle["people"][0]["name"], "李四")
        self.assertEqual(len(bundle["links"]), 1)

        env = {**os.environ, "HERDR_MEMORY_DIR": self.root}
        proc = subprocess.run([sys.executable, CLI, "bundle", "--cwd", ws, "--json"], capture_output=True, text=True, env=env)
        self.assertEqual(proc.returncode, 0, proc.stderr)
        data = json.loads(proc.stdout)
        self.assertEqual(data["stats"]["memories"]["total"], 1)

    def test_top_memories_selector_and_formatter(self) -> None:
        # Prepare a real git repo + worktree to verify worktree normalization
        main_repo = os.path.join(self.tmp.name, "main_repo")
        wt_repo = os.path.join(self.tmp.name, "wt_repo")
        os.makedirs(main_repo, exist_ok=True)
        subprocess.run(["git", "init", "-q", main_repo], check=True)
        subprocess.run(["git", "-C", main_repo, "config", "user.email", "t@example.com"], check=True)
        subprocess.run(["git", "-C", main_repo, "config", "user.name", "Tester"], check=True)
        with open(os.path.join(main_repo, "README.md"), "w", encoding="utf-8") as fh:
            fh.write("hi\n")
        subprocess.run(["git", "-C", main_repo, "add", "README.md"], check=True)
        subprocess.run(["git", "-C", main_repo, "commit", "-q", "-m", "init"], check=True)
        subprocess.run(["git", "-C", main_repo, "worktree", "add", "-q", "-b", "feat", wt_repo], check=True)

        base_ts = dt.datetime(2026, 12, 26, 1, 0, tzinfo=dt.timezone.utc)
        for i in range(7):
            store.add_memory(
                self.conn,
                f"项目记忆-{i}",
                project=main_repo,
                importance=5 if i >= 5 else 3,
                now=base_ts + dt.timedelta(minutes=i),
            )
        store.add_memory(self.conn, "其他项目高优记忆", project="/tmp/unrelated-repo", importance=5, now=base_ts)
        store.add_memory(self.conn, "全局普通记忆-3星", importance=3, now=base_ts)
        for i in range(6):
            store.add_memory(
                self.conn,
                f"全局高优记忆-{i}",
                importance=5 if i >= 4 else 4,
                now=base_ts + dt.timedelta(minutes=i),
            )
        for i in range(4):
            store.add_memory(
                self.conn,
                f"Bot专属记忆-{i}",
                bot_id="chief",
                importance=3,
                now=base_ts + dt.timedelta(minutes=i),
            )
        store.add_memory(self.conn, "其他Bot记忆", bot_id="otherbot", importance=5, now=base_ts)

        buckets = store.select_top_memories(self.conn, project=wt_repo, bot_id="chief")
        self.assertEqual(len(buckets["project"]), 5)
        self.assertEqual(buckets["project"][0]["content"], "项目记忆-6")
        self.assertEqual(buckets["project"][1]["content"], "项目记忆-5")
        self.assertEqual(len(buckets["global"]), 5)
        global_contents = [m["content"] for m in buckets["global"]]
        self.assertNotIn("全局普通记忆-3星", global_contents)
        self.assertEqual(global_contents[0], "全局高优记忆-5")
        self.assertEqual(len(buckets["bot"]), 3)
        self.assertEqual(buckets["bot"][0]["content"], "Bot专属记忆-3")
        self.assertNotIn("其他Bot记忆", [m["content"] for m in buckets["bot"]])

        # Verify access_count was NOT touched by prompt selection
        for m in buckets["project"] + buckets["global"] + buckets["bot"]:
            self.assertEqual(m["metadata"].get("accessCount", 0), 0)

        block = store.format_top_memories_block(self.conn, project=wt_repo, bot_id="chief")
        self.assertIn("<shared_memories>", block)
        self.assertIn("Project memories (main_repo):", block)
        self.assertIn("Global high-priority memories (★4+):", block)
        self.assertIn("Bot memories (chief):", block)
        self.assertNotIn("其他项目高优记忆", block)
        self.assertNotIn("全局普通记忆-3星", block)
        self.assertNotIn("其他Bot记忆", block)

        ctx = store.build_file_context(self.conn, self.root, cwd=wt_repo, bot_id="chief")
        self.assertIn("<shared_memories>", ctx)
        self.assertIn("项目记忆-6", ctx)
        self.assertIn("全局高优记忆-5", ctx)

    def test_bot_home_and_spawn_context_inject_top_memories(self) -> None:
        from bots import collab as bots_collab
        from bots import db as bots_db

        bots_root = os.path.join(self.tmp.name, "bots")
        mem_root = bots_db._memory_root_for(bots_root)
        mem_paths = store.ensure_layout(mem_root, migrate_owner_path=self.owner)
        mconn = store.connect(mem_paths["db"])
        proj = os.path.join(self.tmp.name, "spawn_proj")
        os.makedirs(proj, exist_ok=True)
        try:
            store.add_memory(mconn, "全局★5红线", importance=5)
            store.add_memory(mconn, "全局★3忽略", importance=3)
            store.add_memory(mconn, "主Bot专属经验", bot_id="chief1", importance=4)
            store.add_memory(mconn, "目标项目专属经验", project=proj, importance=4)
            store.card_set(mconn, proj, brief="测试仓", focus="自动注入")
            store.pins_add(mconn, proj, "herdr://doc/spec", label="Spec")
        finally:
            mconn.close()

        orig_default = bots_db.default_bots_root
        bots_db.default_bots_root = lambda: bots_root
        try:
            res = bots_db.write_bot_home(
                bots_root,
                {
                    "id": "chief1",
                    "name": "幕僚长",
                    "avatar": "C",
                    "color": "#4f8cff",
                    "agent": "claude",
                    "model": "default",
                    "effort": "default",
                    "template_id": "chief",
                    "source": "local",
                },
            )
            with open(os.path.join(res["home"], "AGENTS.md"), encoding="utf-8") as fh:
                agents_md = fh.read()
            with open(os.path.join(res["home"], "CLAUDE.md"), encoding="utf-8") as fh:
                claude_md = fh.read()
            for content in (agents_md, claude_md):
                self.assertIn("<shared_memories>", content)
                self.assertIn("全局★5红线", content)
                self.assertIn("主Bot专属经验", content)
                self.assertNotIn("全局★3忽略", content)

            spawn_ctx = bots_collab._shared_project_context(proj, bot_id="chief1")
            self.assertIn('<project_card project="spawn_proj"', spawn_ctx)
            self.assertIn("<referenced_objects>", spawn_ctx)
            self.assertIn("<shared_memories>", spawn_ctx)
            self.assertIn("目标项目专属经验", spawn_ctx)
            self.assertIn("全局★5红线", spawn_ctx)
            self.assertIn("主Bot专属经验", spawn_ctx)
            self.assertNotIn("全局★3忽略", spawn_ctx)
        finally:
            bots_db.default_bots_root = orig_default

    def test_scheduled_sleep_catchup_and_backoff(self) -> None:
        tz = dt.timezone(dt.timedelta(hours=8))
        # Before 03:00 -> not due
        due, reason = store.should_run_scheduled_sleep(
            self.conn,
            daily_time="03:00",
            now_local=dt.datetime(2026, 12, 26, 2, 30, tzinfo=tz),
        )
        self.assertFalse(due)
        self.assertEqual(reason, "before_daily_time")

        # Wake catch-up at 09:00 -> due
        due, reason = store.should_run_scheduled_sleep(
            self.conn,
            daily_time="03:00",
            now_local=dt.datetime(2026, 12, 26, 9, 0, tzinfo=tz),
        )
        self.assertTrue(due)
        self.assertEqual(reason, "due")

        # After 3 failed runs today -> backoff until next calendar day
        for h in (4, 5, 6):
            ts = dt.datetime(2026, 12, 26, h, 0, tzinfo=tz).astimezone(dt.timezone.utc)
            self.conn.execute(
                "INSERT INTO memory_sleep_runs (id, trigger, status, started_at) VALUES (?, 'scheduled', 'failed', ?)",
                (f"fail_{h}", store.iso_now(ts)),
            )
        self.conn.commit()
        due, reason = store.should_run_scheduled_sleep(
            self.conn,
            daily_time="03:00",
            now_local=dt.datetime(2026, 12, 26, 9, 0, tzinfo=tz),
        )
        self.assertFalse(due)
        self.assertEqual(reason, "backoff_after_3_failures")

        # Next day at 03:05 -> due again
        due, reason = store.should_run_scheduled_sleep(
            self.conn,
            daily_time="03:00",
            now_local=dt.datetime(2026, 12, 27, 3, 5, tzinfo=tz),
        )
        self.assertTrue(due)
        self.assertEqual(reason, "due")

        # After a done run on 2026-12-27 -> already_done_today
        store.sleep_cleanup(
            self.conn,
            trigger="scheduled",
            now=dt.datetime(2026, 12, 27, 3, 5, tzinfo=tz).astimezone(dt.timezone.utc),
        )
        due, reason = store.should_run_scheduled_sleep(
            self.conn,
            daily_time="03:00",
            now_local=dt.datetime(2026, 12, 27, 10, 0, tzinfo=tz),
        )
        self.assertFalse(due)
        self.assertEqual(reason, "already_done_today")

    def test_dream_consolidation_add_merge_propose_secret_guard_and_fallback(self) -> None:
        from memory import dream

        # Verify legacy schema migration adds dream columns cleanly
        legacy_db = os.path.join(self.tmp.name, "legacy.db")
        import sqlite3

        lconn = sqlite3.connect(legacy_db)
        lconn.row_factory = sqlite3.Row
        lconn.execute(
            """CREATE TABLE memory_sleep_runs (
                id TEXT PRIMARY KEY, trigger TEXT NOT NULL, status TEXT NOT NULL,
                archived_exact INTEGER NOT NULL DEFAULT 0,
                archived_expired INTEGER NOT NULL DEFAULT 0,
                purged_archive INTEGER NOT NULL DEFAULT 0,
                error TEXT NOT NULL DEFAULT '',
                started_at TEXT NOT NULL, finished_at TEXT
            )"""
        )
        lconn.commit()
        store.init_db(lconn)
        cols = {r["name"] for r in lconn.execute("PRAGMA table_info(memory_sleep_runs)").fetchall()}
        for col in ("llm_added", "llm_merged", "llm_proposals", "summary"):
            self.assertIn(col, cols)
        lconn.close()

        proj = os.path.join(self.tmp.name, "dream_proj")
        os.makedirs(proj, exist_ok=True)
        store.card_set(self.conn, proj, brief="旧定位", focus="旧主线")
        m1 = store.add_memory(self.conn, "旧规则A：改完跑单测", project=proj, importance=4)
        m2 = store.add_memory(self.conn, "旧规则B：修改后务必运行单元测试", project=proj, importance=3)
        store.note_append(self.root, "今日沉淀：改 UI 必须截图实测")

        fake_plan = {
            "summary": "提炼 1 条新记忆，合并 2 条重复测试规则，提议更新主线",
            "add": [
                {"content": "改 UI 必须截图实测", "scope": "global", "importance": 4, "tags": ["qa"]},
                {"content": "password=supersecret123", "scope": "global", "importance": 5},
            ],
            "merge": [
                {
                    "keep_id": m1["id"],
                    "archive_ids": [m2["id"]],
                    "merged_content": "改完代码必须运行单测验证",
                    "reason": "语义重复",
                }
            ],
            "card_proposals": [
                {"project": proj, "focus": "夜间整理上线", "reason": "今日笔记"}
            ],
        }
        raw_reply = f"```json\n{json.dumps(fake_plan, ensure_ascii=False)}\n```"

        # 1) dry_run mutates nothing
        preview = dream.run_sleep_with_dream(
            self.conn,
            self.root,
            dream=True,
            dry_run=True,
            llm_fn=lambda _p: raw_reply,
            reflections_dir=os.path.join(self.tmp.name, "no_refl"),
        )
        self.assertTrue(preview["dry_run"])
        self.assertEqual(preview["plan"]["counts"]["llm_added"], 1)
        self.assertEqual(len(store.list_memories(self.conn)), 2)

        # 2) real run applies add (rejects secret), reversible merge, and proposal-only card update
        res = dream.run_sleep_with_dream(
            self.conn,
            self.root,
            trigger="scheduled",
            dream=True,
            llm_fn=lambda _p: raw_reply,
            reflections_dir=os.path.join(self.tmp.name, "no_refl"),
        )
        self.assertEqual(res["status"], "done")
        self.assertEqual(res["llm_added"], 1)
        self.assertEqual(res["llm_merged"], 2)  # both old m1 and m2 archived with merged_into survivor
        self.assertEqual(res["llm_proposals"], 1)

        active_texts = [m["content"] for m in store.list_memories(self.conn)]
        self.assertIn("改 UI 必须截图实测", active_texts)
        self.assertIn("改完代码必须运行单测验证", active_texts)
        self.assertNotIn("password=supersecret123", active_texts)

        # Reversible archive check
        arch = store.list_archive(self.conn)
        self.assertEqual(len(arch), 2)
        self.assertTrue(all(a["reason"] == "llm_merge" and a["merged_into"] for a in arch))
        self.assertIsNotNone(store.restore_memory(self.conn, m2["id"]))

        # Proposal-only check (confirmed focus remains unchanged)
        card = store.card_get(self.conn, proj)
        assert card is not None
        self.assertEqual(card["focus"], "旧主线")
        self.assertEqual(card["proposal"]["focus"], "夜间整理上线")

        # 3) LLM failure fallback keeps deterministic sleep status='done' and records llm_error
        def _boom(_p: str) -> str:
            raise RuntimeError("cli timeout")

        fb = dream.run_sleep_with_dream(
            self.conn,
            self.root,
            trigger="manual",
            dream=True,
            llm_fn=_boom,
            reflections_dir=os.path.join(self.tmp.name, "no_refl"),
        )
        self.assertEqual(fb["status"], "done")
        self.assertIn("cli timeout", fb["llm_error"])
        stats = store.memory_stats(self.conn, self.root)
        self.assertEqual(stats["lastSleep"]["id"], fb["id"])
        self.assertIn("cli timeout", stats["lastSleep"]["error"])


if __name__ == "__main__":
    unittest.main()
