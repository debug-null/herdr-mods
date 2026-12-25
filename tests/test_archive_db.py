import os
import sqlite3
import tempfile
import unittest

from archive import db


class ArchiveDbTests(unittest.TestCase):
    def setUp(self):
        self.tmpdir = tempfile.TemporaryDirectory()
        self.db_path = os.path.join(self.tmpdir.name, "history-archive.db")
        self.conn = db.open_db(self.db_path)

    def tearDown(self):
        self.conn.close()
        self.tmpdir.cleanup()

    def _sample_archive(self, archive_id="ar112233445566"):
        return {
            "id": archive_id,
            "kind": "tab",
            "machine": None,
            "space_id": "sp_demo",
            "space_name": "herdr-mods",
            "space_named": True,
            "tab_id": "tb_demo",
            "tab_name": "feature-a",
            "tab_named": True,
            "tab_order": 1,
            "title": "herdr-mods · feature-a",
            "layout_json": {"panes": ["p1", "p2"]},
        }

    def _sample_terminals(self):
        return [
            {
                "tab_id": "tb_demo",
                "tab_name": "feature-a",
                "tab_named": True,
                "tab_order": 1,
                "pane_key": "p1",
                "cwd": "/Users/user/github/herdr-mods",
                "argv": ["opencode"],
                "agent": "opencode",
                "session_id": "ses_demo_001",
                "session_confidence": "exact",
                "resume_cmd": ["opencode", "--session", "ses_demo_001"],
                "transcript_path": None,
                "title": "OC | Archive design",
            },
            {
                "tab_id": "tb_demo",
                "tab_name": "feature-a",
                "tab_named": True,
                "tab_order": 1,
                "pane_key": "p2",
                "cwd": "/Users/user/github/herdr-mods",
                "argv": ["/bin/zsh", "-l"],
                "agent": "shell",
                "session_id": None,
                "session_confidence": "none",
                "resume_cmd": None,
                "transcript_path": None,
                "title": "zsh",
            },
        ]

    def test_init_wal_and_schema(self):
        mode = self.conn.execute("PRAGMA journal_mode").fetchone()[0]
        self.assertEqual(mode.lower(), "wal")
        fk = self.conn.execute("PRAGMA foreign_keys").fetchone()[0]
        self.assertEqual(fk, 1)
        tables = {
            row[0]
            for row in self.conn.execute(
                "SELECT name FROM sqlite_master WHERE type='table'"
            ).fetchall()
        }
        for expected in (
            "meta",
            "archives",
            "archive_terminals",
            "archive_events",
            "session_lifecycle",
        ):
            self.assertIn(expected, tables)

    def test_create_archive_transaction_and_lifecycle(self):
        rec = db.create_archive(
            self.conn, self._sample_archive(), self._sample_terminals()
        )
        self.assertEqual(rec["id"], "ar112233445566")
        self.assertEqual(rec["state"], "archived")
        self.assertEqual(len(rec["terminals"]), 2)

        listed = db.list_archives(self.conn, state="archived")
        self.assertEqual(len(listed), 1)
        self.assertEqual(len(listed[0]["terminals"]), 2)

        events = db.list_events(self.conn, "ar112233445566")
        self.assertEqual(len(events), 1)
        self.assertEqual(events[0]["action"], "archive")

        lifecycles = db.list_lifecycle(self.conn)
        self.assertEqual(len(lifecycles), 1)
        self.assertEqual(lifecycles[0]["host"], "local")
        self.assertEqual(lifecycles[0]["agent"], "opencode")
        self.assertEqual(lifecycles[0]["session_id"], "ses_demo_001")
        self.assertEqual(lifecycles[0]["state"], "archived")
        self.assertEqual(lifecycles[0]["archive_id"], "ar112233445566")

    def test_create_archive_atomic_rollback_on_invalid_confidence(self):
        bad_terms = self._sample_terminals()
        bad_terms[1]["session_confidence"] = "bogus_confidence"
        with self.assertRaises(sqlite3.IntegrityError):
            db.create_archive(self.conn, self._sample_archive("ar_bad"), bad_terms)

        self.assertEqual(
            self.conn.execute("SELECT COUNT(*) FROM archives").fetchone()[0], 0
        )
        self.assertEqual(
            self.conn.execute("SELECT COUNT(*) FROM archive_terminals").fetchone()[0], 0
        )
        self.assertEqual(
            self.conn.execute("SELECT COUNT(*) FROM archive_events").fetchone()[0], 0
        )
        self.assertEqual(
            self.conn.execute("SELECT COUNT(*) FROM session_lifecycle").fetchone()[0], 0
        )

    def test_restore_idempotent_addr_preserved_on_failure(self):
        rec = db.create_archive(
            self.conn, self._sample_archive(), self._sample_terminals()
        )
        row1_id = rec["terminals"][0]["id"]

        db.mark_restoring(self.conn, rec["id"])
        self.assertEqual(db.get_archive(self.conn, rec["id"])["state"], "restoring")

        db.record_restored_addr(self.conn, row1_id, "t99")
        db.mark_restore_failed(self.conn, rec["id"], "remote timeout")

        after = db.get_archive(self.conn, rec["id"])
        self.assertEqual(after["state"], "archived")
        self.assertEqual(after["terminals"][0]["restored_addr"], "t99")
        self.assertIsNone(after["terminals"][1]["restored_addr"])

        actions = [e["action"] for e in db.list_events(self.conn, rec["id"])]
        self.assertEqual(actions, ["archive", "restore_start", "restore_fail"])

    def test_mark_restored_updates_lifecycle_to_live(self):
        rec = db.create_archive(
            self.conn, self._sample_archive(), self._sample_terminals()
        )
        db.mark_restoring(self.conn, rec["id"])
        db.record_restored_addr(self.conn, rec["terminals"][0]["id"], "t101")
        db.mark_restored(self.conn, rec["id"])

        after = db.get_archive(self.conn, rec["id"])
        self.assertEqual(after["state"], "restored")
        self.assertIsNotNone(after["restored_at"])

        lf = db.list_lifecycle(self.conn)[0]
        self.assertEqual(lf["state"], "live")
        self.assertIsNone(lf["archive_id"])

    def test_discard_with_tombstone_and_unhide(self):
        rec = db.create_archive(
            self.conn, self._sample_archive(), self._sample_terminals()
        )
        db.discard_archive(self.conn, rec["id"], tombstone=True)

        after = db.get_archive(self.conn, rec["id"])
        self.assertEqual(after["state"], "discarded")
        self.assertIsNotNone(after["discarded_at"])

        lf = db.list_lifecycle(self.conn)[0]
        self.assertEqual(lf["state"], "deleted")
        self.assertIsNotNone(lf["deleted_at"])

        db.set_tombstone(self.conn, "local", "opencode", "ses_demo_001", deleted=False)
        lf_after = db.list_lifecycle(self.conn)[0]
        self.assertEqual(lf_after["state"], "closed")
        self.assertIsNone(lf_after["deleted_at"])

    def test_rollback_archive_removes_record_and_clears_lifecycle(self):
        rec = db.create_archive(
            self.conn, self._sample_archive(), self._sample_terminals()
        )
        db.rollback_archive(self.conn, rec["id"], "close failed before dispatch")
        self.assertIsNone(db.get_archive(self.conn, rec["id"]))
        lf = db.list_lifecycle(self.conn)
        self.assertEqual(len(lf), 1)
        self.assertEqual(lf[0]["state"], "live")
        self.assertIsNone(lf[0]["archive_id"])

    def test_rearchiving_previously_tombstoned_session_clears_tombstone(self):
        db.set_tombstone(self.conn, "local", "opencode", "ses_demo_001", deleted=True)
        self.assertEqual(db.list_lifecycle(self.conn)[0]["state"], "deleted")

        rec = db.create_archive(
            self.conn, self._sample_archive("ar_reborn"), self._sample_terminals()
        )
        lf = db.list_lifecycle(self.conn)[0]
        self.assertEqual(lf["state"], "archived")
        self.assertIsNone(lf["deleted_at"])
        self.assertEqual(lf["archive_id"], rec["id"])

    def test_create_archive_supersedes_older_archived_duplicate_for_same_session(self):
        db.create_archive(
            self.conn, self._sample_archive("ar_old"), self._sample_terminals()
        )
        db.create_archive(
            self.conn, self._sample_archive("ar_new"), self._sample_terminals()
        )
        active = db.list_archives(self.conn, state="archived")
        self.assertEqual([a["id"] for a in active], ["ar_new"])

    def test_rolling_cap_evicts_oldest_beyond_max_keep_and_handles_over_1000_rows(self):
        # Insert 1005 archives with max_keep=1002 to test BOTH >999 SQLite variable safety AND rolling eviction!
        for i in range(1005):
            arch = self._sample_archive(f"ar_{i:04d}")
            arch["archived_at"] = 1_700_000_000_000 + i * 1000
            terms = [
                {
                    "tab_id": "tb_demo",
                    "pane_key": "p1",
                    "cwd": "/repo",
                    "agent": "opencode",
                    "session_id": f"ses_{i:04d}",
                    "session_confidence": "exact",
                    "resume_cmd": ["opencode", "--session", f"ses_{i:04d}"],
                    "title": f"Task {i}",
                }
            ]
            db.create_archive(self.conn, arch, terms, max_keep=200)

        # Rolling cap keeps only newest 200 in 'archived' state
        active = db.list_archives(self.conn, state="archived")
        self.assertEqual(len(active), 200)
        self.assertEqual(active[0]["id"], "ar_1004")
        self.assertEqual(active[-1]["id"], "ar_0805")

        # Listing ALL 1005 rows without state filter must NOT crash with SQLite "too many SQL variables" (>999)
        all_rows = db.list_archives(self.conn)
        self.assertEqual(len(all_rows), 1005)

    def test_prune_archives_older_than_days_and_clear_all(self):
        now = db.now_ms()
        old_arch = self._sample_archive("ar_old40d")
        old_arch["archived_at"] = now - 40 * 86400 * 1000
        recent_arch = self._sample_archive("ar_recent2d")
        recent_arch["archived_at"] = now - 2 * 86400 * 1000

        t_old = self._sample_terminals()
        t_old[0]["session_id"] = "ses_old"
        t_new = self._sample_terminals()
        t_new[0]["session_id"] = "ses_new"

        db.create_archive(self.conn, old_arch, t_old)
        db.create_archive(self.conn, recent_arch, t_new)

        removed_30d = db.prune_archives(self.conn, older_than_days=30)
        self.assertEqual(removed_30d, 1)
        self.assertEqual(
            [a["id"] for a in db.list_archives(self.conn, state="archived")],
            ["ar_recent2d"],
        )

        removed_all = db.prune_archives(self.conn, older_than_days=None)
        self.assertEqual(removed_all, 1)
        self.assertEqual(db.list_archives(self.conn, state="archived"), [])


if __name__ == "__main__":
    unittest.main()
