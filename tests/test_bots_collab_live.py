from __future__ import annotations

import json
import os
import shutil
import subprocess
import sys
import tempfile
import textwrap
import time
import unittest
from unittest import mock

from bots import collab, db, extras

LIVE_ENABLED = os.environ.get("HERDR_LIVE_CORE_TEST") == "1"
HC_BIN = os.environ.get("HERDR_CORE_BIN") or shutil.which("herdr-core") or os.path.expanduser("~/.local/bin/herdr-core")
REPO_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
BOT_CLI = os.path.join(REPO_ROOT, "bots", "bot")

FAKE_AGENT_CODE = textwrap.dedent(
    """
    import json
    import os
    import select
    import subprocess
    import sys
    import termios
    import time
    import tty

    def emit_state(state):
        sys.stdout.write(f"\\x1b]7501;state={state}:app=fake\\x07")
        sys.stdout.flush()

    def log_event(log_path, kind, **data):
        if not log_path:
            return
        with open(log_path, "a", encoding="utf-8") as f:
            f.write(json.dumps({"ts": time.time(), "kind": kind, **data}, ensure_ascii=False) + "\\n")

    def main():
        mode = sys.argv[1] if len(sys.argv) > 1 else "parent"
        log_path = os.environ.get("FAKE_LOG_PATH", "")
        task = sys.argv[2] if len(sys.argv) > 2 else ""
        bot_cli = os.environ.get("FAKE_BOT_CLI", "")

        # Raw-ish non-canonical stdin so ESC (interrupt) and pasted text are captured reliably
        fd = sys.stdin.fileno()
        old_attrs = None
        if os.isatty(fd):
            old_attrs = termios.tcgetattr(fd)
            tty.setcbreak(fd)

        try:
            log_event(log_path, "start", mode=mode, task=task, hc_id=os.environ.get("HC_TERMINAL_ID"))
            if mode == "parent":
                state = "blocked" if "START_BLOCKED" in task else "idle"
                emit_state(state)
            elif mode == "child_exit_silent":
                emit_state("working")
                deadline = time.time() + 10.0
                while time.time() < deadline and not os.path.exists(log_path + ".exit"):
                    time.sleep(0.1)
                log_event(log_path, "exit_silent")
                return
            elif mode == "child_blocked":
                emit_state("blocked")
            elif mode == "child_work":
                emit_state("working")
            elif mode == "child_report":
                emit_state("working")
                msg = os.environ.get("FAKE_REPORT_MSG", "核查完成")
                args = [sys.executable, bot_cli, "report"]
                if os.environ.get("FAKE_REPORT_BLOCKED") == "1":
                    args.append("--blocked")
                args.append(msg)
                r = subprocess.run(args, capture_output=True, text=True)
                log_event(log_path, "report_rc", rc=r.returncode, stdout=r.stdout, stderr=r.stderr)
                emit_state("done")
            elif mode == "child_error":
                emit_state("error")
                sys.stdout.write("boom startup failure\\n")
                sys.stdout.flush()
            else:
                emit_state("idle")

            buf = ""
            while True:
                if os.path.exists(log_path + ".block"):
                    emit_state("blocked")
                    os.unlink(log_path + ".block")
                if os.path.exists(log_path + ".idle"):
                    emit_state("idle")
                    os.unlink(log_path + ".idle")
                rlist, _, _ = select.select([fd], [], [], 0.1)
                if not rlist:
                    continue
                chunk = os.read(fd, 4096)
                if not chunk:
                    break
                text = chunk.decode("utf-8", errors="replace")
                if "\\x1b" in text and "\\x1b[200~" not in text:
                    log_event(log_path, "esc", raw=repr(text))
                    emit_state("idle")
                buf += text
                log_event(log_path, "stdin", text=text)
        finally:
            if old_attrs is not None:
                termios.tcsetattr(fd, termios.TCSADRAIN, old_attrs)

    if __name__ == "__main__":
        main()
    """
)


def _read_events(path: str) -> list[dict]:
    if not os.path.exists(path):
        return []
    out = []
    with open(path, encoding="utf-8") as f:
        for line in f:
            line = line.strip()
            if line:
                out.append(json.loads(line))
    return out


def _wait_until(pred, timeout: float = 10.0, step: float = 0.1) -> bool:
    deadline = time.time() + timeout
    while time.time() < deadline:
        if pred():
            return True
        time.sleep(step)
    return False


def _stdin_blob(path: str) -> str:
    return "".join(e.get("text", "") for e in _read_events(path) if e.get("kind") == "stdin")


@unittest.skipUnless(LIVE_ENABLED and os.path.exists(HC_BIN), "set HERDR_LIVE_CORE_TEST=1 to run live herdr-core tests")
class CollabLiveCoreTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        # Short /tmp path keeps the Unix domain socket well under macOS's 103-byte limit
        cls.base = tempfile.mkdtemp(prefix="hcb", dir="/tmp")
        cls.state_dir = os.path.join(cls.base, "s")
        cls.cfg_dir = os.path.join(cls.base, "c")
        cls.run_dir = os.path.join(cls.base, "r")
        cls.app_home = os.path.join(cls.base, "a")
        cls.proj_dir = os.path.join(cls.base, "p")
        for p in (cls.state_dir, cls.cfg_dir, cls.run_dir, cls.app_home, cls.proj_dir):
            os.makedirs(p, exist_ok=True)
        # Write fast draft_wait / quiet settings so sends deliver promptly in tests
        os.makedirs(os.path.join(cls.cfg_dir, "herdr-core"), exist_ok=True)
        with open(os.path.join(cls.cfg_dir, "herdr-core", "config.toml"), "w", encoding="utf-8") as f:
            f.write("draft_wait = 0\nnotes_quiet = 0\n")
        cls.fake_agent = os.path.join(cls.base, "fake_agent.py")
        with open(cls.fake_agent, "w", encoding="utf-8") as f:
            f.write(FAKE_AGENT_CODE)
        cls.session = f"bt{os.getpid() % 10000}"
        cls.base_env = {
            **os.environ,
            "HC_SESSION": cls.session,
            "XDG_STATE_HOME": cls.state_dir,
            "XDG_CONFIG_HOME": cls.cfg_dir,
            "XDG_RUNTIME_DIR": cls.run_dir,
            "HERDR_APP_HOME": cls.app_home,
            "HERDR_CORE_BIN": HC_BIN,
            "HERDR_BOTS_DB": os.path.join(cls.app_home, "data", "bots.db"),
            "HERDR_BOTS_ROOT": os.path.join(cls.app_home, "bots"),
        }
        # Cleanly ensure isolated core starts with our config
        subprocess.run([HC_BIN, "server", "status"], env=cls.base_env, capture_output=True, text=True)

    @classmethod
    def tearDownClass(cls):
        subprocess.run([HC_BIN, "server", "stop"], env=cls.base_env, capture_output=True, text=True, timeout=15)
        shutil.rmtree(cls.base, ignore_errors=True)

    def setUp(self):
        self.env_patch = mock.patch.dict(os.environ, self.base_env, clear=True)
        self.env_patch.start()
        self.addCleanup(self.env_patch.stop)
        os.environ.pop("HC_TERMINAL_ID", None)
        self.conn = db.open_db(os.environ["HERDR_BOTS_DB"])
        self.addCleanup(self.conn.close)
        # Fresh bot per test
        self.bot_id = f"b{int(time.time() * 1000) % 1000000}"
        self.bot = db.create_bot(
            self.conn,
            bot_id=self.bot_id,
            name="测试管家",
            template_id="chief",
            agent="opencode",
        )
        self.parent_log = os.path.join(self.base, f"{self.bot_id}-parent.jsonl")
        self.child_log = os.path.join(self.base, f"{self.bot_id}-child.jsonl")
        self.spawned: list[str] = []
        self.addCleanup(self._cleanup_terminals)

        # Patch _name_tab so tests never touch the user's real Herdr GUI window
        p_tab = mock.patch.object(collab, "_name_tab")
        p_tab.start()
        self.addCleanup(p_tab.stop)

    def _cleanup_terminals(self):
        for addr in self.spawned:
            subprocess.run([HC_BIN, "kill", addr], env=self.base_env, capture_output=True)
            subprocess.run([HC_BIN, "rm", addr], env=self.base_env, capture_output=True)

    def _start_parent(self, *, blocked: bool = False) -> str:
        home_dir = os.path.join(os.environ["HERDR_BOTS_ROOT"], self.bot_id)
        arg = "START_BLOCKED" if blocked else "ok"
        r = subprocess.run(
            [
                HC_BIN, "run", "--bg", "--json",
                "--cwd", home_dir,
                "--label", f"herdr.bot={self.bot_id}",
                "--label", f"herdr.bot_chat=home-{self.bot_id}",
                "--label", "herdr.space=sp-test",
                "--",
                sys.executable, "-c",
                (
                    f"import os,runpy,sys; "
                    f"os.environ['FAKE_LOG_PATH']={self.parent_log!r}; "
                    f"sys.argv=[{self.fake_agent!r},'parent',{arg!r}]; "
                    f"runpy.run_path({self.fake_agent!r}, run_name='__main__')"
                ),
            ],
            env=self.base_env, capture_output=True, text=True, check=True,
        )
        addr = json.loads(r.stdout)["address"]
        self.spawned.append(addr)
        want_state = "blocked" if blocked else "idle"
        ok = _wait_until(lambda: ((collab.get_terminal(addr) or {}).get("status") or {}).get("state") == want_state)
        self.assertTrue(ok, f"parent terminal did not reach state={want_state}: {collab.get_terminal(addr)}")
        return addr

    def _launch_argv_patch(self, mode: str, extra_env: dict[str, str] | None = None):
        extra = {
            "FAKE_LOG_PATH": self.child_log,
            "FAKE_BOT_CLI": BOT_CLI,
            "HERDR_APP_HOME": self.app_home,
            "HERDR_CORE_BIN": HC_BIN,
            "HC_SESSION": self.session,
            "XDG_STATE_HOME": self.state_dir,
            "XDG_CONFIG_HOME": self.cfg_dir,
            "XDG_RUNTIME_DIR": self.run_dir,
            "HERDR_BOTS_DB": os.environ["HERDR_BOTS_DB"],
            "HERDR_BOTS_ROOT": os.environ["HERDR_BOTS_ROOT"],
            **(extra_env or {}),
        }

        def fake_argv(_agent, *, task=None, **_kwargs):
            return [
                sys.executable, "-c",
                (
                    f"import os,runpy,sys; "
                    f"os.environ.update({extra!r}); "
                    f"sys.argv=[{self.fake_agent!r},{mode!r},{(task or '')!r}]; "
                    f"runpy.run_path({self.fake_agent!r}, run_name='__main__')"
                ),
            ]

        return mock.patch.object(collab, "launch_argv", side_effect=fake_argv)

    def test_1_normal_spawn_and_report_delivers_to_parent(self):
        parent = self._start_parent()
        with self._launch_argv_patch("child_report", {"FAKE_REPORT_MSG": "核查完成：一切正常"}):
            out = collab.spawn(
                self.conn, title="Normal Check", task="check it", cwd=self.proj_dir, owner=self.bot_id, notify_owner=True
            )
        addr = out["terminal"]
        self.spawned.append(addr)
        self.assertTrue(out.get("name"))

        info = collab.get_terminal(addr)
        self.assertIs(info["notify"], True)
        self.assertEqual(info["name"], out["name"])

        ok = _wait_until(lambda: "核查完成：一切正常" in _stdin_blob(self.parent_log), timeout=12.0)
        self.assertTrue(ok, f"parent stdin did not receive report. events={_read_events(self.parent_log)}")
        self.assertIn("【支线「Normal Check」已完成】", _stdin_blob(self.parent_log))

        ok_label = _wait_until(lambda: (collab.get_terminal(addr) or {}).get("labels", {}).get("herdr.bot_state") == "done")
        self.assertTrue(ok_label)
        logs = extras.log_list(self.conn, self.bot_id)
        self.assertEqual(logs[0]["state"], "done")
        self.assertEqual(logs[0]["summary"], "核查完成：一切正常")

    def test_2_silent_spawn_never_wakes_parent_on_report_or_exit(self):
        self._start_parent()

        # Silent child #1 calls report
        with self._launch_argv_patch("child_report", {"FAKE_REPORT_MSG": "静默结论"}):
            out1 = collab.spawn(
                self.conn, title="Silent Report", task="quiet", cwd=self.proj_dir, owner=self.bot_id, notify_owner=False
            )
        addr1 = out1["terminal"]
        self.spawned.append(addr1)
        info1 = collab.get_terminal(addr1)
        self.assertIs(info1["notify"], False)
        ok1 = _wait_until(lambda: any(e.get("kind") == "report_rc" and e.get("rc") == 0 for e in _read_events(self.child_log)))
        self.assertTrue(ok1, f"silent report child failed: {_read_events(self.child_log)}")

        # Silent child #2 exits WITHOUT calling report after spawn succeeds
        child2_log = os.path.join(self.base, f"{self.bot_id}-child2.jsonl")
        with self._launch_argv_patch("child_exit_silent", {"FAKE_LOG_PATH": child2_log}):
            out2 = collab.spawn(
                self.conn, title="Silent Exit", task="quiet exit", cwd=self.proj_dir, owner=self.bot_id, notify_owner=False
            )
        addr2 = out2["terminal"]
        self.spawned.append(addr2)
        self.assertIs(collab.get_terminal(addr2)["notify"], False)
        open(child2_log + ".exit", "w").close()
        ok_fin = _wait_until(lambda: (collab.get_terminal(addr2) or {}).get("state") == "finished", timeout=8.0)
        self.assertTrue(ok_fin, f"silent exit child did not finish: {collab.get_terminal(addr2)}")

        # Wait long enough for any unwanted core exit/report notification to arrive
        time.sleep(2.0)
        parent_in = _stdin_blob(self.parent_log)
        self.assertEqual(parent_in, "", f"silent side tasks unexpectedly woke parent! stdin={parent_in!r}")

    def test_3_blocked_follow_and_blocked_owner_report_handled_cleanly(self):
        parent = self._start_parent()
        with self._launch_argv_patch("child_blocked"):
            out = collab.spawn(
                self.conn, title="Blocked Child", task="wait user", cwd=self.proj_dir, owner=self.bot_id
            )
        addr = out["terminal"]
        self.spawned.append(addr)
        self.assertIn("needs_owner", out)
        self.assertEqual(collab.get_terminal(addr)["labels"].get("herdr.bot_state"), "blocked")

        # Real herdr-core rejects send to blocked terminal with exit code 9
        with self.assertRaises(collab.CoreError) as ctx:
            collab.follow(self.conn, out["name"], "强行插话", owner=self.bot_id)
        self.assertEqual(ctx.exception.kind, "blocked")
        self.assertIn("权限/确认弹窗", str(ctx.exception))

        # Now put parent in blocked state and verify report() persists state BEFORE failing cleanly
        open(self.parent_log + ".block", "w").close()
        ok_blk = _wait_until(lambda: ((collab.get_terminal(parent) or {}).get("status") or {}).get("state") == "blocked")
        self.assertTrue(ok_blk)

        extras.log_add(self.conn, self.bot_id, "task", "Blocked Owner Check", cwd=self.proj_dir, terminal=addr)
        os.environ["HC_TERMINAL_ID"] = addr
        with self.assertRaises(collab.CoreError) as ctx2:
            collab.report(self.conn, "关键结果已产出")
        self.assertEqual(ctx2.exception.kind, "blocked")
        self.assertIn("结论已记录", str(ctx2.exception))
        self.assertEqual(collab.get_terminal(addr)["labels"].get("herdr.bot_state"), "done")
        self.assertEqual(extras.log_list(self.conn, self.bot_id)[0]["summary"], "关键结果已产出")

    def test_4_follow_by_name_stop_interrupt_and_stop_kill(self):
        self._start_parent()
        with self._launch_argv_patch("child_work"):
            out = collab.spawn(
                self.conn, title="Work Task", task="busy", cwd=self.proj_dir, owner=self.bot_id
            )
        addr = out["terminal"]
        name = out["name"]
        self.spawned.append(addr)

        # Follow by native herdr-core name
        collab.follow(self.conn, name, "补一个测试", owner=self.bot_id)
        ok_fl = _wait_until(lambda: "补一个测试" in _stdin_blob(self.child_log))
        self.assertTrue(ok_fl, f"child did not receive follow text: {_read_events(self.child_log)}")

        # Graceful stop -> sends real ESC via `herdr-core interrupt`, terminal stays live
        stop_res = collab.stop(self.conn, name, owner=self.bot_id)
        self.assertEqual(stop_res["action"], "interrupt")
        ok_esc = _wait_until(lambda: any(e.get("kind") == "esc" for e in _read_events(self.child_log)))
        self.assertTrue(ok_esc, f"child did not receive ESC interrupt: {_read_events(self.child_log)}")
        self.assertEqual(collab.get_terminal(addr)["state"], "live")

        # Hard stop --kill -> removes terminal and marks log done
        kill_res = collab.stop(self.conn, name, owner=self.bot_id, kill=True)
        self.assertEqual(kill_res["action"], "kill")
        self.assertIsNone(collab.get_terminal(addr))
        self.assertEqual(extras.log_list(self.conn, self.bot_id)[0]["summary"], "已手动停止")

    def test_5_answer_silent_vs_normal_side_task(self):
        self._start_parent()

        # Silent child waiting in idle -> answer() skips waking parent
        with self._launch_argv_patch("child_work"):
            out_s = collab.spawn(
                self.conn, title="Quiet Ask", task="need answer", cwd=self.proj_dir, owner=self.bot_id, notify_owner=False
            )
        addr_s = out_s["terminal"]
        self.spawned.append(addr_s)
        log_s = extras.log_list(self.conn, self.bot_id)[0]["id"]
        extras.log_task_state(self.conn, addr_s, "blocked", "选哪个", ["A", "B"])
        ans_s = collab.answer(self.conn, log_s, "选 A")
        self.assertIs(ans_s["notified_owner"], False)
        self.assertTrue(_wait_until(lambda: "主人的决定：选 A" in _stdin_blob(self.child_log)))
        time.sleep(1.5)
        self.assertEqual(_stdin_blob(self.parent_log), "")

        # Normal child -> answer() delivers decision to child AND 【知会】 to parent
        child2_log = os.path.join(self.base, f"{self.bot_id}-child-ans.jsonl")
        with self._launch_argv_patch("child_work", {"FAKE_LOG_PATH": child2_log}):
            out_n = collab.spawn(
                self.conn, title="Loud Ask", task="need answer", cwd=self.proj_dir, owner=self.bot_id, notify_owner=True
            )
        addr_n = out_n["terminal"]
        self.spawned.append(addr_n)
        log_n = extras.log_list(self.conn, self.bot_id)[0]["id"]
        extras.log_task_state(self.conn, addr_n, "blocked", "选哪个", ["A", "B"])
        ans_n = collab.answer(self.conn, log_n, "选 B")
        self.assertIs(ans_n["notified_owner"], True)
        self.assertTrue(_wait_until(lambda: "主人的决定：选 B" in _stdin_blob(child2_log)))
        self.assertTrue(_wait_until(lambda: "【知会】主人已直接答复支线「Loud Ask」：选 B" in _stdin_blob(self.parent_log)))


if __name__ == "__main__":
    unittest.main()
