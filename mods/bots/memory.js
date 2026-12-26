// `- fact` lines in MEMORY.md.

const BULLET_RE = /^\s*[-*]\s+(.+)$/;
const META_RE = /^(?:(\d{4}-\d{2}-\d{2})\s+)?(?:(Rule|Prefers|Decided|Fact|Lesson)\s*[:：]\s*)?(.+)$/i;
const KIND_CANON = {
  rule: "Rule",
  prefers: "Prefers",
  decided: "Decided",
  fact: "Fact",
  lesson: "Lesson",
};

export function parseMemoryFactMeta(fact = "") {
  const clean = String(fact || "").trim();
  const m = META_RE.exec(clean);
  if (!m) return { date: null, kind: null, text: clean };
  const date = m[1] || null;
  const kind = m[2] ? KIND_CANON[m[2].toLowerCase()] || m[2] : null;
  const text = (m[3] || "").trim() || clean;
  return { date, kind, text };
}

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
