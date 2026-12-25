import json
import os
import stat
import subprocess
import sys
import tempfile
import unittest


CLI_PATH = os.path.join(
    os.path.dirname(os.path.dirname(os.path.abspath(__file__))),
    "archive",
    "archive",
)


class ArchiveCliTests(unittest.TestCase):
    def setUp(self):
        self.tmpdir = tempfile.TemporaryDirectory()
        self.db_path = os.path.join(self.tmpdir.name, "test-archive.db")
        self.calls_log = os.path.join(self.tmpdir.name, "herdr_app_calls.jsonl")
        self.fake_app = os.path.join(self.tmpdir.name, "fake-herdr-app")
        with open(self.fake_app, "w", encoding="utf-8") as f:
            f.write(
                "#!/usr/bin/env python3\n"
                "import json, os, sys\n"
                f"with open({self.calls_log!r}, 'a', encoding='utf-8') as out:\n"
                "    out.write(json.dumps(sys.argv[1:]) + '\\n')\n"
                "sys.exit(0)\n"
            )
        os.chmod(self.fake_app, os.stat(self.fake_app).st_mode | stat.S_IXUSR)

    def tearDown(self):
        self.tmpdir.cleanup()

    def _run(self, args, stdin_data=None, app_bin=None):
        env = os.environ.copy()
        env["HERDR_ARCHIVE_DB"] = self.db_path
        env["HERDR_APP_BIN"] = app_bin if app_bin is not None else self.fake_app
        return subprocess.run(
            [sys.executable, CLI_PATH, *args],
            input=stdin_data,
            text=True,
            capture_output=True,
            env=env,
            timeout=10,
        )

    def _read_app_calls(self):
        if not os.path.exists(self.calls_log):
            return []
        with open(self.calls_log, "r", encoding="utf-8") as f:
            return [json.loads(line) for line in f if line.strip()]

    def _commit_sample(self, archive_id="ar998877665544"):
        payload = {
            "archive": {
                "id": archive_id,
                "kind": "tab",
                "machine": None,
                "space_id": "sp1",
                "space_name": "herdr-mods",
                "space_named": True,
                "tab_id": "tb1",
                "tab_name": "work",
                "tab_named": True,
                "tab_order": 0,
                "title": "herdr-mods · work",
            },
            "terminals": [
                {
                    "tab_id": "tb1",
                    "tab_name": "work",
                    "tab_named": True,
                    "tab_order": 0,
                    "pane_key": "p1",
                    "cwd": "/Users/user/github/herdr-mods",
                    "argv": ["opencode"],
                    "agent": "opencode",
                    "session_id": "ses_cli_01",
                    "session_confidence": "exact",
                    "resume_cmd": ["opencode", "--session", "ses_cli_01"],
                    "title": "OC | CLI test",
                }
            ],
        }
        p = self._run(["commit"], stdin_data=json.dumps(payload))
        self.assertEqual(p.returncode, 0, p.stderr)
        return json.loads(p.stdout)

    def test_commit_ls_show_events_roundtrip(self):
        created = self._commit_sample("ar_roundtrip")
        self.assertEqual(created["id"], "ar_roundtrip")
        self.assertEqual(created["state"], "archived")

        ls_res = self._run(["ls", "--state", "archived", "--json"])
        self.assertEqual(ls_res.returncode, 0, ls_res.stderr)
        items = json.loads(ls_res.stdout)
        self.assertEqual(len(items), 1)
        self.assertEqual(items[0]["id"], "ar_roundtrip")
        self.assertEqual(len(items[0]["terminals"]), 1)

        show_res = self._run(["show", "ar_roundtrip", "--json"])
        self.assertEqual(show_res.returncode, 0, show_res.stderr)
        shown = json.loads(show_res.stdout)
        self.assertEqual(shown["title"], "herdr-mods · work")

        ev_res = self._run(["events", "ar_roundtrip", "--json"])
        self.assertEqual(ev_res.returncode, 0, ev_res.stderr)
        events = json.loads(ev_res.stdout)
        self.assertEqual([e["action"] for e in events], ["archive"])

        # Restore plumbing subcommands used by controller
        term_id = str(shown["terminals"][0]["id"])
        self.assertEqual(self._run(["restore-start", "ar_roundtrip"]).returncode, 0)
        self.assertEqual(self._run(["restore-addr", term_id, "t42"]).returncode, 0)
        self.assertEqual(
            self._run(["restore-fail", "ar_roundtrip", "--error", "boom"]).returncode,
            0,
        )
        after_fail = json.loads(self._run(["show", "ar_roundtrip", "--json"]).stdout)
        self.assertEqual(after_fail["state"], "archived")
        self.assertEqual(after_fail["terminals"][0]["restored_addr"], "t42")

        self.assertEqual(self._run(["restore-start", "ar_roundtrip"]).returncode, 0)
        self.assertEqual(self._run(["restore-done", "ar_roundtrip"]).returncode, 0)
        after_done = json.loads(self._run(["show", "ar_roundtrip", "--json"]).stdout)
        self.assertEqual(after_done["state"], "restored")

    def test_discard_hide_unhide_triggers_bump(self):
        self._commit_sample("ar_discard")
        r1 = self._run(["discard", "ar_discard", "--tombstone"])
        self.assertEqual(r1.returncode, 0, r1.stderr)

        lf = json.loads(self._run(["lifecycle", "--json"]).stdout)
        self.assertEqual(len(lf), 1)
        self.assertEqual(lf[0]["state"], "deleted")

        r2 = self._run(["unhide", "local", "opencode", "ses_cli_01"])
        self.assertEqual(r2.returncode, 0, r2.stderr)
        lf2 = json.loads(self._run(["lifecycle", "--json"]).stdout)
        self.assertEqual(lf2[0]["state"], "closed")

        # Missing HERDR_APP_BIN must still succeed quietly for data commands
        r3 = self._run(
            ["hide", "local", "opencode", "ses_cli_01"],
            app_bin="/nonexistent/herdr-app-missing",
        )
        self.assertEqual(r3.returncode, 0, r3.stderr)
        lf3 = json.loads(self._run(["lifecycle", "--json"]).stdout)
        self.assertEqual(lf3[0]["state"], "deleted")

        calls = self._read_app_calls()
        self.assertIn(["do", "archive.bump"], calls)

    def test_archive_and_restore_proxy_to_herdr_app(self):
        r_tab = self._run(["archive", "--tab", "tb1"])
        self.assertEqual(r_tab.returncode, 0, r_tab.stderr)

        r_force = self._run(["archive", "--space", "sp9", "--force"])
        self.assertEqual(r_force.returncode, 0, r_force.stderr)

        r_pane = self._run(["archive", "--pane", "p7"])
        self.assertEqual(r_pane.returncode, 0, r_pane.stderr)

        r_rest = self._run(["restore", "ar123"])
        self.assertEqual(r_rest.returncode, 0, r_rest.stderr)

        calls = self._read_app_calls()
        self.assertEqual(
            calls,
            [
                ["do", "archive.archive-tab-tb1"],
                ["do", "archive.archive-force-space-sp9"],
                ["do", "archive.archive-pane-p7"],
                ["do", "archive.restore-ar123"],
            ],
        )
        # Ensure proxy calls did NOT touch or create SQLite records bypassing controller
        self.assertFalse(os.path.exists(self.db_path))

    def test_clear_subcommand_prunes_and_bumps_ui(self):
        self._commit_sample("ar_c1")
        r = self._run(["clear", "--json"])
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual(json.loads(r.stdout)["cleared"], 1)
        after = json.loads(self._run(["ls", "--state", "archived", "--json"]).stdout)
        self.assertEqual(after, [])


if __name__ == "__main__":
    unittest.main()
