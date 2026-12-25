import json
import os
import subprocess
import sys
import tempfile
import unittest

from archive import resolve


class ArchiveResolveTests(unittest.TestCase):
    def setUp(self):
        self.tmpdir = tempfile.TemporaryDirectory()
        self.home = self.tmpdir.name

    def tearDown(self):
        self.tmpdir.cleanup()

    def test_opencode_records_exact(self):
        info = {
            "address": "t3t",
            "cwd": "/Users/user/github/herdr-mods",
            "foreground": {
                "argv": ["opencode", "--model", "google/gemini-4"],
                "cwd": "/Users/user/github/herdr-mods",
                "name": "opencode",
                "pid": 68428,
            },
            "records": {
                "ses_abc123": {
                    "app": "opencode",
                    "state": "idle",
                    "title": "Archive research",
                }
            },
            "status": {"app": "opencode", "state": "idle", "title": "Archive research"},
            "title": "OC | Archive research",
        }
        res = resolve.resolve_terminal(info, home=self.home)
        self.assertEqual(res["agent"], "opencode")
        self.assertEqual(res["session_id"], "ses_abc123")
        self.assertEqual(res["session_confidence"], "exact")
        self.assertEqual(
            res["resume_cmd"],
            ["opencode", "--model", "google/gemini-4", "--session", "ses_abc123"],
        )
        self.assertFalse(res["needs_confirm"])

    def test_opencode_idle_resolves_from_session_v2_db_and_strips_prompt_flag(self):
        import sqlite3

        oc_dir = os.path.join(self.home, ".local", "share", "opencode")
        os.makedirs(oc_dir, exist_ok=True)
        db_file = os.path.join(oc_dir, "opencode.db")
        con = sqlite3.connect(db_file)
        with con:
            con.execute(
                "CREATE TABLE session_v2 (id TEXT PRIMARY KEY, parent_id TEXT, directory TEXT, title TEXT, time_created INTEGER, time_updated INTEGER)"
            )
            con.execute(
                "INSERT INTO session_v2 VALUES (?, NULL, ?, ?, ?, ?)",
                ("ses_idle_db_1", "/Users/user/github/herdr-mods", "要求仅回复好的", 1000, 2000),
            )
        con.close()

        info = {
            "address": "t46",
            "cwd": "/Users/user/github/herdr-mods",
            "foreground": {
                "argv": ["opencode", "--prompt", "请只回复两个字：好的"],
                "cwd": "/Users/user/github/herdr-mods",
                "name": "opencode",
                "pid": 23905,
            },
            "status": {"app": "opencode", "state": "idle"},
            "title": "OC | 要求仅回复好的",
        }
        res = resolve.resolve_terminal(info, home=self.home)
        self.assertEqual(res["agent"], "opencode")
        self.assertEqual(res["session_id"], "ses_idle_db_1")
        self.assertEqual(res["session_confidence"], "exact")
        self.assertEqual(res["transcript_path"], f"opencode:{db_file}:ses_idle_db_1")
        self.assertEqual(res["resume_cmd"], ["opencode", "--session", "ses_idle_db_1"])

    def test_omp_alma_session_label(self):
        info = {
            "address": "mac-mini/t1x",
            "cwd": "/Users/pseudo-macmini/company/tianji",
            "foreground": {
                "argv": ["omp", "--model=opus"],
                "cwd": "/Users/pseudo-macmini/company/A-BOSS/claude-code-web",
                "name": "omp",
                "pid": 31640,
            },
            "labels": {
                "alma.session": "omp:id:01a2abd0-0e65-762c-b93e-9871c912a2c6",
            },
            "status": {"app": "omp", "state": "done"},
            "title": "π > HERDR: fix core issue",
        }
        res = resolve.resolve_terminal(info, home=self.home)
        self.assertEqual(res["agent"], "omp")
        self.assertEqual(
            res["session_id"], "01a2abd0-0e65-762c-b93e-9871c912a2c6"
        )
        self.assertEqual(res["session_confidence"], "label")
        self.assertEqual(
            res["resume_cmd"],
            [
                "omp",
                "--model=opus",
                "--resume",
                "01a2abd0-0e65-762c-b93e-9871c912a2c6",
            ],
        )

    def test_claude_pid_session_file_and_flag_sanitization(self):
        sid = "8dfbbb72-c56d-4de0-b915-c1d4a6ad0a8e"
        sessions_dir = os.path.join(self.home, ".claude", "sessions")
        proj_dir = os.path.join(self.home, ".claude", "projects", "demo-proj")
        os.makedirs(sessions_dir, exist_ok=True)
        os.makedirs(proj_dir, exist_ok=True)

        with open(os.path.join(sessions_dir, "1234.json"), "w", encoding="utf-8") as f:
            json.dump({"pid": 1234, "sessionId": sid, "cwd": "/repo", "name": "修复登录鉴权"}, f)
        tx_path = os.path.join(proj_dir, f"{sid}.jsonl")
        with open(tx_path, "w", encoding="utf-8") as f:
            f.write('{"type":"user"}\n')

        info = {
            "foreground": {
                "argv": [
                    "claude",
                    "--model",
                    "opus",
                    "-c",
                    "--dangerously-skip-permissions",
                    "old prompt",
                ],
                "cwd": "/repo",
                "name": "claude",
                "pid": 1234,
            },
            "status": {"app": "claude-code", "state": "idle"},
            "title": "claude",
        }
        res = resolve.resolve_terminal(info, home=self.home)
        self.assertEqual(res["agent"], "claude")
        self.assertEqual(res["session_id"], sid)
        self.assertEqual(res["session_confidence"], "exact")
        self.assertEqual(res["transcript_path"], tx_path)
        self.assertEqual(res["title"], "修复登录鉴权")
        self.assertEqual(
            res["resume_cmd"],
            [
                "claude",
                "--model",
                "opus",
                "--dangerously-skip-permissions",
                "--resume",
                sid,
            ],
        )

    def test_devin_child_pid_lock_with_pid_reuse_guard(self):
        locks_dir = os.path.join(
            self.home, ".local", "share", "devin", "cli", "session_locks"
        )
        tx_dir = os.path.join(
            self.home, ".local", "share", "devin", "cli", "transcripts"
        )
        os.makedirs(locks_dir, exist_ok=True)
        os.makedirs(tx_dir, exist_ok=True)

        proc_start = 1_798_189_868.0  # epoch sec

        # Stale lock with reused PID 4414 from weeks ago and wrong cwd
        old_lock = os.path.join(locks_dir, "old-slug.lock")
        with open(old_lock, "w", encoding="utf-8") as f:
            f.write("4414\n")
        os.utime(old_lock, (proc_start - 86400 * 14, proc_start - 86400 * 14))
        with open(os.path.join(tx_dir, "old-slug.json"), "w", encoding="utf-8") as f:
            json.dump(
                {
                    "session_id": "old-slug",
                    "steps": [
                        {
                            "source": "system",
                            "message": "Current workspace directories:\n  /other/repo (cwd)\n",
                        }
                    ],
                },
                f,
            )

        # Fresh lock matching current process start time and cwd
        new_lock = os.path.join(locks_dir, "just-generation.lock")
        with open(new_lock, "w", encoding="utf-8") as f:
            f.write("4414\n")
        os.utime(new_lock, (proc_start + 1.0, proc_start + 1.0))
        new_tx = os.path.join(tx_dir, "just-generation.json")
        with open(new_tx, "w", encoding="utf-8") as f:
            json.dump(
                {
                    "session_id": "just-generation",
                    "steps": [
                        {
                            "source": "system",
                            "message": "Current workspace directories:\n  /Users/user/github/herdr-mods (cwd)\n",
                        }
                    ],
                },
                f,
            )

        info = {
            "foreground": {
                "argv": ["devin"],
                "cwd": "/Users/user/github/herdr-mods",
                "name": "devin",
                "pid": 4388,
            },
            "status": {"app": "devin", "state": "done"},
            "title": "devin: check install",
        }
        res = resolve.resolve_terminal(
            info,
            home=self.home,
            get_children=lambda pid: [4414] if pid == 4388 else [],
            get_proc_start=lambda pid: proc_start,
        )
        self.assertEqual(res["agent"], "devin")
        self.assertEqual(res["session_id"], "just-generation")
        self.assertEqual(res["session_confidence"], "exact")
        self.assertEqual(res["transcript_path"], new_tx)
        self.assertEqual(res["resume_cmd"], ["devin", "--resume", "just-generation"])

    def test_devin_pid_lock_ambiguous_falls_back_not_exact(self):
        locks_dir = os.path.join(
            self.home, ".local", "share", "devin", "cli", "session_locks"
        )
        tx_dir = os.path.join(
            self.home, ".local", "share", "devin", "cli", "transcripts"
        )
        os.makedirs(locks_dir, exist_ok=True)
        os.makedirs(tx_dir, exist_ok=True)
        proc_start = 1_798_189_868.0

        for slug in ("ambig-a", "ambig-b"):
            lk = os.path.join(locks_dir, f"{slug}.lock")
            with open(lk, "w", encoding="utf-8") as f:
                f.write("4414\n")
            # Both locks predating process start by hours (stale reused PIDs)
            os.utime(lk, (proc_start - 7200, proc_start - 7200))
            with open(os.path.join(tx_dir, f"{slug}.json"), "w", encoding="utf-8") as f:
                json.dump({"session_id": slug, "steps": []}, f)

        info = {
            "foreground": {
                "argv": ["devin"],
                "cwd": "/Users/user/github/herdr-mods",
                "name": "devin",
                "pid": 4388,
            },
            "status": {"app": "devin", "state": "done"},
            "title": "devin",
        }
        res = resolve.resolve_terminal(
            info,
            home=self.home,
            get_children=lambda pid: [4414],
            get_proc_start=lambda pid: proc_start,
        )
        self.assertNotEqual(res["session_confidence"], "exact")

    def test_plain_shell_and_working_confirm_flags(self):
        shell_info = {
            "cwd": "/Users/user/repo",
            "foreground": {
                "argv": ["/bin/zsh", "-l"],
                "cwd": "/Users/user/repo",
                "name": "zsh",
                "pid": 9001,
            },
            "status": None,
            "title": "zsh",
        }
        sres = resolve.resolve_terminal(shell_info, home=self.home)
        self.assertEqual(sres["agent"], "shell")
        self.assertEqual(sres["session_confidence"], "none")
        self.assertIsNone(sres["resume_cmd"])
        self.assertFalse(sres["needs_confirm"])

        working_agent = {
            "foreground": {
                "argv": ["opencode"],
                "cwd": "/Users/user/repo",
                "name": "opencode",
                "pid": 9002,
            },
            "records": {"ses_live": {"app": "opencode", "state": "working"}},
            "status": {"app": "opencode", "state": "working"},
            "title": "OC | busy",
        }
        wres = resolve.resolve_terminal(working_agent, home=self.home)
        self.assertTrue(wres["needs_confirm"])
        self.assertTrue(bool(wres["confirm_reason"]))

        dev_server = {
            "foreground": {
                "argv": ["node", "server.js"],
                "cwd": "/Users/user/repo",
                "name": "node",
                "pid": 9003,
            },
            "status": None,
            "title": "node server.js",
        }
        nres = resolve.resolve_terminal(dev_server, home=self.home)
        self.assertTrue(nres["needs_confirm"])
        self.assertTrue(bool(nres["confirm_reason"]))

    def test_cli_stdin_json_batch(self):
        script = os.path.join(
            os.path.dirname(os.path.dirname(os.path.abspath(__file__))),
            "archive",
            "resolve.py",
        )
        payload = [
            {
                "address": "t1",
                "foreground": {"argv": ["opencode"], "cwd": "/tmp", "pid": 1},
                "records": {"ses_1": {"app": "opencode", "state": "idle"}},
                "status": {"app": "opencode", "state": "idle"},
            }
        ]
        p = subprocess.run(
            [sys.executable, script],
            input=json.dumps(payload),
            text=True,
            capture_output=True,
            timeout=10,
        )
        self.assertEqual(p.returncode, 0, p.stderr)
        out = json.loads(p.stdout)
        self.assertEqual(len(out), 1)
        self.assertEqual(out[0]["session_id"], "ses_1")

    @unittest.skipUnless(os.path.exists("/usr/bin/python3"), "macOS /usr/bin/python3 not present")
    def test_macos_system_python39_compatibility(self):
        repo_root = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
        resolve_script = os.path.join(repo_root, "archive", "resolve.py")
        cli_script = os.path.join(repo_root, "archive", "archive")
        p1 = subprocess.run(
            ["/usr/bin/python3", resolve_script],
            input='[{"address":"t1","foreground":{"argv":["opencode"],"cwd":"/tmp","pid":1},"records":{"ses_39":{"app":"opencode","state":"idle"}},"status":{"app":"opencode","state":"idle"}}]',
            text=True,
            capture_output=True,
            timeout=10,
        )
        self.assertEqual(p1.returncode, 0, p1.stderr)
        self.assertEqual(json.loads(p1.stdout)[0]["session_id"], "ses_39")

        db_file = os.path.join(self.home, "py39.db")
        env = os.environ.copy()
        env["HERDR_ARCHIVE_DB"] = db_file
        p2 = subprocess.run(
            ["/usr/bin/python3", cli_script, "bundle", "--json"],
            text=True,
            capture_output=True,
            env=env,
            timeout=10,
        )
        self.assertEqual(p2.returncode, 0, p2.stderr)
        self.assertEqual(json.loads(p2.stdout), {"archives": [], "lifecycle": []})


if __name__ == "__main__":
    unittest.main()
