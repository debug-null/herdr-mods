// Pure UI helpers for `mods/bot-chat`: optimistic pending message deduplication,
// tool-call summary chips, date dividers, Markdown intro extraction, and catalogs.

export const BOTS_VERSION_KEY = "bots.version";
export const BOTS_UI_KEY = "bots.ui";
export const INSPECTOR_TABS = ["home", "soul", "connectors", "chats", "files", "settings"];

export function normalizeBotUi(raw) {
  const r = raw && typeof raw === "object" ? raw : {};
  const soulSub = ["soul", "memory", "skills"].includes(r.soulSub) ? r.soulSub : "soul";
  return {
    active: Boolean(r.active && r.botId),
    botId: r.botId ? String(r.botId) : null,
    chatId: r.chatId ? String(r.chatId) : null,
    tab: INSPECTOR_TABS.includes(r.tab) ? r.tab : "home",
    soulSub,
    soulEdit: Boolean(r.soulEdit),
    surface: r.surface === "terminal" ? "terminal" : "chat",
    rightOpen: r.rightOpen !== false,
    spaceId: r.spaceId ? String(r.spaceId) : null,
    v: Number(r.v || 0),
  };
}

export const MASCOT_CODES = [
  "A1", "B1", "D1", "E1", "F1", "G1", "H1", "H2", "I1", "J1",
  "K2", "L2", "M1", "N1", "O1", "P3", "Q1", "R3", "S2", "T1",
];

export function mascotPath(avatar) {
  const m = /^mascot:([A-Z][0-9])$/.exec(String(avatar || "").trim());
  return m && MASCOT_CODES.includes(m[1]) ? `mods/bots/mascots/${m[1]}.svg` : null;
}

export const CONNECTOR_CATALOG = [
  {
    id: "feishu",
    name: "飞书 / Lark",
    badge: "飞",
    color: "#1456f0",
    desc: "在飞书群聊 @提及 或私信中直接派活并接收日报",
    how: "在飞书群 @ 提及 Bot",
    detail: "外部群聊 / 私信桥接配置",
  },
  {
    id: "telegram",
    name: "Telegram",
    badge: "TG",
    color: "#229ED9",
    desc: "绑定专属 Telegram Bot，手机随时远程对话",
    how: "直接私信 Telegram Bot",
    detail: "Telegram Bot 长轮询 / Webhook 桥接配置",
  },
  {
    id: "wecom",
    name: "企业微信",
    badge: "企",
    color: "#2bad64",
    desc: "接入企业微信机器人群，推送告警卡片与接受回调",
    how: "群机器人 Webhook / 应用消息回调",
    detail: "企业微信机器人配置",
  },
  {
    id: "slack",
    name: "Slack",
    badge: "SL",
    color: "#e01e5a",
    desc: "在 Slack 频道和讨论串中与 Bot 协作",
    how: "在频道 @ 提及 Bot",
    detail: "Slack App 事件订阅与回复配置",
  },
  {
    id: "github",
    name: "GitHub / GitLab",
    badge: "GH",
    color: "#6e7681",
    desc: "PR / MR 创建或 @提及 时自动触发评审与修复",
    how: "在 PR / MR 评论 @ 提及 Bot",
    detail: "仓库事件 Webhook 与 Token 配置",
  },
  {
    id: "webhook",
    name: "自定义 Webhook",
    badge: "WH",
    color: "#10b981",
    desc: "让监控告警、CI 脚本通过 HTTP POST 唤醒 Bot",
    how: "POST 到 Webhook 端点",
    detail: "等待外部系统 POST 触发",
  },
];

export function connectorMeta(kind) {
  return CONNECTOR_CATALOG.find((c) => c.id === kind) || {
    id: kind || "webhook",
    name: String(kind || "连接器"),
    badge: "CX",
    color: "#6e7681",
    desc: "",
    how: "",
    detail: "",
  };
}

export function connectorStatusLabel(status) {
  if (status === "connected") return "已连接";
  if (status === "disabled") return "已停用";
  if (status === "needs_auth") return "需要重新授权";
  return String(status || "已配置");
}

const BULLET_RE = /^\s*[-*]\s+(.+)$/;

export function parseMemoryFacts(memoryMarkdown = "") {
  const out = [];
  for (const line of String(memoryMarkdown || "").split(/\r?\n/)) {
    const m = BULLET_RE.exec(line);
    if (m && m[1].trim()) out.push(m[1].trim());
  }
  return out;
}

export function appendMemoryFact(memoryMarkdown = "", fact = "") {
  const clean = String(fact || "").replace(/\s+/g, " ").trim();
  if (!clean) return String(memoryMarkdown || "");
  const existing = parseMemoryFacts(memoryMarkdown).map((x) =>
    x.replace(/\s+/g, " ").trim().toLowerCase(),
  );
  if (existing.includes(clean.toLowerCase())) return String(memoryMarkdown || "");
  const base = String(memoryMarkdown || "").replace(/\s+$/, "");
  if (!base) return `# MEMORY\n- ${clean}\n`;
  return `${base}\n- ${clean}\n`;
}

export function removeMemoryFactByIndex(memoryMarkdown = "", index = -1) {
  let seen = 0;
  const out = [];
  for (const raw of String(memoryMarkdown || "").split(/\r?\n/)) {
    if (BULLET_RE.test(raw)) {
      if (seen === index) {
        seen += 1;
        continue;
      }
      seen += 1;
    }
    out.push(raw);
  }
  if (seen === 0) return String(memoryMarkdown || "");
  const joined = out.join("\n").replace(/\n{3,}/g, "\n\n").replace(/\s+$/, "");
  return `${joined || "# MEMORY"}\n`;
}

export const AVATAR_ICONS = {
  crown: "mods/bots/icons/crown.svg",
  code: "mods/bots/icons/code.svg",
  shield: "mods/bots/icons/shield.svg",
  bot: "mods/bots/icons/bot.svg",
};

export const BOT_AGENT_CATALOG = [
  { id: "opencode", name: "OpenCode", icon: "icons/opencode.svg", tint: true },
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
