import test from "node:test";
import assert from "node:assert/strict";
import {
  cleanPreviewText,
  deriveLiveItems,
  filterFeedItems,
  formatRelativeTime,
  mergeFeedItems,
  summarizeNotifications,
} from "../mods/notifications/helpers.js";

test("deriveLiveItems prioritizes urgent items and labels bot side tasks cleanly", () => {
  const terminals = [
    {
      address: "t-side",
      state: "live",
      status: { state: "blocked" },
      labels: { "herdr.bot_owner": "chief", "herdr.bot_title": "查超时" },
      status_ms: 200,
    },
    {
      address: "t-trust",
      state: "live",
      labels: { "herdr.bot_owner": "chief", "herdr.bot_title": "首次目录", "herdr.bot_state": "trust" },
      created_ms: 100,
    },
    {
      address: "t-bot",
      state: "live",
      status: { state: "done" },
      labels: { "herdr.bot": "chief" },
      status_ms: 300,
    },
    {
      address: "t-plain",
      state: "live",
      status: { state: "done" },
      labels: {},
      status_ms: 400,
    },
  ];
  const agents = [
    { address: "t-side", status: "blocked", space_name: "幕僚长", tab_name: "查超时", since: 200 },
    { address: "t-bot", status: "done", space_name: "幕僚长", tab_name: "主对话", since: 300 },
    { address: "t-plain", status: "done", app: "devin", space_name: "tianji", tab_name: "1", since: 400 },
  ];
  const live = deriveLiveItems({ agents, terminals });
  assert.deepEqual(
    live.map((x) => x.terminal),
    ["t-side", "t-trust", "t-plain", "t-bot"],
  );
  assert.equal(live[0].title, "支线「查超时」");
  assert.equal(live[0].level, "urgent");
  assert.equal(live[1].body, "等你确认信任目录");
  assert.equal(live[3].title, "幕僚长");
  assert.equal(live[3].level, "done");
});

test("mergeFeedItems dedupes, preserves read state, and re-marks unread when newer", () => {
  const existing = [
    { id: "a", dedupeKey: "k1", title: "old", ts: 100, read: true },
    { id: "b", dedupeKey: "k2", title: "stay", ts: 200, read: false },
  ];
  const merged = mergeFeedItems(existing, [
    { id: "a2", dedupeKey: "k1", title: "same ts", ts: 100, read: false },
    { id: "c", dedupeKey: "k3", title: "new", ts: 300, read: false },
  ]);
  assert.deepEqual(merged.map((x) => x.dedupeKey), ["k3", "k2", "k1"]);
  assert.equal(merged.find((x) => x.dedupeKey === "k1").read, true);

  const updated = mergeFeedItems(merged, [
    { id: "a3", dedupeKey: "k1", title: "newer event", ts: 500, read: false },
  ]);
  const k1 = updated.find((x) => x.dedupeKey === "k1");
  assert.equal(k1.title, "newer event");
  assert.equal(k1.read, false);
});

test("filterFeedItems and summarizeNotifications avoid double-counting live terminal alerts", () => {
  const liveItems = [
    { id: "live-t1", terminal: "t1", level: "urgent" },
    { id: "live-t2", terminal: "t2", level: "done" },
  ];
  const feedItems = [
    { id: "f1", terminal: "t1", source: "bot", level: "urgent", read: false }, // dupes live-t1
    { id: "f2", source: "sched", level: "done", read: false },
    { id: "f3", source: "sched", level: "urgent", read: true },
  ];
  assert.equal(filterFeedItems(feedItems, "sched").length, 2);
  assert.equal(filterFeedItems(feedItems, "urgent").length, 2);
  assert.equal(filterFeedItems(feedItems, "agent").length, 1);

  const summary = summarizeNotifications({ liveItems, feedItems });
  assert.equal(summary.urgentCount, 1);
  assert.equal(summary.unreadCount, 3); // live-t1, live-t2, f2
  assert.equal(summary.badgeTone, "urgent");
  assert.equal(summary.badgeText, "1");

  const quiet = summarizeNotifications({ liveItems: [], feedItems: [{ id: "r", read: true }] });
  assert.equal(quiet.badgeTone, "none");
  assert.equal(quiet.badgeText, "");
});

test("formatRelativeTime formats seconds, minutes, today, yesterday, and older dates", () => {
  const now = new Date(2026, 11, 26, 13, 0, 0).getTime();
  assert.equal(formatRelativeTime(now - 20_000, now), "刚刚");
  assert.equal(formatRelativeTime(now - 5 * 60_000, now), "5 分钟前");
  assert.equal(formatRelativeTime(new Date(2026, 11, 26, 9, 30, 0).getTime(), now), "09:30");
  assert.equal(formatRelativeTime(new Date(2026, 11, 25, 21, 15, 0).getTime(), now), "昨天 21:15");
  assert.equal(formatRelativeTime(new Date(2026, 11, 20, 8, 0, 0).getTime(), now), "12-20");
});

test("cleanPreviewText strips markdown noise and temp paths cleanly", () => {
  assert.equal(
    cleanPreviewText("# Issue #14 修复报告\n- **根因**：`branch-switch` 竞态 /private/var/folders/ab/cd/tmp.log"),
    "Issue #14 修复报告 · 根因：branch-switch 竞态 /tmp/…",
  );
  assert.ok(cleanPreviewText("x".repeat(200), 40).length <= 40);
});
