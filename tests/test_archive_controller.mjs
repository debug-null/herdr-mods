import test from "node:test";
import assert from "node:assert/strict";
import { buildRemoteSyncCommands, createController } from "../mods/archive/controller.js";

function makeHarness(overrides = {}) {
  let now = 1_700_000_000_000;
  const sharedMap = new Map();
  const runCalls = [];
  const hcCalls = [];
  const cliCalls = [];
  const notifications = [];

  let state = {
    machines: [{ name: null, layout: "ready" }],
    spaces: [
      {
        id: "sp1",
        name: "herdr-mods",
        named: true,
        folder: "/repo",
        machine: null,
        active: true,
        tabs: [
          { id: "tb1", index: 1, name: "work", named: true, active: true },
          { id: "tb2", index: 2, name: "docs", named: true, active: false },
        ],
      },
    ],
    panes: [
      { pane: "p1", terminal: "t1", tab: "tb1", cwd: "/repo", title: "OC" },
      { pane: "p2", terminal: "t2", tab: "tb1", cwd: "/repo", title: "zsh" },
      { pane: "p3", terminal: "t3", tab: "tb2", cwd: "/repo", title: "zsh" },
    ],
    terminals: [
      {
        address: "t1",
        state: "live",
        cwd: "/repo",
        labels: { "herdr.space": "sp1", "herdr.tab": "tb1", where: "herdr-mods / work" },
      },
      {
        address: "t2",
        state: "live",
        cwd: "/repo",
        labels: { "herdr.space": "sp1", "herdr.tab": "tb1", where: "herdr-mods / work" },
      },
      {
        address: "t3",
        state: "live",
        cwd: "/repo",
        labels: { "herdr.space": "sp1", "herdr.tab": "tb2", where: "herdr-mods / docs" },
      },
    ],
    hcDetails: {
      t1: {
        address: "t1",
        cwd: "/repo",
        foreground: { argv: ["opencode"], cwd: "/repo", name: "opencode", pid: 101 },
        records: { ses_1: { app: "opencode", state: "idle" } },
        status: { app: "opencode", state: "idle" },
        title: "OC",
      },
      t2: {
        address: "t2",
        cwd: "/repo",
        foreground: { argv: ["/bin/zsh", "-l"], cwd: "/repo", name: "zsh", pid: 102 },
        status: null,
        title: "zsh",
      },
    },
    resolvedByAddr: {
      t1: {
        address: "t1",
        agent: "opencode",
        session_id: "ses_1",
        session_confidence: "exact",
        transcript_path: null,
        cwd: "/repo",
        argv: ["opencode"],
        resume_cmd: ["opencode", "--session", "ses_1"],
        title: "OC",
        needs_confirm: false,
        confirm_reason: null,
      },
      t2: {
        address: "t2",
        agent: "shell",
        session_id: null,
        session_confidence: "none",
        transcript_path: null,
        cwd: "/repo",
        argv: ["/bin/zsh", "-l"],
        resume_cmd: null,
        title: "zsh",
        needs_confirm: false,
        confirm_reason: null,
      },
    },
    archivesDb: new Map(),
    commitShouldFail: false,
    closeKillsTerminals: true,
    nextSpawnIdx: 50,
  };

  const deps = {
    now: () => now,
    advanceTime: (ms) => {
      now += ms;
    },
    sleep: async (ms = 10) => {
      now += ms;
    },
    appHome: () => "/mock/herdr-app",
    machines: () => state.machines,
    spaces: () => state.spaces,
    panes: () => state.panes,
    terminals: () => state.terminals,
    shared: (k) => sharedMap.get(k) ?? null,
    setShared: (k, v) => {
      if (v === null || v === undefined) sharedMap.delete(k);
      else sharedMap.set(k, JSON.parse(JSON.stringify(v)));
    },
    notify: (n) => notifications.push(n),
    run: (name, args = {}) => {
      runCalls.push({ name, args });
      if (name === "tab.close" && state.closeKillsTerminals) {
        const closedPanes = state.panes.filter((p) => p.tab === args.id);
        for (const cp of closedPanes) {
          const tm = state.terminals.find((t) => t.address === cp.terminal);
          if (tm) tm.state = "exited";
        }
        state.panes = state.panes.filter((p) => p.tab !== args.id);
        for (const sp of state.spaces) {
          sp.tabs = sp.tabs.filter((t) => t.id !== args.id);
        }
      } else if (name === "pane.close" && state.closeKillsTerminals) {
        const cp = state.panes.find((p) => p.pane === args.pane);
        if (cp) {
          const tm = state.terminals.find((t) => t.address === cp.terminal);
          if (tm) tm.state = "exited";
          state.panes = state.panes.filter((p) => p.pane !== args.pane);
        }
      } else if (name === "space.close" && state.closeKillsTerminals) {
        const sp = state.spaces.find((s) => s.id === args.id);
        const tabIds = new Set((sp?.tabs || []).map((t) => t.id));
        for (const cp of state.panes.filter((p) => tabIds.has(p.tab))) {
          const tm = state.terminals.find((t) => t.address === cp.terminal);
          if (tm) tm.state = "exited";
        }
        state.panes = state.panes.filter((p) => !tabIds.has(p.tab));
        state.spaces = state.spaces.filter((s) => s.id !== args.id);
      } else if (name === "tab.rename") {
        for (const sp of state.spaces) {
          const tb = sp.tabs.find((t) => t.id === args.id);
          if (tb) {
            tb.name = args.name || String(tb.index);
            tb.named = Boolean(args.name);
            for (const p of state.panes.filter((x) => x.tab === tb.id)) {
              const tm = state.terminals.find((x) => x.address === p.terminal);
              if (tm) tm.labels.where = `${sp.name} / ${tb.name}`;
            }
          }
        }
      } else if (name === "space.rename") {
        const sp = state.spaces.find((s) => s.id === args.id);
        if (sp) {
          sp.name = args.name;
          sp.named = Boolean(args.name);
          for (const tb of sp.tabs) {
            for (const p of state.panes.filter((x) => x.tab === tb.id)) {
              const tm = state.terminals.find((x) => x.address === p.terminal);
              if (tm) tm.labels.where = `${sp.name} / ${tb.name}`;
            }
          }
        }
      } else if (name === "tab.move") {
        for (const sp of state.spaces) {
          const idx = sp.tabs.findIndex((t) => t.id === args.id);
          if (idx >= 0) {
            const [item] = sp.tabs.splice(idx, 1);
            sp.tabs.splice(Math.max(0, args.index - 1), 0, item);
            sp.tabs.forEach((t, i) => {
              t.index = i + 1;
            });
          }
        }
      }
    },
    hc: async (args) => {
      hcCalls.push(args);
      if (args[0] === "get") {
        const addr = args[1];
        const info = state.hcDetails[addr];
        if (!info) return { code: 1, stdout: "", stderr: "no such terminal" };
        return { code: 0, stdout: JSON.stringify(info), stderr: "" };
      }
      if (args[0] === "run") {
        const addr = `t${++state.nextSpawnIdx}`;
        let spaceId = "sp_new";
        let tabId = "tb_new";
        for (let i = 0; i < args.length; i++) {
          if (args[i] === "--label" && args[i + 1]?.startsWith("herdr.space=")) {
            spaceId = args[i + 1].slice("herdr.space=".length);
          }
          if (args[i] === "--label" && args[i + 1]?.startsWith("herdr.tab=")) {
            tabId = args[i + 1].slice("herdr.tab=".length);
          }
        }
        let sp = state.spaces.find((s) => s.id === spaceId);
        if (!sp) {
          sp = { id: spaceId, name: "auto", named: false, machine: null, tabs: [] };
          state.spaces.push(sp);
        }
        let tb = sp.tabs.find((t) => t.id === tabId);
        if (!tb) {
          tb = { id: tabId, index: sp.tabs.length + 1, name: String(sp.tabs.length + 1), named: false };
          sp.tabs.push(tb);
        }
        state.terminals.push({
          address: addr,
          state: "live",
          labels: { "herdr.space": spaceId, "herdr.tab": tabId, where: `${sp.name} / ${tb.name}` },
        });
        state.panes.push({ pane: `pane_${addr}`, terminal: addr, tab: tabId, cwd: "/repo", title: "sh" });
        return { code: 0, stdout: JSON.stringify({ address: addr }), stderr: "" };
      }
      if (args[0] === "send") {
        return { code: 0, stdout: "", stderr: "" };
      }
      return { code: 0, stdout: "{}", stderr: "" };
    },
    resolveTerminals: async (_machine, infos) =>
      infos.map((inf) => state.resolvedByAddr[inf.address] || {
        address: inf.address,
        agent: "shell",
        session_id: null,
        session_confidence: "none",
        cwd: inf.cwd,
        argv: null,
        resume_cmd: null,
        title: inf.title || "",
        needs_confirm: false,
        confirm_reason: null,
      }),
    cli: async (subargs, stdinJson = null) => {
      cliCalls.push({ subargs, stdinJson });
      const sub = subargs[0];
      if (sub === "commit") {
        if (state.commitShouldFail) {
          throw new Error("SQLITE_FULL: disk full");
        }
        const rec = {
          ...stdinJson.archive,
          id: stdinJson.archive.id || "ar_test_1",
          state: "archived",
          terminals: stdinJson.terminals.map((t, idx) => ({ id: idx + 1, restored_addr: null, ...t })),
        };
        state.archivesDb.set(rec.id, rec);
        return rec;
      }
      if (sub === "rollback") {
        state.archivesDb.delete(subargs[1]);
        return {};
      }
      if (sub === "show") {
        const rec = state.archivesDb.get(subargs[1]);
        if (!rec) throw new Error("not found");
        return JSON.parse(JSON.stringify(rec));
      }
      if (sub === "restore-start") {
        const rec = state.archivesDb.get(subargs[1]);
        if (rec) rec.state = "restoring";
        return {};
      }
      if (sub === "restore-addr") {
        const rowId = Number(subargs[1]);
        const addr = subargs[2];
        for (const rec of state.archivesDb.values()) {
          const t = rec.terminals.find((x) => x.id === rowId);
          if (t) t.restored_addr = addr;
        }
        return {};
      }
      if (sub === "restore-done") {
        const rec = state.archivesDb.get(subargs[1]);
        if (rec) rec.state = "restored";
        return {};
      }
      if (sub === "restore-fail") {
        const rec = state.archivesDb.get(subargs[1]);
        if (rec) rec.state = "archived";
        return {};
      }
      return {};
    },
    ...overrides,
  };

  return {
    ctrl: createController(deps),
    deps,
    state,
    sharedMap,
    runCalls,
    hcCalls,
    cliCalls,
    notifications,
  };
}

test("lock prevents concurrent moves and expires after 60s", async () => {
  const h = makeHarness();
  const order = [];

  const p1 = h.ctrl.enqueue("op1", async () => {
    order.push("start1");
    assert.ok(h.sharedMap.get("archive.lock"));
    await h.deps.sleep(50);
    order.push("end1");
    return "ok1";
  });
  const p2 = h.ctrl.enqueue("op2", async () => {
    order.push("start2");
    return "ok2";
  });

  await Promise.all([p1, p2]);
  assert.deepEqual(order, ["start1", "end1", "start2"]);
  assert.equal(h.sharedMap.get("archive.lock") ?? null, null);

  // Stale lock left by crashed window (>60s old) is reclaimed
  h.deps.setShared("archive.lock", { id: "crashed", owner: "dead", at: h.deps.now() - 61_000 });
  const res = await h.ctrl.enqueue("op3", async () => "reclaimed");
  assert.equal(res, "reclaimed");
});

test("planArchive does not acquire archive.lock while waiting for confirmation", async () => {
  const h = makeHarness();
  h.state.resolvedByAddr.t1.needs_confirm = true;
  h.state.resolvedByAddr.t1.confirm_reason = "智能体 opencode 处于 working 状态";

  const plan = await h.ctrl.planArchive("tab", "tb1");
  assert.equal(plan.warnings.length, 1);
  assert.equal(h.sharedMap.get("archive.lock") ?? null, null);
});

test("commitArchive does NOT close terminal if DB commit fails", async () => {
  const h = makeHarness();
  h.state.commitShouldFail = true;

  await assert.rejects(() => h.ctrl.archiveTarget("tab", "tb1", { force: true }), /SQLITE_FULL/);
  assert.equal(
    h.runCalls.some((c) => c.name.endsWith(".close")),
    false,
    "must never close terminals when SQLite commit fails",
  );
  assert.equal(h.state.terminals[0].state, "live");
});

test("commitArchive keeps DB record if close already sent and wait times out", async () => {
  const h = makeHarness({
    waitTimeoutSec: 0.5,
  });
  h.state.closeKillsTerminals = false; // Simulate slow remote where close hasn't killed terminal yet

  await assert.rejects(() => h.ctrl.archiveTarget("tab", "tb1", { force: true }), /timed out/i);
  assert.equal(
    h.runCalls.some((c) => c.name === "tab.close"),
    true,
  );
  assert.equal(h.state.archivesDb.size, 1, "archived record must be kept once close was sent");
  assert.equal(
    h.cliCalls.some((c) => c.subargs[0] === "rollback"),
    false,
  );
});

test("restoreArchive skips already-live restored_addr on retry (no double spawn)", async () => {
  const h = makeHarness();
  h.state.archivesDb.set("ar_retry", {
    id: "ar_retry",
    kind: "tab",
    machine: null,
    space_id: "sp1",
    space_name: "herdr-mods",
    space_named: true,
    tab_id: "tb_rest",
    tab_name: "restored-work",
    tab_named: true,
    tab_order: 1,
    title: "herdr-mods · restored-work",
    state: "archived",
    terminals: [
      {
        id: 1,
        tab_id: "tb_rest",
        tab_name: "restored-work",
        tab_named: true,
        tab_order: 1,
        pane_key: "p1",
        cwd: "/repo",
        agent: "opencode",
        session_id: "ses_1",
        session_confidence: "exact",
        resume_cmd: ["opencode", "--session", "ses_1"],
        restored_addr: "t_already_live",
      },
      {
        id: 2,
        tab_id: "tb_rest",
        tab_name: "restored-work",
        tab_named: true,
        tab_order: 1,
        pane_key: "p2",
        cwd: "/repo",
        agent: "shell",
        session_id: null,
        session_confidence: "none",
        resume_cmd: null,
        restored_addr: null,
      },
    ],
  });
  // First terminal was already spawned before failure and is still live
  h.state.spaces[0].tabs.push({
    id: "tb_rest",
    index: 3,
    name: "3",
    named: false,
  });
  h.state.terminals.push({
    address: "t_already_live",
    state: "live",
    labels: { "herdr.space": "sp1", "herdr.tab": "tb_rest", where: "herdr-mods / 3" },
  });
  h.state.panes.push({
    pane: "p_live",
    terminal: "t_already_live",
    tab: "tb_rest",
    cwd: "/repo",
    title: "OC",
  });

  await h.ctrl.restoreArchive("ar_retry");

  const runSpawns = h.hcCalls.filter((c) => c[0] === "run");
  assert.equal(runSpawns.length, 1, "must only spawn the 2nd terminal, skipping already-live 1st");
  assert.equal(h.state.archivesDb.get("ar_retry").state, "restored");
});

test("restoreArchive for kind=pane into existing tab does NOT rename or move tab", async () => {
  const h = makeHarness();
  // User renamed tb1 from "work" to "renamed-by-user" after archiving one pane
  h.state.spaces[0].tabs[0].name = "renamed-by-user";
  h.state.terminals[0].labels.where = "herdr-mods / renamed-by-user";
  h.state.terminals[1].labels.where = "herdr-mods / renamed-by-user";

  h.state.archivesDb.set("ar_pane1", {
    id: "ar_pane1",
    kind: "pane",
    machine: null,
    space_id: "sp1",
    space_name: "herdr-mods",
    space_named: true,
    tab_id: "tb1",
    tab_name: "work",
    tab_named: true,
    tab_order: 0,
    title: "herdr-mods · work · OC",
    state: "archived",
    terminals: [
      {
        id: 10,
        tab_id: "tb1",
        tab_name: "work",
        tab_named: true,
        tab_order: 0,
        pane_key: "p_old",
        cwd: "/repo",
        agent: "opencode",
        session_id: "ses_pane",
        session_confidence: "exact",
        resume_cmd: ["opencode", "--session", "ses_pane"],
        restored_addr: null,
      },
    ],
  });

  await h.ctrl.restoreArchive("ar_pane1");

  assert.equal(
    h.runCalls.some((c) => c.name === "tab.rename" || c.name === "tab.move" || c.name === "space.rename"),
    false,
    "restoring a pane into an existing tab must never rename or move that tab/space",
  );
  assert.equal(h.state.spaces[0].tabs[0].name, "renamed-by-user");
});

test("restoreArchive for kind=pane when original tab gone creates new tab in original space", async () => {
  const h = makeHarness();
  h.state.archivesDb.set("ar_pane2", {
    id: "ar_pane2",
    kind: "pane",
    machine: null,
    space_id: "sp1",
    space_name: "herdr-mods",
    space_named: true,
    tab_id: "tb_closed_earlier",
    tab_name: "old-feature",
    tab_named: true,
    tab_order: 1,
    title: "herdr-mods · old-feature · OC",
    state: "archived",
    terminals: [
      {
        id: 11,
        tab_id: "tb_closed_earlier",
        tab_name: "old-feature",
        tab_named: true,
        tab_order: 1,
        pane_key: "p_old",
        cwd: "/repo",
        agent: "opencode",
        session_id: "ses_pane2",
        session_confidence: "exact",
        resume_cmd: ["opencode", "--session", "ses_pane2"],
        restored_addr: null,
      },
    ],
  });

  await h.ctrl.restoreArchive("ar_pane2");

  const runSpawns = h.hcCalls.filter((c) => c[0] === "run");
  assert.equal(runSpawns.length, 1);
  // Space existed so space.rename must NOT be called, while new tab existed=false gets named
  assert.equal(
    h.runCalls.some((c) => c.name === "space.rename"),
    false,
  );
  assert.equal(
    h.runCalls.some((c) => c.name === "tab.rename" && c.args.name === "old-feature"),
    true,
  );
});

test("syncLiveCache does not memoize fallback shell when resolveTerminals rejects", async () => {
  let shouldFail = true;
  const h = makeHarness({
    resolveTerminals: async (_m, infos) => {
      if (shouldFail) throw new Error("transient remote failure");
      return infos.map((inf) => ({
        address: inf.address,
        agent: inf.address === "t1" ? "opencode" : "shell",
        session_id: inf.address === "t1" ? "ses_1" : null,
        session_confidence: inf.address === "t1" ? "exact" : "none",
        cwd: "/repo",
      }));
    },
  });

  await h.ctrl.syncLiveCache();
  assert.equal(h.sharedMap.get("archive.live")?.t1, undefined);

  shouldFail = false;
  const live = await h.ctrl.syncLiveCache();
  assert.equal(live.t1.agent, "opencode");
  assert.equal(live.t1.session_id, "ses_1");
});

test("restoreArchive refuses already-restored or discarded archive", async () => {
  const h = makeHarness();
  h.state.archivesDb.set("ar_done", {
    id: "ar_done",
    kind: "tab",
    machine: null,
    space_id: "sp1",
    space_name: "herdr-mods",
    title: "already restored",
    state: "restored",
    terminals: [],
  });
  h.state.archivesDb.set("ar_disc", {
    id: "ar_disc",
    kind: "tab",
    machine: null,
    space_id: "sp1",
    space_name: "herdr-mods",
    title: "discarded",
    state: "discarded",
    terminals: [],
  });

  await assert.rejects(() => h.ctrl.restoreArchive("ar_done"), /已恢复/);
  await assert.rejects(() => h.ctrl.restoreArchive("ar_disc"), /已丢弃/);
  assert.equal(h.hcCalls.filter((c) => c[0] === "run").length, 0);
});

test("buildRemoteSyncCommands supports both Linux and macOS sha256 and base64 flags", () => {
  const cmds = buildRemoteSyncCommands('"$HOME/.config/herdr-app/archive/resolve.py"', "YWJj");
  assert.match(cmds.hashCmd, /sha256sum/);
  assert.match(cmds.hashCmd, /shasum -a 256/);
  assert.match(cmds.writeCmd, /base64 -d/);
});

test("smartClose skips DB archive for plain empty shell tab, but auto-archives agent tab", async () => {
  const h = makeHarness();

  // tb2 only has t3 (plain zsh shell, never ran an agent) -> closes directly without archiving
  h.state.hcDetails.t3 = {
    address: "t3",
    cwd: "/repo",
    foreground: { argv: ["/bin/zsh", "-l"], cwd: "/repo", name: "zsh", pid: 103 },
    status: null,
    title: "zsh",
  };
  const emptyRes = await h.ctrl.smartClose("tab", "tb2");
  assert.equal(emptyRes.archived, false);
  assert.equal(h.state.archivesDb.size, 0, "plain shell close must not pollute archives DB");
  assert.equal(
    h.runCalls.some((c) => c.name === "tab.close" && c.args.id === "tb2"),
    true,
  );

  // tb1 has t1 (opencode ses_1) -> smartClose automatically archives it before closing
  const agentRes = await h.ctrl.smartClose("tab", "tb1");
  assert.equal(agentRes.archived, true);
  assert.equal(h.state.archivesDb.size, 1);
  const saved = [...h.state.archivesDb.values()][0];
  assert.equal(saved.terminals[0].session_id, "ses_1");
});

test("smartClose preserves sticky agent session after user /exits agent back to zsh", async () => {
  const h = makeHarness();
  h.state.hcDetails.t3 = {
    address: "t3",
    cwd: "/repo",
    foreground: { argv: ["/bin/zsh", "-l"], cwd: "/repo", name: "zsh", pid: 103 },
    status: null,
    title: "zsh",
  };

  // 1. While agent is running in t1, syncLiveCache records sticky snapshot
  await h.ctrl.syncLiveCache();

  // 2. User types /exit in opencode -> t1 foreground returns to plain zsh!
  h.state.hcDetails.t1 = {
    address: "t1",
    cwd: "/repo",
    foreground: { argv: ["/bin/zsh", "-l"], cwd: "/repo", name: "zsh", pid: 101 },
    status: null,
    title: "zsh",
  };
  h.state.resolvedByAddr.t1 = {
    address: "t1",
    agent: "shell",
    session_id: null,
    session_confidence: "none",
    cwd: "/repo",
    argv: ["/bin/zsh", "-l"],
    resume_cmd: null,
    title: "zsh",
    needs_confirm: false,
    confirm_reason: null,
  };

  // 3. User presses Cmd+W on tb1 -> sticky agent session is recovered and auto-archived!
  const res = await h.ctrl.smartClose("tab", "tb1");
  assert.equal(res.archived, true);
  const saved = [...h.state.archivesDb.values()][0];
  const t1Saved = saved.terminals.find((t) => t.pane_key === "p1");
  assert.equal(t1Saved.agent, "opencode");
  assert.equal(t1Saved.session_id, "ses_1");
  assert.deepEqual(t1Saved.resume_cmd, ["opencode", "--session", "ses_1"]);
});

test("syncLiveCache passively auto-archives tracked agent terminal closed externally (Ctrl+D / pane X)", async () => {
  const h = makeHarness();
  h.state.hcDetails.t3 = {
    address: "t3",
    cwd: "/repo",
    foreground: { argv: ["/bin/zsh", "-l"], cwd: "/repo", name: "zsh", pid: 103 },
    status: null,
    title: "zsh",
  };

  // 1. Track live terminals (t1 has opencode ses_1)
  await h.ctrl.syncLiveCache();
  assert.equal(h.state.archivesDb.size, 0);

  // 2. External close (e.g. user clicked shipped Pane Header X or typed Ctrl+D, bypassing smartClose)
  h.state.terminals.find((t) => t.address === "t1").state = "finished";
  h.state.panes = h.state.panes.filter((p) => p.terminal !== "t1");

  // 3. Next syncLiveCache reaps the exited agent pane into SQLite automatically
  await h.ctrl.syncLiveCache();
  assert.equal(h.state.archivesDb.size, 1);
  const reaped = [...h.state.archivesDb.values()][0];
  assert.equal(reaped.terminals[0].agent, "opencode");
  assert.equal(reaped.terminals[0].session_id, "ses_1");
});

test("smartClose plain-closes 0-turn agent screen with no session_id yet (no blank-session junk)", async () => {
  const h = makeHarness();
  h.state.hcDetails.t3 = {
    address: "t3",
    cwd: "/repo",
    foreground: { argv: ["opencode"], cwd: "/repo", name: "opencode", pid: 109 },
    status: { app: "opencode", state: "idle" },
    title: "OpenCode",
  };
  h.state.resolvedByAddr.t3 = {
    address: "t3",
    agent: "opencode",
    session_id: null,
    session_confidence: "none",
    cwd: "/repo",
    argv: ["opencode"],
    resume_cmd: ["opencode"],
    title: "OpenCode",
    needs_confirm: false,
    confirm_reason: null,
  };

  const res = await h.ctrl.smartClose("tab", "tb2");
  assert.equal(res.archived, false);
  assert.equal(h.state.archivesDb.size, 0);
});

test("smartClose recovers sticky session_id when idle agent clears hc records", async () => {
  const h = makeHarness();
  // 1. Agent was observed while working (records had ses_1)
  await h.ctrl.syncLiveCache();

  // 2. Agent goes idle and clears records -> resolveTerminals now returns agent=opencode, session_id=null
  h.state.resolvedByAddr.t1 = {
    address: "t1",
    agent: "opencode",
    session_id: null,
    session_confidence: "none",
    cwd: "/repo",
    argv: ["opencode"],
    resume_cmd: ["opencode"],
    title: "OC | Task finished",
    needs_confirm: false,
    confirm_reason: null,
  };

  // 3. User presses Cmd+W -> sticky session_id ses_1 is preserved!
  const res = await h.ctrl.smartClose("tab", "tb1");
  assert.equal(res.archived, true);
  const saved = [...h.state.archivesDb.values()][0];
  assert.equal(saved.terminals[0].session_id, "ses_1");
  assert.deepEqual(saved.terminals[0].resume_cmd, ["opencode", "--session", "ses_1"]);
});

test("syncLiveCache auto-archives immediately when agent exits back to zsh (/exit) even while terminal stays open, and closing leftover zsh later does not duplicate", async () => {
  const h = makeHarness();
  h.state.hcDetails.t3 = {
    address: "t3",
    cwd: "/repo",
    foreground: { argv: ["/bin/zsh", "-l"], cwd: "/repo", name: "zsh", pid: 103 },
    status: null,
    title: "zsh",
  };

  // 1. t1 is running opencode (ses_1)
  await h.ctrl.syncLiveCache();
  assert.equal(h.state.archivesDb.size, 0);

  // 2. User types /exit inside opencode -> t1 stays live, foreground is now zsh!
  h.state.hcDetails.t1 = {
    address: "t1",
    cwd: "/repo",
    foreground: { argv: ["/bin/zsh", "-l"], cwd: "/repo", name: "zsh", pid: 101 },
    status: null,
    title: "OC | Task finished",
  };
  h.state.resolvedByAddr.t1 = {
    address: "t1",
    agent: "shell",
    session_id: null,
    session_confidence: "none",
    cwd: "/repo",
    argv: ["/bin/zsh", "-l"],
    resume_cmd: null,
    title: "OC | Task finished",
    needs_confirm: false,
    confirm_reason: null,
  };
  // Simulate terminal status change triggering syncLiveCache
  h.state.terminals.find((t) => t.address === "t1").status = null;

  await h.ctrl.syncLiveCache();

  // Immediately archived into DB even though t1 zsh is still open!
  assert.equal(h.state.archivesDb.size, 1);
  const autoSaved = [...h.state.archivesDb.values()][0];
  assert.equal(autoSaved.terminals[0].agent, "opencode");
  assert.equal(autoSaved.terminals[0].session_id, "ses_1");

  // 3. Later, user presses Cmd+W on tb1 (which now only has plain zsh t1 & t2) -> plain close, NO duplicate archive!
  const closeRes = await h.ctrl.smartClose("tab", "tb1");
  assert.equal(closeRes.archived, false);
  assert.equal(h.state.archivesDb.size, 1, "must not double-archive when closing leftover zsh");
});

test("syncLiveCache tracks bot terminals like real work: they live in a real tab", async () => {
  const h = makeHarness();
  h.state.spaces.push({
    id: "sp_bots",
    name: "幕僚长",
    named: true,
    folder: "/mock/bots/chief",
    machine: null,
    active: false,
    tabs: [{ id: "tb_bots", index: 1, name: "主对话", named: true, active: true }],
  });
  h.state.terminals.push({
    address: "t_bot",
    state: "live",
    cwd: "/mock/bots/chief",
    labels: { "herdr.bot": "chief", "herdr.space": "sp_bots", "herdr.tab": "tb_bots" },
  });
  h.state.panes.push({
    pane: "p_bot",
    terminal: "t_bot",
    tab: "tb_bots",
    cwd: "/mock/bots/chief",
    title: "OC | Bot Chat",
  });
  h.state.hcDetails.t_bot = {
    address: "t_bot",
    cwd: "/mock/bots/chief",
    foreground: { argv: ["opencode"], cwd: "/mock/bots/chief", name: "opencode", pid: 777 },
    records: { ses_bot_99: { app: "opencode", state: "idle" } },
    status: { app: "opencode", state: "idle" },
    title: "OC | Bot Chat",
  };
  h.state.resolvedByAddr.t_bot = {
    address: "t_bot",
    agent: "opencode",
    session_id: "ses_bot_99",
    session_confidence: "exact",
    cwd: "/mock/bots/chief",
    argv: ["opencode"],
    resume_cmd: ["opencode", "--session", "ses_bot_99"],
    title: "OC | Bot Chat",
    needs_confirm: false,
    confirm_reason: null,
  };

  const live = await h.ctrl.syncLiveCache();
  assert.ok(live.t_bot, "a bot terminal lives in a real tab and must be tracked");
  assert.equal(live.t_bot.agent, "opencode");

  // The agent exits -> its pane is closed and the work is archived like any other.
  h.state.terminals.find((t) => t.address === "t_bot").state = "finished";
  h.state.panes = h.state.panes.filter((p) => p.terminal !== "t_bot");
  await h.ctrl.syncLiveCache();
  assert.equal(h.state.archivesDb.size, 1, "bot work is real work and belongs in the Archive Shelf");
});







