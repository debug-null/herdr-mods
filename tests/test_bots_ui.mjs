import test from "node:test";
import assert from "node:assert/strict";
import {
  arrangeSidebarBots,
  computeBotsShelfPx,
  deriveBotRuntimeState,
} from "../mods/bots/helpers.js";
import {
  formatToolSummaryChip,
  groupMessagesWithDayDividers,
  reconcilePendingMessages,
} from "../mods/bot-chat/helpers.js";
import { buildBotHcRunArgs } from "../mods/bot-chat/runtime.js";
import { filterNonBotAgents } from "../mods/agents/helpers.js";

const NOW = 1_798_205_000_000;

test("computeBotsShelfPx stays 36px when folded or empty, and caps expanded height at 210px", () => {
  assert.equal(computeBotsShelfPx({ open: false, count: 3, collapsedRail: false }), 36);
  assert.equal(computeBotsShelfPx({ open: true, count: 0, collapsedRail: false }), 36);
  assert.equal(computeBotsShelfPx({ open: true, count: 1, collapsedRail: false }), 86);
  assert.equal(computeBotsShelfPx({ open: true, count: 2, collapsedRail: false }), 128);
  assert.equal(computeBotsShelfPx({ open: true, count: 10, collapsedRail: false }), 210);
  assert.equal(computeBotsShelfPx({ open: true, count: 3, collapsedRail: true }), 36);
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


