import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { addressFor, buildSource, cronFromWeekly, cronRuns, newAlerts, weeklyFromCron } from "../mods/sched/logic.js";

const NOW = 1_798_460_000_000;
const read = (over = {}) => ({
  machine: "mini",
  online: true,
  clock: NOW / 1000,
  jobsRaw: JSON.stringify({ jobs: [{ id: "a", name: "A", notify: "err" }] }),
  stateRaw: JSON.stringify({ engine: { heartbeat: NOW / 1000 - 3 }, jobs: { a: { last_run: 100, last_status: "ok" } } }),
  ...over,
});

test("the two mods carry identical copies of the shared files", () => {
  for (const f of ["logic.js", "sources.js"]) {
    assert.equal(fs.readFileSync(`mods/sched/${f}`, "utf8"), fs.readFileSync(`mods/sched-entry/${f}`, "utf8"), f);
  }
});

test("a failed read keeps the last known jobs and says why", () => {
  const good = buildSource(read(), undefined, NOW);
  assert.equal(good.alive, true);
  const bad = buildSource({ machine: "mini", online: true, error: "timed out" }, good, NOW + 5000);
  assert.deepEqual(bad.jobs, good.jobs);
  assert.equal(bad.error, "timed out");
  assert.equal(bad.readAt, NOW);
  assert.match(buildSource(read({ jobsRaw: "{" }), good, NOW).error, /jobs\.json/);
});

test("engine liveness uses the machine's own clock", () => {
  const skewed = read({ clock: NOW / 1000 + 600, stateRaw: JSON.stringify({ engine: { heartbeat: NOW / 1000 + 597 } }) });
  assert.equal(buildSource(skewed, undefined, NOW).alive, true);
});

test("alerts fire once per new run, never on first sight, and respect notify", () => {
  const at = (last_run, last_status) => [buildSource(read({ stateRaw: JSON.stringify({ jobs: { a: { last_run, last_status, last_msg: "boom" } } }) }), undefined, NOW)];
  const first = newAlerts(at(100, "err"), {});
  assert.equal(first.alerts.length, 0);
  const second = newAlerts(at(200, "err"), first.seen);
  assert.deepEqual(second.alerts.map((a) => [a.machine, a.id, a.msg]), [["mini", "a", "boom"]]);
  assert.equal(newAlerts(at(200, "err"), second.seen).alerts.length, 0);
  assert.equal(newAlerts(at(300, "ok"), second.seen).alerts.length, 0);
});

test("an unreachable machine does not reset what was already seen", () => {
  const seen = { mini: { a: 100 } };
  const down = buildSource({ machine: "mini", online: false }, buildSource(read(), undefined, NOW), NOW);
  assert.deepEqual(newAlerts([down], seen), { alerts: [], seen });
});

test("addressFor gives the target machine an address it knows", () => {
  assert.equal(addressFor("mini", "mini/t36"), "t36");
  assert.equal(addressFor("mini", "t36"), "t36");
  assert.equal(addressFor("mini", "pro/t1"), null);
  assert.equal(addressFor(null, "mini/t36"), "mini/t36");
});

test("cronRuns follows the engine's rules", () => {
  const from = new Date(2026, 11, 28, 21, 0); // Monday
  const show = (expr, n) => cronRuns(expr, from, n).map((d) => `${d.getMonth() + 1}-${d.getDate()} ${d.getHours()}:${d.getMinutes()}`);
  assert.deepEqual(show("0 9 * * 1-5", 2), ["12-29 9:0", "12-30 9:0"]);
  assert.deepEqual(show("*/30 21 * * *", 2), ["12-28 21:30", "12-29 21:0"]);
  assert.deepEqual(show("0 0 1 * 0", 2), ["1-1 0:0", "1-3 0:0"]);
  assert.deepEqual(show("0 25 * * *", 1), []);
});

test("weekly schedules round-trip through cron", () => {
  assert.deepEqual(weeklyFromCron("30 9 * * 1-5"), { time: "09:30", days: [1, 2, 3, 4, 5] });
  assert.deepEqual(weeklyFromCron("0 3 * * *").days, [0, 1, 2, 3, 4, 5, 6]);
  assert.deepEqual(weeklyFromCron("0 3 * * 7").days, [0]);
  assert.equal(weeklyFromCron("40 8,13 * * *"), null);
  assert.equal(cronFromWeekly("9:30", [1, 2, 3, 4, 5]), "30 9 * * 1-5");
  assert.equal(cronFromWeekly("22:00", [0, 1, 2, 3, 4, 5, 6]), "0 22 * * *");
  assert.equal(cronFromWeekly("25:00", [1]), null);
});
