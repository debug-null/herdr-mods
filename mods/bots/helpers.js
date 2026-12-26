// Pure sidebar sizing, runtime status derivation, hover-frozen sorting, and catalogs
// for `mods/bots` (top-left Bots shelf & new-bot modal).

export const BOTS_VERSION_KEY = "bots.version";
export const BOTS_SPACES_KEY = "bots.spaces";
export const SHELF_NODE_ID = "bots-shelf";
export const RIBBON_NODE_ID = "bot-ribbon";
export const RIBBON = { base: 42, withNeeds: 82 };

export function ribbonHeight(hasNeeds) {
  return hasNeeds ? RIBBON.withNeeds : RIBBON.base;
}

export const MASCOT_CODES = [
  "A1", "B1", "D1", "E1", "F1", "G1", "H1", "H2", "I1", "J1",
  "K2", "L2", "M1", "N1", "O1", "P3", "Q1", "R3", "S2", "T1",
];

export function mascotPath(avatar) {
  const m = /^mascot:([A-Z][0-9])$/.exec(String(avatar || "").trim());
  return m && MASCOT_CODES.includes(m[1]) ? `mods/bots/mascots/${m[1]}.svg` : null;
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

export function formatElapsed(fromMs, nowMs = Date.now()) {
  const min = Math.floor(Math.max(0, nowMs - Number(fromMs || nowMs)) / 60000);
  if (min < 1) return "刚刚";
  if (min < 60) return `${min} 分钟`;
  return min < 1440 ? `${Math.floor(min / 60)} 小时` : `${Math.floor(min / 1440)} 天`;
}

/** Today 08:40 / 昨天 21:12 / 12-24 */
export function clockText(ms, nowMs = Date.now()) {
  const d = new Date(Number(ms));
  const two = (n) => String(n).padStart(2, "0");
  const time = `${two(d.getHours())}:${two(d.getMinutes())}`;
  const days = Math.round((new Date(nowMs).setHours(0, 0, 0, 0) - new Date(d).setHours(0, 0, 0, 0)) / 86400000);
  return days <= 0 ? time : days === 1 ? `昨天 ${time}` : `${two(d.getMonth() + 1)}-${two(d.getDate())}`;
}

/** The last thing an agent's screen says it did: step lines or live spinner counters, not its input box. */
export function lastOutput(screen = "") {
  const steps = String(screen || "")
    .split("\n")
    .map((x) => x.trim())
    .filter(
      (x) =>
        (/^[✓✗●⏺•→▸]\s+\S/.test(x) && !/^⏺ [~/]/.test(x)) ||
        /^[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]\s+\S/.test(x),
    );
  return steps.pop() || "";
}

const SHELLS = new Set(["zsh", "bash", "sh", "fish", "nu", "dash", "ksh"]);
const LINK_TTL_MS = 30 * 60 * 1000;

const statusOf = (t) => (typeof t?.status === "string" ? t.status : t?.status?.state) || null;

/** `<bot id>@<ms>` labels written by bots/collab.py; stale ones count as unset. */
export function linkedBot(value, nowMs = Date.now()) {
  const [id, at] = String(value || "").split("@");
  return id && Number(at) && nowMs - Number(at) < LINK_TTL_MS ? id : null;
}

/** The bot's live main terminal. */
export function homeTerminal(terminals, botId) {
  return (
    (terminals || []).find(
      (t) =>
        t?.state === "live" &&
        t.labels?.["herdr.bot"] === botId &&
        [undefined, `home-${botId}`].includes(t.labels["herdr.bot_chat"]),
    ) || null
  );
}

export const agentLeft = (t) => {
  const name = typeof t?.program === "string" ? t.program : t?.program?.name;
  return !statusOf(t) && SHELLS.has(String(name || t?.agent || "").toLowerCase());
};

const TASK_ORDER = { needs: 0, working: 1, done: 2 };

/** Side tasks a bot sent out, the ones that need the owner first. */
export function sideTasks(terminals, botId) {
  return (terminals || [])
    .filter((t) => t?.state === "live" && t.labels?.["herdr.bot_owner"] === botId)
    .map((t) => {
      const status = statusOf(t);
      const mark = t.labels["herdr.bot_state"];
      let state = "working";
      if (status === "blocked" || status === "error" || (mark === "trust" && !status)) state = "needs";
      else if (status !== "working" && mark === "blocked") state = "needs";
      else if (status !== "working" && (mark === "done" || status === "done" || status === "idle")) state = "done";
      return {
        address: t.address,
        title: t.labels["herdr.bot_title"] || "支线",
        state,
        reported: mark === "done",
        trust: mark === "trust" && !status,
        startedMs: Number(t.created_ms || t.started_ms || 0),
        cwd: t.cwd || "",
      };
    })
    .sort((a, b) => TASK_ORDER[a.state] - TASK_ORDER[b.state] || b.startedMs - a.startedMs);
}

/** "devin: 查看提交" / "OC | 鉴权结论" -> the topic alone. */
export function topicOf(title) {
  const s = String(title || "").replace(/^\W*(devin|claude|codex|omp|pi|opencode|oc)\s*[:|·-]\s*/i, "").trim();
  return /^(devin|claude code|claude|codex|omp|pi|opencode)?$/i.test(s) ? "" : s;
}

/**
 * What one bot is doing, in the owner's words.
 * tone: needs | working | waiting | done | idle | off
 */
export function botView(bot, { terminals = [], agents = [], bots = [], nowMs = Date.now() } = {}) {
  const term = homeTerminal(terminals, bot?.id);
  const tasks = sideTasks(terminals, bot?.id);
  const nameOf = (id) => bots.find((b) => b.id === id)?.name || id;
  const out = (tone, text) => ({ tone, text, term, tasks });
  const role = bot?.role || "";
  const stuck = tasks.find((k) => k.state === "needs");
  const running = tasks.filter((k) => k.state === "working").length;

  if (bot?.machine) return out("off", `在 ${bot.machine} 上`);
  // agents() turns done into idle once the owner has looked; terminals() keeps the raw word.
  const seen = agents.find((a) => a.address === term?.address)?.status;
  const status = term && !agentLeft(term) ? seen || statusOf(term) || "idle" : null;
  if (status === "blocked") return out("needs", "等你确认");
  if (status === "error") return out("needs", "出错了，点开看看");
  if (stuck) return out("needs", `支线「${stuck.title}」等你处理`);
  const asker = linkedBot(term?.labels?.["herdr.bot_from"], nowMs);
  if (status === "working") {
    if (asker) return out("working", `正在回答${nameOf(asker)}`);
    const topic = topicOf(term.title);
    return out("working", topic ? `正在处理：${topic}` : "正在处理");
  }
  const peer = linkedBot(term?.labels?.["herdr.bot_wait"], nowMs);
  if (peer) return out("waiting", `在等${nameOf(peer)}回复`);
  if (running) return out("waiting", `在等 ${running} 个支线`);
  if (status === "done") return out("done", "有新结果，点开查看");
  return out(status ? "idle" : "off", role || (status ? "空闲" : "点开即启动"));
}

export const SHELF = { header: 36, row: 46, task: 28, pad: 8, max: 420 };

export function shelfHeight({ open = true, narrow = false, taskCounts = [] } = {}) {
  if (narrow || !open || !taskCounts.length) return SHELF.header;
  const tasks = taskCounts.reduce((sum, n) => sum + n, 0);
  return Math.min(SHELF.max, SHELF.header + SHELF.pad + taskCounts.length * SHELF.row + tasks * SHELF.task);
}
