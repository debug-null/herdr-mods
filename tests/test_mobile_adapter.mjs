import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  HerdrAdapter,
  isInternalTerminal,
  normalizeStatus,
  resolveGroupName,
  resolveTerminalTitle,
  topicOf,
} from "../mobile/herdr_adapter.mjs";

test("title, status, group, and internal terminal helpers behave accurately", () => {
  assert.deepEqual(normalizeStatus({ state: "done", app: "devin", msg: "Devin finished" }), {
    state: "done",
    app: "devin",
    msg: "Devin finished",
  });
  assert.deepEqual(normalizeStatus("working"), { state: "working", app: "", msg: "" });
  assert.deepEqual(normalizeStatus(undefined), { state: "", app: "", msg: "" });

  assert.equal(topicOf("devin: 了解本项目"), "了解本项目");
  assert.equal(topicOf("OC | 鉴权结论"), "鉴权结论");
  assert.equal(topicOf("devin"), "");

  assert.equal(
    resolveTerminalTitle({
      address: "t3d",
      title: "devin: 了解本项目",
      labels: { where: "tianji / 1" },
    }),
    "devin: 了解本项目",
  );
  assert.equal(
    resolveTerminalTitle({
      address: "t4q",
      title: "",
      agent: "antigravity",
      labels: { where: "herdr-mods / 1" },
    }),
    "antigravity · herdr-mods / 1",
  );
  assert.equal(
    resolveTerminalTitle({
      address: "t61",
      title: "devin: something",
      labels: { "herdr.bot_title": "查最新分支" },
    }),
    "查最新分支",
  );
  assert.equal(
    resolveGroupName({ cwd: "/Users/user/company/tianji", labels: { where: "tianji / 1" } }),
    "tianji",
  );
  assert.equal(
    isInternalTerminal({ name: "sched-engine", cwd: "/Users/user/.config/herdr-app/sched", labels: {} }),
    true,
  );
  assert.equal(
    isInternalTerminal({ name: null, cwd: "/Users/user/company/tianji", labels: { "herdr.space": "sp1" } }),
    false,
  );
});

test("HerdrAdapter enriches ls --json summaries with get --json details", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-adapter-test-"));
  const botsDir = path.join(dir, "bots");
  fs.mkdirSync(botsDir, { recursive: true });
  const fakeBotCli = path.join(botsDir, "bot");
  fs.writeFileSync(fakeBotCli, "");

  const lsList = [
    { address: "t3d", agent: "devin", cwd: "/Users/user/company/tianji", state: "live", status: "done", where: "tianji / 1" },
    { address: "t3n", agent: "python3", cwd: "/Users/user/.config/herdr-app/sched", name: "sched-engine", state: "live" },
    { address: "t4q", agent: "antigravity", cwd: "/Users/user/github/herdr-mods", state: "live", status: "working", where: "herdr-mods / 1" },
    { address: "t4z", agent: "devin", cwd: "/Users/user/.config/herdr-app/bots/inspector", state: "live", status: "done", where: "代码巡检员 / 主对话" },
  ];
  const details = {
    t3d: {
      address: "t3d",
      cwd: "/Users/user/company/tianji",
      state: "live",
      title: "devin: 了解本项目",
      status: { app: "devin", msg: "Devin finished", state: "done" },
      foreground: { name: "devin" },
      labels: { "herdr.space": "sp1", where: "tianji / 1" },
    },
    t3n: {
      address: "t3n",
      name: "sched-engine",
      cwd: "/Users/user/.config/herdr-app/sched",
      state: "live",
      title: "",
      status: null,
      foreground: { name: "python3" },
      labels: {},
    },
    t4q: {
      address: "t4q",
      cwd: "/Users/user/github/herdr-mods",
      state: "live",
      title: "",
      status: { app: "antigravity", msg: "", state: "working" },
      foreground: { name: "antigravity" },
      labels: { "herdr.space": "sp2", where: "herdr-mods / 1" },
    },
    t4z: {
      address: "t4z",
      cwd: "/Users/user/.config/herdr-app/bots/inspector",
      state: "live",
      title: "devin: 介绍助手能做什么",
      status: { app: "devin", msg: "Devin finished", state: "done" },
      foreground: { name: "devin" },
      labels: { "herdr.bot": "inspector", "herdr.bot_chat": "home-inspector", "herdr.space": "sp3", where: "代码巡检员 / 主对话" },
    },
  };

  const adapter = new HerdrAdapter({
    appHome: dir,
    botCli: fakeBotCli,
    async execFn(bin, args) {
      if (args[0] === "ls") return { stdout: JSON.stringify(lsList), stderr: "" };
      if (args[0] === "get") return { stdout: JSON.stringify(details[args[1]]), stderr: "" };
      if (args[1] === "bundle") {
        return {
          stdout: JSON.stringify({
            bots: [{ id: "inspector", name: "代码巡检员", agent: "devin", active_chat: { title: "主对话" } }],
          }),
          stderr: "",
        };
      }
      if (args[1] === "events") return { stdout: "[]", stderr: "" };
      return { stdout: "", stderr: "" };
    },
  });

  try {
    const snap = await adapter.getSnapshot();

    // Internal sched-engine is filtered out
    assert.equal(snap.terminals.some((t) => t.address === "t3n"), false);

    // Bot matched via enriched labels
    const bot = snap.bots.find((b) => b.id === "inspector");
    assert.ok(bot);
    assert.equal(bot.online, true);
    assert.equal(bot.address, "t4z");
    assert.equal(bot.status, "done");
    assert.equal(bot.topic, "介绍助手能做什么");
    assert.equal(bot.statusMsg, "Devin finished");

    // Project terminals have real titles, normalized statuses, and space groups
    const t3d = snap.terminals.find((t) => t.address === "t3d");
    assert.equal(t3d.title, "devin: 了解本项目");
    assert.equal(t3d.group, "tianji");
    assert.equal(t3d.status, "done");
    assert.equal(t3d.app, "devin");

    const t4q = snap.terminals.find((t) => t.address === "t4q");
    assert.equal(t4q.title, "antigravity · herdr-mods / 1");
    assert.equal(t4q.group, "herdr-mods");
    assert.equal(t4q.status, "working");

    // readScreen header uses enriched title
    const screen = await adapter.readScreen("t3d", 20);
    assert.equal(screen.terminal.title, "devin: 了解本项目");
    assert.equal(screen.terminal.status, "done");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
