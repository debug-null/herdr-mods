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
  formatToolSummaryChip,
  groupMessagesWithDayDividers,
  mascotPath as chatMascotPath,
  parseMemoryFacts,
  reconcilePendingMessages,
  removeMemoryFactByIndex,
} from "../mods/bot-chat/helpers.js";
import {
  buildBotHcRunArgs,
  cleanupChatTerminals,
  createBotRuntime,
} from "../mods/bot-chat/runtime.js";
import { filterNonBotAgents } from "../mods/agents/helpers.js";
import {
  buildPeersMarkdown,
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

test("reconcilePendingMessages deduplicates optimistic bubble once transcript user turn lands", () => {
  const baseTranscript = [
    { id: "m1", role: "user", text: "第一句", tools: [], time: 1000 },
    { id: "m2", role: "assistant", text: "回答一", tools: [], time: 2000 },
  ];
  const pending = [
    { id: "p1", text: "帮我检查日志", sentAt: 3000, baseUserCount: 1 },
    { id: "p2", text: "顺便看下配置", sentAt: 3500, baseUserCount: 1 },
  ];

  // Before transcript updates: both pending messages appear at the tail
  const step1 = reconcilePendingMessages(baseTranscript, pending, 4000);
  assert.equal(step1.merged.length, 4);
  assert.equal(step1.remainingPending.length, 2);
  assert.equal(step1.merged[2].pending, true);

  // First pending message lands in transcript -> p1 is removed, p2 stays pending!
  const nextTranscript = [
    ...baseTranscript,
    { id: "m3", role: "user", text: "帮我检查日志", tools: [], time: 3200 },
  ];
  const step2 = reconcilePendingMessages(nextTranscript, step1.remainingPending, 4500);
  assert.equal(step2.merged.length, 4);
  assert.equal(step2.remainingPending.length, 1);
  assert.equal(step2.remainingPending[0].id, "p2");
});

test("formatToolSummaryChip and groupMessagesWithDayDividers format clean UI structures", () => {
  const chip = formatToolSummaryChip([
    { name: "Read", detail: "a.js" },
    { name: "Read", detail: "b.js" },
    { name: "Grep", detail: "foo" },
    { name: "Bash", detail: "npm test" },
    { name: "Edit", detail: "c.js" },
  ]);
  assert.equal(chip, "已调用 5 个工具 · Read, Grep, Bash…");

  const grouped = groupMessagesWithDayDividers(
    [
      { id: "m1", role: "user", text: "昨天的问题", time: NOW - 86400_000 },
      { id: "m2", role: "assistant", text: "今天的回答", time: NOW - 1000 },
    ],
    NOW,
  );
  assert.equal(grouped.filter((g) => g.kind === "day").length, 2);
  assert.equal(grouped.filter((g) => g.kind === "msg").length, 2);
});

test("buildBotHcRunArgs constructs hidden cross-machine hc run invocation with herdr.bot labels", () => {
  const args = buildBotHcRunArgs({
    machine: "mac-mini",
    terminalName: "bot-chief-home",
    cwd: "/Users/pseudo/.config/herdr-app/bots/chief",
    botId: "chief",
    chatId: "home-chief",
    hiddenSpaceLocal: "sp_hidden_bots",
    launchArgv: ["opencode", "--session", "ses_123"],
  });

  assert.ok(args.includes("--on"));
  assert.equal(args[args.indexOf("--on") + 1], "mac-mini");
  assert.ok(args.includes("herdr.bot=chief"));
  assert.ok(args.includes("herdr.bot_chat=home-chief"));
  assert.ok(args.includes("herdr.space=sp_hidden_bots"));
  assert.ok(args.includes("--no-parent"));
  assert.ok(args.includes("--keep"));
});

test("filterNonBotAgents hides herdr.bot terminals and __herdr_bots__ space from Agents panel", () => {
  const terminals = [
    { address: "t1", state: "live", labels: {} },
    { address: "t_bot", state: "live", labels: { "herdr.bot": "chief" } },
  ];
  const agents = [
    { address: "t1", space_name: "herdr-mods", status: "working" },
    { address: "t_bot", space_name: "__herdr_bots__", status: "idle" },
    { address: "t_orphan_bot", space_name: "__herdr_bots__", status: "idle" },
  ];
  const visible = filterNonBotAgents(agents, terminals);
  assert.deepEqual(
    visible.map((a) => a.address),
    ["t1"],
  );
});

test("sendTurn re-syncs remote persona files even when remote terminal is already live, and commits diff only after hc send succeeds", async () => {
  const calls = [];
  const rt = createBotRuntime({
    appHome: () => "/mock/app",
    machines: () => [{ name: "mac-mini", layout: "ready" }],
    spaces: () => [],
    terminals: () => [
      {
        address: "mac-mini/t9",
        state: "live",
        labels: { "herdr.bot": "guard", "herdr.bot_chat": "home-guard" },
      },
    ],
    agents: () => [],
    shared: () => ({ "mac-mini": "sha_ok" }),
    setShared: () => {},
    run: () => {},
    sleep: async () => {},
    exec: async (_bin, argv, opts) => {
      const cmd = argv[1] || "";
      calls.push({ kind: "exec", on: opts?.on || null, cmd });
      if (cmd.includes("prepare-send")) {
        return {
          code: 0,
          stdout: JSON.stringify({
            bot: { id: "guard", machine: "mac-mini", agent: "devin" },
            chat: { id: "home-guard", terminal_name: "bot-guard-home", agent: "devin" },
            bot_home: "/mock/app/bots/guard",
            launch_argv: ["devin"],
            payload: "[系统参考]...\n\n你好",
            persona_updated: true,
            persona_shas: { soul_sha: "s2", memory_sha: "m2" },
          }),
        };
      }
      if (cmd.includes("shasum")) return { code: 0, stdout: "sha_ok\n" };
      if (cmd.includes("remote-sync-payload")) {
        return { code: 0, stdout: JSON.stringify({ bot_id: "guard", root_files: {}, files: {} }) };
      }
      if (cmd.includes("write-home")) {
        return { code: 0, stdout: JSON.stringify({ home: "/remote/bots/guard" }) };
      }
      if (cmd.includes("commit-persona-diff")) {
        return { code: 0, stdout: JSON.stringify({ ok: true }) };
      }
      return { code: 0, stdout: "{}" };
    },
    hc: async (argv) => {
      calls.push({ kind: "hc", argv });
      return { code: 0, stdout: "{}" };
    },
  });

  await rt.sendTurn("guard", "home-guard", "你好");
  const writeHomeIdx = calls.findIndex((c) => c.on === "mac-mini" && c.cmd.includes("write-home"));
  const hcSendIdx = calls.findIndex((c) => c.kind === "hc" && c.argv[0] === "send");
  const commitIdx = calls.findIndex((c) => c.kind === "exec" && c.cmd.includes("commit-persona-diff"));
  assert.ok(writeHomeIdx >= 0, "must sync updated persona files to mac-mini even when terminal is already live");
  assert.ok(hcSendIdx > writeHomeIdx, "must sync remote home before sending turn");
  assert.ok(commitIdx > hcSendIdx, "must commit persona diff only AFTER hc send succeeds");

  // Also verify cleanupChatTerminals kills & removes archived topic chat's live terminal
  const killed = [];
  await cleanupChatTerminals(
    "guard",
    "ch-guard-topic1",
    [
      { address: "mac-mini/t9", state: "live", labels: { "herdr.bot": "guard", "herdr.bot_chat": "home-guard" } },
      { address: "mac-mini/t10", state: "live", labels: { "herdr.bot": "guard", "herdr.bot_chat": "ch-guard-topic1" } },
    ],
    async (argv) => {
      killed.push(argv.join(" "));
      return { code: 0 };
    },
  );
  assert.deepEqual(killed, ["kill mac-mini/t10", "rm mac-mini/t10"]);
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
