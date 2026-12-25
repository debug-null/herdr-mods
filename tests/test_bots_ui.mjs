import test from "node:test";
import assert from "node:assert/strict";
import {
  arrangeSidebarBots,
  computeBotsShelfPx,
  deriveBotRuntimeState,
} from "../mods/bots/helpers.js";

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
