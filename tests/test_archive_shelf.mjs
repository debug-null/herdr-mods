import test from "node:test";
import assert from "node:assert/strict";
import {
  BROWSER_PAGE,
  SHELF_FIRST,
  SHELF_MORE,
  cleanDisplayTitle,
  computeShelfHeightPx,
  filterShelfArchives,
  formatAgeShort,
  formatShelfRow,
  sliceShelfRows,
} from "../mods/archive/shelf-helpers.js";

const NOW = 1_798_195_000_000;

test("cleanDisplayTitle strips agent status prefixes and generic tab numbers", () => {
  assert.equal(cleanDisplayTitle("OC | 修复 OAuth 登录"), "修复 OAuth 登录");
  assert.equal(cleanDisplayTitle("devin: 查看 herdr-t3 安装"), "查看 herdr-t3 安装");
  assert.equal(cleanDisplayTitle("π > 🖥️ HERDR: 核心问题排查"), "HERDR: 核心问题排查");
  assert.equal(cleanDisplayTitle("✦ Working on tests"), "Working on tests");
});

test("formatShelfRow builds T3-style label, subtitle, and primary agent icon", () => {
  const rec = {
    id: "ar_1",
    kind: "tab",
    machine: null,
    space_name: "herdr-mods",
    tab_name: "",
    tab_named: false,
    title: "herdr-mods · 2",
    archived_at: NOW - 5 * 60_000,
    terminals: [
      {
        agent: "opencode",
        session_id: "ses_123",
        session_confidence: "exact",
        cwd: "/Users/user/github/herdr-mods",
        title: "OC | 自动归档左侧栏改造",
      },
    ],
  };

  const row = formatShelfRow(rec, NOW);
  assert.equal(row.agent, "opencode");
  assert.equal(row.primaryText, "自动归档左侧栏改造");
  assert.equal(row.secondaryText, "herdr-mods");
  assert.equal(row.ageText, "5m");
  assert.equal(row.canPreview, true);
});

test("formatShelfRow prefers custom named tab while keeping space context", () => {
  const rec = {
    id: "ar_2",
    kind: "tab",
    machine: "mac-mini",
    space_name: "tianji",
    tab_name: "热更新修复",
    tab_named: true,
    title: "tianji · 热更新修复",
    archived_at: NOW - 20_000,
    terminals: [
      {
        agent: "omp",
        session_id: "01a2abd0",
        session_confidence: "label",
        title: "π > 修复核心问题",
      },
    ],
  };

  const row = formatShelfRow(rec, NOW);
  assert.equal(row.primaryText, "热更新修复");
  assert.equal(row.secondaryText, "tianji · mac-mini");
  assert.equal(row.ageText, "<1m");
});

test("computeShelfHeightPx collapses to 34px when closed and caps expanded height", () => {
  assert.equal(computeShelfHeightPx({ open: false, count: 5, collapsedRail: false }), 34);
  assert.equal(computeShelfHeightPx({ open: true, count: 0, collapsedRail: false }), 68);
  assert.equal(computeShelfHeightPx({ open: true, count: 2, collapsedRail: false }), 106);
  assert.equal(computeShelfHeightPx({ open: true, count: 20, collapsedRail: false }), 224);
  assert.equal(computeShelfHeightPx({ open: true, count: 5, collapsedRail: true }), 34);
});

test("filterShelfArchives filters by title, space, machine, or agent", () => {
  const list = [
    {
      id: "ar_a",
      machine: null,
      space_name: "herdr-mods",
      tab_name: "sidebar",
      title: "herdr-mods · sidebar",
      archived_at: NOW - 1000,
      terminals: [{ agent: "opencode", title: "左侧归档栏", cwd: "/Users/user/github/herdr-mods" }],
    },
    {
      id: "ar_b",
      machine: "mac-mini",
      space_name: "tianji",
      tab_name: "",
      title: "tianji · 1",
      archived_at: NOW - 2000,
      terminals: [{ agent: "devin", title: "订单回放巡检", cwd: "/Users/pseudo/tianji" }],
    },
  ];

  assert.equal(filterShelfArchives(list, "回放").length, 1);
  assert.equal(filterShelfArchives(list, "mac-mini")[0].id, "ar_b");
  assert.equal(filterShelfArchives(list, "opencode")[0].id, "ar_a");
  assert.equal(filterShelfArchives(list, "").length, 2);
});

test("formatAgeShort formats compact T3 durations", () => {
  assert.equal(formatAgeShort(NOW - 10_000, NOW), "<1m");
  assert.equal(formatAgeShort(NOW - 12 * 60_000, NOW), "12m");
  assert.equal(formatAgeShort(NOW - 3 * 3600_000, NOW), "3h");
  assert.equal(formatAgeShort(NOW - 4 * 86400_000, NOW), "4d");
});

test("sliceShelfRows caps initial render at 10 and grows by 25", () => {
  assert.equal(SHELF_FIRST, 10);
  assert.equal(SHELF_MORE, 25);
  assert.equal(BROWSER_PAGE, 50);

  const items = Array.from({ length: 42 }, (_, i) => ({ id: `ar_${i}` }));
  const page1 = sliceShelfRows(items, SHELF_FIRST);
  assert.equal(page1.visible.length, 10);
  assert.equal(page1.remaining, 32);
  assert.equal(page1.total, 42);

  const page2 = sliceShelfRows(items, SHELF_FIRST + SHELF_MORE);
  assert.equal(page2.visible.length, 35);
  assert.equal(page2.remaining, 7);

  const page3 = sliceShelfRows(items, SHELF_FIRST + SHELF_MORE * 2);
  assert.equal(page3.visible.length, 42);
  assert.equal(page3.remaining, 0);
});

