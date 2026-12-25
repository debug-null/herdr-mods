// Pure data merging, deduplication, tombstone filtering, and scope/status filtering
// for `mods/history`. Kept free of GPUI/herdr virtual imports so `node --test` runs directly.

export function normHost(machine) {
  return !machine || machine === "local" ? "local" : String(machine);
}

export function hostLabel(host) {
  return !host || host === "local" ? "本机" : host;
}

export function sessionKey(host, agent, sessionId) {
  return `${normHost(host)}\0${agent || ""}\0${sessionId || ""}`;
}

export function itemPinKey(item) {
  if (!item || item.kind === "archive") return "";
  return sessionKey(item._host, item.agent, item.id);
}

export const insidePath = (path, root) =>
  Boolean(
    path &&
      root &&
      (path === root || path.startsWith(root.endsWith("/") ? root : `${root}/`)),
  );

export function inScopePath(cwd, scope, root, repo) {
  if (scope === "all" || scope === "global") return true;
  if (!cwd) return false;
  if (scope === "repo") return Boolean(repo && insidePath(cwd, repo));
  return insidePath(cwd, root);
}

export function inGlobalWindow(updatedMs, days = 3, nowMs = Date.now()) {
  if (!days || days <= 0) return true;
  if (days === 1) {
    const start = new Date(nowMs);
    start.setHours(0, 0, 0, 0);
    return (updatedMs || 0) >= start.getTime();
  }
  const cutoff = nowMs - days * 86400 * 1000;
  return (updatedMs || 0) >= cutoff;
}

export function computeConfidenceBadge(terminals = []) {
  const agentTerms = (terminals || []).filter((t) => t && t.agent && t.agent !== "shell");
  if (!agentTerms.length) return "仅目录";
  if (
    agentTerms.every(
      (t) => t.session_id && ["exact", "label", "argv"].includes(t.session_confidence),
    )
  ) {
    return "精确";
  }
  if (agentTerms.some((t) => t.session_id)) return "推断";
  return "仅目录";
}

export function countByStatus(list = []) {
  const counts = { all: 0, live: 0, archived: 0, closed: 0 };
  for (const it of list) {
    counts.all += 1;
    if (it.status === "live") counts.live += 1;
    else if (it.status === "archived") counts.archived += 1;
    else counts.closed += 1;
  }
  return counts;
}

export function buildUnifiedItems({
  sessions = [],
  archives = [],
  lifecycle = [],
  liveMap = {},
} = {}) {
  const sessionByKey = new Map();
  for (const s of sessions || []) {
    if (!s || !s.agent || !s.id) continue;
    const h = normHost(s._host);
    sessionByKey.set(sessionKey(h, s.agent, s.id), { ...s, _host: h });
  }

  const tombstones = new Set();
  for (const row of lifecycle || []) {
    if (row && row.state === "deleted" && row.agent && row.session_id) {
      tombstones.add(sessionKey(row.host, row.agent, row.session_id));
    }
  }

  const liveByKey = new Map();
  for (const entry of Object.values(liveMap || {})) {
    if (entry && entry.session_id && entry.agent && entry.agent !== "shell") {
      liveByKey.set(sessionKey(entry.host, entry.agent, entry.session_id), entry);
    }
  }

  const archivedSessionKeys = new Set();
  const archiveItems = [];

  for (const ar of archives || []) {
    if (!ar || ar.state !== "archived") continue;
    const host = normHost(ar.machine);
    const terms = Array.isArray(ar.terminals) ? ar.terminals : [];
    const cwds = [];
    const agentsSet = new Set();
    const linkedSessions = [];
    const linkedSeen = new Set();

    for (const term of terms) {
      if (term?.cwd && !cwds.includes(term.cwd)) cwds.push(term.cwd);
      if (term?.agent && term.agent !== "shell" && term.agent !== "other") {
        agentsSet.add(term.agent);
      }
      if (term?.session_id && term?.agent) {
        const sk = sessionKey(host, term.agent, term.session_id);
        if (!tombstones.has(sk)) {
          archivedSessionKeys.add(sk);
          if (!linkedSeen.has(sk)) {
            linkedSeen.add(sk);
            const matched = sessionByKey.get(sk);
            if (matched) {
              linkedSessions.push(matched);
            } else if (term.transcript_path) {
              linkedSessions.push({
                agent: term.agent,
                id: term.session_id,
                file: term.transcript_path,
                cwd: term.cwd || null,
                created: ar.archived_at || 0,
                updated: ar.archived_at || 0,
                turns: 0,
                title: term.title || ar.title || term.session_id,
                _host: host,
              });
            }
          }
        }
      }
    }

    const agents = [...agentsSet];
    archiveItems.push({
      kind: "archive",
      status: "archived",
      id: ar.id,
      archive: ar,
      archiveKind: ar.kind || "tab",
      title: ar.title || ar.tab_name || ar.space_name || ar.id,
      created: ar.archived_at || 0,
      updated: ar.archived_at || 0,
      _host: host,
      cwd: cwds[0] || null,
      cwds,
      agents,
      agent: agents[0] || "shell",
      terminalCount: terms.length,
      confidenceBadge: computeConfidenceBadge(terms),
      linkedSessions,
    });
  }

  const sessionItems = [];
  for (const s of sessions || []) {
    if (!s || !s.agent || !s.id) continue;
    const host = normHost(s._host);
    const sk = sessionKey(host, s.agent, s.id);
    if (tombstones.has(sk)) continue;
    const live = liveByKey.get(sk) || null;
    if (!live && archivedSessionKeys.has(sk)) continue;
    sessionItems.push({
      ...s,
      _host: host,
      kind: "session",
      status: live ? "live" : "closed",
      live,
    });
  }

  const items = [...archiveItems, ...sessionItems];
  items.sort((a, b) => (b.updated || 0) - (a.updated || 0));
  return { items, counts: countByStatus(items) };
}

export function itemInScope(item, scope, root, repo) {
  if (scope === "all" || scope === "global") return true;
  if (item.kind === "archive") {
    if (!item.cwds?.length) return false;
    return item.cwds.some((c) => inScopePath(c, scope, root, repo));
  }
  return inScopePath(item.cwd, scope, root, repo);
}

export function itemMatchesAgent(item, agentFilter) {
  if (!agentFilter || agentFilter === "all") return true;
  if (item.kind === "archive") {
    return Array.isArray(item.agents) && item.agents.includes(agentFilter);
  }
  return item.agent === agentFilter;
}

export function itemMatchesQuery(item, rawQuery) {
  const q = (rawQuery || "").trim().toLowerCase();
  if (!q) return true;
  const h = normHost(item._host);
  const label = hostLabel(h).toLowerCase();
  if ((item.title || "").toLowerCase().includes(q)) return true;
  if (label.includes(q) || h.toLowerCase().includes(q)) return true;

  if (item.kind === "archive") {
    if ((item.cwds || []).some((c) => c.toLowerCase().includes(q))) return true;
    if ((item.archive?.space_name || "").toLowerCase().includes(q)) return true;
    if ((item.archive?.tab_name || "").toLowerCase().includes(q)) return true;
    if (
      (item.linkedSessions || []).some((ls) =>
        (ls.title || "").toLowerCase().includes(q),
      )
    ) {
      return true;
    }
    return false;
  }

  if ((item.cwd || "").toLowerCase().includes(q)) return true;
  if (!item.cwd && "未归属".includes(q)) return true;
  return false;
}

export function filterUnifiedItems(
  items,
  {
    statusFilter = "all",
    scope = "here",
    currentHost = "local",
    root = null,
    repo = null,
    agent = "all",
    query = "",
    globalDays = 3,
    pins = {},
    nowMs = Date.now(),
    ignoreStatus = false,
  } = {},
) {
  const targetHost = normHost(currentHost);
  const q = (query || "").trim().toLowerCase();
  const matched = [];
  const seenKeys = new Set();

  const uniqueKey = (it) =>
    it.kind === "archive" ? `archive\0${it.id}` : `session\0${itemPinKey(it)}`;

  for (const it of items || []) {
    const pk = itemPinKey(it);
    const isPinned = Boolean(pk && pins[pk]);
    if (scope !== "global" && normHost(it._host) !== targetHost) continue;
    if (!itemMatchesAgent(it, agent)) continue;
    if (!itemInScope(it, scope, root, repo)) continue;
    if (scope === "global" && !inGlobalWindow(it.updated, globalDays, nowMs) && !isPinned) {
      continue;
    }
    if (!itemMatchesQuery(it, q)) continue;
    matched.push(it);
    seenKeys.add(uniqueKey(it));
  }

  // Keep pinned sessions reachable across narrow scopes (matching legacy behavior)
  for (const it of items || []) {
    if (it.kind !== "session") continue;
    const pk = itemPinKey(it);
    if (!pk || !pins[pk] || seenKeys.has(uniqueKey(it))) continue;
    if (scope !== "global" && normHost(it._host) !== targetHost) continue;
    if (!itemMatchesAgent(it, agent)) continue;
    if (!itemMatchesQuery(it, q)) continue;
    matched.push(it);
    seenKeys.add(uniqueKey(it));
  }

  const afterStatus =
    ignoreStatus || !statusFilter || statusFilter === "all"
      ? matched
      : matched.filter((it) => it.status === statusFilter);

  const statusRank = (it) => {
    if (it.status === "live") return 0;
    if (it.status === "archived") return 1;
    return 2;
  };

  afterStatus.sort((a, b) => {
    const pa = pins[itemPinKey(a)];
    const pb = pins[itemPinKey(b)];
    if (Boolean(pa) !== Boolean(pb)) return pa ? -1 : 1;
    if (pa && pb) return (pb.at || 0) - (pa.at || 0);
    if (!statusFilter || statusFilter === "all") {
      const ra = statusRank(a);
      const rb = statusRank(b);
      if (ra !== rb) return ra - rb;
    }
    return (b.updated || 0) - (a.updated || 0);
  });

  return afterStatus;
}
