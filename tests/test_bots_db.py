from __future__ import annotations

import json
import os
import sys
import tempfile
import unittest

from bots import db, templates


class BotsDbTests(unittest.TestCase):
    def setUp(self):
        self.tmpdir = tempfile.TemporaryDirectory()
        self.app_home = self.tmpdir.name
        self.db_path = os.path.join(self.app_home, "data", "bots.db")
        self.bots_root = os.path.join(self.app_home, "bots")
        self.conn = db.open_db(self.db_path)

    def tearDown(self):
        self.conn.close()
        self.tmpdir.cleanup()

    def test_templates_catalog_uses_svg_keys_not_emoji(self):
        items = templates.list_templates()
        self.assertGreaterEqual(len(items), 4)
        ids = {t["id"] for t in items}
        self.assertTrue({"chief", "engineer", "inspector", "custom"}.issubset(ids))
        for t in items:
            self.assertRegex(t["avatar"], r"^[a-z][a-z0-9-]*$")
            self.assertIn("## Never", t["soul"])
            self.assertGreaterEqual(len(t["starters"]), 2)

    def test_create_local_and_remote_bot_and_preserve_user_soul_memory(self):
        bot = db.create_bot(
            self.conn,
            bots_root=self.bots_root,
            bot_id="chief",
            name="幕僚长",
            template_id="chief",
            agent="opencode",
            machine=None,
            model="google-ai-plan/gemini-4-carbon",
        )
        self.assertEqual(bot["id"], "chief")
        self.assertEqual(bot["name"], "幕僚长")
        self.assertIsNone(bot["machine"])
        self.assertEqual(bot["active_chat_id"], "home-chief")

        bdir = os.path.join(self.bots_root, "chief")
        for fname in ("SOUL.md", "MEMORY.md", "AGENTS.md", "CLAUDE.md", "bot.json"):
            self.assertTrue(os.path.isfile(os.path.join(bdir, fname)), fname)

        # User customizes SOUL.md & MEMORY.md -> regenerating managed files MUST NOT overwrite them
        db.write_persona(
            self.conn,
            bots_root=self.bots_root,
            bot_id="chief",
            soul="# 幕僚长\n自定义灵魂内容\n\n## Never\n- 严禁乱推代码\n",
            memory="# MEMORY\n- 2026-12-25 Prefers: 回答先给结论\n",
        )
        db.update_bot(
            self.conn,
            bots_root=self.bots_root,
            bot_id="chief",
            agent="claude",
            model="opus",
        )
        persona = db.read_persona(bots_root=self.bots_root, bot_id="chief")
        self.assertIn("自定义灵魂内容", persona["soul"])
        self.assertIn("回答先给结论", persona["memory"])

        # Remote machine bot
        remote_bot = db.create_bot(
            self.conn,
            bots_root=self.bots_root,
            bot_id="mini-eng",
            name="远端研发",
            template_id="engineer",
            agent="omp",
            machine="mac-mini",
        )
        self.assertEqual(remote_bot["machine"], "mac-mini")
        self.assertEqual(len(db.list_bots(self.conn)), 2)

    def test_topic_chats_and_session_binding_prevent_cross_talk(self):
        bot = db.create_bot(
            self.conn,
            bots_root=self.bots_root,
            bot_id="eng",
            name="研发助手",
            template_id="engineer",
            agent="claude",
        )
        home_chat_id = bot["active_chat_id"]
        topic = db.create_topic_chat(
            self.conn,
            bots_root=self.bots_root,
            bot_id="eng",
            title="登录重构专项",
        )
        self.assertNotEqual(topic["id"], home_chat_id)
        self.assertNotEqual(topic["terminal_name"], f"bot-eng-home")
        # Claude chats get distinct pre-assigned UUIDs so they never collide in the same bot folder
        chats = db.list_chats(self.conn, "eng")
        self.assertEqual(len(chats), 2)
        self.assertNotEqual(chats[0]["session_id"], chats[1]["session_id"])

        db.bind_chat_session(
            self.conn,
            topic["id"],
            session_id="ses_locked_topic_1",
            transcript_ref="/tmp/tx.jsonl",
            last_preview="已完成接口设计",
        )
        updated_chats = db.list_chats(self.conn, "eng")
        t_row = next(c for c in updated_chats if c["id"] == topic["id"])
        self.assertEqual(t_row["session_id"], "ses_locked_topic_1")
        self.assertEqual(t_row["last_preview"], "已完成接口设计")

    def test_consume_persona_diff_emits_once_after_edit(self):
        bot = db.create_bot(
            self.conn,
            bots_root=self.bots_root,
            bot_id="insp",
            name="巡检员",
            template_id="inspector",
            agent="opencode",
        )
        chat_id = bot["active_chat_id"]
        # Unchanged right after creation -> no diff note needed
        self.assertIsNone(
            db.consume_persona_diff(self.conn, bots_root=self.bots_root, chat_id=chat_id)
        )

        # User edits MEMORY.md in the floating window
        db.write_persona(
            self.conn,
            bots_root=self.bots_root,
            bot_id="insp",
            memory="# MEMORY\n- 2026-12-25 Rule: 所有汇报使用中文表格\n",
        )
        note = db.consume_persona_diff(
            self.conn, bots_root=self.bots_root, chat_id=chat_id
        )
        self.assertIsNotNone(note)
        self.assertIn("所有汇报使用中文表格", note)

        # Subsequent turn with no further edits returns None
        self.assertIsNone(
            db.consume_persona_diff(self.conn, bots_root=self.bots_root, chat_id=chat_id)
        )

    def test_peek_persona_diff_preserves_update_until_explicit_commit(self):
        bot = db.create_bot(
            self.conn, bots_root=self.bots_root, name="幕僚长", template_id="chief"
        )
        cid = bot["active_chat_id"]
        db.write_persona(
            self.conn,
            bots_root=self.bots_root,
            bot_id=bot["id"],
            memory="# MEMORY\n- 记住：测试失败不提交\n",
        )
        peek1 = db.peek_persona_diff(self.conn, chat_id=cid, bots_root=self.bots_root)
        self.assertIsNotNone(peek1)
        peek2 = db.peek_persona_diff(self.conn, chat_id=cid, bots_root=self.bots_root)
        self.assertIsNotNone(peek2)
        db.commit_persona_diff(
            self.conn,
            chat_id=cid,
            soul_sha=peek2["soul_sha"],
            memory_sha=peek2["memory_sha"],
        )
        self.assertIsNone(
            db.peek_persona_diff(self.conn, chat_id=cid, bots_root=self.bots_root)
        )

    def test_bot_prefs_persist_and_connectors_crud(self):
        bot = db.create_bot(
            self.conn,
            bots_root=self.bots_root,
            bot_id="ops",
            name="运维助手",
            template_id="inspector",
            agent="devin",
        )
        self.assertIs(bot["look_around_on"], True)
        self.assertIs(bot["tidy_memory_on"], True)

        disabled = db.update_bot(
            self.conn,
            bots_root=self.bots_root,
            bot_id="ops",
            look_around_on=False,
            tidy_memory_on=False,
        )
        self.assertIs(disabled["look_around_on"], False)
        self.assertIs(disabled["tidy_memory_on"], False)
        # Unrelated update must preserve persisted preference flags
        renamed = db.update_bot(
            self.conn, bots_root=self.bots_root, bot_id="ops", name="值班运维"
        )
        self.assertIs(renamed["look_around_on"], False)
        self.assertIs(renamed["tidy_memory_on"], False)

        conn1 = db.add_connector(
            self.conn,
            bot_id="ops",
            kind="feishu",
            name="飞书 / Lark",
            status="connected",
            detail="值班群 @提及",
            how="@值班运维",
        )
        self.assertTrue(conn1["id"].startswith("cx-"))
        self.assertEqual(conn1["status"], "connected")
        listed = db.list_connectors(self.conn, "ops")
        self.assertEqual([c["kind"] for c in listed], ["feishu"])
        upd = db.update_connector(self.conn, conn1["id"], status="disabled", detail="已停用")
        self.assertEqual(upd["status"], "disabled")
        self.assertEqual(upd["detail"], "已停用")
        db.remove_connector(self.conn, conn1["id"])
        self.assertEqual(db.list_connectors(self.conn, "ops"), [])

    def test_tidy_memory_dedupes_and_archives_duplicates(self):
        bot = db.create_bot(
            self.conn,
            bots_root=self.bots_root,
            bot_id="tidy-bot",
            name="整理助手",
            template_id="custom",
            agent="opencode",
        )
        db.write_persona(
            self.conn,
            bots_root=self.bots_root,
            bot_id="tidy-bot",
            memory="# MEMORY\n\n- 事实 A\n- 事实 B\n- 事实 A\n- 事实 B\n",
        )
        res = db.tidy_memory(self.conn, "tidy-bot", bots_root=self.bots_root)
        self.assertEqual(res["removed"], 2)
        self.assertEqual(res["kept"], 2)
        persona = db.read_persona(bots_root=self.bots_root, bot_id="tidy-bot")
        facts = [ln for ln in persona["memory"].splitlines() if ln.strip().startswith("- ")]
        self.assertEqual(facts, ["- 事实 A", "- 事实 B"])
        archive = os.path.join(self.bots_root, "tidy-bot", "memory", "archive.md")
        self.assertTrue(os.path.isfile(archive))
        with open(archive, "r", encoding="utf-8") as f:
            self.assertIn("事实 A", f.read())

    def test_orca_list_import_force_sync_and_detail_fields(self):
        orca_root = os.path.join(self.app_home, ".orca", "bots")
        src = os.path.join(orca_root, "codebridge")
        os.makedirs(os.path.join(src, "skills", "multi-source-research"))
        os.makedirs(os.path.join(src, "memory"))
        with open(os.path.join(src, "bot.json"), "w", encoding="utf-8") as f:
            json.dump(
                {
                    "id": "orca-uuid-1",
                    "name": "天问",
                    "agent": "claude",
                    "avatar": "mascot:N1",
                },
                f,
                ensure_ascii=False,
            )
        with open(os.path.join(src, "SOUL.md"), "w", encoding="utf-8") as f:
            f.write("# 天问\n\n负责跨仓架构与线上诊断。\n")
        with open(os.path.join(src, "MEMORY.md"), "w", encoding="utf-8") as f:
            f.write("# MEMORY\n- 已导入事实\n")
        with open(
            os.path.join(src, "skills", "multi-source-research", "SKILL.md"),
            "w",
            encoding="utf-8",
        ) as f:
            f.write("---\nname: multi-source-research\ndescription: 多源调研方法\n---\n# 多源调研\n")
        with open(os.path.join(src, "memory", "sso.md"), "w", encoding="utf-8") as f:
            f.write("# SSO 笔记\n")

        items = db.list_orca_bots(self.conn, orca_root=orca_root)
        self.assertEqual(len(items), 1)
        self.assertEqual(items[0]["id"], "codebridge")
        self.assertEqual(items[0]["name"], "天问")
        self.assertEqual(items[0]["avatar"], "mascot:N1")
        self.assertIn("multi-source-research", items[0]["skills"])
        self.assertIn("memory/sso.md", items[0]["memoryFiles"])
        self.assertIsNone(items[0]["imported_bot_id"])

        res = db.import_orca_bot(
            self.conn, "codebridge", orca_root=orca_root, bots_root=self.bots_root
        )
        self.assertTrue(res["imported"])
        bot = res["bot"]
        self.assertEqual(bot["id"], "codebridge")
        self.assertEqual(bot["name"], "天问")
        self.assertEqual(bot["agent"], "claude")
        self.assertEqual(bot["avatar"], "mascot:N1")
        self.assertEqual(bot["source"], "orca:codebridge")
        bdir = os.path.join(self.bots_root, "codebridge")
        for rel in ("SOUL.md", "MEMORY.md", "AGENTS.md", "CLAUDE.md", "bot.json",
                    "skills/multi-source-research/SKILL.md", "memory/sso.md"):
            self.assertTrue(os.path.isfile(os.path.join(bdir, rel)), rel)

        items2 = db.list_orca_bots(
            self.conn, orca_root=orca_root, bots_root=self.bots_root
        )
        self.assertEqual(items2[0]["imported_bot_id"], "codebridge")

        # Re-import without force must not create duplicates
        again = db.import_orca_bot(
            self.conn, "codebridge", orca_root=orca_root, bots_root=self.bots_root
        )
        self.assertFalse(again["imported"])
        self.assertEqual(len(db.list_bots(self.conn)), 1)

        # Force re-sync refreshes SOUL.md / MEMORY.md from Orca
        with open(os.path.join(src, "SOUL.md"), "w", encoding="utf-8") as f:
            f.write("# 天问\n\n第二版灵魂。\n")
        synced = db.import_orca_bot(
            self.conn,
            "codebridge",
            orca_root=orca_root,
            bots_root=self.bots_root,
            force=True,
        )
        self.assertTrue(synced["imported"])
        self.assertIn("第二版灵魂", db.read_persona(bots_root=self.bots_root, bot_id="codebridge")["soul"])

        detail = db.get_bot_detail(self.conn, "codebridge", bots_root=self.bots_root)
        self.assertEqual(detail["bot"]["id"], "codebridge")
        self.assertIn("天问", detail["persona"]["soul"])
        self.assertEqual(detail["skills"][0]["name"], "multi-source-research")
        self.assertIn("多源调研", detail["skills"][0]["description"])
        self.assertTrue(any(f["path"] == "memory/sso.md" for f in detail["files"]))
        self.assertEqual(detail["connectors"], [])

    def test_transcript_cache_roundtrip_and_soft_trash_delete(self):
        bot = db.create_bot(
            self.conn,
            bots_root=self.bots_root,
            bot_id="tempbot",
            name="临时助手",
            template_id="custom",
            agent="devin",
            machine="mac-mini",
        )
        cid = bot["active_chat_id"]
        sample_msgs = [
            {"id": "m1", "role": "user", "text": "检查服务状态", "tools": [], "time": 1000},
            {"id": "m2", "role": "assistant", "text": "一切正常", "tools": [{"name": "Bash", "detail": "uptime"}], "time": 2000},
        ]
        db.save_transcript_cache(self.conn, cid, sample_msgs)
        cached = db.get_transcript_cache(self.conn, cid)
        self.assertEqual(len(cached["messages"]), 2)
        self.assertEqual(cached["messages"][1]["text"], "一切正常")

        # Deleting a bot moves its folder to .trash rather than permanently destroying user SOUL/MEMORY
        trash_path = db.delete_bot(
            self.conn, bots_root=self.bots_root, bot_id="tempbot"
        )
        self.assertIsNone(db.get_bot(self.conn, "tempbot"))
        self.assertTrue(os.path.isdir(trash_path))
        self.assertTrue(os.path.isfile(os.path.join(trash_path, "SOUL.md")))

    def _make_bot(self, bot_id="chief", agent="opencode"):
        return db.create_bot(
            self.conn,
            bots_root=self.bots_root,
            bot_id=bot_id,
            name="幕僚长",
            template_id="chief",
            agent=agent,
            machine=None,
        )

    def test_bind_chat_terminal_records_space_tab_and_address(self):
        self._make_bot()
        db.bind_chat_terminal(
            self.conn,
            "home-chief",
            space_id="sp123",
            tab_id="tb456",
            terminal_addr="t7",
        )
        chat = db.get_chat(self.conn, "home-chief")
        self.assertEqual(chat["space_id"], "sp123")
        self.assertEqual(chat["tab_id"], "tb456")
        self.assertEqual(chat["terminal_addr"], "t7")

        # A second bind overwrites the previous binding (terminal was recreated)
        db.bind_chat_terminal(
            self.conn,
            "home-chief",
            space_id="sp999",
            tab_id="tb888",
            terminal_addr="t9",
        )
        chat = db.get_chat(self.conn, "home-chief")
        self.assertEqual(chat["space_id"], "sp999")
        self.assertEqual(chat["terminal_addr"], "t9")

    def test_launch_plan_preassigns_session_for_claude_only(self):
        # opencode session ids are server-issued (ses_xxx); they cannot be preassigned.
        self._make_bot(agent="opencode")
        plan = db.launch_plan(
            self.conn, "chief", bots_root=self.bots_root
        )
        self.assertEqual(plan["agent"], "opencode")
        self.assertTrue(plan["home"].endswith(os.path.join("bots", "chief")))
        self.assertTrue(os.path.isdir(plan["home"]))
        self.assertIsNone(plan["session_id"])
        self.assertEqual(plan["argv"], ["opencode"])

        # claude accepts an arbitrary preassigned session id
        db.update_bot(self.conn, bot_id="chief", agent="claude")
        claude_plan = db.launch_plan(
            self.conn, "chief", bots_root=self.bots_root
        )
        self.assertEqual(claude_plan["argv"][0], "claude")
        self.assertIn("--session-id", claude_plan["argv"])
        self.assertIn(claude_plan["session_id"], claude_plan["argv"])
        # the preassigned id is persisted so a later relaunch can resume it
        self.assertEqual(
            db.get_chat(self.conn, "home-chief")["session_id"],
            claude_plan["session_id"],
        )

    def test_launch_plan_resumes_existing_session(self):
        self._make_bot(agent="claude")
        db.bind_chat_session(self.conn, "home-chief", session_id="sess-42")
        db.bind_chat_terminal(self.conn, "home-chief", terminal_addr="t7")
        plan = db.launch_plan(self.conn, "chief", bots_root=self.bots_root)
        self.assertEqual(plan["session_id"], "sess-42")
        self.assertIn("--resume", plan["argv"])
        self.assertIn("sess-42", plan["argv"])

        db.update_bot(self.conn, bot_id="chief", agent="opencode")
        db.bind_chat_session(self.conn, "home-chief", session_id="ses_abc")
        db.bind_chat_terminal(self.conn, "home-chief", terminal_addr="t8")
        oc_plan = db.launch_plan(self.conn, "chief", bots_root=self.bots_root)
        self.assertEqual(oc_plan["argv"], ["opencode", "--session", "ses_abc"])

    def test_launch_plan_targets_topic_chat_agent_and_model(self):
        self._make_bot(agent="opencode")
        topic = db.create_topic_chat(
            self.conn, bot_id="chief", title="专项", bots_root=self.bots_root
        )
        plan = db.launch_plan(
            self.conn, "chief", topic["id"], bots_root=self.bots_root
        )
        self.assertEqual(plan["chat_id"], topic["id"])
        self.assertEqual(plan["agent"], "opencode")
        self.assertTrue(plan["home"].endswith(os.path.join("bots", "chief")))

    def test_launch_plan_falls_back_to_home_chat_when_chat_missing(self):
        self._make_bot(agent="opencode")
        plan = db.launch_plan(
            self.conn, "chief", "no-such-chat", bots_root=self.bots_root
        )
        self.assertEqual(plan["chat_id"], "home-chief")

    def test_cli_launch_and_bind_roundtrip(self):
        import subprocess

        self._make_bot(agent="opencode")
        env = dict(os.environ)
        env["HERDR_APP_HOME"] = self.app_home
        env["HERDR_BOTS_ROOT"] = self.bots_root
        env["HERDR_BOTS_DB"] = self.db_path
        cli = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "bots", "bot")

        out = subprocess.run(
            [sys.executable, cli, "launch", "chief", "--json"],
            capture_output=True,
            text=True,
            env=env,
            timeout=30,
        )
        self.assertEqual(out.returncode, 0, out.stderr)
        plan = json.loads(out.stdout)
        self.assertEqual(plan["bot_id"], "chief")
        self.assertEqual(plan["chat_id"], "home-chief")
        self.assertIsInstance(plan["argv"], list)
        self.assertEqual(plan["argv"][0], "opencode")
        self.assertTrue(os.path.isabs(plan["home"]))

        out = subprocess.run(
            [
                sys.executable,
                cli,
                "bind",
                "chief",
                "--chat",
                "home-chief",
                "--space",
                "sp123",
                "--tab",
                "tb456",
                "--terminal",
                "t7",
                "--json",
            ],
            capture_output=True,
            text=True,
            env=env,
            timeout=30,
        )
        self.assertEqual(out.returncode, 0, out.stderr)
        bound = json.loads(out.stdout)
        self.assertEqual(bound["space_id"], "sp123")
        self.assertEqual(bound["tab_id"], "tb456")
        self.assertEqual(bound["terminal_addr"], "t7")
        self.assertEqual(bound["chat_id"], "home-chief")


if __name__ == "__main__":
    unittest.main()
