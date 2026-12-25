// Shared cache + probe for open-in-editor. shared() survives overlay copies;
// localStorage does not (each popup is a new copy).
import { exec, setShared, shared, spaces, panes } from "herdr";

export const STORE = "open-in-editor";
export const EDITORS_TTL_MS = 30 * 60 * 1000;

export function shQuote(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

export function machineKey(machine) {
  return machine || "local";
}

export function store() {
  const value = shared(STORE);
  return value && typeof value === "object"
    ? value
    : { last: {}, editors: {}, folders: {} };
}

export function saveStore(next) {
  setShared(STORE, next);
}

const CODE_ICON = "icons/command-code.svg";

const JETBRAINS = [
  {
    id: "idea",
    name: "IntelliJ IDEA",
    apps: ["IntelliJ IDEA", "IntelliJ IDEA CE", "IntelliJ IDEA Ultimate", "IntelliJ IDEA Community Edition"],
    commands: ["idea"],
    keywords: ["intellij", "jetbrains", "java", "kotlin"],
  },
  {
    id: "webstorm",
    name: "WebStorm",
    apps: ["WebStorm"],
    commands: ["webstorm"],
    keywords: ["jetbrains", "javascript", "typescript"],
  },
  {
    id: "pycharm",
    name: "PyCharm",
    apps: ["PyCharm", "PyCharm CE", "PyCharm Professional", "PyCharm Community Edition"],
    commands: ["pycharm"],
    keywords: ["jetbrains", "python"],
  },
  {
    id: "goland",
    name: "GoLand",
    apps: ["GoLand"],
    commands: ["goland"],
    keywords: ["jetbrains", "golang"],
  },
  {
    id: "clion",
    name: "CLion",
    apps: ["CLion"],
    commands: ["clion"],
    keywords: ["jetbrains", "c", "cpp"],
  },
  {
    id: "phpstorm",
    name: "PhpStorm",
    apps: ["PhpStorm"],
    commands: ["phpstorm"],
    keywords: ["jetbrains", "php"],
  },
  {
    id: "rubymine",
    name: "RubyMine",
    apps: ["RubyMine"],
    commands: ["rubymine"],
    keywords: ["jetbrains", "ruby"],
  },
  {
    id: "rider",
    name: "Rider",
    apps: ["Rider"],
    commands: ["rider"],
    keywords: ["jetbrains", "dotnet", "csharp"],
  },
  {
    id: "datagrip",
    name: "DataGrip",
    apps: ["DataGrip"],
    commands: ["datagrip"],
    keywords: ["jetbrains", "database", "sql"],
  },
  {
    id: "rustrover",
    name: "RustRover",
    apps: ["RustRover"],
    commands: ["rustrover"],
    keywords: ["jetbrains", "rust"],
  },
  {
    id: "aqua",
    name: "Aqua",
    apps: ["Aqua"],
    commands: ["aqua"],
    keywords: ["jetbrains", "testing", "qa"],
  },
  {
    id: "fleet",
    name: "Fleet",
    apps: ["Fleet"],
    commands: ["fleet"],
    keywords: ["jetbrains"],
  },
  {
    id: "android-studio",
    name: "Android Studio",
    apps: ["Android Studio"],
    commands: ["studio"],
    paths: ["/Applications/Android Studio.app/Contents/MacOS/studio"],
    keywords: ["jetbrains", "android"],
  },
].map((item) => ({ icon: CODE_ICON, tint: true, paths: [], commands: [], keywords: [], ...item }));

export function editorCatalog() {
  return [
    {
      id: "cursor",
      name: "Cursor",
      icon: "icons/cursor.svg",
      tint: false,
      commands: ["cursor"],
      paths: [
        "$HOME/.local/bin/cursor",
        "/Applications/Cursor.app/Contents/Resources/app/bin/cursor",
      ],
      apps: ["Cursor"],
      keywords: ["ai", "vscode"],
    },
    {
      id: "code",
      name: "VS Code",
      icon: "mods/open-in-editor/icons/vscode.svg",
      tint: false,
      commands: ["code"],
      paths: [
        "/usr/local/bin/code",
        "/opt/homebrew/bin/code",
        "/Applications/Visual Studio Code.app/Contents/Resources/app/bin/code",
      ],
      apps: ["Visual Studio Code"],
      keywords: ["vscode", "visual studio", "vs code"],
    },
    {
      id: "vscode-insiders",
      name: "VS Code Insiders",
      icon: "mods/open-in-editor/icons/vscode.svg",
      tint: false,
      commands: ["code-insiders"],
      paths: [
        "/usr/local/bin/code-insiders",
        "/opt/homebrew/bin/code-insiders",
        "/Applications/Visual Studio Code - Insiders.app/Contents/Resources/app/bin/code-insiders",
      ],
      apps: ["Visual Studio Code - Insiders"],
      keywords: ["vscode", "visual studio", "insiders"],
    },
    {
      id: "vscodium",
      name: "VSCodium",
      icon: "mods/open-in-editor/icons/vscode.svg",
      tint: false,
      commands: ["codium"],
      paths: ["/Applications/VSCodium.app/Contents/Resources/app/bin/codium"],
      apps: ["VSCodium"],
      keywords: ["vscode", "codium"],
    },
    {
      id: "zed",
      name: "Zed",
      icon: "mods/open-in-editor/icons/zed.svg",
      tint: false,
      commands: ["zed"],
      paths: ["$HOME/.local/bin/zed", "/Applications/Zed.app/Contents/MacOS/cli"],
      apps: ["Zed"],
      keywords: ["editor"],
    },
    {
      id: "windsurf",
      name: "Windsurf",
      icon: CODE_ICON,
      tint: true,
      commands: ["windsurf"],
      paths: [
        "$HOME/.local/bin/windsurf",
        "/Applications/Windsurf.app/Contents/Resources/app/bin/windsurf",
      ],
      apps: ["Windsurf"],
      keywords: ["codeium", "ai", "vscode"],
    },
    {
      id: "antigravity",
      name: "Antigravity",
      icon: "icons/antigravity.svg",
      tint: false,
      commands: [],
      paths: [],
      apps: ["Antigravity"],
      keywords: ["google", "ai", "vscode"],
    },
    {
      id: "kiro",
      name: "Kiro",
      icon: "mods/open-in-editor/icons/kiro.svg",
      tint: false,
      commands: ["kiro"],
      paths: [],
      apps: ["Kiro"],
      keywords: ["aws", "ai"],
    },
    {
      id: "qoder",
      name: "Qoder",
      icon: "icons/qoder.svg",
      tint: true,
      commands: ["qoder"],
      paths: [],
      apps: ["Qoder"],
      keywords: ["ai", "vscode"],
    },
    {
      id: "qoder-cn",
      name: "Qoder CN",
      icon: "icons/qoder.svg",
      tint: true,
      commands: [],
      paths: [],
      apps: ["Qoder CN"],
      keywords: ["qoder", "ai", "vscode"],
    },
    {
      id: "trae",
      name: "Trae",
      icon: CODE_ICON,
      tint: true,
      commands: ["trae"],
      paths: [],
      apps: ["Trae"],
      keywords: ["ai", "vscode"],
    },
    {
      id: "trae-cn",
      name: "Trae CN",
      icon: CODE_ICON,
      tint: true,
      commands: [],
      paths: [],
      apps: ["Trae CN"],
      keywords: ["trae", "ai", "vscode"],
    },
    {
      id: "trae-solo-cn",
      name: "TRAE SOLO CN",
      icon: CODE_ICON,
      tint: true,
      commands: [],
      paths: [],
      apps: ["TRAE SOLO CN"],
      keywords: ["trae", "solo", "ai", "vscode"],
    },
    {
      id: "xcode",
      name: "Xcode",
      icon: "mods/open-in-editor/icons/xcode.svg",
      tint: false,
      commands: [],
      paths: [],
      apps: ["Xcode"],
      keywords: ["apple", "ios", "swift"],
    },
    ...JETBRAINS,
    {
      id: "sublime",
      name: "Sublime Text",
      icon: CODE_ICON,
      tint: true,
      commands: ["subl"],
      paths: ["/Applications/Sublime Text.app/Contents/SharedSupport/bin/subl"],
      apps: ["Sublime Text", "Sublime Text 3"],
      keywords: ["sublime"],
    },
    {
      id: "nova",
      name: "Nova",
      icon: CODE_ICON,
      tint: true,
      commands: ["nova"],
      paths: [],
      apps: ["Nova"],
      keywords: ["panic", "mac"],
    },
    {
      id: "bbedit",
      name: "BBEdit",
      icon: CODE_ICON,
      tint: true,
      commands: ["bbedit"],
      paths: [],
      apps: ["BBEdit"],
      keywords: ["barebones", "mac"],
    },
    {
      id: "textmate",
      name: "TextMate",
      icon: CODE_ICON,
      tint: true,
      commands: ["mate"],
      paths: [],
      apps: ["TextMate"],
      keywords: ["macromates", "mac"],
    },
    {
      id: "coteditor",
      name: "CotEditor",
      icon: CODE_ICON,
      tint: true,
      commands: ["coteditor"],
      paths: [],
      apps: ["CotEditor"],
      keywords: ["mac", "text"],
    },
    {
      id: "macvim",
      name: "MacVim",
      icon: "icons/vim.svg",
      tint: true,
      commands: ["mvim"],
      paths: [],
      apps: ["MacVim"],
      keywords: ["vim"],
    },
  ];
}

export function sortEditors(list, last) {
  return [...list].sort(
    (a, b) => Number(b.id === last) - Number(a.id === last) || a.name.localeCompare(b.name),
  );
}

export function filterEditors(list, query) {
  const tokens = String(query || "")
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);
  if (!tokens.length) return list;
  return list.filter((editor) => {
    const hay = [editor.id, editor.name, ...(editor.keywords || [])].join(" ").toLowerCase();
    return tokens.every((token) => hay.includes(token));
  });
}

function onOpts(machine, opts = {}) {
  return machine ? { ...opts, on: machine } : opts;
}

function spacePanes(space) {
  if (!space) return [];
  const tabIds = new Set((space.tabs ?? []).map((t) => t.id));
  return panes().filter((p) => tabIds.has(p.tab));
}

export function quickFolder(space) {
  if (!space) return null;
  const mine = spacePanes(space);
  return (
    mine.find((p) => p.focused)?.cwd ||
    mine.find((p) => p.cwd)?.cwd ||
    (space.folder && space.folder !== "/" ? space.folder : null)
  );
}

function shellPath(path) {
  return path.startsWith("$HOME/")
    ? `"$HOME"${shQuote(path.slice("$HOME".length))}`
    : shQuote(path);
}

function appCandidates(editor) {
  const dirs = [
    "/Applications",
    "$HOME/Applications",
    "/Applications/Utilities",
    "$HOME/Applications/JetBrains Toolbox",
    "/Applications/JetBrains Toolbox",
    "/Applications/Setapp",
    "$HOME/Applications/Setapp",
  ];
  const paths = [];
  for (const name of editor.apps || []) {
    for (const dir of dirs) paths.push(`${dir}/${name}.app`);
  }
  for (const path of editor.appPaths || []) paths.push(path);
  return [...new Set(paths)];
}

/** Build one shell script that probes every catalog editor in a single call. */
export function buildProbeScript(catalog = editorCatalog()) {
  const lines = ["set +e"];
  for (const editor of catalog) {
    lines.push("__bin=''; __app=''");
    for (const command of editor.commands || []) {
      lines.push(
        `if [ -z "$__bin" ]; then __bin=$(command -v ${shQuote(command)} 2>/dev/null || true); fi`,
      );
    }
    for (const path of editor.paths || []) {
      const quoted = shellPath(path);
      lines.push(`if [ -z "$__bin" ] && [ -x ${quoted} ]; then __bin=${quoted}; fi`);
    }
    const apps = appCandidates(editor);
    if (apps.length) {
      lines.push('if [ -z "$__app" ]; then');
      lines.push(`  for __p in ${apps.map(shellPath).join(" ")}; do`);
      lines.push('    if [ -d "$__p" ]; then __app="$__p"; break; fi');
      lines.push("  done");
      lines.push("fi");
    }
    lines.push(
      `if [ -n "$__bin" ] || [ -n "$__app" ]; then printf '%s\\t%s\\t%s\\n' ${shQuote(editor.id)} "$__bin" "$__app"; fi`,
    );
  }
  lines.push("exit 0");
  return lines.join("\n");
}

export async function probeEditors(machine) {
  const catalog = editorCatalog();
  const script = buildProbeScript(catalog);
  const result = await exec("sh", ["-lc", script], onOpts(machine, { timeout: 15000 }));
  if (!result || result.code !== 0) {
    const detail = String(result?.stderr || result?.stdout || "编辑器探测失败").trim();
    throw new Error(detail.split("\n").filter(Boolean).pop() || "编辑器探测失败");
  }

  const hits = new Map();
  for (const line of String(result.stdout || "").split("\n")) {
    if (!line) continue;
    const [id, bin = "", app = ""] = line.split("\t");
    if (!id) continue;
    hits.set(id, { bin: bin || null, app: app || null });
  }

  return catalog.flatMap((editor) => {
    const hit = hits.get(editor.id);
    if (!hit) return [];
    return [
      {
        id: editor.id,
        name: editor.name,
        icon: editor.icon,
        tint: Boolean(editor.tint),
        keywords: editor.keywords || [],
        bin: hit.bin,
        app: hit.app || editor.app || null,
        appOk: Boolean(hit.app || editor.app),
      },
    ];
  });
}

/**
 * Kept for callers that only need to resolve a CLI path; returns the first
 * executable found, or null.
 */
export async function resolveBin(editor, machine) {
  for (const command of editor.commands || []) {
    const result = await exec(
      "sh",
      ["-lc", `command -v ${shQuote(command)} 2>/dev/null || true`],
      onOpts(machine),
    ).catch(() => null);
    const found = String(result?.stdout || "").trim().split("\n").find(Boolean);
    if (found) return found;
  }
  for (const path of editor.paths || []) {
    const script = `f=${shellPath(path)}; if [ -x "$f" ]; then printf '%s' "$f"; fi`;
    const result = await exec("sh", ["-lc", script], onOpts(machine)).catch(() => null);
    const found = String(result?.stdout || "").trim();
    if (found) return found;
  }
  return null;
}

export async function resolveFolder(space, machine) {
  const cwd = quickFolder(space);
  if (!cwd) return null;
  const top = await exec("git", ["rev-parse", "--show-toplevel"], onOpts(machine, { cwd })).catch(
    () => null,
  );
  if (top && top.code === 0) {
    const root = String(top.stdout || "").trim();
    if (root) return root;
  }
  return cwd;
}

export function cacheFresh(machine) {
  const cached = store().editors?.[machineKey(machine)];
  return Boolean(
    cached?.list?.length && Date.now() - (cached.at || 0) < EDITORS_TTL_MS,
  );
}

/** Warm the shared cache for the active space's machine. Safe to call often. */
export async function warmActiveSpace() {
  const space = spaces().find((s) => s.active);
  const machine = space?.machine || null;
  const mk = machineKey(machine);
  if (cacheFresh(machine)) return store().editors[mk];

  const [folder, list] = await Promise.all([
    resolveFolder(space, machine).catch(() => null),
    probeEditors(machine),
  ]);
  const next = store();
  next.editors = {
    ...(next.editors || {}),
    [mk]: { at: Date.now(), list },
  };
  if (space && folder) {
    next.folders = {
      ...(next.folders || {}),
      [space.id]: { folder, at: Date.now() },
    };
  }
  saveStore(next);
  return next.editors[mk];
}
