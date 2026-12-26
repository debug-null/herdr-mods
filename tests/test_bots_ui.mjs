import test from "node:test";
import assert from "node:assert/strict";
import {
  BOT_AGENT_CATALOG,
  MASCOT_CODES,
  RIBBON,
  RIBBON_NODE_ID,
  SHELF,
  agentLeft,
  botView,
  homeTerminal,
  lastOutput,
  linkedBot,
  mascotPath,
  ribbonHeight,
  shelfHeight,
  sideTasks,
  topicOf,
} from "../mods/bots/helpers.js";
import {
  appendMemoryFact,
  parseMemoryFactMeta,
  parseMemoryFacts,
  removeMemoryFactByIndex,
} from "../mods/bots/memory.js";

const NOW = 1_798_205_000_000;

const BOT = { id: "chief", name: "幕僚长", role: "统筹与把关" };
const HOME = {
  address: "t10",
  state: "live",
  labels: { "herdr.bot": "chief", "herdr.bot_chat": "home-chief" },
};

test("mascotPath resolves only codes from the mascot catalog", () => {
  for (const code of MASCOT_CODES) {
    assert.equal(mascotPath(`mascot:${code}`), `mods/bots/mascots/${code}.svg`, code);
  }
  assert.equal(mascotPath("mascot:Z9"), null);
  assert.equal(mascotPath("mascot:n1"), null);
  assert.equal(mascotPath("crown"), null);
  assert.equal(mascotPath(""), null);
  assert.equal(mascotPath(null), null);
  assert.ok(BOT_AGENT_CATALOG.some((a) => a.id === "opencode"));
});

test("linkedBot returns the id while fresh and null once the 30-minute TTL passed", () => {
  assert.equal(linkedBot(`chief@${NOW - 1000}`, NOW), "chief");
  assert.equal(linkedBot(`chief@${NOW}`, NOW), "chief");
  assert.equal(linkedBot(`chief@${NOW - 30 * 60 * 1000}`, NOW), null);
  assert.equal(linkedBot("chief", NOW), null);
  assert.equal(linkedBot("chief@abc", NOW), null);
  assert.equal(linkedBot("", NOW), null);
  assert.equal(linkedBot(null, NOW), null);
});

test("homeTerminal only accepts the bot's live main-chat terminal", () => {
  const terms = [
    { address: "t-dead", state: "finished", labels: { "herdr.bot": "chief" } },
    {
      address: "t-topic",
      state: "live",
      labels: { "herdr.bot": "chief", "herdr.bot_chat": "ch-chief-1" },
    },
    { address: "t-other", state: "live", labels: { "herdr.bot": "other" } },
    {
      address: "t-home",
      state: "live",
      labels: { "herdr.bot": "chief", "herdr.bot_chat": "home-chief" },
    },
  ];
  assert.equal(homeTerminal(terms, "chief").address, "t-home");
  // a side-topic terminal never counts as the home terminal
  assert.equal(homeTerminal(terms.slice(0, 3), "chief"), null);
  assert.equal(homeTerminal(terms, "nobody"), null);
  // older terminals may carry no chat label at all and still count
  assert.equal(
    homeTerminal([{ address: "t0", state: "live", labels: { "herdr.bot": "eng" } }], "eng")
      .address,
    "t0",
  );
});

test("agentLeft is true only when the foreground is a bare shell with no status", () => {
  assert.equal(agentLeft({ program: "zsh" }), true);
  assert.equal(agentLeft({ program: { name: "bash" } }), true);
  assert.equal(agentLeft({ agent: "fish" }), true);
  assert.equal(agentLeft({ program: "opencode" }), false);
  assert.equal(agentLeft({ program: "zsh", status: { state: "working" } }), false);
  assert.equal(agentLeft({ program: "zsh", status: "idle" }), false);
  assert.equal(agentLeft(null), false);
});

test("sideTasks keeps owner terminals, derives needs/working/done and orders them", () => {
  const terms = [
    { address: "t-done", state: "live", labels: { "herdr.bot_owner": "chief", "herdr.bot_title": "旧任务", "herdr.bot_state": "done" }, created_ms: 10 },
    { address: "t-work", state: "live", status: { state: "working" }, labels: { "herdr.bot_owner": "chief" }, created_ms: 50 },
    { address: "t-block", state: "live", status: { state: "blocked" }, labels: { "herdr.bot_owner": "chief", "herdr.bot_title": "查日志" }, created_ms: 30 },
    { address: "t-trust", state: "live", labels: { "herdr.bot_owner": "chief", "herdr.bot_state": "trust" }, created_ms: 40 },
    { address: "t-idle", state: "live", status: { state: "idle" }, labels: { "herdr.bot_owner": "chief" }, created_ms: 20 },
    // a stale "blocked" mark loses to a live working status
    { address: "t-stale-mark", state: "live", status: { state: "working" }, labels: { "herdr.bot_owner": "chief", "herdr.bot_state": "blocked" }, created_ms: 60 },
    { address: "t-other", state: "live", labels: { "herdr.bot_owner": "eng" } },
    { address: "t-dead", state: "finished", labels: { "herdr.bot_owner": "chief" } },
  ];
  const tasks = sideTasks(terms, "chief");
  assert.deepEqual(
    tasks.map((x) => x.address),
    ["t-trust", "t-block", "t-stale-mark", "t-work", "t-idle", "t-done"],
  );
  const byAddr = Object.fromEntries(tasks.map((x) => [x.address, x]));
  assert.equal(byAddr["t-trust"].state, "needs");
  assert.equal(byAddr["t-trust"].trust, true);
  assert.equal(byAddr["t-trust"].reported, false);
  assert.equal(byAddr["t-block"].state, "needs");
  assert.equal(byAddr["t-block"].title, "查日志");
  assert.equal(byAddr["t-stale-mark"].state, "working");
  assert.equal(byAddr["t-work"].state, "working");
  assert.equal(byAddr["t-work"].title, "支线");
  assert.equal(byAddr["t-idle"].state, "done");
  assert.equal(byAddr["t-idle"].reported, false);
  assert.equal(byAddr["t-done"].state, "done");
  assert.equal(byAddr["t-done"].reported, true);
});

test("topicOf strips agent prefixes and rejects bare agent names", () => {
  assert.equal(topicOf("devin: 查看提交"), "查看提交");
  assert.equal(topicOf("OC | 鉴权结论"), "鉴权结论");
  assert.equal(topicOf("opencode- 修 bug"), "修 bug");
  assert.equal(topicOf("pi · 计划"), "计划");
  assert.equal(topicOf("通读仓库"), "通读仓库");
  assert.equal(topicOf("opencode"), "");
  assert.equal(topicOf("Claude Code"), "");
  assert.equal(topicOf(""), "");
  assert.equal(topicOf(null), "");
});

test("botView covers off, needs, working, waiting, done and idle by priority", () => {
  // a remote machine always reports off, whatever local terminals say
  const remote = botView({ id: "mini", machine: "mac-mini" }, { terminals: [HOME] });
  assert.equal(remote.tone, "off");
  assert.equal(remote.text, "在 mac-mini 上");

  const noTerm = botView({ id: "ghost" });
  assert.equal(noTerm.tone, "off");
  assert.equal(noTerm.text, "点开即启动");

  const blocked = botView(BOT, { terminals: [{ ...HOME, status: { state: "blocked" } }] });
  assert.equal(blocked.tone, "needs");
  assert.equal(blocked.text, "等你确认");
  assert.equal(blocked.term.address, "t10");

  const errored = botView(BOT, { terminals: [{ ...HOME, status: { state: "error" } }] });
  assert.equal(errored.tone, "needs");
  assert.equal(errored.text, "出错了，点开看看");

  // a stuck side task outranks a calm home terminal
  const stuckTask = {
    address: "t-side",
    state: "live",
    status: { state: "blocked" },
    labels: { "herdr.bot_owner": "chief", "herdr.bot_title": "查日志" },
  };
  const stuck = botView(BOT, {
    terminals: [{ ...HOME, status: { state: "idle" } }, stuckTask],
  });
  assert.equal(stuck.tone, "needs");
  assert.equal(stuck.text, "支线「查日志」等你处理");
  assert.equal(stuck.tasks.length, 1);

  const working = botView(BOT, {
    terminals: [{ ...HOME, status: { state: "working" }, title: "devin: 查看提交" }],
  });
  assert.equal(working.tone, "working");
  assert.equal(working.text, "正在处理：查看提交");

  const noTopic = botView(BOT, {
    terminals: [{ ...HOME, status: { state: "working" }, title: "opencode" }],
  });
  assert.equal(noTopic.text, "正在处理");

  // a fresh herdr.bot_from label means it is answering that peer
  const answering = botView(BOT, {
    terminals: [
      {
        ...HOME,
        status: { state: "working" },
        labels: { ...HOME.labels, "herdr.bot_from": `eng@${NOW - 1000}` },
      },
    ],
    bots: [{ id: "eng", name: "研发助手" }],
    nowMs: NOW,
  });
  assert.equal(answering.tone, "working");
  assert.equal(answering.text, "正在回答研发助手");

  // a fresh herdr.bot_wait label means it is waiting on that peer
  const waiting = botView(BOT, {
    terminals: [
      {
        ...HOME,
        status: { state: "idle" },
        labels: { ...HOME.labels, "herdr.bot_wait": `eng@${NOW - 1000}` },
      },
    ],
    bots: [{ id: "eng", name: "研发助手" }],
    nowMs: NOW,
  });
  assert.equal(waiting.tone, "waiting");
  assert.equal(waiting.text, "在等研发助手回复");

  // a stale wait label counts as unset and falls back to the idle line
  const staleWait = botView(BOT, {
    terminals: [
      {
        ...HOME,
        status: { state: "idle" },
        labels: { ...HOME.labels, "herdr.bot_wait": `eng@${NOW - 40 * 60 * 1000}` },
      },
    ],
    bots: [{ id: "eng", name: "研发助手" }],
    nowMs: NOW,
  });
  assert.equal(staleWait.tone, "idle");

  // running side tasks mean it is waiting on them
  const running = [1, 2].map((n) => ({
    address: `t-run-${n}`,
    state: "live",
    status: { state: "working" },
    labels: { "herdr.bot_owner": "chief" },
  }));
  const waitingTasks = botView(BOT, {
    terminals: [{ ...HOME, status: { state: "idle" } }, ...running],
  });
  assert.equal(waitingTasks.tone, "waiting");
  assert.equal(waitingTasks.text, "在等 2 个支线");

  const done = botView(BOT, { terminals: [{ ...HOME, status: { state: "done" } }] });
  assert.equal(done.tone, "done");
  assert.equal(done.text, "有新结果，点开查看");

  const idle = botView(BOT, { terminals: [{ ...HOME, status: { state: "idle" } }] });
  assert.equal(idle.tone, "idle");
  assert.equal(idle.text, "统筹与把关");

  const idleNoRole = botView(
    { id: "chief" },
    { terminals: [{ ...HOME, status: { state: "idle" } }] },
  );
  assert.equal(idleNoRole.text, "空闲");

  // the agent quit and only its shell remains -> treated as off
  const shellOnly = botView(BOT, { terminals: [{ ...HOME, program: "zsh" }] });
  assert.equal(shellOnly.tone, "off");
  assert.equal(shellOnly.text, "统筹与把关");

  const shellNoRole = botView({ id: "chief" }, { terminals: [{ ...HOME, program: "zsh" }] });
  assert.equal(shellNoRole.text, "点开即启动");
});

test("botView lets agents() turn a done the owner already saw back into idle", () => {
  const term = { ...HOME, status: { state: "done" } };
  const raw = botView({ id: "chief" }, { terminals: [term] });
  assert.equal(raw.tone, "done");

  const seen = botView(
    { id: "chief" },
    { terminals: [term], agents: [{ address: "t10", status: "idle" }] },
  );
  assert.equal(seen.tone, "idle");
  assert.equal(seen.text, "空闲");

  // the same override can also escalate a quiet terminal
  const urgent = botView(
    { id: "chief" },
    {
      terminals: [{ ...HOME, status: { state: "idle" } }],
      agents: [{ address: "t10", status: "blocked" }],
    },
  );
  assert.equal(urgent.tone, "needs");
});

test("shelfHeight sizes the shelf by bot rows and side-task rows, capped at 420px", () => {
  assert.equal(shelfHeight({ open: false, taskCounts: [1] }), SHELF.header);
  assert.equal(shelfHeight({ narrow: true, taskCounts: [1] }), SHELF.header);
  assert.equal(shelfHeight({ taskCounts: [] }), SHELF.header);
  assert.equal(shelfHeight({ taskCounts: [0] }), 36 + 8 + 46);
  assert.equal(shelfHeight({ taskCounts: [2] }), 36 + 8 + 46 + 2 * 28);
  assert.equal(shelfHeight({ taskCounts: [1, 2] }), 36 + 8 + 2 * 46 + 3 * 28);
  assert.equal(shelfHeight({ taskCounts: [20] }), SHELF.max);
});

test("ribbonHeight sizes the top command ribbon for normal and needs states", () => {
  assert.equal(RIBBON_NODE_ID, "bot-ribbon");
  assert.equal(ribbonHeight(false), RIBBON.base);
  assert.equal(ribbonHeight(true), RIBBON.withNeeds);
  assert.equal(RIBBON.base, 42);
  assert.equal(RIBBON.withNeeds, 82);
});

test("memory fact helpers parse, append, dedupe and remove bullets cleanly", () => {
  const md = "# MEMORY\n\n- 事实 A\n- 事实 B\n* 星号事实\n";
  assert.deepEqual(parseMemoryFacts(md), ["事实 A", "事实 B", "星号事实"]);

  const added = appendMemoryFact(md, "事实 C");
  assert.deepEqual(parseMemoryFacts(added), ["事实 A", "事实 B", "星号事实", "事实 C"]);
  // duplicate append (whitespace/case-insensitive) is a no-op
  assert.equal(appendMemoryFact(added, " 事实  a "), added);
  assert.equal(appendMemoryFact(md, "   "), md);
  // empty memory seeds a MEMORY heading
  assert.equal(appendMemoryFact("", "第一条"), "# MEMORY\n- 第一条\n");

  const removed = removeMemoryFactByIndex(md, 1);
  assert.deepEqual(parseMemoryFacts(removed), ["事实 A", "星号事实"]);
  assert.match(removed, /^# MEMORY/);
});

test("parseMemoryFactMeta extracts optional date and kind prefix", () => {
  assert.deepEqual(parseMemoryFactMeta("2026-12-26 Rule: 禁止强推"), {
    date: "2026-12-26",
    kind: "Rule",
    text: "禁止强推",
  });
  assert.deepEqual(parseMemoryFactMeta("prefers：回答先给结论"), {
    date: null,
    kind: "Prefers",
    text: "回答先给结论",
  });
  assert.deepEqual(parseMemoryFactMeta("2026-12-25 习惯使用中文"), {
    date: "2026-12-25",
    kind: null,
    text: "习惯使用中文",
  });
  assert.deepEqual(parseMemoryFactMeta("普通记忆文本"), {
    date: null,
    kind: null,
    text: "普通记忆文本",
  });
});

test("lastOutput extracts both step lines and OpenCode spinner progress lines", () => {
  assert.equal(lastOutput("idle\n✓ Read bots/collab.py\nprompt"), "✓ Read bots/collab.py");
  assert.equal(
    lastOutput("header\n⠸ 9 thoughts, 15 reads, 7 tools, 2 instructions\nfooter"),
    "⠸ 9 thoughts, 15 reads, 7 tools, 2 instructions",
  );
  assert.equal(lastOutput("⏺ ~/github/herdr-mods\n"), "");
});
