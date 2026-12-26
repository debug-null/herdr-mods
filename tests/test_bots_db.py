from __future__ import annotations

import json
import os
import subprocess
import sys
import tempfile
import unittest

from bots import db, extras, templates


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

    def test_bot_prefs_persist(self):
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

    def test_soft_trash_delete_preserves_persona_files(self):
        bot = db.create_bot(
            self.conn,
            bots_root=self.bots_root,
            bot_id="tempbot",
            name="临时助手",
            template_id="custom",
            agent="devin",
            machine="mac-mini",
        )
        self.assertEqual(bot["id"], "tempbot")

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

    def test_validate_agent_model_and_cascade_delete_bot_log(self):
        with self.assertRaisesRegex(ValueError, "不认识这个 Agent"):
            db.create_bot(self.conn, bots_root=self.bots_root, name="坏", agent="bogus")
        with self.assertRaisesRegex(ValueError, "空格"):
            db.create_bot(
                self.conn,
                bots_root=self.bots_root,
                name="坏模型",
                agent="claude",
                model="claude opus",
            )
        bot = self._make_bot("alpha")
        with self.assertRaisesRegex(ValueError, "不认识这个 Agent"):
            db.update_bot(self.conn, bot_id=bot["id"], agent="bogus")
        with self.assertRaisesRegex(ValueError, "空格"):
            db.update_bot(self.conn, bot_id=bot["id"], model="bad model")

        extras.log_add(self.conn, bot["id"], "task", "旧任务", state="blocked", terminal="t-1")
        self.assertEqual(len(extras.log_list(self.conn, bot["id"])), 1)
        db.delete_bot(self.conn, bots_root=self.bots_root, bot_id=bot["id"])
        self.assertEqual(extras.log_list(self.conn, bot["id"]), [])
        with self.assertRaisesRegex(ValueError, "没有这个 Bot"):
            db.delete_bot(self.conn, bots_root=self.bots_root, bot_id="missing")

    def test_log_recent_returns_events_across_bots_with_names(self):
        a = db.create_bot(self.conn, bots_root=self.bots_root, bot_id="alpha", name="甲管家", agent="opencode")
        b = db.create_bot(self.conn, bots_root=self.bots_root, bot_id="beta", name="乙管家", agent="claude")
        extras.log_add(self.conn, a["id"], "task", "任务甲", state="done", summary="完成甲")
        extras.log_add(self.conn, b["id"], "task", "任务乙", state="blocked", summary="卡住乙")
        rows = extras.log_recent(self.conn, limit=10)
        self.assertEqual(len(rows), 2)
        names = {r["bot_id"]: r["bot_name"] for r in rows}
        self.assertEqual(names["alpha"], "甲管家")
        self.assertEqual(names["beta"], "乙管家")

    def test_cli_validation_errors_avoid_tracebacks(self):
        bot_cli = os.path.join(os.path.dirname(os.path.dirname(__file__)), "bots", "bot")
        env = os.environ.copy()
        env["HERDR_APP_HOME"] = self.app_home
        env["HERDR_BOTS_DB"] = self.db_path
        env["HERDR_BOTS_ROOT"] = self.bots_root
        env["HERDR_APP_BIN"] = os.path.join(self.app_home, "no-such-herdr-app")
        for args in (
            ["create", "--name", "bad", "--agent", "bogus"],
            ["update", "missing", "--name", "x"],
            ["persona-get", "missing"],
            ["persona-set", "missing", "--soul", "hi"],
        ):
            r = subprocess.run(
                [sys.executable, bot_cli, *args],
                env=env,
                capture_output=True,
                text=True,
                timeout=10,
            )
            self.assertEqual(r.returncode, 1, args)
            self.assertIn("herdr-bot:", r.stderr, args)
            self.assertNotIn("Traceback", r.stderr, args)


if __name__ == "__main__":
    unittest.main()
