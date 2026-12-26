from __future__ import annotations

import json
import os
import tempfile
import unittest
from unittest import mock

from bots import collab, db, extras


class CollabTests(unittest.TestCase):
    def setUp(self):
        self.tmpdir = tempfile.TemporaryDirectory()
        self.env = mock.patch.dict(os.environ, {"HERDR_APP_HOME": self.tmpdir.name})
        self.env.start()
        self.addCleanup(self.env.stop)
        for key in (
            "HC_TERMINAL_ID",
            "HERDR_BOTS_DB",
            "HERDR_BOTS_ROOT",
            "HERDR_CORE_BIN",
            "HERDR_APP_BIN",
        ):
            os.environ.pop(key, None)
        self.bots_root = os.path.join(self.tmpdir.name, "bots")
        self.conn = db.open_db(os.path.join(self.tmpdir.name, "data", "bots.db"))
        self.addCleanup(self.conn.close)
        self.addCleanup(self.tmpdir.cleanup)

        self.ls_terminals = []   # rows returned by `hc ls --json`
        self.terminals = {}      # address -> full terminal dict for get_terminal
        self.app_spaces = []     # spaces returned by `herdr-app ls`
        self.hc_calls = []
        self.app_calls = []

        patchers = [
            mock.patch.object(collab, "hc", side_effect=self._hc),
            mock.patch.object(collab, "app_do", side_effect=self._app_do),
            mock.patch.object(collab, "_run", side_effect=self._raw_run),
            mock.patch.object(
                collab, "get_terminal", side_effect=lambda addr: self.terminals.get(addr)
            ),
            mock.patch("time.sleep"),
        ]
        for p in patchers:
            p.start()
            self.addCleanup(p.stop)

    # -- fake herdr-core / herdr-app surface -----------------------------

    def _hc(self, *args, timeout=90):
        self.hc_calls.append(tuple(args))
        if args[0] == "ls":
            return json.dumps({"terminals": self.ls_terminals})
        if args[0] == "run":
            return json.dumps({"address": "side-9"})
        if args[0] == "read":
            return "最后几行输出"
        return "{}"

    def _app_do(self, cmd, **kwargs):
        self.app_calls.append((cmd, kwargs))
        return {}

    def _raw_run(self, argv, timeout=60):
        return json.dumps({"spaces": self.app_spaces})

    # -- helpers ----------------------------------------------------------

    def _make_bot(self, bot_id="chief", name="幕僚长", agent="opencode", machine=None):
        return db.create_bot(
            self.conn,
            bot_id=bot_id,
            name=name,
            template_id="chief",
            agent=agent,
            machine=machine,
        )

    def _bot_home(self, bot_id):
        return os.path.join(self.bots_root, bot_id)

    def _live_home_terminal(self, bot_id, *, addr="t-home", extra_labels=None):
        labels = {
            "herdr.bot": bot_id,
            "herdr.bot_chat": f"home-{bot_id}",
            "herdr.space": "sp1",
            "herdr.tab": "tb1",
        }
        labels.update(extra_labels or {})
        term = {
            "address": addr,
            "state": "live",
            "cwd": self._bot_home(bot_id),
            "labels": labels,
            "foreground": {"argv": ["opencode"]},
        }
        self.ls_terminals.append(
            {"address": addr, "state": "live", "cwd": self._bot_home(bot_id)}
        )
        self.terminals[addr] = term
        return term

    def _project_dir(self):
        path = os.path.join(self.tmpdir.name, "proj")
        os.makedirs(path, exist_ok=True)
        return path

    # -- tests ------------------------------------------------------------

    def test_launch_argv_per_agent(self):
        self.assertEqual(collab.launch_argv("opencode"), ["opencode"])
        self.assertEqual(
            collab.launch_argv("opencode", session_id="s1", task="看看日志"),
            ["opencode", "--session", "s1", "--prompt", "看看日志"],
        )
        self.assertEqual(
            collab.launch_argv("devin", task="修个 bug"),
            ["devin", "--", "修个 bug"],
        )
        self.assertEqual(
            collab.launch_argv("claude", session_id="sid-1"),
            ["claude", "--resume", "sid-1"],
        )
        self.assertEqual(
            collab.launch_argv("codex", session_id="c9"),
            ["codex", "resume", "c9"],
        )
        self.assertEqual(
            collab.launch_argv("codex", model="gpt-5", session_id="c9"),
            ["codex", "resume", "-m", "gpt-5", "c9"],
        )
        # "default" is not a real model and is dropped
        self.assertEqual(collab.launch_argv("omp", model="default"), ["omp"])
        self.assertEqual(
            collab.launch_argv("claude", model="opus", task="x"),
            ["claude", "--model", "opus", "x"],
        )

    def test_label_target_expires(self):
        now = 1_798_205_000_000
        self.assertEqual(collab.label_target(f"chief@{now - 1000}", now), "chief")
        # at exactly the 30-minute TTL the label counts as unset
        self.assertIsNone(collab.label_target(f"chief@{now - collab.LABEL_TTL_MS}", now))
        self.assertIsNone(collab.label_target("chief", now))
        self.assertIsNone(collab.label_target("chief@not-a-number", now))
        self.assertIsNone(collab.label_target(None, now))

    def test_resolve_bot_by_name_id_fuzzy_and_missing(self):
        self._make_bot("chief", "幕僚长")
        self._make_bot("eng", "研发助手", agent="claude")
        self._make_bot("insp", "巡检助手", agent="devin")

        self.assertEqual(collab.resolve_bot(self.conn, "chief")["id"], "chief")
        self.assertEqual(collab.resolve_bot(self.conn, "研发助手")["id"], "eng")
        self.assertEqual(collab.resolve_bot(self.conn, "@eng")["id"], "eng")
        # a unique substring of the display name also resolves
        self.assertEqual(collab.resolve_bot(self.conn, "幕僚")["id"], "chief")
        with self.assertRaises(collab.CollabError):
            collab.resolve_bot(self.conn, "不存在")
        # "助手" is a substring of two names, so nothing is picked
        with self.assertRaises(collab.CollabError):
            collab.resolve_bot(self.conn, "助手")

    def test_ask_rejects_self_and_mutual_waiting(self):
        self._make_bot("chief", "幕僚长")
        self._make_bot("eng", "研发助手", agent="claude")
        os.environ["HC_TERMINAL_ID"] = "t-chief"
        self.terminals["t-chief"] = {
            "address": "t-chief",
            "labels": {"herdr.bot": "chief"},
        }

        with self.assertRaisesRegex(collab.CollabError, "不能问自己"):
            collab.ask(self.conn, "chief", "你在吗")

        # eng's home terminal says it is already waiting on chief -> asking it would deadlock
        self._live_home_terminal(
            "eng", addr="t-eng", extra_labels={"herdr.bot_wait": f"chief@{db.now_ms()}"}
        )
        with self.assertRaisesRegex(collab.CollabError, "正在等你的回答"):
            collab.ask(self.conn, "eng", "帮忙看下")

    def test_ask_from_a_plain_terminal_opens_bot_and_sends(self):
        self._make_bot("eng", "研发助手", agent="claude")
        self._live_home_terminal("eng", addr="t-eng")
        os.environ["HC_TERMINAL_ID"] = "t-plain"
        self.terminals["t-plain"] = {"address": "t-plain", "labels": {}}

        out = collab.ask(self.conn, "eng", "这个报错常见吗")
        self.assertEqual(out["to"], "研发助手")
        self.assertEqual(out["terminal"], "t-eng")
        self.assertFalse(out["started_bot"])
        send = next(c for c in self.hc_calls if c[0] == "send")
        self.assertEqual(send[1], "t-eng")
        self.assertIn("【主人的另一个终端提问】这个报错常见吗", send[2])
        self.assertIn("herdr-core send t-plain", send[2])

    def test_spawn_argv_outlives_parent_and_stays_read_only(self):
        self._make_bot("chief", "幕僚长")
        self._live_home_terminal("chief", addr="t-home")
        self.terminals["side-9"] = {
            "address": "side-9",
            "state": "live",
            "status": {"state": "working"},
            "foreground": {"argv": ["opencode"]},
            "labels": {},
        }
        self.app_spaces = [
            {"id": "sp1", "tabs": [{"id": "tb-side", "terminals": [{"terminal": "side-9"}]}]}
        ]
        project = self._project_dir()

        out = collab.spawn(
            self.conn, title="查日志", task="读 src 找超时", cwd=project, owner="chief"
        )
        self.assertEqual(out["terminal"], "side-9")
        self.assertFalse(out["write"])
        self.assertEqual(out["cwd"], os.path.realpath(project))

        run = next(c for c in self.hc_calls if c[0] == "run")
        self.assertIn("--outlive-parent", run)
        self.assertEqual(run[run.index("--parent") + 1], "t-home")
        self.assertEqual(run[run.index("--cwd") + 1], os.path.realpath(project))
        self.assertIn("herdr.bot_owner=chief", run)
        self.assertIn("herdr.bot_title=查日志", run)
        self.assertIn("herdr.space=sp1", run)
        argv = list(run[run.index("--") + 1:])
        self.assertEqual(argv[0], "opencode")
        self.assertIn("--prompt", argv)
        prompt = argv[argv.index("--prompt") + 1]
        self.assertIn("只读：不要修改任何文件", prompt)
        self.assertIn("标题：查日志", prompt)
        # the new side-task tab gets renamed to the title
        self.assertIn(("tab.rename", {"id": "tb-side", "name": "查日志"}), self.app_calls)

    def test_second_writer_in_the_same_project_is_refused_and_follow_reaches_the_first(self):
        self._make_bot("chief", "幕僚长")
        project = self._project_dir()
        task = {
            "title": "修折扣", "terminal": "side-1", "owner": "chief", "cwd": project,
            "write": True, "working": True, "state": "进行中",
        }
        with mock.patch.object(collab, "side_tasks", return_value=[task]):
            with self.assertRaisesRegex(collab.CollabError, "正在改这个项目"):
                collab.spawn(self.conn, title="x", task="y", cwd=project, owner="chief", write=True)
            out = collab.follow(self.conn, "折扣", "再补个测试", owner="chief")
            self.assertEqual(out["terminal"], "side-1")
            with self.assertRaisesRegex(collab.CollabError, "找不到唯一匹配"):
                collab.follow(self.conn, "不存在", "x", owner="chief")
        send = next(c for c in self.hc_calls if c[0] == "send")
        self.assertIn("再补个测试", send[2])

    def test_a_bots_skills_travel_with_the_task(self):
        bot = self._make_bot("chief", "幕僚长")
        folder = os.path.join(self._bot_home("chief"), "skills", "deep-check")
        os.makedirs(folder)
        with open(os.path.join(folder, "SKILL.md"), "w", encoding="utf-8") as f:
            f.write("---\nname: deep-check\ndescription: 逐条核对\n---\n")
        text = collab._skills_text(collab.resolve_bot(self.conn, "chief"))
        self.assertIn("deep-check", text)
        self.assertIn(os.path.join(folder, "SKILL.md"), text)

    def test_spawn_rejects_bot_home_and_missing_cwd(self):
        self._make_bot("chief", "幕僚长")
        with self.assertRaisesRegex(collab.CollabError, "项目目录"):
            collab.spawn(
                self.conn,
                title="x",
                task="y",
                cwd=self._bot_home("chief"),
                owner="chief",
            )
        with self.assertRaisesRegex(collab.CollabError, "目录不存在"):
            collab.spawn(
                self.conn,
                title="x",
                task="y",
                cwd=os.path.join(self.tmpdir.name, "nope"),
                owner="chief",
            )
        self._live_home_terminal("chief", addr="t-home")
        with self.assertRaisesRegex(ValueError, "不认识这个 Agent"):
            collab.spawn(
                self.conn,
                title="x",
                task="y",
                cwd=self._project_dir(),
                owner="chief",
                agent="bogus",
            )

    def test_spawn_fails_when_the_side_terminal_exits_right_away(self):
        self._make_bot("chief", "幕僚长")
        self._live_home_terminal("chief", addr="t-home")
        self.terminals["side-9"] = {"address": "side-9", "state": "finished"}
        project = self._project_dir()
        with self.assertRaisesRegex(collab.CollabError, "退出了"):
            collab.spawn(
                self.conn, title="查日志", task="读 src", cwd=project, owner="chief"
            )

    def test_report_requires_a_side_terminal_and_notifies_the_owner(self):
        self._make_bot("chief", "幕僚长")
        self._live_home_terminal("chief", addr="t-home")

        # a plain terminal cannot report
        os.environ["HC_TERMINAL_ID"] = "t-plain"
        self.terminals["t-plain"] = {"address": "t-plain", "labels": {}}
        with self.assertRaisesRegex(collab.CollabError, "支线终端"):
            collab.report(self.conn, "结论")

        # a real side terminal reports to whoever sent it out
        self.terminals["side-9"] = {
            "address": "side-9",
            "labels": {"herdr.bot_owner": "chief", "herdr.bot_title": "查 bug"},
        }
        os.environ["HC_TERMINAL_ID"] = "side-9"
        out = collab.report(self.conn, "找到了：是缓存键写错")
        self.assertEqual(out["reported_to"], "幕僚长")
        self.assertEqual(out["title"], "查 bug")
        send = next(c for c in self.hc_calls if c[0] == "send")
        self.assertEqual(send[1], "t-home")
        self.assertIn("【支线「查 bug」已完成】找到了：是缓存键写错", send[2])
        label = next(c for c in self.hc_calls if c[0] == "label")
        self.assertEqual(label, ("label", "side-9", "herdr.bot_state=done"))

        # --blocked marks the side terminal as needing the owner instead
        self.hc_calls.clear()
        collab.report(self.conn, "卡在复现", blocked=True)
        send = next(c for c in self.hc_calls if c[0] == "send")
        self.assertIn("【支线「查 bug」卡住了，需要处理】卡在复现", send[2])
        label = next(c for c in self.hc_calls if c[0] == "label")
        self.assertEqual(label, ("label", "side-9", "herdr.bot_state=blocked"))

    def test_rules_notice_appears_after_change_and_clears_once_seen(self):
        bot = self._make_bot("chief", "幕僚长")
        agents_md = os.path.join(self._bot_home("chief"), "AGENTS.md")
        with open(agents_md, "a", encoding="utf-8") as f:
            f.write("\n## 新增一节说明\n")
        notice = collab._rules_notice(self.conn, bot)
        self.assertIn("你的说明已更新", notice)
        self.assertIn("AGENTS.md", notice)
        collab._mark_rules_seen(self.conn, bot)
        self.assertEqual(collab._rules_notice(self.conn, bot), "")
        # and a later edit surfaces a notice again
        with open(agents_md, "a", encoding="utf-8") as f:
            f.write("\n又改了一次\n")
        self.assertTrue(collab._rules_notice(self.conn, bot))

    def test_collab_section_lists_peers_and_the_three_commands(self):
        self._make_bot("chief", "幕僚长")
        self._make_bot("eng", "研发助手", agent="claude")
        section = db.collab_section(self.bots_root, "chief")
        self.assertIn("同事名单", section)
        self.assertIn("研发助手（eng）", section)
        # the roster never lists the bot itself
        self.assertNotIn("幕僚长（chief）", section)
        for cmd in ("herdr-bot spawn", "herdr-bot ask", "herdr-bot reply"):
            self.assertIn(cmd, section)

    def test_wait_agent_fails_fast_on_finished_terminal(self):
        calls = []

        def fake_get(addr):
            calls.append(addr)
            return {"address": addr, "state": "finished", "foreground": {"argv": ["zsh"]}}

        with mock.patch.object(collab, "get_terminal", side_effect=fake_get), mock.patch.object(
            collab, "hc", return_value="Error: unknown model foo"
        ):
            with self.assertRaisesRegex(collab.CollabError, "unknown model foo"):
                collab._wait_agent("t-dead", timeout=20.0)
        self.assertEqual(len(calls), 1)

    def test_launch_argv_includes_effort_flags(self):
        self.assertEqual(
            collab.launch_argv("claude", model="opus", effort="high", task="hi"),
            ["claude", "--model", "opus", "--effort", "high", "hi"],
        )
        self.assertEqual(
            collab.launch_argv("omp", model="m", effort="medium", task="hi"),
            ["omp", "--model", "m", "--thinking", "medium", "hi"],
        )
        self.assertEqual(
            collab.launch_argv("pi", model="m", effort="low", task="hi"),
            ["pi", "--model", "m", "--thinking", "low", "hi"],
        )

    def test_extras_mcp_flags_and_parse_server(self):
        self.assertEqual(extras.parse_server("https://127.0.0.1:8080/mcp")["name"], "local-8080")
        self.assertEqual(extras.parse_server("http://localhost/mcp")["name"], "local")
        self.assertEqual(extras.parse_server("https://10.0.0.5/mcp")["name"], "ip-10-0-0-5")

        home = os.path.join(self.tmpdir.name, "mcp-home")
        os.makedirs(home, exist_ok=True)
        srv = extras.parse_server("API_KEY=sec npx -y @foo/bar-mcp --flag")
        extras.mcp_save(home, [srv])
        codex_flags = extras.mcp_flags("codex", home)
        self.assertIn('mcp_servers.bar-mcp.env.API_KEY="sec"', codex_flags)
        self.assertEqual(
            extras.mcp_flags("pi", home),
            ["--mcp-config", os.path.join(home, ".mcp.json")],
        )

    def test_open_bot_focus_reveals_inspector(self):
        bot = self._make_bot("chief", "幕僚长")
        self._live_home_terminal("chief", addr="t-home")
        out = collab.open_bot(self.conn, bot, focus=True)
        self.assertEqual(out["terminal"], "t-home")
        self.assertIn(("space.select", {"id": "sp1"}), self.app_calls)
        self.assertIn(("tab.select", {"id": "tb1"}), self.app_calls)
        self.assertIn(("layout.select", {"stack": "panel-body", "child": "bot-inspector"}), self.app_calls)
        self.assertIn(("layout.show", {"id": "panel"}), self.app_calls)

    def test_memory_rules_text_prioritizes_rules_and_spawn_toggle(self):
        bot = self._make_bot("chief", "幕僚长")
        self.assertEqual(collab._memory_rules_text(bot), "")
        db.write_persona(
            self.conn,
            bot_id="chief",
            memory=(
                "# MEMORY\n"
                "- 2026-12-20 Fact: 仓库在 ~/github/herdr-mods\n"
                "- 2026-12-25 Rule: 禁止自动推送代码\n"
                "- 2026-12-26 Prefers: 回答先给结论\n"
                "- 2026-12-24 Decided: 默认只读排查\n"
            ),
        )
        mem = collab._memory_rules_text(bot)
        self.assertIn("来自「幕僚长」的长期规则与偏好", mem)
        self.assertLess(mem.index("Rule: 禁止自动推送代码"), mem.index("Fact: 仓库"))
        self.assertLess(mem.index("Prefers: 回答先给结论"), mem.index("Fact: 仓库"))
        self.assertLess(mem.index("Decided: 默认只读排查"), mem.index("Fact: 仓库"))

        self._live_home_terminal("chief", addr="t-home")
        self.terminals["side-9"] = {
            "address": "side-9",
            "state": "live",
            "status": {"state": "working"},
            "foreground": {"argv": ["opencode"]},
            "labels": {},
        }
        project = self._project_dir()
        out = collab.spawn(
            self.conn, title="", task="检查登录超时\n补充说明", cwd=project, owner="chief", include_memory=True
        )
        self.assertEqual(out["title"], "检查登录超时")
        run_call = next(c for c in reversed(self.hc_calls) if c[0] == "run")
        self.assertIn("禁止自动推送代码", run_call[-1])

        self.hc_calls.clear()
        collab.spawn(
            self.conn, title="无记忆", task="只查配置", cwd=project, owner="chief", include_memory=False
        )
        run_call2 = next(c for c in reversed(self.hc_calls) if c[0] == "run")
        self.assertNotIn("禁止自动推送代码", run_call2[-1])

    def test_silent_side_task_skips_waking_owner_on_report(self):
        self._make_bot("chief", "幕僚长")
        self._live_home_terminal("chief", addr="t-home")
        self.terminals["side-9"] = {
            "address": "side-9",
            "state": "live",
            "status": {"state": "working"},
            "foreground": {"argv": ["opencode"]},
            "labels": {},
        }
        project = self._project_dir()
        collab.spawn(
            self.conn, title="安静排查", task="只读", cwd=project, owner="chief", notify_owner=False
        )
        run_call = next(c for c in reversed(self.hc_calls) if c[0] == "run")
        self.assertIn("herdr.bot_silent=1", run_call)

        self.hc_calls.clear()
        os.environ["HC_TERMINAL_ID"] = "side-9"
        self.terminals["side-9"]["labels"] = {
            "herdr.bot_owner": "chief",
            "herdr.bot_title": "安静排查",
            "herdr.bot_silent": "1",
        }
        out = collab.report(self.conn, "查完了，一切正常")
        self.assertIs(out["notified"], False)
        self.assertFalse(any(c[0] == "send" for c in self.hc_calls))
        self.assertIn(("label", "side-9", "herdr.bot_state=done"), self.hc_calls)
        logs = extras.log_list(self.conn, "chief")
        self.assertEqual(logs[0]["state"], "done")
        self.assertEqual(logs[0]["summary"], "查完了，一切正常")


if __name__ == "__main__":
    unittest.main()
