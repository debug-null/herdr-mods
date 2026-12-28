import importlib.machinery
import importlib.util
import json
import os
import subprocess
import sys
import tempfile
import time
import unittest

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))


def load_engine(folder):
    path = os.path.join(ROOT, "sched", "engine.py")
    spec = importlib.util.spec_from_file_location("sched_engine_test", path)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    mod.DIR = folder
    for name, file in (("JOBS_FILE", "jobs.json"), ("STATE_FILE", "state.json"),
                       ("LOG_FILE", "engine.log"), ("RUNNOW_FILE", "run-now"), ("RUNS_DIR", "runs")):
        setattr(mod, name, os.path.join(folder, file))
    mod.log = lambda _msg: None
    return mod


class EngineTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.dir = self.tmp.name
        self.e = load_engine(self.dir)

    def job(self, cmd, **kw):
        return {"id": "a", "schedule": {"every_min": 30}, "action": {"type": "exec", "cmd": cmd, "cwd": self.dir}, **kw}

    def test_timeout_kills_grandchildren_and_keeps_partial_output(self):
        t = time.time()
        rc, out = self.e.act_exec(self.job("echo before; sleep 30 & wait")["action"], {"timeout_sec": 0.5})
        self.assertLess(time.time() - t, 5)
        self.assertEqual(rc, 124)
        self.assertIn("before", out)
        self.assertIn("timeout after 0.5s", out)

    def test_long_output_is_kept_whole_and_pruned_with_history(self):
        for _ in range(self.e.HISTORY_CAP + 2):
            self.e.fire(self.job("printf 'HEAD'; head -c 5000 /dev/zero | tr '\\\\0' x"))
        hist = self.e._state["jobs"]["a"]["history"]
        self.assertEqual(len(hist), self.e.HISTORY_CAP)
        self.assertEqual(len(hist[0]["msg"]), self.e.MSG_CAP)
        self.assertEqual(hist[0]["output_len"], 5004)
        with open(os.path.join(self.e.RUNS_DIR, hist[0]["output"])) as f:
            self.assertTrue(f.read().startswith("HEAD"))
        self.assertEqual(set(os.listdir(self.e.RUNS_DIR)), {h["output"] for h in hist})

    def test_restart_keeps_history_without_catching_up(self):
        key = json.dumps({"cron": "0 3 * * *"}, sort_keys=True)
        with open(self.e.STATE_FILE, "w") as f:
            json.dump({"jobs": {"a": {"sched_key": key, "next_run": 1, "running": True, "run_count": 7,
                                      "history": [{"ts": 1, "status": "ok"}]}}}, f)
        self.e.restore_state()
        st = self.e._state["jobs"]["a"]
        self.assertEqual(st["run_count"], 7)
        self.assertEqual(len(st["history"]), 1)
        self.assertFalse(st["running"])
        self.assertGreater(st["next_run"], time.time())

    def test_find_hc_falls_back_to_herdr_core(self):
        binary = os.path.join(self.dir, "herdr-core")
        with open(binary, "w") as f:
            f.write("#!/bin/sh\n")
        os.chmod(binary, 0o755)
        old = dict(os.environ)
        self.addCleanup(lambda: (os.environ.clear(), os.environ.update(old)))
        os.environ.pop("HC_BIN", None)
        os.environ["PATH"] = self.dir
        self.assertEqual(self.e.find_hc(), binary)


class CliTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.cli = os.path.join(self.tmp.name, "sched")
        with open(os.path.join(ROOT, "sched", "sched")) as src, open(self.cli, "w") as dst:
            dst.write(src.read())

    def run_cli(self, *args):
        return subprocess.run([sys.executable, self.cli, *args], capture_output=True, text=True)

    def jobs(self):
        with open(os.path.join(self.tmp.name, "jobs.json")) as f:
            return json.load(f)["jobs"]

    def test_upsert_replaces_but_new_never_does(self):
        self.run_cli("upsert", "--json", '{"id":"x","name":"one"}')
        self.run_cli("upsert", "--json", '{"id":"x","name":"two"}')
        self.assertEqual([j["name"] for j in self.jobs()], ["two"])
        r = self.run_cli("upsert", "--new", "--json", '{"id":"x","name":"three"}')
        self.assertNotEqual(r.stdout.strip(), "x")
        self.assertEqual([j["name"] for j in self.jobs()], ["two", "three"])

    def test_machine_rejects_flags_that_mean_this_computer(self):
        for flag in ("--self", "--here"):
            r = self.run_cli("add", "--machine", "m", "--in", "5", flag, "--text", "hi")
            self.assertNotEqual(r.returncode, 0)
            self.assertIn(flag, r.stderr)


if __name__ == "__main__":
    unittest.main()
