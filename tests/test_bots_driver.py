from __future__ import annotations

import json
import os
import sqlite3
import subprocess
import sys
import tempfile
import unittest

from bots import remote_driver


CLI_PATH = os.path.join(
    os.path.dirname(os.path.dirname(os.path.abspath(__file__))),
    "bots",
    "bot",
)
DRIVER_PATH = os.path.join(
    os.path.dirname(os.path.dirname(os.path.abspath(__file__))),
    "bots",
    "remote_driver.py",
)


class BotsDriverTests(unittest.TestCase):
    def setUp(self):
        self.tmpdir = tempfile.TemporaryDirectory()
        self.home = self.tmpdir.name
        self.bot_home = os.path.join(self.home, ".config", "herdr-app", "bots", "chief")
        os.makedirs(self.bot_home, exist_ok=True)

    def tearDown(self):
        self.tmpdir.cleanup()

    def test_unwrap_hc_and_pasted_content_tags(self):
        wrapped = '<hc from="t3t"><pasted_content id="p1">\n帮我检查一下登录逻辑\n第二行\n</pasted_content></hc>'
        text, was_hc = remote_driver.unwrap_hc_text(wrapped)
        self.assertTrue(was_hc)
        self.assertEqual(text, "帮我检查一下登录逻辑\n第二行")

    def test_unwrap_hc_strips_full_persona_update_block_including_fenced_code(self):
        env = os.environ.copy()
        env["HERDR_APP_HOME"] = self.home
        c1 = subprocess.run(
            [sys.executable, CLI_PATH, "create", "--name", "幕僚长", "--template", "chief", "--agent", "opencode", "--json"],
            text=True,
            capture_output=True,
            env=env,
            timeout=10,
        )
        bot = json.loads(c1.stdout)
        soul_with_fence = "# 幕僚长\n\n示例命令：\n```bash\nnpm test\n```\n"
        subprocess.run(
            [sys.executable, CLI_PATH, "persona-set", bot["id"], "--soul", soul_with_fence, "--json"],
            text=True,
            capture_output=True,
            env=env,
            timeout=10,
            check=True,
        )
        prep = subprocess.run(
            [sys.executable, CLI_PATH, "prepare-send", bot["id"], "--chat", bot["active_chat_id"], "--json"],
            input="帮我看看项目结构",
            text=True,
            capture_output=True,
            env=env,
            timeout=10,
            check=True,
        )
        payload = json.loads(prep.stdout)["payload"]
        clean, was_hc = remote_driver.unwrap_hc_text(f'<hc from="ui">{payload}</hc>')
        self.assertTrue(was_hc)
        self.assertEqual(clean, "帮我看看项目结构")

    def test_build_launch_argv_never_uses_fuzzy_continue(self):
        # Claude new chat with preassigned uuid -> --session-id
        c_new = remote_driver.build_launch_argv(
            agent="claude",
            session_id="11111111-2222-3333-4444-555555555555",
            is_new=True,
            model="opus",
            effort="medium",
        )
        self.assertIn("--session-id", c_new)
        self.assertNotIn("--continue", c_new)

        # Claude existing chat -> --resume
        c_res = remote_driver.build_launch_argv(
            agent="claude",
            session_id="11111111-2222-3333-4444-555555555555",
            is_new=False,
            model="opus",
            effort=None,
        )
        self.assertIn("--resume", c_res)
        self.assertNotIn("--continue", c_res)

        # OpenCode existing chat -> --session
        oc_res = remote_driver.build_launch_argv(
            agent="opencode",
            session_id="ses_abc123",
            is_new=False,
            model="google/gemini-4",
            effort=None,
        )
        self.assertEqual(
            oc_res, ["opencode", "--model", "google/gemini-4", "--session", "ses_abc123"]
        )

        # Devin & OMP resume
        dv_res = remote_driver.build_launch_argv(
            agent="devin", session_id="clever-otter", is_new=False, model=None, effort=None
        )
        self.assertEqual(dv_res, ["devin", "--resume", "clever-otter"])

        omp_res = remote_driver.build_launch_argv(
            agent="omp", session_id="01a2abd0", is_new=False, model="opus", effort=None
        )
        self.assertEqual(omp_res, ["omp", "--model=opus", "--resume", "01a2abd0"])

    def test_opencode_v2_session_part_discovery_and_turn_folding(self):
        oc_dir = os.path.join(self.home, ".local", "share", "opencode")
        os.makedirs(oc_dir, exist_ok=True)
        db_file = os.path.join(oc_dir, "opencode.db")
        con = sqlite3.connect(db_file)
        with con:
            con.execute(
                "CREATE TABLE session_v2 (id TEXT PRIMARY KEY, parent_id TEXT, directory TEXT, title TEXT, time_created INTEGER, time_updated INTEGER)"
            )
            con.execute(
                "CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT, type TEXT, seq INTEGER, time_created INTEGER, time_updated INTEGER, data TEXT)"
            )
            con.execute(
                "CREATE TABLE session_part (message_id TEXT, session_id TEXT, ordinal INTEGER, type TEXT, call_id TEXT, time_created INTEGER, time_updated INTEGER, data TEXT)"
            )
            con.execute(
                "INSERT INTO session_v2 VALUES (?, NULL, ?, ?, ?, ?)",
                ("ses_bot_01", self.bot_home, "排查构建", 1000, 3000),
            )
            con.execute(
                "INSERT INTO session_message VALUES (?, ?, 'user', 1, 1000, 1000, ?)",
                (
                    "msg_u1",
                    "ses_bot_01",
                    json.dumps({"text": '<hc from="ui">看一下构建为什么失败</hc>'}),
                ),
            )
            con.execute(
                "INSERT INTO session_message VALUES (?, ?, 'assistant', 2, 1100, 2900, ?)",
                ("msg_a1", "ses_bot_01", json.dumps({"content": []})),
            )
            con.executemany(
                "INSERT INTO session_part VALUES (?, 'ses_bot_01', ?, ?, NULL, ?, ?, ?)",
                [
                    (
                        "msg_a1",
                        0,
                        "reasoning",
                        1200,
                        1200,
                        json.dumps({"type": "reasoning", "text": "internal thought"}),
                    ),
                    (
                        "msg_a1",
                        1,
                        "text",
                        1300,
                        1300,
                        json.dumps({"type": "text", "text": "我先读一下日志。"}),
                    ),
                    (
                        "msg_a1",
                        2,
                        "tool",
                        1500,
                        1600,
                        json.dumps(
                            {
                                "type": "tool",
                                "name": "read",
                                "state": {"input": {"path": "build.log"}},
                            }
                        ),
                    ),
                    (
                        "msg_a1",
                        3,
                        "text",
                        2000,
                        2800,
                        json.dumps(
                            {"type": "text", "text": "根因是缺少 `NODE_ENV` 环境变量（**必改**）。"}
                        ),
                    ),
                ],
            )
        con.close()

        # Pass session_id=None to verify first-turn auto-discovery in bot_home!
        res = remote_driver.read_chat_transcript(
            agent="opencode",
            bot_home=self.bot_home,
            session_id=None,
            transcript_ref=None,
            user_home=self.home,
        )
        self.assertEqual(res["session_id"], "ses_bot_01")
        self.assertEqual(res["transcript_ref"], f"opencode:{db_file}:ses_bot_01")
        self.assertEqual(len(res["messages"]), 2)
        self.assertEqual(res["messages"][0]["role"], "user")
        self.assertEqual(res["messages"][0]["text"], "看一下构建为什么失败")
        self.assertEqual(res["messages"][1]["role"], "assistant")
        self.assertEqual(len(res["messages"][1]["tools"]), 1)
        self.assertEqual(res["messages"][1]["tools"][0]["name"], "read")
        self.assertNotIn("internal thought", res["messages"][1]["text"])
        # last_preview prefers clean conclusion after last tool call, with Markdown stripped for plain-text shelf
        self.assertEqual(res["last_preview"], "根因是缺少 NODE_ENV 环境变量（必改）。")

    def test_claude_and_devin_transcript_parsing(self):
        # Claude transcript
        sid = "aaaa1111-2222-3333-4444-555555555555"
        slug = "".join(c if c.isalnum() else "-" for c in self.bot_home)
        cdir = os.path.join(self.home, ".claude", "projects", slug)
        os.makedirs(cdir, exist_ok=True)
        cfile = os.path.join(cdir, f"{sid}.jsonl")
        with open(cfile, "w", encoding="utf-8") as f:
            f.write(
                json.dumps(
                    {
                        "type": "user",
                        "timestamp": "2026-12-25T12:00:00Z",
                        "message": {"content": '<hc from="ui">你好幕僚长</hc>'},
                    }
                )
                + "\n"
            )
            f.write(
                json.dumps(
                    {
                        "type": "assistant",
                        "timestamp": "2026-12-25T12:00:02Z",
                        "message": {
                            "content": [
                                {"type": "tool_use", "name": "Bash", "input": {"command": "git status"}},
                                {"type": "text", "text": "工作区目前是干净的。"},
                            ]
                        },
                    }
                )
                + "\n"
            )

        cres = remote_driver.read_chat_transcript(
            agent="claude",
            bot_home=self.bot_home,
            session_id=sid,
            transcript_ref=None,
            user_home=self.home,
        )
        self.assertEqual(len(cres["messages"]), 2)
        self.assertEqual(cres["messages"][0]["text"], "你好幕僚长")
        self.assertEqual(cres["messages"][1]["tools"][0]["name"], "Bash")
        self.assertEqual(cres["last_preview"], "工作区目前是干净的。")

        # Devin transcript discovery by bot_home cwd
        ddir = os.path.join(self.home, ".local", "share", "devin", "cli", "transcripts")
        os.makedirs(ddir, exist_ok=True)
        dfile = os.path.join(ddir, "swift-falcon.json")
        with open(dfile, "w", encoding="utf-8") as f:
            json.dump(
                {
                    "session_id": "swift-falcon",
                    "steps": [
                        {
                            "source": "system",
                            "timestamp": "2026-12-25T12:01:00Z",
                            "message": f"Current workspace directories:\n  {self.bot_home} (cwd)\n",
                        },
                        {
                            "source": "user",
                            "timestamp": "2026-12-25T12:01:05Z",
                            "message": "巡检一下日志",
                        },
                        {
                            "source": "agent",
                            "timestamp": "2026-12-25T12:01:10Z",
                            "message": "未发现异常错误。",
                        },
                    ],
                },
                f,
            )

        dres = remote_driver.read_chat_transcript(
            agent="devin",
            bot_home=self.bot_home,
            session_id=None,
            transcript_ref=None,
            user_home=self.home,
        )
        self.assertEqual(dres["session_id"], "swift-falcon")
        self.assertEqual(len(dres["messages"]), 2)
        self.assertEqual(dres["last_preview"], "未发现异常错误。")

    def test_inspect_blocked_prompt_parses_yes_no_box(self):
        screen = (
            "────────────────────────────────────────\n"
            " Bash command\n"
            "   rm -rf ./dist\n"
            " Do you want to proceed?\n"
            " ❯ 1. Yes\n"
            "   2. Yes, and don't ask again\n"
            "   3. No, and tell Claude what to do differently\n"
            " Esc to cancel\n"
        )
        ask = remote_driver.inspect_blocked_prompt(screen)
        self.assertIsNotNone(ask)
        self.assertEqual(ask["cursor"], 0)
        self.assertEqual(ask["approve_idx"], 0)
        self.assertEqual(ask["deny_idx"], 2)
        self.assertTrue(bool(ask["id"]))

    def test_cli_end_to_end_and_system_python39_compat(self):
        env = os.environ.copy()
        env["HERDR_APP_HOME"] = self.home

        c1 = subprocess.run(
            [sys.executable, CLI_PATH, "create", "--name", "幕僚长", "--template", "chief", "--agent", "opencode", "--json"],
            text=True,
            capture_output=True,
            env=env,
            timeout=10,
        )
        self.assertEqual(c1.returncode, 0, c1.stderr)
        bot = json.loads(c1.stdout)
        self.assertEqual(bot["name"], "幕僚长")

        # Edit persona and verify prepare-send injects the diff once
        p_set = subprocess.run(
            [sys.executable, CLI_PATH, "persona-set", bot["id"], "--memory", "# MEMORY\n- 2026-12-25 Prefers: 精简输出\n", "--json"],
            text=True,
            capture_output=True,
            env=env,
            timeout=10,
        )
        self.assertEqual(p_set.returncode, 0, p_set.stderr)

        prep = subprocess.run(
            [sys.executable, CLI_PATH, "prepare-send", bot["id"], "--chat", bot["active_chat_id"], "--json"],
            input="帮我看看项目结构",
            text=True,
            capture_output=True,
            env=env,
            timeout=10,
        )
        self.assertEqual(prep.returncode, 0, prep.stderr)
        prep_data = json.loads(prep.stdout)
        self.assertIn("精简输出", prep_data["payload"])
        self.assertIn("帮我看看项目结构", prep_data["payload"])

        if os.path.exists("/usr/bin/python3"):
            py39 = subprocess.run(
                ["/usr/bin/python3", DRIVER_PATH, "ping"],
                text=True,
                capture_output=True,
                timeout=10,
            )
            self.assertEqual(py39.returncode, 0, py39.stderr)

    def test_cli_orca_import_connectors_tidy_and_prefs(self):
        env = os.environ.copy()
        env["HERDR_APP_HOME"] = self.home
        env["HERDR_ORCA_BOTS_ROOT"] = os.path.join(self.home, ".orca", "bots")
        orca_src = os.path.join(self.home, ".orca", "bots", "codebridge")
        os.makedirs(os.path.join(orca_src, "skills", "research"), exist_ok=True)
        os.makedirs(os.path.join(orca_src, "memory"), exist_ok=True)
        with open(os.path.join(orca_src, "bot.json"), "w", encoding="utf-8") as f:
            json.dump({"id": "u1", "name": "天问", "agent": "claude", "avatar": "mascot:N1"}, f, ensure_ascii=False)
        with open(os.path.join(orca_src, "SOUL.md"), "w", encoding="utf-8") as f:
            f.write("# 天问\n\n你好\n")
        with open(os.path.join(orca_src, "MEMORY.md"), "w", encoding="utf-8") as f:
            f.write("# MEMORY\n- 事实一\n- 事实一\n")
        with open(os.path.join(orca_src, "skills", "research", "SKILL.md"), "w", encoding="utf-8") as f:
            f.write("---\nname: research\ndescription: 深度研究\n---\n")

        def run_cli(*args, stdin=None):
            return subprocess.run(
                [sys.executable, CLI_PATH, *args],
                input=stdin,
                text=True,
                capture_output=True,
                env=env,
                timeout=15,
            )

        lst = run_cli("orca-list", "--json")
        self.assertEqual(lst.returncode, 0, lst.stderr)
        items = json.loads(lst.stdout)
        self.assertEqual(items[0]["id"], "codebridge")

        imp = run_cli("import-orca", "codebridge", "--json")
        self.assertEqual(imp.returncode, 0, imp.stderr)
        self.assertEqual(json.loads(imp.stdout)["bot"]["name"], "天问")

        shown = run_cli("show", "codebridge", "--json")
        self.assertEqual(shown.returncode, 0, shown.stderr)
        detail = json.loads(shown.stdout)
        self.assertEqual(detail["skills"][0]["name"], "research")
        self.assertEqual(detail["connectors"], [])

        added = run_cli(
            "connector-add", "codebridge", "--kind", "webhook", "--name", "告警 Webhook",
            "--status", "connected", "--detail", "接收夜鹰告警", "--json",
        )
        self.assertEqual(added.returncode, 0, added.stderr)
        conn = json.loads(added.stdout)
        upd = run_cli("connector-update", conn["id"], "--status", "disabled", "--json")
        self.assertEqual(upd.returncode, 0, upd.stderr)
        self.assertEqual(json.loads(upd.stdout)["status"], "disabled")
        rm = run_cli("connector-remove", conn["id"], "--json")
        self.assertEqual(rm.returncode, 0, rm.stderr)

        tidied = run_cli("tidy-memory", "codebridge", "--json")
        self.assertEqual(tidied.returncode, 0, tidied.stderr)
        self.assertEqual(json.loads(tidied.stdout)["removed"], 1)

        pref = run_cli("update", "codebridge", "--look-around", "off", "--tidy-memory", "off", "--json")
        self.assertEqual(pref.returncode, 0, pref.stderr)
        pb = json.loads(pref.stdout)
        self.assertFalse(pb["look_around_on"])
        self.assertFalse(pb["tidy_memory_on"])

        # show --chat returns per-chat cached transcript
        bot = json.loads(run_cli("show", "codebridge", "--json").stdout)["bot"]
        chat_id = bot["active_chat_id"]
        cached = run_cli("show", "codebridge", "--chat", chat_id, "--json")
        self.assertEqual(cached.returncode, 0, cached.stderr)
        self.assertIn("cached", json.loads(cached.stdout))


if __name__ == "__main__":
    unittest.main()
