// Pure helpers for `mods/notifications` (global bell, unread badge, live triage, persistent inbox).

export const NOTIF_SUMMARY_KEY = "notifications.summary";
export const NOTIF_PUSH_KEY = "notifications.push";
export const NOTIF_ACTION_KEY = "notifications.action";
export const MAX_FEED_ITEMS = 60;

const statusOf = (t) => (typeof t?.status === "string" ? t.status : t?.status?.state) || null;

/** Live items that currently need the owner or have an unseen completion. */
export function deriveLiveItems({ agents = [], terminals = [] } = {}) {
  const byAddr = new Map();
  for (const t of terminals || []) {
    if (t?.state === "live" && t.address) byAddr.set(t.address, t);
  }
  const seen = new Set();
  const out = [];

  for (const a of agents || []) {
    if (!a?.address) continue;
    const t = byAddr.get(a.address);
    const labels = t?.labels || {};
    const mark = labels["herdr.bot_state"];
    const status = a.status || statusOf(t);

    let level = null;
    if (status === "blocked" || status === "error" || (mark === "trust" && status !== "working")) {
      level = "urgent";
    } else if (status !== "working" && mark === "blocked") {
      level = "urgent";
    } else if (status === "done") {
      level = "done";
    }
    if (!level) continue;

    seen.add(a.address);
    const spaceName = a.space_name || labels["herdr.space"] || "";
    const tabName = a.tab_name || "";
    const programName = (typeof a.program === "string" ? a.program : a.program?.name) || a.app || "";
    const ts = Number(a.since || t?.status_ms || t?.created_ms || Date.now());

    if (labels["herdr.bot_owner"]) {
      const taskTitle = labels["herdr.bot_title"] || tabName || "支线";
      const body =
        mark === "trust" && status !== "working"
          ? "等你确认信任目录"
          : status === "error"
            ? "出错了，点开查看"
            : level === "urgent"
              ? "卡住了，等你处理"
              : "已完成，点开查看";
      out.push({
        id: `live-${a.address}`,
        terminal: a.address,
        source: "bot",
        level,
        title: `支线「${taskTitle}」`,
        body,
        ts,
        action: { type: "terminal", terminal: a.address },
      });
    } else if (labels["herdr.bot"]) {
      const botName = spaceName || labels["herdr.bot"];
      const body =
        status === "error"
          ? "出错了，点开查看"
          : level === "urgent"
            ? "在终端里等你确认"
            : "有新结果，点开查看";
      out.push({
        id: `live-${a.address}`,
        terminal: a.address,
        source: "bot",
        level,
        title: botName,
        body,
        ts,
        action: { type: "terminal", terminal: a.address },
      });
    } else {
      const title = programName || tabName || a.address;
      const where = [spaceName, tabName].filter(Boolean).join(" / ");
      const body =
        status === "error"
          ? `${where ? `${where} · ` : ""}出错了`
          : level === "urgent"
            ? `${where ? `${where} · ` : ""}等你确认`
            : `${where ? `${where} · ` : ""}已完成`;
      out.push({
        id: `live-${a.address}`,
        terminal: a.address,
        source: "agent",
        level,
        title,
        body,
        ts,
        action: { type: "terminal", terminal: a.address },
      });
    }
  }

  // Side tasks that are marked trust/blocked before reporting an agent status.
  for (const t of terminals || []) {
    if (t?.state !== "live" || !t.address || seen.has(t.address)) continue;
    const labels = t.labels || {};
    if (!labels["herdr.bot_owner"] && !labels["herdr.bot"]) continue;
    const mark = labels["herdr.bot_state"];
    const status = statusOf(t);
    const isUrgent = status === "blocked" || status === "error" || (mark === "trust" && !status) || (mark === "blocked" && status !== "working");
    if (!isUrgent) continue;
    const isSide = Boolean(labels["herdr.bot_owner"]);
    out.push({
      id: `live-${t.address}`,
      terminal: t.address,
      source: "bot",
      level: "urgent",
      title: isSide ? `支线「${labels["herdr.bot_title"] || "支线"}」` : labels["herdr.bot"],
      body: mark === "trust" && !status ? "等你确认信任目录" : status === "error" ? "出错了，点开查看" : "等你确认",
      ts: Number(t.status_ms || t.created_ms || Date.now()),
      action: { type: "terminal", terminal: t.address },
    });
  }

  const rank = { urgent: 0, done: 1 };
  return out.sort((a, b) => (rank[a.level] ?? 9) - (rank[b.level] ?? 9) || b.ts - a.ts);
}

/** Dedupe by `dedupeKey` (or `id`), preserving read state unless a newer timestamp arrived. */
export function mergeFeedItems(existing = [], incoming = [], maxItems = MAX_FEED_ITEMS) {
  const byKey = new Map();
  for (const item of existing || []) {
    if (!item) continue;
    const key = item.dedupeKey || item.id;
    if (key) byKey.set(key, { ...item });
  }
  for (const raw of incoming || []) {
    if (!raw) continue;
    const key = raw.dedupeKey || raw.id;
    if (!key) continue;
    const prev = byKey.get(key);
    if (!prev) {
      byKey.set(key, { ...raw, read: Boolean(raw.read) });
      continue;
    }
    const newer = Number(raw.ts || 0) > Number(prev.ts || 0);
    byKey.set(key, {
      ...prev,
      ...raw,
      read: newer ? Boolean(raw.read) : Boolean(prev.read),
    });
  }
  return [...byKey.values()]
    .sort((a, b) => Number(b.ts || 0) - Number(a.ts || 0))
    .slice(0, maxItems);
}

export function filterFeedItems(items = [], filter = "all") {
  if (filter === "urgent") return items.filter((it) => it.level === "urgent");
  if (filter === "sched") return items.filter((it) => it.source === "sched");
  if (filter === "agent") return items.filter((it) => it.source === "bot" || it.source === "agent");
  return items;
}

/** Compute bell badge state without double-counting live terminal items already unread in feed. */
export function summarizeNotifications({ liveItems = [], feedItems = [] } = {}) {
  const liveKeys = new Set(liveItems.map((it) => `${it.terminal}:${it.level}`));
  const dedupedUnreadFeed = feedItems.filter((it) => {
    if (it.read) return false;
    const term = it.terminal || it.action?.terminal;
    if (term && liveKeys.has(`${term}:${it.level}`)) return false;
    return true;
  });
  const liveUrgent = liveItems.filter((it) => it.level === "urgent").length;
  const feedUrgentUnread = dedupedUnreadFeed.filter((it) => it.level === "urgent").length;
  const urgentCount = liveUrgent + feedUrgentUnread;
  const unreadCount = liveItems.length + dedupedUnreadFeed.length;
  const badgeTone = urgentCount > 0 ? "urgent" : unreadCount > 0 ? "accent" : "none";
  const badgeText = urgentCount > 0 ? String(urgentCount) : unreadCount > 0 ? String(unreadCount) : "";
  return {
    liveCount: liveItems.length,
    liveUrgent,
    feedUnread: feedItems.filter((it) => !it.read).length,
    urgentCount,
    unreadCount,
    badgeTone,
    badgeText,
  };
}

export function cleanPreviewText(raw = "", maxLen = 140) {
  const lines = String(raw || "")
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((line) =>
      line
        .trim()
        .replace(/^#{1,6}\s+/, "")
        .replace(/^[-*+]\s+/, "")
        .replace(/\*\*([^*]+)\*\*/g, "$1")
        .replace(/`([^`]+)`/g, "$1")
        .replace(/\/private\/var\/folders\/[^\s)]+/g, "/tmp/…")
        .trim(),
    )
    .filter(Boolean);
  const text = lines.join(" · ").replace(/\s+/g, " ").trim();
  return text.length > maxLen ? `${text.slice(0, maxLen - 1)}…` : text;
}

export function formatRelativeTime(tsMs, nowMs = Date.now()) {
  const ts = Number(tsMs || 0);
  if (!ts) return "";
  const diff = Math.max(0, nowMs - ts);
  if (diff < 60_000) return "刚刚";
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} 分钟前`;
  const d = new Date(ts);
  const now = new Date(nowMs);
  const two = (n) => String(n).padStart(2, "0");
  const hhmm = `${two(d.getHours())}:${two(d.getMinutes())}`;
  const dayDiff = Math.round(
    (new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime() -
      new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime()) /
      86_400_000,
  );
  if (dayDiff <= 0) return hhmm;
  if (dayDiff === 1) return `昨天 ${hhmm}`;
  return `${two(d.getMonth() + 1)}-${two(d.getDate())}`;
}
