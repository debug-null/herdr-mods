// Pure UI helpers for `mods/bot-chat`: optimistic pending message deduplication,
// tool-call summary chips, date dividers, Markdown intro extraction, and catalogs.

export const BOTS_VERSION_KEY = "bots.version";

export const AVATAR_ICONS = {
  crown: "mods/bots/icons/crown.svg",
  code: "mods/bots/icons/code.svg",
  shield: "mods/bots/icons/shield.svg",
  bot: "mods/bots/icons/bot.svg",
};

export const BOT_AGENT_CATALOG = [
  { id: "opencode", name: "OpenCode", icon: "icons/opencode.svg", tint: false },
  { id: "claude", name: "Claude", icon: "icons/claude.svg", tint: false },
  { id: "devin", name: "Devin", icon: "icons/devin.png", tint: false },
  { id: "omp", name: "OMP", icon: "icons/pi.svg", tint: true },
  { id: "codex", name: "Codex", icon: "icons/codex.svg", tint: false },
  { id: "pi", name: "Pi", icon: "icons/pi.svg", tint: true },
];

export function hexWithAlpha(hex, alphaHex = "22") {
  const s = String(hex || "#3B82F6").trim();
  if (/^#[0-9a-f]{6}$/i.test(s)) return `${s}${alphaHex}`;
  return s;
}

export function avatarIconPath(avatarKey) {
  return AVATAR_ICONS[avatarKey] || AVATAR_ICONS.bot;
}

const PENDING_EXPIRE_MS = 95_000;

function normMsgText(s) {
  return String(s || "").replace(/\s+/g, " ").trim();
}

export function reconcilePendingMessages(
  transcriptMsgs = [],
  pendingList = [],
  nowMs = Date.now(),
) {
  const realUsers = [];
  (transcriptMsgs || []).forEach((m, idx) => {
    if (m?.role === "user") {
      realUsers.push({ idx, norm: normMsgText(m.text), time: Number(m.time || 0) });
    }
  });

  const consumedUserIndices = new Set();
  const remainingPending = [];

  for (const p of pendingList || []) {
    if (!p || !p.text) continue;
    if (nowMs - (p.sentAt || 0) > PENDING_EXPIRE_MS) continue;
    const want = normMsgText(p.text);
    const minUserOrdinal = Math.max(0, Number(p.baseUserCount || 0));

    let matched = false;
    for (let u = minUserOrdinal; u < realUsers.length; u++) {
      const cand = realUsers[u];
      if (consumedUserIndices.has(cand.idx)) continue;
      if (cand.norm === want || (want.length >= 6 && cand.norm.endsWith(want))) {
        consumedUserIndices.add(cand.idx);
        matched = true;
        break;
      }
    }
    if (!matched) {
      remainingPending.push(p);
    }
  }

  const merged = [
    ...(transcriptMsgs || []),
    ...remainingPending.map((p) => ({
      id: p.id,
      role: "user",
      text: p.text,
      tools: [],
      time: p.sentAt || nowMs,
      pending: true,
    })),
  ];

  return { merged, remainingPending };
}

export function formatToolSummaryChip(tools = []) {
  const list = Array.isArray(tools) ? tools : [];
  if (!list.length) return "";
  const seen = [];
  for (const t of list) {
    const n = String(t?.name || "tool").trim();
    if (n && !seen.includes(n)) seen.push(n);
  }
  const head = seen.slice(0, 3).join(", ");
  const ellipsis = seen.length > 3 ? "…" : "";
  return `已调用 ${list.length} 个工具 · ${head}${ellipsis}`;
}

export function formatClockTime(tsMs) {
  if (!tsMs) return "";
  const d = new Date(tsMs);
  if (Number.isNaN(d.getTime())) return "";
  const pad = (n) => String(n).padStart(2, "0");
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function formatDayHeading(tsMs, nowMs = Date.now()) {
  if (!tsMs) return "今天";
  const d = new Date(tsMs);
  const now = new Date(nowMs);
  const dayStart = (x) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const diffDays = Math.round((dayStart(now) - dayStart(d)) / 86_400_000);
  if (diffDays === 0) return "今天";
  if (diffDays === 1) return "昨天";
  return `${d.getMonth() + 1}月${d.getDate()}日`;
}

export function groupMessagesWithDayDividers(messages = [], nowMs = Date.now()) {
  const out = [];
  let lastDay = null;
  (messages || []).forEach((msg, index) => {
    const label = formatDayHeading(msg?.time || nowMs, nowMs);
    if (label !== lastDay) {
      lastDay = label;
      out.push({ kind: "day", label });
    }
    out.push({ kind: "msg", msg, index });
  });
  return out;
}

export function extractSoulIntro(soulMarkdown = "") {
  const lines = String(soulMarkdown || "")
    .split(/\r?\n/)
    .map((l) => l.trim());
  const paras = [];
  for (const ln of lines) {
    if (!ln || ln.startsWith("#") || ln.startsWith("<!--")) {
      if (paras.length) break;
      continue;
    }
    if (ln.startsWith("- ")) continue;
    paras.push(ln);
  }
  return paras.join(" ").slice(0, 180) || "独立持久人设与长期记忆，随时在后台为你待命。";
}
