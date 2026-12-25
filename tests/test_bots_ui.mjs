import test from "node:test";
import assert from "node:assert/strict";
import {
  BOTS_UI_KEY,
  arrangeSidebarBots,
  computeBotsShelfPx,
  deriveBotRuntimeState,
  mascotPath as botsMascotPath,
  normalizeBotUi,
} from "../mods/bots/helpers.js";
import {
  CONNECTOR_CATALOG,
  appendMemoryFact,
  connectorMeta,
  mascotPath as chatMascotPath,
  parseMemoryFacts,
  removeMemoryFactByIndex,
} from "../mods/bot-chat/helpers.js";
import { filterNonBotAgents } from "../mods/agents/helpers.js";
import {
  buildPeersMarkdown,
  createBotRuntime,
  findBotTerminal,
  planBotActivation,
} from "../mods/bots/runtime.js";

const NOW = 1_798_205_000_000;

test("computeBotsShelfPx sizes Orca 48px rows, 28px nested subthreads, and caps expanded height at 360px", () => {
  assert.equal(computeBotsShelfPx({ open: false, count: 3, collapsedRail: false }), 36);
  assert.equal(computeBotsShelfPx({ open: true, count: 0, collapsedRail: false }), 36);
  assert.equal(computeBotsShelfPx({ open: true, count: 1, collapsedRail: false }), 92);
  assert.equal(computeBotsShelfPx({ open: true, count: 2, collapsedRail: false }), 140);
  assert.equal(
    computeBotsShelfPx({ open: true, count: 2, subRows: 2, collapsedRail: false }),
    196,
  );
  assert.equal(computeBotsShelfPx({ open: true, count: 10, collapsedRail: false }), 360);
  assert.equal(computeBotsShelfPx({ open: true, count: 3, collapsedRail: true }), 36);
  // The quick-send row needs its own room, otherwise it overlaps the bot cards
  assert.equal(
    computeBotsShelfPx({ open: true, count: 2, collapsedRail: false, quickSend: true }),
    176,
  );
});

test("mascotPath resolves Orca mascot avatars and normalizeBotUi sanitizes shared state", () => {
  assert.equal(botsMascotPath("mascot:N1"), "mods/bots/mascots/N1.svg");
  assert.equal(chatMascotPath("mascot:K2"), "mods/bots/mascots/K2.svg");
  assert.equal(botsMascotPath("crown"), null);
  assert.equal(botsMascotPath("mascot:ZZ"), null);

  const empty = normalizeBotUi(undefined);
  assert.equal(empty.active, false);
  assert.equal(empty.tab, "home");
  assert.equal(empty.surface, "chat");
  assert.equal(empty.rightOpen, true);

  const clean = normalizeBotUi({
    active: true,
    botId: "codebridge",
    chatId: "home-codebridge",
    tab: "bogus",
    soulSub: "memory",
    soulEdit: true,
    surface: "nope",
    rightOpen: false,
    v: 123,
  });
  assert.equal(clean.active, true);
  assert.equal(clean.botId, "codebridge");
  assert.equal(clean.tab, "home");
  assert.equal(clean.soulSub, "memory");
  assert.equal(clean.soulEdit, true);
  assert.equal(clean.surface, "chat");
  assert.equal(clean.rightOpen, false);
  assert.equal(BOTS_UI_KEY, "bots.ui");
});

test("memory fact helpers parse, append, dedupe and remove bullets cleanly", () => {
  const md = "# MEMORY\n\n- 事实 A\n- 事实 B\n* 星号事实\n";
  assert.deepEqual(parseMemoryFacts(md), ["事实 A", "事实 B", "星号事实"]);

  const added = appendMemoryFact(md, "事实 C");
  assert.deepEqual(parseMemoryFacts(added), ["事实 A", "事实 B", "星号事实", "事实 C"]);
  // Duplicate append is a no-op
  assert.equal(appendMemoryFact(added, "事实 A"), added);
  // Empty memory seeds a MEMORY heading
  assert.equal(appendMemoryFact("", "第一条"), "# MEMORY\n- 第一条\n");

  const removed = removeMemoryFactByIndex(md, 1);
  assert.deepEqual(parseMemoryFacts(removed), ["事实 A", "星号事实"]);
});

test("connector catalog provides Orca-style external channels", () => {
  const ids = CONNECTOR_CATALOG.map((c) => c.id);
  for (const id of ["feishu", "telegram", "wecom", "slack", "github", "webhook"]) {
    assert.ok(ids.includes(id), id);
  }
  assert.match(connectorMeta("feishu").name, /飞书/);
  assert.match(connectorMeta("telegram").name, /Telegram/i);
});

test("deriveBotRuntimeState detects blocked, working, unread, resting, and remote offline states", () => {
  const machines = [
    { name: null, layout: "ready" },
    { name: "mac-mini", layout: "unavailable" },
  ];
  const terminals = [
    {
      address: "t10",
      state: "live",
      labels: { "herdr.bot": "chief", "herdr.bot_chat": "home-chief" },
    },
    {
      address: "t11",
      state: "live",
      labels: { "herdr.bot": "eng", "herdr.bot_chat": "home-eng" },
    },
  ];
  const agents = [
    { address: "t10", status: "blocked", title: "Confirm bash" },
    { address: "t11", status: "working", title: "Running tests" },
  ];

  const chiefState = deriveBotRuntimeState(
    {
      id: "chief",
      machine: null,
      last_read_at: NOW - 1000,
      active_chat: { id: "home-chief", last_activity_at: NOW - 2000, last_preview: "ok" },
    },
    { terminals, agents, machines, nowMs: NOW },
  );
  assert.equal(chiefState.status, "blocked");
  assert.equal(chiefState.urgent, 3);

  const engState = deriveBotRuntimeState(
    {
      id: "eng",
      machine: null,
      last_read_at: NOW,
      active_chat: { id: "home-eng", last_activity_at: NOW - 5000, last_preview: "fixing" },
    },
    { terminals, agents, machines, nowMs: NOW },
  );
  assert.equal(engState.status, "working");
  assert.equal(engState.urgent, 2);

  const remoteOffline = deriveBotRuntimeState(
    {
      id: "mini-bot",
      machine: "mac-mini",
      last_read_at: NOW,
      active_chat: { id: "home-mini-bot", last_activity_at: NOW - 60_000, last_preview: "上次结论" },
    },
    { terminals, agents, machines, nowMs: NOW },
  );
  assert.equal(remoteOffline.status, "offline");
  assert.match(remoteOffline.subtitle, /上次结论|mac-mini/);

  const unreadState = deriveBotRuntimeState(
    {
      id: "insp",
      machine: null,
      last_read_at: NOW - 60_000,
      active_chat: { id: "home-insp", last_activity_at: NOW - 5_000, last_preview: "发现 2 处隐患" },
    },
    { terminals: [], agents: [], machines, nowMs: NOW },
  );
  assert.equal(unreadState.status, "unread");
  assert.equal(unreadState.urgent, 1);
});

test("arrangeSidebarBots ranks urgent bots first, and freezes row order while pointer hovers", () => {
  const items = [
    { bot: { id: "a", sidebar_order: 0 }, state: { urgent: 0, activityAt: 100 } },
    { bot: { id: "b", sidebar_order: 1 }, state: { urgent: 3, activityAt: 50 } },
    { bot: { id: "c", sidebar_order: 2 }, state: { urgent: 2, activityAt: 200 } },
  ];

  const sorted = arrangeSidebarBots(items, { hovered: false, previousOrderIds: ["a", "b", "c"] });
  assert.deepEqual(
    sorted.map((x) => x.bot.id),
    ["b", "c", "a"],
  );

  // While hovered, preserve previous order ["a", "b", "c"] so rows don't jump under cursor
  const frozen = arrangeSidebarBots(items, { hovered: true, previousOrderIds: ["a", "b", "c"] });
  assert.deepEqual(
    frozen.map((x) => x.bot.id),
    ["a", "b", "c"],
  );
});

test("filterNonBotAgents keeps bot agents visible: they are real Herdr agents now", () => {
  const agents = [
    { address: "t1", space_name: "herdr-mods", status: "working" },
    { address: "t_bot", space_name: "幕僚长", status: "idle" },
  ];
  const visible = filterNonBotAgents(agents);
  assert.deepEqual(
    visible.map((a) => a.address),
    ["t1", "t_bot"],
  );
});

test("findBotTerminal matches live terminals by herdr.bot label and prefers the exact chat", () => {
  const terminals = [
    {
      address: "t10",
      state: "live",
      labels: {
        "herdr.bot": "chief",
        "herdr.bot_chat": "home-chief",
        "herdr.space": "sp1",
        "herdr.tab": "tb1",
      },
    },
    {
      address: "t11",
      state: "live",
      labels: { "herdr.bot": "chief", "herdr.bot_chat": "ch-chief-abc" },
    },
    { address: "t12", state: "live", labels: { "herdr.bot": "other" } },
  ];
  assert.equal(findBotTerminal(terminals, "chief").address, "t10");
  assert.equal(findBotTerminal(terminals, "chief", "ch-chief-abc").address, "t11");
  assert.equal(findBotTerminal(terminals, "chief", "home-chief").address, "t10");
  // Never fall back to another topic's terminal (that would cross-talk)
  assert.equal(findBotTerminal(terminals, "chief", "ch-chief-none"), null);
  assert.equal(findBotTerminal(terminals, "nobody"), null);
});

test("planBotActivation decides select, create-tab or create-space from live Herdr state", () => {
  const terminals = [
    {
      address: "t10",
      state: "live",
      labels: {
        "herdr.bot": "chief",
        "herdr.bot_chat": "home-chief",
        "herdr.space": "sp1",
        "herdr.tab": "tb1",
      },
    },
  ];
  const spaces = [{ id: "sp1", tabs: [{ id: "tb1" }, { id: "tb2" }] }];
  const bot = { id: "chief", name: "幕僚长" };

  const live = planBotActivation({
    bot,
    chat: { id: "home-chief", space_id: "sp1", tab_id: "tb1" },
    terminals,
    spaces,
  });
  assert.equal(live.action, "select");
  assert.equal(live.address, "t10");
  assert.equal(live.spaceId, "sp1");
  assert.equal(live.tabId, "tb1");

  // The bot's space still exists but this topic has no live terminal -> new tab
  const topic = planBotActivation({
    bot,
    chat: { id: "ch-chief-xyz", space_id: "sp1", tab_id: "tb-gone" },
    terminals: [],
    spaces,
  });
  assert.equal(topic.action, "create-tab");
  assert.equal(topic.spaceId, "sp1");

  // No space yet -> create the bot's space
  const fresh = planBotActivation({
    bot,
    chat: { id: "home-chief", space_id: null, tab_id: null },
    terminals: [],
    spaces: [],
  });
  assert.equal(fresh.action, "create-space");
});

test("buildPeersMarkdown lists peer bots with their live terminal addresses", () => {
  const md = buildPeersMarkdown(
    { id: "chief", name: "幕僚长" },
    [
      { id: "chief", name: "幕僚长", address: "t10", chatTitle: "home-chief" },
      { id: "codebridge", name: "天问", address: "t7b", chatTitle: "home-codebridge" },
      { id: "idle", name: "离线者", address: null, chatTitle: null },
    ],
  );
  assert.match(md, /天问 \(codebridge\) — 终端 t7b/);
  assert.match(md, /离线者 \(idle\) — 未启动/);
  assert.doesNotMatch(md, /幕僚长 \(chief\)/);
  assert.match(md, /hc send <终端地址>/);
});

test("createBotRuntime creates a real space+tab, labels it and sends through hc send", async () => {
  const calls = [];
  const written = new Map();
  const rt = createBotRuntime({
    appHome: () => "/mock/app",
    terminals: () => [],
    spaces: () => [],
    agents: () => [],
    run: (name, args) => calls.push({ kind: "run", name, args }),
    readTextFile: async () => null,
    writeTextFile: async (path, body) => written.set(path, body),
    exec: async (bin, argv) => {
      const cmd = argv.join(" ");
      calls.push({ kind: "exec", cmd });
      if (cmd.includes("launch")) {
        return {
          code: 0,
          stdout: JSON.stringify({
            bot_id: "chief",
            chat_id: "home-chief",
            home: "/mock/app/bots/chief",
            agent: "opencode",
            machine: null,
            argv: ["opencode"],
          }),
        };
      }
      if (cmd.includes("space.new")) {
        return {
          code: 0,
          stdout: JSON.stringify({ space: "sp9", tab: "tb9", terminal: "t9" }),
        };
      }
      if (cmd.includes("bind")) {
        return { code: 0, stdout: JSON.stringify({ ok: true }) };
      }
      return { code: 0, stdout: "{}" };
    },
    hc: async (argv) => {
      calls.push({ kind: "hc", argv });
      return { code: 0, stdout: "{}" };
    },
  });

  const bot = { id: "chief", name: "幕僚长", machine: null };
  const chat = { id: "home-chief", title: "主对话", space_id: null, tab_id: null };

  const made = await rt.ensureChatTerminal({ bot, chat });
  assert.equal(made.address, "t9");
  assert.equal(made.spaceId, "sp9");
  assert.equal(made.tabId, "tb9");

  const spaceNew = calls.find((c) => c.kind === "exec" && c.cmd.includes("space.new"));
  assert.ok(spaceNew, "must create a real Herdr space");
  assert.match(spaceNew.cmd, /--name/);
  assert.match(spaceNew.cmd, /--folder/);
  assert.match(spaceNew.cmd, /--argv/);

  const label = calls.find((c) => c.kind === "hc" && c.argv[0] === "label");
  assert.ok(label, "must label the terminal so it can be found again");
  assert.ok(label.argv.includes("herdr.bot=chief"));
  assert.ok(label.argv.includes("herdr.bot_chat=home-chief"));

  const bind = calls.find((c) => c.kind === "exec" && c.cmd.includes("bind"));
  assert.ok(bind, "must persist the space/tab/terminal binding");

  await rt.sendToTerminal("t9", "在吗");
  const sent = calls.find((c) => c.kind === "hc" && c.argv[0] === "send");
  assert.ok(sent);
  assert.deepEqual(sent.argv, ["send", "t9", "在吗"]);
});

test("createBotRuntime writes a PEERS.md so bots can message each other", async () => {
  const written = new Map();
  const rt = createBotRuntime({
    appHome: () => "/mock/app",
    terminals: () => [
      { address: "t7b", state: "live", labels: { "herdr.bot": "codebridge" } },
    ],
    spaces: () => [],
    agents: () => [],
    run: () => {},
    readTextFile: async (path) => written.get(path) ?? null,
    writeTextFile: async (path, body) => written.set(path, body),
    exec: async () => ({ code: 0, stdout: "{}" }),
    hc: async () => ({ code: 0, stdout: "{}" }),
  });

  await rt.syncPeers([
    { id: "chief", name: "幕僚长", machine: null },
    { id: "codebridge", name: "天问", machine: null },
  ]);

  const body = written.get("/mock/app/bots/chief/PEERS.md");
  assert.ok(body, "must write PEERS.md into the bot home");
  assert.match(body, /天问 \(codebridge\) — 终端 t7b/);
  assert.match(body, /hc send <终端地址>/);
});
