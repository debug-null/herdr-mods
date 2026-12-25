// SCM module for files-md — multi-repo & submodule discovery, stage/unstage/discard/commit,
// tree/flat change view with hover-reveal actions, compact collapsible commit bar,
// and review-loop floating diff window (prev/next file, stage/unstage, open full file).
import { div, svg } from "gpui-kit";
import { v_flex, h_flex, Textarea, Scrollbar, v_virtual_list } from "gpui-base";
import { exec, readTextFile, settings, props, closeOverlay, notify, setShared } from "herdr";

export const READ = [
  "--no-optional-locks",
  "-c", "core.fsmonitor=false",
  "-c", "diff.autoRefreshIndex=false",
];

export const DIFF_CLOSED_KEY = "files-scm.diffClosed";
export const SCM_DIRTY_KEY = "files-scm.dirtySeq";
export const OPEN_FILE_KEY = "files-scm.openFile";

const ICON = (name) => `mods/files-md/${name}.svg`;
const MAX_DISCOVERED_REPOS = 24;

const countLines = (text) => (text ? text.split("\n").length - Number(text.endsWith("\n")) : 0);

const untab = (text) =>
  text.replace(/[^\t]*\t/g, (s) => s.slice(0, -1).padEnd((s.length - 1) - ((s.length - 1) % 4) + 4));

const FILE_ICONS = [
  [/\.(png|jpe?g|gif|webp|svg|ico|bmp|avif|tiff?)$/i, [ICON("image"), "ansi4"]],
  [/\.(tsx?|jsx?|mjs|cjs|vue|svelte|py|rs|go|java|kt|rb|php|c|cc|cpp|h|hpp|cs|swift|sh|zsh|bash|sql|lua)$/i, [ICON("code"), "ansi4"]],
  [/\.(css|scss|sass|less|styl)$/i, [ICON("hash"), "ansi5"]],
  [/\.(json|jsonc|ya?ml|toml|xml|ini|cfg|conf|lock)$/i, [ICON("braces"), "ansi3"]],
  [/\.(md|mdx|markdown|txt|rst|adoc)$/i, ["mods/workspace-chrome/file-text.svg", "ansi6"]],
];

export function fileIcon(path) {
  for (const [re, icon] of FILE_ICONS) if (re.test(path ?? "")) return icon;
  return [ICON("file"), "muted"];
}

export function statusColor(status, t) {
  if (status === "A" || status === "?") return t.ansi2;
  if (status === "D" || status === "U") return t.ansi1;
  if (status === "R") return t.ansi4;
  return t.blocked;
}

export function diffRows(lines) {
  let old = 0;
  let next = 0;
  return lines.map((line) => {
    const match = /^@@ -(\d+)(?:,\d+)? \+(\d+)/.exec(line);
    if (match) {
      old = +match[1];
      next = +match[2];
      return { kind: "@", text: line };
    }
    const kind = line[0];
    if (kind === "-") return { kind, number: old++, text: untab(line.slice(1)) || " " };
    if (kind === "+") return { kind, number: next++, text: untab(line.slice(1)) || " " };
    if (kind === " ") {
      old++;
      return { kind, number: next++, text: untab(line.slice(1)) || " " };
    }
    return { kind: "", text: line };
  });
}

function numstats(r) {
  const map = {};
  for (const entry of (r.stdout ?? "").split("\0")) {
    const [a, d, ...parts] = entry.split("\t");
    if (!parts.length) continue;
    map[parts.join("\t")] = { add: Number(a) || 0, del: Number(d) || 0, binary: a === "-" };
  }
  return map;
}

async function gitlinks(git) {
  const r = await git(["ls-files", "--stage", "-z"]);
  const out = new Map();
  for (const entry of (r.stdout ?? "").split("\0")) {
    const m = /^(\d{6}) ([0-9a-f]+) \d+\t(.*)$/.exec(entry);
    if (m && m[1] === "160000") out.set(m[3], m[2]);
  }
  return out;
}

async function submoduleFlags(git) {
  const r = await git(["submodule", "status"]);
  const out = new Map();
  for (const line of (r.stdout ?? "").split("\n")) {
    if (!line) continue;
    const m = /^([+\-U ])([0-9a-f]+)\s+(.+?)(?:\s+\([^)]*\))?$/.exec(line);
    if (m) out.set(m[3], m[1]);
  }
  return out;
}

const isExecBusy = (err) => /execs are running already|exec.*busy/i.test(String(err?.message ?? err));

// herdr.exec caps concurrent calls; retry briefly instead of failing a whole refresh
// when another agent is using the command slots at the same time.
async function execRetry(cmd, args, opts = {}, tries = 6) {
  let last;
  for (let i = 0; i < tries; i++) {
    try {
      const r = await exec(cmd, args, opts);
      if (r && (r.code === 0 || !isExecBusy(r.stderr || r.stdout || ""))) return r;
      last = new Error(r?.stderr || r?.stdout || "exec failed");
    } catch (e) {
      last = e;
      if (!isExecBusy(e)) throw e;
    }
    if (i < tries - 1) {
      const ms = 120 * (i + 1);
      await new Promise((resolve) => setTimeout(resolve, ms));
    }
  }
  throw last;
}

// Discover nested git repos (both .git directories and .git submodule/worktree files) up to 2 levels under cwd.
async function scanSubRepos(cwd, on) {
  const script = [
    'ROOT="$1"',
    'cd "$ROOT" 2>/dev/null || exit 0',
    'ROOT=$(pwd -P)',
    'printf "%s\\n" "$ROOT"',
    'n=0',
    'check() {',
    '  d="$1"',
    '  [ -d "$d" ] && [ ! -L "$d" ] || return',
    '  base=${d##*/}',
    '  case "$base" in .git|node_modules|dist|build|target|.next|.venv|venv|vendor|.cache|__pycache__|Pods) return ;; esac',
    '  if [ -e "$d/.git" ]; then',
    '    printf "%s\\n" "$d"',
    '    n=$((n+1))',
    '  fi',
    '  [ "$2" -ge 2 ] && return',
    '  for sub in "$d"/* "$d"/.[!.]*; do',
    '    [ "$n" -ge ' + MAX_DISCOVERED_REPOS + ' ] && return',
    '    [ -d "$sub" ] && [ ! -L "$sub" ] && check "$sub" $(($2 + 1))',
    '  done',
    '}',
    'for p in "$ROOT"/* "$ROOT"/.[!.]*; do',
    '  [ "$n" -ge ' + MAX_DISCOVERED_REPOS + ' ] && break',
    '  [ -d "$p" ] && [ ! -L "$p" ] && check "$p" 1',
    'done',
    'exit 0',
  ].join("\n");
  const r = await execRetry("sh", ["-c", script, "scan-repos", cwd], { on, timeout: 8000 }).catch(() => null);
  if (!r || r.code !== 0) return { root: cwd, dirs: [] };
  const lines = (r.stdout || "")
    .split("\n")
    .map((s) => s.trim().replace(/\/+$/, ""))
    .filter(Boolean);
  return { root: lines.shift() || cwd, dirs: lines };
}

async function fetchSingleRepo(repoRoot, { on, relPrefix = "", isPrimary = false, isSubmodule = false } = {}) {
  const cleanRoot = repoRoot.replace(/\/+$/, "");
  const git = (args) => execRetry("git", [...READ, ...args], { cwd: cleanRoot, on });
  // An uninitialized submodule directory has no .git of its own, so git would
  // silently resolve it to the parent repo; only accept real repo roots.
  const prefix = await git(["rev-parse", "--show-prefix"]);
  if (prefix.code !== 0 || prefix.stdout.trim() !== "") return null;
  const status = await git(["status", "--porcelain=v1", "-z", "--no-renames", "--untracked-files=all"]);
  if (status.code !== 0) return null;

  const tasks = [
    () => git(["rev-parse", "--verify", "HEAD"]),
    () => git(["diff", "--cached", "--numstat", "-z", "--no-renames"]),
    () => git(["diff", "--numstat", "-z", "--no-renames"]),
    () => gitlinks(git),
    () => submoduleFlags(git),
    () => git(["branch", "--show-current"]),
    () => git(["rev-list", "--left-right", "--count", "@{upstream}...HEAD"]),
  ];
  const [head, stagedNum, workNum, links, pointers, br, ab] = await mapPool(tasks, 3, (fn) => fn());

  const stagedStats = numstats(stagedNum);
  const workStats = numstats(workNum);
  const staged = [];
  const files = [];
  const entries = status.stdout.split("\0").filter(Boolean);
  const repoName = cleanRoot.split("/").filter(Boolean).pop() || cleanRoot;

  for (const entry of entries.slice(0, 1000)) {
    const xy = entry.slice(0, 2);
    const x = xy[0];
    const y = xy[1];
    const path = entry.slice(3);
    const base = {
      path,
      displayPath: relPrefix ? `${relPrefix}/${path}` : path,
      absPath: `${cleanRoot}/${path}`,
      gitDir: cleanRoot,
      gitPath: path,
      repoRoot: cleanRoot,
      repoName,
      nested: !isPrimary,
    };

    // Submodule pointer row (inner files live in the submodule's own repo record when multi-repo)
    if (links.has(path)) {
      const letter = pointers.get(path) === "+" ? "M" : "m";
      const row = { ...base, status: letter, fresh: false, conflict: false, add: 0, del: 0, binary: false, gitlink: true };
      if (x !== " " && x !== "?") staged.push(row);
      if (y !== " " && y !== "?") files.push(row);
      continue;
    }

    if (x === "U" || y === "U" || xy === "AA" || xy === "DD") {
      files.push({ ...base, status: "U", fresh: false, conflict: true, add: 0, del: 0, binary: false });
      continue;
    }
    if (xy === "??") {
      files.push({ ...base, status: "?", fresh: true, conflict: false, add: 0, del: 0, binary: false });
      continue;
    }
    if (x !== " " && x !== "?") {
      const s = stagedStats[path] ?? { add: 0, del: 0, binary: false };
      staged.push({ ...base, status: x, fresh: false, conflict: false, add: s.add, del: s.del, binary: Boolean(s.binary) });
    }
    if (y !== " " && y !== "?") {
      const w = workStats[path] ?? { add: 0, del: 0, binary: false };
      files.push({ ...base, status: y, fresh: false, conflict: false, add: w.add, del: w.del, binary: Boolean(w.binary) });
    }
  }

  let ahead = 0;
  let behind = 0;
  if (ab.code === 0) {
    const [l, r] = ab.stdout.trim().split(/\s+/);
    behind = +l || 0;
    ahead = +r || 0;
  }

  const uniquePaths = new Set([...staged.map((f) => f.path), ...files.map((f) => f.path)]);
  return {
    id: cleanRoot,
    root: cleanRoot,
    name: repoName,
    relPrefix,
    label: relPrefix || repoName,
    branch: br.code === 0 && br.stdout.trim() ? br.stdout.trim() : "(detached)",
    ahead,
    behind,
    hasHead: head.code === 0,
    staged,
    files,
    limited: entries.length > 1000,
    totalCount: uniquePaths.size,
    isPrimary,
    isSubmodule,
    links: [...links.keys()],
  };
}

export function buildStatusIndex(repos) {
  const statusByAbs = new Map();
  const dirtyDirsByAbs = new Set();

  const markAncestors = (absPath) => {
    let idx = absPath.lastIndexOf("/");
    while (idx > 0) {
      const dir = absPath.slice(0, idx);
      if (dirtyDirsByAbs.has(dir)) break;
      dirtyDirsByAbs.add(dir);
      idx = dir.lastIndexOf("/");
    }
  };

  // A nested repo owns its own files: the outer repo must not list them again as untracked.
  const nestedRoots = repos
    .map((r) => r.root)
    .filter((root) => repos.some((other) => other.root !== root && root.startsWith(other.root + "/")));

  for (const repo of repos) {
    const inner = nestedRoots.filter((nestedRoot) => nestedRoot.startsWith(repo.root + "/"));
    const rows = inner.length
      ? [...repo.staged, ...repo.files].filter((row) => {
          // A gitlink pointer belongs to the outer repo even though its path is
          // the nested repo's root; only real inner rows are owned by the nested repo.
          if (row.gitlink) return true;
          const abs = row.absPath.replace(/\/+$/, "");
          return !inner.some((nestedRoot) => abs === nestedRoot || abs.startsWith(nestedRoot + "/"));
        })
      : [...repo.staged, ...repo.files];
    for (const row of rows) {
      const isStaged = repo.staged.includes(row);
      const abs = row.absPath;
      const prev = statusByAbs.get(abs);
      if (isStaged) {
        if (prev) {
          prev.stagedRow = row;
        } else {
          statusByAbs.set(abs, {
            status: row.status,
            stagedRow: row,
            unstagedRow: null,
            preferredRow: row,
            preferredStaged: true,
            repoRoot: repo.root,
          });
        }
      } else if (prev) {
        prev.unstagedRow = row;
        prev.preferredRow = row;
        prev.preferredStaged = false;
        prev.status = row.status;
      } else {
        statusByAbs.set(abs, {
          status: row.status,
          stagedRow: null,
          unstagedRow: row,
          preferredRow: row,
          preferredStaged: false,
          repoRoot: repo.root,
        });
      }
      markAncestors(abs);
    }
  }

  return { statusByAbs, dirtyDirsByAbs, totalCount: statusByAbs.size };
}

async function mapPool(items, limit, fn) {
  const results = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      results[i] = await fn(items[i], i);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

export async function fetchScmState({ cwd, on }) {
  const cleanCwd = (cwd || "").replace(/\/+$/, "");
  const [top, scan] = await Promise.all([
    execRetry("git", ["rev-parse", "--show-toplevel"], { cwd: cleanCwd, on }).catch(() => ({ code: 1 })),
    scanSubRepos(cleanCwd, on),
  ]);

  const outerRoot = top.code === 0 ? top.stdout.trim().replace(/\/+$/, "") : null;
  const baseRoot = outerRoot || scan.root || cleanCwd;
  const seen = new Set();
  const specs = [];
  const relFor = (root) => {
    const clean = root.replace(/\/+$/, "");
    if (baseRoot && clean.startsWith(baseRoot + "/")) return clean.slice(baseRoot.length + 1);
    return clean.split("/").pop() || clean;
  };
  const addSpec = (root, opts = {}) => {
    const clean = root.replace(/\/+$/, "");
    if (!clean || seen.has(clean)) return null;
    seen.add(clean);
    const spec = {
      root: clean,
      relPrefix: opts.relPrefix ?? relFor(clean),
      isPrimary: Boolean(opts.isPrimary),
      isSubmodule: Boolean(opts.isSubmodule),
    };
    specs.push(spec);
    return spec;
  };

  if (outerRoot) addSpec(outerRoot, { relPrefix: "", isPrimary: true });

  // Explicitly discover gitlinks from outerRoot so submodules with `ignore=all`
  // are never missed even when directory scanning is capped or skipped.
  if (outerRoot) {
    const outerGit = (args) => execRetry("git", [...READ, ...args], { cwd: outerRoot, on });
    const links = await gitlinks(outerGit).catch(() => new Map());
    for (const subPath of links.keys()) {
      addSpec(`${outerRoot}/${subPath}`, { relPrefix: subPath, isSubmodule: true });
    }
  }

  for (const dir of scan.dirs) {
    addSpec(dir, { isSubmodule: false });
  }

  if (!specs.length) {
    return {
      isRepo: false,
      multiRepo: false,
      repos: [],
      root: null,
      repo: null,
      branch: null,
      ahead: 0,
      behind: 0,
      hasHead: false,
      staged: [],
      files: [],
      limited: false,
      statusByAbs: new Map(),
      dirtyDirsByAbs: new Set(),
      totalCount: 0,
    };
  }

  // Fetch in waves: every fetched repo's gitlinks are queued too, so nested
  // submodules (submodule inside submodule / inside a nested repo) are found recursively.
  const fetched = [];
  let pending = specs.slice();
  while (pending.length) {
    const batch = pending;
    pending = [];
    const results = await mapPool(batch, 3, async (sp) => ({
      repo: await fetchSingleRepo(sp.root, { on, ...sp }),
    }));
    for (const { repo } of results) {
      if (!repo) continue;
      fetched.push(repo);
      for (const subPath of repo.links) {
        const subAbs = `${repo.root}/${subPath}`.replace(/\/+$/, "");
        if (seen.has(subAbs)) {
          const existing = specs.find((sp) => sp.root === subAbs);
          if (existing) existing.isSubmodule = true;
          continue;
        }
        const added = addSpec(subAbs, { relPrefix: relFor(subAbs), isSubmodule: true });
        if (added) pending.push(added);
      }
    }
  }
  const specByRoot = new Map(specs.map((sp) => [sp.root, sp]));
  for (const repo of fetched) {
    const sp = specByRoot.get(repo.root);
    if (!sp) continue;
    repo.isSubmodule = sp.isSubmodule;
    repo.label = sp.relPrefix || repo.name;
  }

  if (!fetched.length) {
    return {
      isRepo: false,
      multiRepo: false,
      repos: [],
      root: null,
      repo: null,
      branch: null,
      ahead: 0,
      behind: 0,
      hasHead: false,
      staged: [],
      files: [],
      limited: false,
      statusByAbs: new Map(),
      dirtyDirsByAbs: new Set(),
      totalCount: 0,
    };
  }

  // A nested repo owns its own files: drop rows from any outer repo that point at
  // the nested repo root itself (git reports it as `?? nested/`) or inside it.
  // Gitlink pointer rows are the exception: they belong to the outer repo.
  const nestedRoots = fetched
    .map((r) => r.root)
    .filter((root) => fetched.some((other) => other.root !== root && root.startsWith(other.root + "/")));
  if (nestedRoots.length) {
    for (const repo of fetched) {
      const inner = nestedRoots.filter((nr) => nr.startsWith(repo.root + "/"));
      if (!inner.length) continue;
      const owns = (row) => {
        if (row.gitlink) return false;
        const abs = row.absPath.replace(/\/+$/, "");
        return inner.some((nr) => abs === nr || abs.startsWith(nr + "/"));
      };
      repo.staged = repo.staged.filter((r) => !owns(r));
      repo.files = repo.files.filter((r) => !owns(r));
      repo.totalCount = new Set([...repo.staged.map((f) => f.path), ...repo.files.map((f) => f.path)]).size;
    }
  }

  // Sort: primary repo first, then dirty repos first, then alphabetically
  fetched.sort((a, b) => {
    if (a.isPrimary !== b.isPrimary) return a.isPrimary ? -1 : 1;
    if ((a.totalCount > 0) !== (b.totalCount > 0)) return a.totalCount > 0 ? -1 : 1;
    return a.label.localeCompare(b.label);
  });

  const primary = fetched[0];
  const index = buildStatusIndex(fetched);

  return {
    isRepo: true,
    multiRepo: fetched.length > 1,
    repos: fetched,
    root: primary.root,
    repo: primary.name,
    branch: primary.branch,
    ahead: primary.ahead,
    behind: primary.behind,
    hasHead: primary.hasHead,
    staged: fetched.flatMap((r) => r.staged),
    files: fetched.flatMap((r) => r.files),
    limited: fetched.some((r) => r.limited),
    ...index,
  };
}

// Build a compressed directory tree from flat change rows (e.g. a/b/c compressed into one node when linear).
export function buildChangeTree(rows) {
  const root = { dirs: new Map(), files: [] };
  for (const f of rows) {
    const parts = f.path.split("/");
    let node = root;
    for (let i = 0; i < parts.length - 1; i++) {
      const seg = parts[i];
      if (!node.dirs.has(seg)) {
        node.dirs.set(seg, { name: seg, path: parts.slice(0, i + 1).join("/"), dirs: new Map(), files: [] });
      }
      node = node.dirs.get(seg);
    }
    node.files.push(f);
  }

  const compress = (dirNode) => {
    let cur = dirNode;
    let label = cur.name;
    let path = cur.path;
    while (cur.files.length === 0 && cur.dirs.size === 1) {
      const only = [...cur.dirs.values()][0];
      label = `${label}/${only.name}`;
      path = only.path;
      cur = only;
    }
    const children = [];
    const subDirs = [...cur.dirs.values()].sort((a, b) => a.name.localeCompare(b.name));
    for (const d of subDirs) children.push(compress(d));
    const subFiles = [...cur.files].sort((a, b) => a.path.localeCompare(b.path));
    for (const f of subFiles) children.push({ type: "file", file: f });
    const allFiles = [];
    const collect = (list) => {
      for (const ch of list) {
        if (ch.type === "file") allFiles.push(ch.file);
        else collect(ch.children);
      }
    };
    collect(children);
    return { type: "dir", label, path, children, allFiles };
  };

  const out = [];
  for (const d of [...root.dirs.values()].sort((a, b) => a.name.localeCompare(b.name))) {
    out.push(compress(d));
  }
  for (const f of [...root.files].sort((a, b) => a.path.localeCompare(b.path))) {
    out.push({ type: "file", file: f });
  }
  return out;
}

export async function diffLines(d) {
  const cwd = d.gitDir ?? d.root;
  const target = d.gitPath ?? d.path;
  if (d.fresh) {
    const text = await readTextFile(`${cwd}/${target}`, { on: d.on }).catch(() => null);
    if (text === null) return ["无法预览此文件（二进制、过大或不可读）"];
    if (text.includes("\0")) return ["二进制文件 · 无文本差异"];
    const n = countLines(text);
    d.add = n;
    return [
      `@@ -0,0 +1,${n} @@`,
      ...text
        .slice(0, 400000)
        .replace(/\n$/, "")
        .split("\n")
        .slice(0, 1500)
        .map((l) => `+${l.length > 4000 ? `${l.slice(0, 4000)}…` : l}`),
    ];
  }
  const r = await exec(
    "git",
    [...READ, "diff", ...(d.staged ? ["--cached"] : []), "--no-ext-diff", "--no-textconv", "--no-color", "--", target],
    { cwd, on: d.on }
  );
  if (r.code !== 0) throw new Error(r.stderr);
  const all = r.stdout.replace(/\n$/, "").split("\n");
  const first = all.findIndex((l) => l.startsWith("@@"));
  if (first < 0) return [d.binary ? "二进制文件已更改" : "无可用文本差异"];
  return all.slice(first, first + 1500).map((line) => (line.length > 4000 ? `${line.slice(0, 4000)}… (line truncated)` : line));
}

export function discardSteps({ path, fresh, all, gitPath, folderPath }) {
  const p = folderPath ?? gitPath ?? path;
  if (all) return [["restore", "--", "."], ["clean", "-fd", "--", "."]];
  if (folderPath) return [["restore", "--", p], ["clean", "-fd", "--", p]];
  if (fresh) return [["clean", "-fd", "--", p]];
  return [["restore", "--", p]];
}

export function runConfirmDiscard(host, cx) {
  const c = host.confirm;
  if (!c?.root || host.busy) return;
  const steps = discardSteps(c);
  if (!steps.length) {
    closeOverlay(props().overlay);
    return;
  }
  const targets = c.all
    ? [...new Set([...(Array.isArray(c.nestedDirs) ? c.nestedDirs : []), c.gitDir ?? c.root])]
    : [c.gitDir ?? c.root];
  host.busy = true;
  cx.spawn(async () => {
    const errors = [];
    let succeeded = 0;
    try {
      for (const dir of targets) {
        for (const args of steps) {
          const r = await exec("git", args, { cwd: dir, on: c.on });
          if (r.code === 0) succeeded++;
          else errors.push((r.stderr || r.stdout).trim() || args.join(" "));
        }
      }
      if (succeeded === 0 && errors.length) throw new Error(errors.join("; "));
      if (errors.length && !c.all && !c.folderPath) {
        notify({ title: "部分丢弃失败", body: errors.join("; "), level: "warning" });
      }
    } catch (e) {
      notify({ title: "丢弃失败", body: String(e), level: "error" });
    } finally {
      setShared(SCM_DIRTY_KEY, Date.now());
      closeOverlay(props().overlay);
    }
  });
  cx.notify();
}

export function renderConfirmView(host, t) {
  const c = host.confirm;
  const button = (id, label, bg, fg, borderCol, disabled, onClick) =>
    h_flex()
      .id(id)
      .h(32)
      .px(14)
      .items_center()
      .rounded(8)
      .border_1()
      .border_color(borderCol)
      .bg(bg)
      .text_color(fg)
      .when(!disabled, (e) => e.cursor_pointer().hover((s) => s.opacity(0.88)))
      .when(disabled, (e) => e.opacity(0.5))
      .on_click((e, cx) => {
        if (!disabled) onClick(e, cx);
      })
      .child(label);

  return v_flex()
    .id("discard-confirm")
    .size_full()
    .min_h(0)
    .p(18)
    .gap(12)
    .rounded(8)
    .bg(t.popover)
    .text_size(13)
    .track_focus(host.handle)
    .on_key_down((e, cx) => {
      if (host.busy) return;
      if (e.key === "enter") runConfirmDiscard(host, cx);
      else if (e.key === "escape") closeOverlay(props().overlay);
      else return;
      cx.stop_propagation();
    })
    .child(
      h_flex()
        .items_center()
        .child(div().flex_1().text_size(15).font_semibold().text_color(t.foreground).child(c.title))
        .child(div().text_size(11).text_color(t.dim).child("Esc"))
    )
    .child(div().flex_1().min_h(0).overflow_y_scrollbar().text_color(t.muted).child(c.detail))
    .child(
      h_flex()
        .justify_end()
        .gap(8)
        .text_size(12)
        .child(
          button("discard-no", "取消", t.surface, t.foreground, t.border, host.busy, () => closeOverlay(props().overlay))
        )
        .child(
          button("discard-yes", host.busy ? "丢弃中…" : "丢弃更改", t.ansi1, "#ffffff", t.ansi1, host.busy, (_e, cx) =>
            runConfirmDiscard(host, cx)
          )
        )
    );
}

function renderDiffRow({ kind, number, text }, t) {
  if (kind === "@") {
    return div()
      .w_full()
      .px(12)
      .h(21)
      .flex_none()
      .truncate()
      .bg(t.raised)
      .text_color(t.dim)
      .child(text);
  }
  return h_flex()
    .w_full()
    .h(20)
    .flex_none()
    .gap(10)
    .when(kind === "+", (e) => e.bg(t.ansi2 + "18"))
    .when(kind === "-", (e) => e.bg(t.ansi1 + "18"))
    .child(
      div()
        .w(34)
        .flex_none()
        .text_right()
        .text_color(t.dim)
        .child(number === undefined ? "" : String(number))
    )
    .child(
      div()
        .w(12)
        .flex_none()
        .text_center()
        .text_color(kind === "+" ? t.ansi2 : kind === "-" ? t.ansi1 : t.dim)
        .child(kind === "+" || kind === "-" ? kind : " ")
    )
    .child(div().flex_1().min_w(0).truncate().child(text));
}

export function renderDiffView(host, t) {
  const d = host.diff;
  const [icon, tint] = fileIcon(d.path);
  const list = Array.isArray(host.diffList) ? host.diffList : [];
  const hasNav = list.length > 1;
  const canOpenFile = !d.gitlink && d.status !== "D";

  const closeDiff = () => {
    setShared(DIFF_CLOSED_KEY, { id: d.oid ?? null, seq: Date.now() });
    closeOverlay(props().overlay);
  };

  const navBtn = (id, iconName, tip, delta) =>
    div()
      .id(id)
      .size(24)
      .flex_none()
      .flex()
      .items_center()
      .justify_center()
      .rounded(6)
      .cursor_pointer()
      .text_color(t.muted)
      .hover((s) => s.bg(t.hover).text_color(t.foreground))
      .tooltip(tip)
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click((_e, cx) => host.stepDiff(delta, cx))
      .child(svg(ICON(iconName)).size(12.5));

  return v_flex()
    .size_full()
    .min_h(0)
    .bg(t.background)
    .text_color(t.foreground)
    .track_focus(host.handle)
    .on_mouse_down("left", () => host.handle.focus())
    .on_key_down((e, cx) => {
      if (e.key === "escape") {
        cx.stop_propagation();
        closeDiff();
      } else if (hasNav && (e.key === "[" || e.key === "k")) {
        cx.stop_propagation();
        host.stepDiff(-1, cx);
      } else if (hasNav && (e.key === "]" || e.key === "j")) {
        cx.stop_propagation();
        host.stepDiff(1, cx);
      }
    })
    .child(
      h_flex()
        .h(40)
        .flex_none()
        .px(12)
        .gap(7)
        .items_center()
        .border_b_1()
        .border_color(t.border)
        .bg(t.chrome)
        .child(svg(icon).size(14).flex_none().text_color(t[tint] ?? t.muted))
        .child(div().font_semibold().flex_none().child(d.name))
        .child(div().flex_1().min_w(0).truncate().text_size(11).text_color(t.dim).child(d.dir || d.repoName || ""))
        .when(d.add > 0, (e) => e.child(div().flex_none().text_size(11).font_medium().text_color(t.ansi2).child(`+${d.add}`)))
        .when(d.del > 0, (e) => e.child(div().flex_none().text_size(11).font_medium().text_color(t.ansi1).child(`−${d.del}`)))
        .when(hasNav, (el) =>
          el.child(
            h_flex()
              .flex_none()
              .gap(2)
              .items_center()
              .child(navBtn("diff-prev", "arrow-up", "上一个文件 ([)", -1))
              .child(div().px(3).text_size(10.5).text_color(t.dim).child(`${host.diffIdx + 1}/${list.length}`))
              .child(navBtn("diff-next", "arrow-down", "下一个文件 (])", 1))
          )
        )
        .when(!d.conflict, (el) =>
          el.child(
            h_flex()
              .id("diff-toggle-stage")
              .h(24)
              .px(8)
              .gap(4)
              .flex_none()
              .items_center()
              .rounded(6)
              .bg(t.surface)
              .border_1()
              .border_color(d.staged ? t.accent : t.border)
              .cursor_pointer()
              .text_size(11)
              .text_color(d.staged ? t.accent : t.foreground)
              .hover((s) => s.bg(t.hover))
              .tooltip(d.staged ? "取消暂存此文件" : "暂存此文件")
              .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
              .on_click((_e, cx) => host.toggleStageInDiff(cx))
              .children([
                svg(`mods/workspace-chrome/${d.staged ? "minus" : "plus"}.svg`).size(11),
                host.diffBusy ? "处理中…" : d.staged ? "已暂存" : "暂存",
              ])
          )
        )
        .when(canOpenFile, (el) =>
          el.child(
            h_flex()
              .id("diff-open-file")
              .h(24)
              .px(8)
              .gap(4)
              .flex_none()
              .items_center()
              .rounded(6)
              .bg(t.surface)
              .border_1()
              .border_color(t.border)
              .cursor_pointer()
              .text_size(11)
              .text_color(t.muted)
              .hover((s) => s.bg(t.hover).text_color(t.foreground))
              .tooltip("在右侧面板打开完整文件")
              .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
              .on_click(() => {
                const abs = `${(d.gitDir ?? d.root).replace(/\/+$/, "")}/${d.gitPath ?? d.path}`;
                setShared(OPEN_FILE_KEY, { absPath: abs, path: d.path, seq: Date.now() });
                closeDiff();
              })
              .children([svg(ICON("file")).size(11), "全文"])
          )
        )
        .child(
          div()
            .id("diff-close")
            .size(24)
            .flex_none()
            .flex()
            .items_center()
            .justify_center()
            .rounded(6)
            .cursor_pointer()
            .hover((s) => s.bg(t.hover))
            .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
            .on_click(() => closeDiff())
            .child(svg("mods/pane/close.svg").size(13).text_color(t.dim))
        )
    )
    .child(
      div()
        .flex_1()
        .min_h(0)
        .relative()
        .font_family(settings().font_family ?? "JetBrains Mono")
        .text_size(11.5)
        .child(
          div()
            .id("diff-float-x")
            .size_full()
            .overflow_x_scrollbar()
            .child(
              div()
                .w_full()
                .min_w(host.diffWidth)
                .h_full()
                .child(
                  v_virtual_list(
                    "diff-float",
                    host.rows.length,
                    20,
                    (i) => String(i),
                    (range) => host.rows.slice(range.start, range.end).map((row) => renderDiffRow(row, t))
                  ).size_full()
                )
            )
        )
        .child(Scrollbar.vertical("diff-float").viewport_from_layout().absolute().inset_0())
    );
}

export function renderMenuRows(host, items, t) {
  return v_flex()
    .flex_none()
    .mx(10)
    .mt(6)
    .mb(4)
    .py(4)
    .rounded(8)
    .bg(t.surface)
    .border_1()
    .border_color(t.border)
    .children(
      items.map(([label, fn, danger]) =>
        div()
          .id(`mi-${label}`)
          .h(26)
          .mx(4)
          .px(8)
          .flex()
          .items_center()
          .rounded(6)
          .text_size(12)
          .text_color(danger ? t.ansi1 : t.foreground)
          .cursor_pointer()
          .hover((s) => s.bg(t.hover))
          .on_click((_e, cx) => {
            host.repoMenu = false;
            host.commitMenu = false;
            fn(cx);
          })
          .child(label)
      )
    );
}

function renderGroupHeader(id, label, count, collapsed, toggle, actions, t) {
  return h_flex()
    .id(`gh-${id}`)
    .h(27)
    .flex_none()
    .mt(3)
    .px(10)
    .gap(6)
    .items_center()
    .cursor_pointer()
    .hover((s) => s.bg(t.hover))
    .on_click((_e, cx) => {
      toggle();
      cx.notify();
    })
    .child(svg(`mods/workspace-chrome/chevron-${collapsed ? "right" : "down"}.svg`).size(11).flex_none().text_color(t.dim))
    .child(div().text_size(11).font_semibold().text_color(t.muted).child(label))
    .child(
      div()
        .px(5)
        .h(15)
        .flex()
        .items_center()
        .rounded(8)
        .bg(t.raised)
        .text_size(10)
        .font_medium()
        .text_color(t.muted)
        .child(String(count))
    )
    .child(div().flex_1())
    .children(
      (actions || []).map((action, i) =>
        div()
          .id(`ga-${id}-${i}`)
          .size(20)
          .flex_none()
          .flex()
          .items_center()
          .justify_center()
          .rounded(5)
          .when(Boolean(action.active), (e) => e.bg(t.selected).text_color(t.accent))
          .when(!action.active, (e) => e.text_color(t.dim).hover((s) => s.bg(t.raised).text_color(t.foreground)))
          .tooltip(action.tip)
          .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
          .on_click((_e, cx) => {
            cx.stop_propagation();
            action.fn(cx);
          })
          .child(svg(action.fullIcon ?? `mods/workspace-chrome/${action.icon}`).size(12.5))
      )
    );
}

function renderChangeRow(host, f, staged, t, { depth = 0, showDir = true } = {}) {
  const parts = f.path.split("/");
  const name = parts.pop();
  const dir = showDir ? parts.join("/") : "";
  const [icon, tint] = f.gitlink ? ["mods/workspace-chrome/git-branch.svg", "muted"] : fileIcon(f.path);
  const oid = `${staged ? "s" : "u"}:${f.gitDir}:${f.gitPath ?? f.path}`;
  const active = host.openDiffId === oid;
  const hovered = host.hoveredRowId === oid;
  const showActions = hovered || active;
  const canOpenFile = !f.gitlink && f.status !== "D";

  return h_flex()
    .id(`change-${oid}`)
    .h(27)
    .flex_none()
    .pl(8 + depth * 14)
    .pr(6)
    .gap(6)
    .items_center()
    .rounded(6)
    .cursor_pointer()
    .when(active, (e) => e.bg(t.selected))
    .when(!active, (e) => e.hover((s) => s.bg(t.hover)))
    .when(Boolean(f.absPath) && canOpenFile, (e) => e.drag_paths([f.absPath], { on: host.on ?? null }))
    .on_hover((isHover, cx) => {
      if (isHover && host.hoveredRowId !== oid) {
        host.hoveredRowId = oid;
        cx.notify();
      } else if (!isHover && host.hoveredRowId === oid) {
        host.hoveredRowId = null;
        cx.notify();
      }
    })
    .on_click((_e, cx) => host.openDiff(f, staged, cx))
    .child(svg(icon).size(13.5).flex_none().text_color(t[tint] ?? t.muted))
    .child(
      h_flex()
        .flex_1()
        .min_w(0)
        .gap(5)
        .items_baseline()
        .child(div().max_w(showDir ? 160 : 240).truncate().text_size(12.5).text_color(t.foreground).child(name))
        .when(Boolean(dir), (el) => el.child(div().flex_1().min_w(0).truncate().text_size(10.5).text_color(t.dim).child(dir)))
    )
    // Quiet when idle: show +add -del stats; on hover/active: reveal action buttons
    .when(!showActions && (f.add > 0 || f.del > 0), (el) =>
      el.child(
        h_flex()
          .flex_none()
          .gap(4)
          .items_center()
          .text_size(10.5)
          .when(f.add > 0, (e) => e.child(div().text_color(t.ansi2).child(`+${f.add}`)))
          .when(f.del > 0, (e) => e.child(div().text_color(t.ansi1).child(`−${f.del}`)))
      )
    )
    .when(showActions && canOpenFile, (e) =>
      e.child(
        div()
          .id(`openfile-${oid}`)
          .size(20)
          .flex_none()
          .flex()
          .items_center()
          .justify_center()
          .rounded(4)
          .text_color(t.muted)
          .hover((s) => s.bg(t.raised).text_color(t.foreground))
          .tooltip("在文件中查看全文")
          .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
          .on_click((_e, cx) => {
            cx.stop_propagation();
            host.openFileFromScm(f, cx);
          })
          .child(svg(ICON("file")).size(11.5))
      )
    )
    .when(showActions && !f.conflict, (e) =>
      e.child(
        div()
          .id(`stage-${oid}`)
          .size(20)
          .flex_none()
          .flex()
          .items_center()
          .justify_center()
          .rounded(4)
          .text_color(t.muted)
          .hover((s) => s.bg(t.raised).text_color(staged ? t.ansi1 : t.ansi2))
          .tooltip(staged ? "取消暂存" : "暂存")
          .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
          .on_click((_e, cx) => {
            cx.stop_propagation();
            staged ? host.unstage(cx, f) : host.stage(cx, f);
          })
          .child(svg(`mods/workspace-chrome/${staged ? "minus" : "plus"}.svg`).size(12))
      )
    )
    .when(showActions && !staged && !f.conflict, (e) =>
      e.child(
        div()
          .id(`discard-${oid}`)
          .size(20)
          .flex_none()
          .flex()
          .items_center()
          .justify_center()
          .rounded(4)
          .text_color(t.muted)
          .hover((s) => s.bg(t.raised).text_color(t.ansi1))
          .tooltip(f.fresh ? "删除未跟踪文件" : "丢弃更改")
          .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
          .on_click((_e, cx) => {
            cx.stop_propagation();
            host.askDiscard(cx, {
              path: f.path,
              fresh: Boolean(f.fresh),
              conflict: Boolean(f.conflict),
              gitDir: f.gitDir,
              gitPath: f.gitPath,
              nested: Boolean(f.nested),
            });
          })
          .child(svg("mods/workspace-chrome/x.svg").size(12))
      )
    )
    .child(
      div()
        .w(14)
        .flex_none()
        .text_right()
        .text_size(11)
        .font_semibold()
        .text_color(statusColor(f.status, t))
        .child(f.status)
    );
}

function renderTreeNodes(host, nodes, repo, staged, depth, out, t) {
  for (const node of nodes) {
    if (node.type === "file") {
      out.push(renderChangeRow(host, node.file, staged, t, { depth, showDir: false }));
      continue;
    }
    const dirKey = `${staged ? "s" : "u"}:${repo.root}:${node.path}`;
    const collapsed = host.collapsedChangeDirs.has(dirKey);
    const hovered = host.hoveredRowId === `dir:${dirKey}`;
    out.push(
      h_flex()
        .id(`cdir-${dirKey}`)
        .h(26)
        .flex_none()
        .pl(6 + depth * 14)
        .pr(6)
        .gap(5)
        .items_center()
        .rounded(6)
        .cursor_pointer()
        .hover((s) => s.bg(t.hover))
        .on_hover((isHover, cx) => {
          const hid = `dir:${dirKey}`;
          if (isHover && host.hoveredRowId !== hid) {
            host.hoveredRowId = hid;
            cx.notify();
          } else if (!isHover && host.hoveredRowId === hid) {
            host.hoveredRowId = null;
            cx.notify();
          }
        })
        .on_click((_e, cx) => {
          if (collapsed) host.collapsedChangeDirs.delete(dirKey);
          else host.collapsedChangeDirs.add(dirKey);
          cx.notify();
        })
        .child(svg(ICON(collapsed ? "chevron-right" : "chevron-down")).size(11).flex_none().text_color(t.dim))
        .child(svg(ICON("folder")).size(13).flex_none().text_color(t.muted))
        .child(div().flex_1().min_w(0).truncate().text_size(12).text_color(t.muted).child(node.label))
        .when(!hovered, (el) =>
          el.child(div().text_size(10).text_color(t.dim).px(4).child(String(node.allFiles.length)))
        )
        .when(hovered, (el) =>
          el
            .child(
              div()
                .id(`cdir-st-${dirKey}`)
                .size(20)
                .flex_none()
                .flex()
                .items_center()
                .justify_center()
                .rounded(4)
                .text_color(t.muted)
                .hover((s) => s.bg(t.raised).text_color(staged ? t.ansi1 : t.ansi2))
                .tooltip(staged ? "取消暂存此目录" : "暂存此目录")
                .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
                .on_click((_e, cx) => {
                  cx.stop_propagation();
                  staged
                    ? host.unstageFolder(cx, repo, node.path)
                    : host.stageFolder(cx, repo, node.path);
                })
                .child(svg(`mods/workspace-chrome/${staged ? "minus" : "plus"}.svg`).size(12))
            )
            .when(!staged, (e2) =>
              e2.child(
                div()
                  .id(`cdir-dis-${dirKey}`)
                  .size(20)
                  .flex_none()
                  .flex()
                  .items_center()
                  .justify_center()
                  .rounded(4)
                  .text_color(t.muted)
                  .hover((s) => s.bg(t.raised).text_color(t.ansi1))
                  .tooltip("丢弃此目录更改")
                  .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
                  .on_click((_e, cx) => {
                    cx.stop_propagation();
                    host.askDiscard(cx, {
                      path: node.path,
                      folderPath: node.path,
                      gitDir: repo.root,
                      nested: !repo.isPrimary,
                    });
                  })
                  .child(svg("mods/workspace-chrome/x.svg").size(12))
              )
            )
        )
    );
    if (!collapsed) renderTreeNodes(host, node.children, repo, staged, depth + 1, out, t);
  }
  return out;
}

function renderEmptyCard(icon, title, subtitle, t) {
  return v_flex()
    .flex_1()
    .min_h(0)
    .items_center()
    .justify_center()
    .px(24)
    .gap(8)
    .child(
      div()
        .size(36)
        .rounded(10)
        .bg(t.surface)
        .border_1()
        .border_color(t.border)
        .flex()
        .items_center()
        .justify_center()
        .child(svg(icon).size(18).text_color(t.dim))
    )
    .child(div().text_size(13).font_medium().text_color(t.muted).child(title))
    .when(Boolean(subtitle), (el) =>
      el.child(div().text_size(11.5).text_color(t.dim).text_center().child(subtitle))
    );
}

function renderRepoSwitcher(host, t) {
  const repos = host.scm.repos;
  const active = host.activeRepo();
  return h_flex()
    .id("repo-switcher")
    .h(37)
    .flex_none()
    .w_full()
    .min_w(0)
    .px(8)
    .gap(4)
    .items_center()
    .overflow_x_scrollbar()
    .border_b_1()
    .border_color(t.border)
    .bg(t.chrome)
    .children(
      repos.map((r) => {
        const on = active?.id === r.id;
        return h_flex()
          .id(`repo-tab-${r.id}`)
          .h(24)
          .px(8)
          .gap(5)
          .flex_none()
          .items_center()
          .rounded(6)
          .border_1()
          .cursor_pointer()
          .text_size(11.5)
          .tooltip(`${r.label} · ${r.branch}${r.isSubmodule ? " (submodule)" : ""}`)
          .when(on, (e) => e.bg(t.selected).border_color(t.accent).text_color(t.foreground).font_medium())
          .when(!on, (e) =>
            e
              .bg(t.surface)
              .border_color(t.border)
              .text_color(t.muted)
              .hover((s) => s.bg(t.hover).text_color(t.foreground))
          )
          .on_click((_e, cx) => host.selectRepo(r.id, cx))
          .children([
            div().max_w(110).truncate().child(r.name),
            ...(r.totalCount > 0
              ? [
                  div()
                    .px(4)
                    .h(14)
                    .flex()
                    .items_center()
                    .rounded(7)
                    .bg(on ? t.surface : t.raised)
                    .text_size(9.5)
                    .font_semibold()
                    .text_color(on ? t.accent : t.blocked)
                    .child(String(r.totalCount)),
                ]
              : []),
          ]);
      })
    );
}

export function renderChangesView(host, t) {
  const scm = host.scm;
  if (!scm.isRepo) {
    return renderEmptyCard(
      ICON("changes"),
      host.scmLoading ? "正在检测 Git 仓库…" : host.scmError || (host.root ? "当前目录及子目录未发现 Git 仓库" : "无文件夹"),
      host.root && !host.scmLoading ? "可切换到「文件」页浏览或搜索项目内容" : "",
      t
    );
  }

  const repo = host.activeRepo();
  if (!repo) return renderEmptyCard(ICON("changes"), "没有可用的 Git 仓库", "", t);

  const hasChanges = repo.staged.length > 0 || repo.files.length > 0;
  const canCommit = Boolean(host.message.trim() && repo.root && !host.busy && !host.scmLoading && hasChanges);
  const scopeHint =
    repo.staged.length > 0
      ? `将提交已暂存的 ${repo.staged.length} 项`
      : repo.files.length > 0
      ? `将提交全部 ${repo.files.length} 项`
      : "工作区干净";

  const isTree = host.changeViewMode === "tree";

  const renderGroupList = (id, list, staged) => {
    const rows = isTree
      ? renderTreeNodes(host, buildChangeTree(list), repo, staged, 0, [], t)
      : list.map((f) => renderChangeRow(host, f, staged, t, { showDir: true }));
    return div()
      .flex_1()
      .min_h(32)
      .max_h(staged ? Math.min(rows.length * 28 + 12, 260) : 1e9)
      .relative()
      .border_b_1()
      .border_color(t.border)
      .child(
        v_flex()
          .id(`list-${id}`)
          .absolute()
          .inset_0()
          .overflow_y_scroll()
          .p(4)
          .gap(1)
          .children(rows)
      )
      .child(Scrollbar.vertical(`list-${id}`).absolute().inset_0());
  };

  return v_flex()
    .flex_1()
    .min_h(0)
    .children([
      ...(scm.multiRepo ? [renderRepoSwitcher(host, t)] : []),
    ])
    // Compact collapsible commit card
    .when(host.commitCollapsed, (el) =>
      el.child(
        h_flex()
          .id("commit-expand-bar")
          .h(32)
          .flex_none()
          .px(10)
          .gap(6)
          .items_center()
          .border_b_1()
          .border_color(t.border)
          .bg(t.chrome)
          .cursor_pointer()
          .hover((s) => s.bg(t.hover))
          .on_click((_e, cx) => {
            host.commitCollapsed = false;
            cx.notify();
          })
          .children([
            svg("mods/workspace-chrome/chevron-right.svg").size(11).flex_none().text_color(t.dim),
            div().text_size(11.5).text_color(t.muted).child("编写提交信息…"),
            div().flex_1(),
            div().text_size(10.5).text_color(t.dim).child(scopeHint),
          ])
      )
    )
    .when(!host.commitCollapsed, (el) =>
      el.child(
        v_flex()
          .flex_none()
          .px(10)
          .pt(8)
          .pb(7)
          .gap(6)
          .border_b_1()
          .border_color(t.border)
          .child(
            div()
              .id("commit-message")
              .px(9)
              .py(6)
              .rounded(8)
              .bg(t.surface)
              .border_1()
              .border_color(host.typing ? t.accent : t.border)
              .cursor_text()
              .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
              .child(Textarea.new(host.commitInput).text_size(12).text_color(t.foreground))
          )
          .child(
            h_flex()
              .gap(6)
              .items_center()
              .child(
                h_flex()
                  .h(28)
                  .flex_1()
                  .rounded(7)
                  .overflow_hidden()
                  .border_1()
                  .border_color(canCommit ? t.solid : t.border)
                  .child(
                    div()
                      .id("commit")
                      .flex_1()
                      .h_full()
                      .flex()
                      .items_center()
                      .justify_center()
                      .gap(5)
                      .bg(canCommit ? t.solid : t.surface)
                      .text_color(canCommit ? t.solid_foreground : t.dim)
                      .text_size(11.5)
                      .font_medium()
                      .when(canCommit, (e) => e.cursor_pointer().hover((s) => s.opacity(0.92)))
                      .on_click((_e, cx) => host.commit(cx))
                      .child(svg("mods/workspace-chrome/check.svg").size(12.5))
                      .child(host.busy ? "提交中…" : scm.multiRepo ? `提交到 ${repo.name}` : "提交")
                  )
                  .child(
                    div()
                      .id("commit-more")
                      .w(26)
                      .h_full()
                      .flex()
                      .items_center()
                      .justify_center()
                      .border_l_1()
                      .border_color(canCommit ? t.background : t.border)
                      .bg(canCommit ? t.solid : t.surface)
                      .text_color(canCommit ? t.solid_foreground : t.dim)
                      .cursor_pointer()
                      .hover((s) => s.opacity(0.88))
                      .on_click((_e, cx) => {
                        host.commitMenu = !host.commitMenu;
                        host.repoMenu = false;
                        if (host.commitMenu) host.handle.focus();
                        cx.notify();
                      })
                      .child(svg("mods/workspace-chrome/chevron-down.svg").size(12))
                  )
              )
              .child(
                div()
                  .id("commit-collapse-btn")
                  .size(28)
                  .flex_none()
                  .flex()
                  .items_center()
                  .justify_center()
                  .rounded(7)
                  .bg(t.surface)
                  .border_1()
                  .border_color(t.border)
                  .cursor_pointer()
                  .text_color(t.dim)
                  .hover((s) => s.bg(t.hover).text_color(t.foreground))
                  .tooltip("收起提交区，给列表留出更多空间")
                  .on_click((_e, cx) => {
                    host.commitCollapsed = true;
                    host.commitMenu = false;
                    cx.notify();
                  })
                  .child(svg(ICON("arrow-up")).size(12))
              )
          )
          .child(
            h_flex()
              .items_center()
              .justify_between()
              .px(2)
              .text_size(10.5)
              .text_color(t.dim)
              .child(scopeHint)
              .child(scm.multiRepo ? `${repo.label} · ${repo.branch}` : repo.name)
          )
      )
    )
    .when(host.commitMenu, (e) =>
      e.child(
        renderMenuRows(
          host,
          [
            ["提交", (cx) => host.commit(cx)],
            ["提交并推送", (cx) => host.commit(cx, "push")],
            ["提交并同步", (cx) => host.commit(cx, "sync")],
          ],
          t
        )
      )
    )
    .when(!hasChanges && !host.scmLoading, (el) =>
      el.child(renderEmptyCard(ICON("changes"), `${repo.name} 没有未提交的更改`, "所有文件与最近一次提交保持一致", t))
    )
    .when(hasChanges || host.scmLoading, (el) =>
      el
        .when(repo.staged.length > 0, (e) =>
          e
            .child(
              renderGroupHeader(
                "staged",
                "暂存的更改",
                repo.staged.length,
                host.sCollapsed,
                () => {
                  host.sCollapsed = !host.sCollapsed;
                },
                [{ icon: "minus.svg", tip: "全部取消暂存", fn: (cx) => host.unstageAll(cx) }],
                t
              )
            )
            .when(!host.sCollapsed, (e2) => e2.child(renderGroupList("staged", repo.staged, true)))
        )
        .child(
          renderGroupHeader(
            "changes",
            "更改",
            repo.files.length,
            host.uCollapsed,
            () => {
              host.uCollapsed = !host.uCollapsed;
            },
            [
              {
                fullIcon: ICON(isTree ? "folder" : "changes"),
                active: isTree,
                tip: isTree ? "当前为树形视图 · 点击切回扁平列表" : "当前为扁平列表 · 点击切为树形视图",
                fn: (cx) => host.toggleChangeViewMode(cx),
              },
              ...(repo.files.length
                ? [
                    { icon: "x.svg", tip: "丢弃全部更改", fn: (cx) => host.askDiscard(cx, { all: true }) },
                    { icon: "plus.svg", tip: "全部暂存", fn: (cx) => host.stageAll(cx) },
                  ]
                : []),
            ],
            t
          )
        )
        .when(!host.uCollapsed, (e) =>
          e.child(
            repo.files.length > 0
              ? renderGroupList("changes", repo.files, false)
              : div().px(12).py(10).text_size(11.5).text_color(t.dim).child(host.scmLoading ? "加载更改中…" : "无未暂存更改")
          )
        )
    )
    .when(repo.limited, (el) =>
      el.child(div().px(12).py(4).text_size(11).text_color(t.dim).child("仅显示前 1,000 个更改文件"))
    )
    .when(Boolean(host.note), (el) =>
      el.child(
        div()
          .mx(10)
          .my(6)
          .px(10)
          .py(6)
          .rounded(7)
          .bg(t.surface)
          .border_1()
          .border_color(t.ansi1)
          .text_size(11.5)
          .text_color(t.ansi1)
          .child(host.note)
      )
    );
}
