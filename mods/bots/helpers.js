// Pure sidebar sizing, runtime status derivation, hover-frozen sorting, and catalogs
// for `mods/bots` (top-left Bots shelf & new-bot modal).

export const BOTS_VERSION_KEY = "bots.version";
export const BOTS_SPACES_KEY = "bots.spaces";
export const BOTS_UI_KEY = "bots.ui";
export const BOTS_PREV_PANEL_KEY = "bots.prev_panel";
export const SHELF_NODE_ID = "bots-shelf";

export const INSPECTOR_TABS = ["home", "soul", "connectors", "chats", "files", "settings"];

export const MASCOT_CODES = [
  "A1", "B1", "D1", "E1", "F1", "G1", "H1", "H2", "I1", "J1",
  "K2", "L2", "M1", "N1", "O1", "P3", "Q1", "R3", "S2", "T1",
];

export function mascotPath(avatar) {
  const m = /^mascot:([A-Z][0-9])$/.exec(String(avatar || "").trim());
  return m && MASCOT_CODES.includes(m[1]) ? `mods/bots/mascots/${m[1]}.svg` : null;
}

export function normalizeBotUi(raw) {
  const r = raw && typeof raw === "object" ? raw : {};
  const tab = INSPECTOR_TABS.includes(r.tab) ? r.tab : "home";
  const soulSub = ["soul", "memory", "skills"].includes(r.soulSub) ? r.soulSub : "soul";
  return {
    active: Boolean(r.active && r.botId),
    botId: r.botId ? String(r.botId) : null,
    chatId: r.chatId ? String(r.chatId) : null,
    tab,
    soulSub,
    soulEdit: Boolean(r.soulEdit),
    surface: r.surface === "terminal" ? "terminal" : "chat",
    rightOpen: r.rightOpen !== false,
    spaceId: r.spaceId ? String(r.spaceId) : null,
    v: Number(r.v || 0),
  };
}

export const BOT_PALETTE = [
  "#3B82F6",
  "#10B981",
  "#D97706",
  "#8B5CF6",
  "#EC4899",
  "#06B6D4",
];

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
  if (/^#[0-9a-fA-F]{6}$/.test(s)) return `${s}${alphaHex}`;
  return s;
}

export function avatarIconPath(avatarKey) {
  return AVATAR_ICONS[avatarKey] || AVATAR_ICONS.bot;
}

export function formatBotAge(tsMs, nowMs = Date.now()) {
  if (!tsMs) return "";
  const sec = Math.max(0, Math.floor((nowMs - tsMs) / 1000));
  if (sec < 60) return "刚刚";
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}m`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr}h`;
  return `${Math.floor(hr / 24)}d`;
}

export function computeBotsShelfPx(
  { open = true, count = 0, subRows = 0, collapsedRail = false, quickSend = false } = {},
) {
  const HEADER_H = 36;
  const QUICK_SEND_H = 36;
  if (collapsedRail || !open || count <= 0) return HEADER_H;
  // 36px header + 8px vertical pad + 48px Orca card rows + 28px nested subthread rows,
  // plus the quick-send row, capped at 360px
  const quick = quickSend ? QUICK_SEND_H : 0;
  return Math.min(
    360,
    HEADER_H + 8 + quick + count * 48 + Math.max(0, Number(subRows) || 0) * 28,
  );
}

export function deriveBotRuntimeState(
  bot,
  { terminals = [], agents = [], machines = [], nowMs = Date.now() } = {},
) {
  const machine = bot?.machine && bot.machine !== "local" ? bot.machine : null;
  const activeChat = bot?.active_chat || bot?.chats?.[0] || null;
  const activityAt = Number(activeChat?.last_activity_at || bot?.updated_at || bot?.created_at || 0);
  const preview = (activeChat?.last_preview || "").trim();

  if (machine) {
    const mEntry = (machines || []).find((m) => m.name === machine);
    if (mEntry && mEntry.layout === "unavailable") {
      return {
        status: "offline",
        statusLabel: "远端离线",
        subtitle: preview || `${machine} 未连接`,
        urgent: 0,
        activityAt,
        ageText: formatBotAge(activityAt, nowMs),
        terminalAddr: null,
        machine,
      };
    }
  }

  const botTerms = (terminals || []).filter(
    (t) =>
      t?.state === "live" &&
      t?.labels?.["herdr.bot"] === bot?.id &&
      (machine ? String(t.address || "").startsWith(`${machine}/`) : !String(t.address || "").includes("/")),
  );

  const agentByAddr = new Map((agents || []).map((a) => [a.address, a]));
  let topStatus = null;
  let activeAddr = null;

  for (const tm of botTerms) {
    const ag = agentByAddr.get(tm.address);
    const st = ag?.status || (typeof tm.status === "string" ? tm.status : tm.status?.state) || "idle";
    if (!activeAddr || tm.labels?.["herdr.bot_chat"] === activeChat?.id) {
      activeAddr = tm.address;
    }
    if (st === "blocked") {
      topStatus = "blocked";
      activeAddr = tm.address;
      break;
    }
    if (st === "working") {
      topStatus = "working";
      activeAddr = tm.address;
    } else if (!topStatus) {
      topStatus = st;
    }
  }

  const hasUnread = Boolean(preview && activityAt > Number(bot?.last_read_at || 0));

  if (topStatus === "blocked") {
    return {
      status: "blocked",
      statusLabel: "等待确认",
      subtitle: "需要你确认权限或选择",
      urgent: 3,
      activityAt,
      ageText: formatBotAge(activityAt, nowMs),
      terminalAddr: activeAddr,
      machine,
    };
  }

  if (topStatus === "working") {
    return {
      status: "working",
      statusLabel: "思考中…",
      subtitle: preview ? `思考中 · ${preview}` : "正在执行任务…",
      urgent: 2,
      activityAt,
      ageText: formatBotAge(activityAt, nowMs),
      terminalAddr: activeAddr,
      machine,
    };
  }

  if (hasUnread) {
    return {
      status: "unread",
      statusLabel: "新回复",
      subtitle: preview,
      urgent: 1,
      activityAt,
      ageText: formatBotAge(activityAt, nowMs),
      terminalAddr: activeAddr,
      machine,
    };
  }

  if (botTerms.length > 0) {
    return {
      status: "idle",
      statusLabel: "在线",
      subtitle: preview || "在线待命，点击继续对话",
      urgent: 0,
      activityAt,
      ageText: formatBotAge(activityAt, nowMs),
      terminalAddr: activeAddr,
      machine,
    };
  }

  return {
    status: "resting",
    statusLabel: "待命",
    subtitle: preview || "点击唤醒并开始对话",
    urgent: 0,
    activityAt,
    ageText: formatBotAge(activityAt, nowMs),
    terminalAddr: null,
    machine,
  };
}

export function arrangeSidebarBots(
  items = [],
  { hovered = false, previousOrderIds = [] } = {},
) {
  const list = [...items];
  if (hovered && Array.isArray(previousOrderIds) && previousOrderIds.length) {
    const pos = new Map(previousOrderIds.map((id, idx) => [id, idx]));
    list.sort((a, b) => {
      const ia = pos.has(a.bot.id) ? pos.get(a.bot.id) : 9999 + (a.bot.sidebar_order || 0);
      const ib = pos.has(b.bot.id) ? pos.get(b.bot.id) : 9999 + (b.bot.sidebar_order || 0);
      return ia - ib;
    });
    return list;
  }

  list.sort((a, b) => {
    if (b.state.urgent !== a.state.urgent) return b.state.urgent - a.state.urgent;
    if (b.state.activityAt !== a.state.activityAt) return b.state.activityAt - a.state.activityAt;
    return (a.bot.sidebar_order || 0) - (b.bot.sidebar_order || 0);
  });
  return list;
}
