from __future__ import annotations

import os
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


if __name__ == "__main__":
    unittest.main()
