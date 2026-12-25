// Pure formatting and sizing helpers for the left-sidebar T3-style Archive Shelf.

export const SHELF_FIRST = 10;
export const SHELF_MORE = 25;
export const BROWSER_PAGE = 50;

export const AGENT_ICONS = {
  claude: { name: "Claude", icon: "icons/claude.svg", tint: false },
  codex: { name: "Codex", icon: "icons/codex.svg", tint: false },
  pi: { name: "Pi", icon: "icons/pi.svg", tint: true },
  omp: { name: "OMP", icon: "icons/pi.svg", tint: true },
  cursor: { name: "Cursor", icon: "icons/cursor.svg", tint: false },
  opencode: { name: "OpenCode", icon: "icons/opencode.svg", tint: false },
  antigravity: { name: "Antigravity", icon: "icons/antigravity.svg", tint: false },
  devin: { name: "Devin", icon: "icons/devin.png", tint: false },
};

const GENERIC_TITLES = new Set([
  "",
  "zsh",
  "bash",
  "sh",
  "fish",
  "claude",
  "claude code",
  "opencode",
  "devin",
  "codex",
  "omp",
  "pi",
  "cursor",
  "agy",
  "terminal",
  "终端",
]);

export function cleanDisplayTitle(raw) {
  let s = String(raw ?? "").trim();
  if (!s) return "";
  // Strip common agent TUI title prefixes ("OC | ", "devin: ", "π > 🖥️ ", spinner glyphs)
  s = s
    .replace(/^OC\s*\|\s*/i, "")
    .replace(/^devin:\s*/i, "")
    .replace(/^π\s*>\s*(?:🖥️\s*)?/u, "")
    .replace(/^(?:\[[ !.]\]\s*|[✦⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏✋⏳●◉○]\uFE0F?\s*[-:]?\s*)+/u, "")
    .trim();
  return s;
}

export function isMeaningfulTitle(text) {
  const cleaned = cleanDisplayTitle(text);
  if (!cleaned) return false;
  if (/^\d+$/.test(cleaned)) return false;
  if (/^[~/]|^[A-Za-z]:\\/.test(cleaned)) return false;
  if (cleaned.includes("@") && cleaned.includes(":")) return false;
  return !GENERIC_TITLES.has(cleaned.toLowerCase());
}

export function formatAgeShort(archivedAtMs, nowMs = Date.now()) {
  if (!archivedAtMs) return "";
  const diffMin = Math.floor(Math.max(0, nowMs - archivedAtMs) / 60_000);
  if (diffMin < 1) return "<1m";
  if (diffMin < 60) return `${diffMin}m`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h`;
  return `${Math.floor(diffHr / 24)}d`;
}

export function formatShelfRow(rec, nowMs = Date.now()) {
  const terms = Array.isArray(rec?.terminals) ? rec.terminals : [];
  const lead =
    terms.find((t) => t && t.agent && t.agent !== "shell" && t.session_id) ||
    terms.find((t) => t && t.agent && t.agent !== "shell") ||
    terms[0] ||
    null;

  const agent = lead?.agent || "shell";
  const namedTab = rec?.tab_named && isMeaningfulTitle(rec.tab_name) ? cleanDisplayTitle(rec.tab_name) : "";
  const leadTitle = isMeaningfulTitle(lead?.title) ? cleanDisplayTitle(lead.title) : "";
  const spaceName = (rec?.space_name || "").trim() || "工作区";

  let primaryText = namedTab || leadTitle;
  if (!primaryText) {
    const rawTitle = cleanDisplayTitle(rec?.title || "");
    const strippedSpace = rawTitle.startsWith(`${spaceName} · `)
      ? rawTitle.slice(`${spaceName} · `.length).trim()
      : rawTitle;
    primaryText = isMeaningfulTitle(strippedSpace) ? strippedSpace : spaceName;
  }

  const machine = rec?.machine && rec.machine !== "local" ? rec.machine : null;
  const secondaryParts = [];
  if (primaryText !== spaceName) secondaryParts.push(spaceName);
  if (machine) secondaryParts.push(machine);
  if (terms.length > 1) secondaryParts.push(`${terms.length}窗格`);

  const canPreview = terms.some((t) => Boolean(t?.session_id && AGENT_ICONS[t.agent]));

  return {
    id: rec.id,
    agent,
    lead,
    primaryText,
    secondaryText: secondaryParts.join(" · "),
    ageText: formatAgeShort(rec?.archived_at, nowMs),
    terminalCount: terms.length,
    canPreview,
    machine,
  };
}

export function sliceShelfRows(items = [], limit = SHELF_FIRST) {
  const list = Array.isArray(items) ? items : [];
  const cap = Math.max(1, Number(limit) || SHELF_FIRST);
  const visible = list.slice(0, cap);
  return {
    visible,
    remaining: Math.max(0, list.length - visible.length),
    total: list.length,
  };
}

export function computeShelfHeightPx({
  open = false,
  count = 0,
  hasMore = false,
  collapsedRail = false,
} = {}) {
  const HEADER_H = 34;
  if (collapsedRail || !open) return HEADER_H;
  if (count <= 0) return HEADER_H + 34;
  const moreH = hasMore ? 28 : 0;
  // 34px header + 8px vertical pad + 32px per visible row + optional Show More bar, capped at 224px
  return Math.min(224, HEADER_H + 8 + count * 32 + moreH);
}

export function filterShelfArchives(archives = [], rawQuery = "") {
  const q = String(rawQuery || "").trim().toLowerCase();
  if (!q) return archives;
  return (archives || []).filter((rec) => {
    const row = formatShelfRow(rec);
    const hay = [
      rec.title || "",
      rec.space_name || "",
      rec.tab_name || "",
      rec.machine || "本机",
      row.primaryText,
      row.secondaryText,
      ...(rec.terminals || []).flatMap((t) => [t.agent || "", t.title || "", t.cwd || "", t.session_id || ""]),
    ]
      .join(" ")
      .toLowerCase();
    return hay.includes(q);
  });
}
