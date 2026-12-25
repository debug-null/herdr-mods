import test from "node:test";
import assert from "node:assert/strict";
import {
  buildUnifiedItems,
  countByStatus,
  filterUnifiedItems,
} from "../mods/history/helpers.js";

const NOW = 1_798_190_000_000;

function sampleData() {
  const sessions = [
    {
      agent: "claude",
      id: "sid_archived_1",
      file: "/Users/user/.claude/projects/p/sid_archived_1.jsonl",
      cwd: "/Users/user/github/herdr-mods",
      created: NOW - 7200_000,
      updated: NOW - 3600_000,
      turns: 8,
      title: "Archived Claude conversation",
      _host: "local",
    },
    {
      agent: "opencode",
      id: "ses_live_1",
      file: "/Users/user/.local/share/opencode/opencode.db#ses_live_1",
      cwd: "/Users/user/github/herdr-mods",
      created: NOW - 1800_000,
      updated: NOW - 60_000,
      turns: 5,
      title: "Live OpenCode design",
      _host: "local",
    },
    {
      agent: "devin",
      id: "closed-slug",
      file: "/Users/user/.local/share/devin/cli/transcripts/closed-slug.json",
      cwd: "/Users/user/company/other-app",
      created: NOW - 86400_000,
      updated: NOW - 40000_000,
      turns: 12,
      title: "Closed Devin investigation",
      _host: "local",
    },
    {
      agent: "codex",
      id: "sid_tombstoned",
      file: "/Users/user/.codex/sessions/sid_tombstoned.jsonl",
      cwd: "/Users/user/github/herdr-mods",
      created: NOW - 90000_000,
      updated: NOW - 50000_000,
      turns: 3,
      title: "Deleted noisy test",
      _host: "local",
    },
  ];

  const archives = [
    {
      id: "ar_001",
      kind: "tab",
      machine: null,
      space_id: "sp1",
      space_name: "herdr-mods",
      tab_id: "tb1",
      tab_name: "archive-feature",
      title: "herdr-mods · archive-feature",
      state: "archived",
      archived_at: NOW - 1800_000,
      terminals: [
        {
          id: 1,
          tab_id: "tb1",
          pane_key: "p1",
          cwd: "/Users/user/github/herdr-mods",
          agent: "claude",
          session_id: "sid_archived_1",
          session_confidence: "exact",
          resume_cmd: ["claude", "--resume", "sid_archived_1"],
          transcript_path: "/Users/user/.claude/projects/p/sid_archived_1.jsonl",
          title: "Archived Claude conversation",
        },
        {
          id: 2,
          tab_id: "tb1",
          pane_key: "p2",
          cwd: "/Users/user/github/herdr-mods",
          agent: "shell",
          session_id: null,
          session_confidence: "none",
          resume_cmd: null,
          title: "zsh",
        },
      ],
    },
  ];

  const lifecycle = [
    {
      host: "local",
      agent: "claude",
      session_id: "sid_archived_1",
      state: "archived",
      archive_id: "ar_001",
    },
    {
      host: "local",
      agent: "codex",
      session_id: "sid_tombstoned",
      state: "deleted",
      deleted_at: NOW - 10_000,
    },
  ];

  const liveMap = {
    t3t: {
      address: "t3t",
      host: "local",
      agent: "opencode",
      session_id: "ses_live_1",
      confidence: "exact",
      cwd: "/Users/user/github/herdr-mods",
      tab: "tb_live",
      pane: "p_live",
      title: "OC | Live OpenCode design",
    },
  };

  return { sessions, archives, lifecycle, liveMap, pins: {} };
}

test("archived session is deduplicated in all view and excluded from closed view", () => {
  const { items, counts } = buildUnifiedItems(sampleData());

  // Total items: 1 live (ses_live_1) + 1 archive card (ar_001 folding sid_archived_1) + 1 closed (closed-slug)
  assert.equal(items.length, 3);
  assert.deepEqual(counts, { all: 3, live: 1, archived: 1, closed: 1 });

  const allView = filterUnifiedItems(items, {
    statusFilter: "all",
    scope: "all",
    currentHost: "local",
    nowMs: NOW,
  });
  assert.equal(allView.length, 3);
  assert.equal(
    allView.some((x) => x.kind === "session" && x.id === "sid_archived_1"),
    false,
    "transcript covered by an active archive card must not appear twice as a separate session row",
  );

  const archiveCard = allView.find((x) => x.kind === "archive" && x.id === "ar_001");
  assert.ok(archiveCard);
  assert.equal(archiveCard.confidenceBadge, "精确");
  assert.equal(archiveCard.linkedSessions.length, 1);
  assert.equal(archiveCard.linkedSessions[0].id, "sid_archived_1");

  const closedView = filterUnifiedItems(items, {
    statusFilter: "closed",
    scope: "all",
    currentHost: "local",
    nowMs: NOW,
  });
  assert.equal(closedView.length, 1);
  assert.equal(closedView[0].id, "closed-slug");
});

test("tombstoned session is hidden from all and closed views", () => {
  const { items } = buildUnifiedItems(sampleData());
  assert.equal(
    items.some((x) => x.id === "sid_tombstoned"),
    false,
    "deleted tombstone session must never surface in unified items",
  );
});

test("live session matched from archive.live gets focus metadata and counts under live", () => {
  const { items } = buildUnifiedItems(sampleData());
  const liveRows = filterUnifiedItems(items, {
    statusFilter: "live",
    scope: "all",
    currentHost: "local",
    nowMs: NOW,
  });
  assert.equal(liveRows.length, 1);
  assert.equal(liveRows[0].id, "ses_live_1");
  assert.equal(liveRows[0].status, "live");
  assert.equal(liveRows[0].live.address, "t3t");
  assert.equal(liveRows[0].live.pane, "p_live");
});

test("archive cards obey scope (here/repo/all/global), agent filter, and query search", () => {
  const data = sampleData();
  data.archives.push({
    id: "ar_remote",
    kind: "space",
    machine: "mac-mini",
    space_id: "sp_rem",
    space_name: "tianji",
    title: "tianji",
    state: "archived",
    archived_at: NOW - 300_000,
    terminals: [
      {
        id: 9,
        tab_id: "tb_r",
        pane_key: "p_r",
        cwd: "/Users/pseudo-macmini/company/tianji",
        agent: "omp",
        session_id: "omp_sid_1",
        session_confidence: "label",
        resume_cmd: ["omp", "--resume", "omp_sid_1"],
        title: "fix core issue",
      },
    ],
  });

  const { items } = buildUnifiedItems(data);

  // Scope "here" on /Users/user/github/herdr-mods (local): includes ar_001 + ses_live_1, excludes other-app and mac-mini
  const hereList = filterUnifiedItems(items, {
    statusFilter: "all",
    scope: "here",
    currentHost: "local",
    root: "/Users/user/github/herdr-mods",
    repo: "/Users/user/github/herdr-mods",
    nowMs: NOW,
  });
  assert.deepEqual(
    hereList.map((x) => x.id).sort(),
    ["ar_001", "ses_live_1"],
  );
  assert.deepEqual(countByStatus(hereList), {
    all: 2,
    live: 1,
    archived: 1,
    closed: 0,
  });

  // Agent filter "claude" finds ar_001 because ar_001 contains a claude terminal
  const claudeOnly = filterUnifiedItems(items, {
    statusFilter: "all",
    scope: "here",
    currentHost: "local",
    root: "/Users/user/github/herdr-mods",
    agent: "claude",
    nowMs: NOW,
  });
  assert.equal(claudeOnly.length, 1);
  assert.equal(claudeOnly[0].id, "ar_001");

  // Global view surfaces mac-mini archive card and matches query "mac-mini" or "tianji"
  const globalSearch = filterUnifiedItems(items, {
    statusFilter: "archived",
    scope: "global",
    currentHost: "local",
    query: "tianji",
    globalDays: 3,
    nowMs: NOW,
  });
  assert.equal(globalSearch.length, 1);
  assert.equal(globalSearch[0].id, "ar_remote");
});
