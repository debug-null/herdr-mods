// Files module for files-md — lazy file tree with Git status marks & drag-to-terminal,
// project-wide content/filename search (rg -> grep fallback), file preview + in-file find + Markdown preview.
import { div, svg } from "gpui-kit";
import { v_flex, h_flex, Editor, TextView, Input } from "gpui-base";
import { exec, settings, window } from "herdr";
import { buildChangeTree, fileIcon, statusColor } from "./scm.js";

export const LANG = {
  ts: "js", tsx: "js", mts: "js", cts: "js", jsx: "js", mjs: "js",
  toml: "yaml", jsonc: "json", svelte: "html", vue: "html",
};

export const PER_FOLDER = 500;
export const TOTAL = 5000;
const MAX_SEARCH_LINES = 200;
const ICON = (name) => `mods/files-md/${name}.svg`;

export const isMarkdown = (path) => /\.(md|markdown|mdx)$/i.test(path ?? "");

export function splitPath(rel) {
  const clean = String(rel || "").replace(/^\.\//, "");
  const idx = clean.lastIndexOf("/");
  if (idx < 0) return { name: clean, dir: "" };
  return { name: clean.slice(idx + 1), dir: clean.slice(0, idx) };
}

export function lineOffset(text, lineNumber) {
  if (!text || lineNumber <= 1) return 0;
  let line = 1;
  let pos = 0;
  while (line < lineNumber && pos < text.length) {
    const nl = text.indexOf("\n", pos);
    if (nl < 0) return text.length;
    pos = nl + 1;
    line++;
  }
  return pos;
}

export function findInText(text, query, { caseSensitive = false, regex = false } = {}) {
  const matches = [];
  if (!text || !query) return matches;
  let re;
  try {
    const src = regex ? query : query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    re = new RegExp(src, caseSensitive ? "g" : "gi");
  } catch {
    return matches;
  }
  const lineStarts = [0];
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) lineStarts.push(i + 1);
  }
  const lineAt = (offset) => {
    let lo = 0;
    let hi = lineStarts.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (lineStarts[mid] <= offset) lo = mid + 1;
      else hi = mid - 1;
    }
    return Math.max(0, hi);
  };

  let m;
  while ((m = re.exec(text)) !== null) {
    if (m[0].length === 0) {
      re.lastIndex++;
      continue;
    }
    const li = lineAt(m.index);
    const lStart = lineStarts[li];
    const lEnd = li + 1 < lineStarts.length ? lineStarts[li + 1] - 1 : text.length;
    const rawLine = text.slice(lStart, lEnd).replace(/\r$/, "");
    const col = m.index - lStart;
    const winStart = Math.max(0, col - 26);
    const winEnd = Math.min(rawLine.length, col + m[0].length + 60);
    const before =
      (winStart > 0 ? "…" : "") +
      rawLine.slice(winStart, col).replace(/^\s+/, winStart === 0 ? "" : " ");
    const hitText = rawLine.slice(col, col + m[0].length);
    const after = rawLine.slice(col + m[0].length, winEnd) + (winEnd < rawLine.length ? "…" : "");
    matches.push({
      line: li + 1,
      start: m.index,
      end: m.index + m[0].length,
      before,
      hit: hitText,
      after,
      preview: rawLine.trim().slice(0, 140),
    });
    if (matches.length >= 500) break;
  }
  return matches;
}

export async function directory(path, on) {
  if (!on && window()?.platform === "windows") {
    const r = await exec("powershell", [
      "-NoProfile",
      "-Command",
      "& { param($p) @(Get-ChildItem -LiteralPath $p -Force -ErrorAction Stop | Where-Object Name -ne '.git' | Select-Object -First 501 | ForEach-Object { @{ name=$_.Name; dir=($_.PSIsContainer -and -not ($_.Attributes -band [IO.FileAttributes]::ReparsePoint)) } }) | ConvertTo-Json -Compress } '" +
        path.replaceAll("'", "''") +
        "'",
    ]);
    if (r.code !== 0) throw new Error(r.stderr || "无法列出此文件夹");
    const result = JSON.parse(r.stdout || "[]");
    return Array.isArray(result) ? result : [result];
  }
  const script =
    'n=0; for p in "$1"/* "$1"/.[!.]* "$1"/..?*; do [ -e "$p" ] || [ -L "$p" ] || continue; name=${p##*/}; [ "$name" = .git ] && continue; if [ -d "$p" ] && [ ! -L "$p" ]; then kind=d; else kind=f; fi; printf "%s\\0%s\\0" "$kind" "$name"; n=$((n+1)); [ "$n" -gt 500 ] && break; done; test -d "$1"';
  const r = await exec("sh", ["-c", script, "files", path], { on });
  if (r.code !== 0) throw new Error(r.stderr || "无法列出此文件夹");
  const fields = r.stdout.split("\0");
  const out = [];
  for (let i = 0; i + 1 < fields.length; i += 2) {
    out.push({ name: fields[i + 1], dir: fields[i] === "d" });
  }
  return out;
}

export async function searchProjectContent(root, on, query, { caseSensitive, regex }) {
  const script = [
    "set -f",
    'Q="$1"; CS="$2"; RX="$3"',
    'RG=""',
    'for p in /opt/homebrew/bin/rg /usr/local/bin/rg "$(command -v rg 2>/dev/null)"; do [ -n "$p" ] && [ -x "$p" ] && RG="$p" && break; done',
    'if [ -n "$RG" ]; then',
    '  ARGS="--line-number --no-heading --color=never --max-count=8 --max-filesize=512K --max-columns=240 --max-columns-preview -g !.git/** -g !node_modules/** -g !dist/** -g !build/** -g !.next/** -g !target/** -g !.venv/** -g !*.min.js -g !*.map"',
    '  [ "$CS" = "0" ] && ARGS="$ARGS -i"',
    '  [ "$RX" = "0" ] && ARGS="$ARGS -F"',
    '  "$RG" $ARGS -- "$Q" . 2>/dev/null | head -n ' + MAX_SEARCH_LINES,
    "else",
    '  ARGS="-rnI --exclude-dir=.git --exclude-dir=node_modules --exclude-dir=dist --exclude-dir=.next --exclude-dir=build --exclude-dir=target --exclude-dir=.venv"',
    '  [ "$CS" = "0" ] && ARGS="$ARGS -i"',
    '  [ "$RX" = "0" ] && ARGS="$ARGS -F"',
    '  grep $ARGS -- "$Q" . 2>/dev/null | head -n ' + MAX_SEARCH_LINES,
    "fi",
  ].join("\n");
  const r = await exec(
    "sh",
    ["-c", script, "files-search", query, caseSensitive ? "1" : "0", regex ? "1" : "0"],
    { cwd: root, on, timeout: 25000 }
  );
  const lines = (r.stdout || "").split("\n").filter(Boolean);
  const groups = new Map();
  let totalHits = 0;
  for (const raw of lines) {
    const m = raw.match(/^([^:]+):(\d+):(.*)$/);
    if (!m) continue;
    const rel = m[1].replace(/^\.\//, "");
    const line = Number(m[2]);
    const text = m[3].trim().slice(0, 180);
    if (!groups.has(rel)) groups.set(rel, []);
    groups.get(rel).push({ line, text });
    totalHits++;
  }
  return {
    groups: [...groups.entries()].map(([path, hits]) => ({ path, hits })),
    totalHits,
    truncated: lines.length >= MAX_SEARCH_LINES,
  };
}

export async function searchProjectNames(root, on, query) {
  const script = [
    'Q="$1"',
    'RG=""',
    'for p in /opt/homebrew/bin/rg /usr/local/bin/rg "$(command -v rg 2>/dev/null)"; do [ -n "$p" ] && [ -x "$p" ] && RG="$p" && break; done',
    'if [ -n "$RG" ]; then',
    '  "$RG" --files -g "!.git/**" -g "!node_modules/**" -g "!dist/**" -g "!build/**" -g "!.next/**" -g "!target/**" . 2>/dev/null | grep -iF -- "$Q" | head -n 120',
    "else",
    '  find . -maxdepth 6 \\( -name .git -o -name node_modules -o -name dist -o -name build -o -name .next -o -name target \\) -prune -o -type f -print 2>/dev/null | grep -iF -- "$Q" | head -n 120',
    "fi",
  ].join("\n");
  const r = await exec("sh", ["-c", script, "files-name-search", query], {
    cwd: root,
    on,
    timeout: 15000,
  });
  const paths = (r.stdout || "")
    .split("\n")
    .map((s) => s.trim().replace(/^\.\//, ""))
    .filter(Boolean);
  return { paths, truncated: paths.length >= 120 };
}

function renderTreeRows(host, prefix, depth, out, t) {
  if (out.length >= TOTAL || depth > 40) return out;
  const cleanRoot = (host.root || "").replace(/\/+$/, "");
  const statusByAbs = host.scm.statusByAbs;
  const dirtyDirsByAbs = host.scm.dirtyDirsByAbs;

  for (const entry of host.entries.get(prefix) ?? []) {
    if (out.length >= TOTAL) break;
    const path = prefix ? `${prefix}/${entry.name}` : entry.name;
    const open = host.folders.has(path);
    const absPath = `${cleanRoot}/${path}`;
    const gitEntry = !entry.dir ? statusByAbs.get(absPath) : null;
    const dirDirty = entry.dir && dirtyDirsByAbs.has(absPath);
    const [iconPath, tintKey] = entry.dir ? [ICON("folder"), dirDirty ? "accent" : "muted"] : fileIcon(path);

    out.push(
      h_flex()
        .id(`file-${path}`)
        .h(27)
        .flex_none()
        .pl(8 + depth * 16)
        .pr(6)
        .gap(6)
        .items_center()
        .rounded(6)
        .cursor_pointer()
        .hover((s) => s.bg(t.hover))
        .drag_paths([absPath], { on: host.on ?? null })
        .on_click((_e, cx) => (entry.dir ? host.toggleFolder(path, cx) : host.showFile(path, cx)))
        .child(
          entry.dir
            ? svg(ICON(`chevron-${open ? "down" : "right"}`)).size(11.5).flex_none().text_color(t.dim)
            : div().w(11.5).flex_none()
        )
        .child(svg(iconPath).size(13.5).flex_none().text_color(t[tintKey] ?? t.muted))
        .child(
          div()
            .flex_1()
            .min_w(0)
            .truncate()
            .text_size(12.5)
            .text_color(gitEntry ? t.foreground : entry.dir ? t.foreground : t.foreground)
            .child(entry.name)
        )
        .when(dirDirty, (el) =>
          el.child(
            div()
              .size(6)
              .mr(3)
              .flex_none()
              .rounded_full()
              .bg(t.blocked)
              .tooltip("包含未提交更改")
          )
        )
        .when(Boolean(gitEntry), (el) =>
          el.child(
            div()
              .id(`fgit-${path}`)
              .h(18)
              .min_w(18)
              .px(4)
              .flex()
              .flex_none()
              .items_center()
              .justify_center()
              .rounded(4)
              .text_size(10.5)
              .font_semibold()
              .text_color(statusColor(gitEntry.status, t))
              .hover((s) => s.bg(t.raised))
              .tooltip("点击查看 Diff")
              .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
              .on_click((_e, cx) => {
                cx.stop_propagation();
                host.openDiff(gitEntry.preferredRow, gitEntry.preferredStaged, cx);
              })
              .child(gitEntry.status)
          )
        )
    );
    if (entry.dir && open) renderTreeRows(host, path, depth + 1, out, t);
  }
  return out;
}

function renderChangedOnlyTree(host, t) {
  const cleanRoot = (host.root || "").replace(/\/+$/, "");
  const rows = [];
  for (const [abs, entry] of host.scm.statusByAbs.entries()) {
    const rel = cleanRoot && abs.startsWith(cleanRoot + "/") ? abs.slice(cleanRoot.length + 1) : entry.preferredRow.displayPath || entry.preferredRow.path;
    rows.push({
      path: rel,
      absPath: abs,
      status: entry.status,
      entry,
    });
  }
  if (!rows.length) {
    return div().p(14).text_size(12).text_color(t.dim).child("当前工作区没有未提交的更改");
  }
  const tree = buildChangeTree(rows);
  const out = [];
  const walk = (nodes, depth) => {
    for (const node of nodes) {
      if (node.type === "file") {
        const f = node.file;
        const name = f.path.split("/").pop();
        const [iconPath, tintKey] = fileIcon(f.path);
        const canOpen = f.status !== "D";
        out.push(
          h_flex()
            .id(`ocfile-${f.absPath}`)
            .h(27)
            .flex_none()
            .pl(8 + depth * 15)
            .pr(6)
            .gap(6)
            .items_center()
            .rounded(6)
            .cursor_pointer()
            .hover((s) => s.bg(t.hover))
            .when(canOpen, (e) => e.drag_paths([f.absPath], { on: host.on ?? null }))
            .on_click((_e, cx) => {
              if (canOpen) host.showFile(f.path, cx, { absPath: f.absPath });
              else host.openDiff(f.entry.preferredRow, f.entry.preferredStaged, cx);
            })
            .child(div().w(11.5).flex_none())
            .child(svg(iconPath).size(13.5).flex_none().text_color(t[tintKey] ?? t.muted))
            .child(div().flex_1().min_w(0).truncate().text_size(12.5).text_color(t.foreground).child(name))
            .child(
              div()
                .id(`ocgit-${f.absPath}`)
                .h(18)
                .min_w(18)
                .px(4)
                .flex()
                .flex_none()
                .items_center()
                .justify_center()
                .rounded(4)
                .text_size(10.5)
                .font_semibold()
                .text_color(statusColor(f.status, t))
                .hover((s) => s.bg(t.raised))
                .tooltip("点击查看 Diff")
                .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
                .on_click((_e, cx) => {
                  cx.stop_propagation();
                  host.openDiff(f.entry.preferredRow, f.entry.preferredStaged, cx);
                })
                .child(f.status)
            )
        );
      } else {
        const dirKey = `oc:${node.path}`;
        const collapsed = host.collapsedChangedOnlyDirs.has(dirKey);
        out.push(
          h_flex()
            .id(`ocdir-${node.path}`)
            .h(26)
            .flex_none()
            .pl(8 + depth * 15)
            .pr(8)
            .gap(6)
            .items_center()
            .rounded(6)
            .cursor_pointer()
            .hover((s) => s.bg(t.hover))
            .on_click((_e, cx) => {
              if (collapsed) host.collapsedChangedOnlyDirs.delete(dirKey);
              else host.collapsedChangedOnlyDirs.add(dirKey);
              cx.notify();
            })
            .child(svg(ICON(collapsed ? "chevron-right" : "chevron-down")).size(11.5).flex_none().text_color(t.dim))
            .child(svg(ICON("folder")).size(13.5).flex_none().text_color(t.accent))
            .child(div().flex_1().min_w(0).truncate().text_size(12).text_color(t.muted).child(node.label))
            .child(div().text_size(10).text_color(t.dim).child(String(node.allFiles.length)))
        );
        if (!collapsed) walk(node.children, depth + 1);
      }
    }
  };
  walk(tree, 0);
  return v_flex().w_full().p(6).gap(1).children(out);
}

function renderSearchBar(host, t) {
  const modeChip = (id, label) => {
    const on = host.searchMode === id;
    return div()
      .id(`smode-${id}`)
      .h(22)
      .px(8)
      .flex()
      .items_center()
      .rounded(5)
      .cursor_pointer()
      .text_size(11)
      .when(on, (e) => e.bg(t.selected).text_color(t.foreground).font_medium())
      .when(!on, (e) => e.text_color(t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground)))
      .on_click((_e, cx) => {
        if (host.searchMode === id) return;
        host.searchMode = id;
        host.searchResults = null;
        if (host.searchQuery.trim()) host.runProjectSearch(cx);
        else cx.notify();
      })
      .child(label);
  };

  const optBtn = (id, label, on, tip, fn) =>
    div()
      .id(id)
      .h(20)
      .px(5)
      .flex()
      .flex_none()
      .items_center()
      .rounded(4)
      .cursor_pointer()
      .text_size(10.5)
      .font_medium()
      .tooltip(tip)
      .when(on, (e) => e.bg(t.selected).text_color(t.accent))
      .when(!on, (e) => e.text_color(t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground)))
      .on_click(fn)
      .child(label);

  const folderName = host.root?.split(/[\\/]/).filter(Boolean).pop() ?? "";

  return v_flex()
    .flex_none()
    .px(10)
    .pt(9)
    .pb(8)
    .gap(6)
    .border_b_1()
    .border_color(t.border)
    .child(
      h_flex()
        .id("files-search-box")
        .h(30)
        .px(8)
        .gap(5)
        .items_center()
        .rounded(8)
        .bg(t.surface)
        .border_1()
        .border_color(host.searchFocused ? t.accent : t.border)
        .children([
          svg(ICON(host.searching ? "spinner" : "search"))
            .size(12.5)
            .flex_none()
            .text_color(host.searching || host.searchFocused ? t.accent : t.dim)
            .when(host.searching, (el) => el.spin(900)),
          Input.new(host.searchInput)
            .flex_1()
            .min_w(0)
            .h_full()
            .text_size(12)
            .text_color(t.foreground),
          ...(host.searchMode === "content"
            ? [
                optBtn("sopt-cs", "Aa", host.caseSensitive, "区分大小写", (_e, cx) => {
                  host.caseSensitive = !host.caseSensitive;
                  if (host.searchQuery.trim()) host.runProjectSearch(cx);
                  else cx.notify();
                }),
                optBtn("sopt-rx", ".*", host.useRegex, "正则表达式", (_e, cx) => {
                  host.useRegex = !host.useRegex;
                  if (host.searchQuery.trim()) host.runProjectSearch(cx);
                  else cx.notify();
                }),
              ]
            : []),
          ...(host.searchQuery
            ? [
                div()
                  .id("files-search-clr")
                  .size(18)
                  .flex()
                  .flex_none()
                  .items_center()
                  .justify_center()
                  .rounded(4)
                  .cursor_pointer()
                  .text_color(t.dim)
                  .hover((s) => s.bg(t.hover).text_color(t.foreground))
                  .on_click((_e, cx) => host.clearSearch(cx))
                  .child(svg(ICON("x")).size(11)),
              ]
            : []),
        ])
    )
    .child(
      h_flex()
        .items_center()
        .justify_between()
        .gap(6)
        .children([
          h_flex()
            .gap(3)
            .items_center()
            .children([
              modeChip("content", "搜内容"),
              modeChip("name", "搜文件名"),
              ...(host.scm.totalCount > 0 || host.onlyChanged
                ? [
                    h_flex()
                      .id("files-only-changed")
                      .h(22)
                      .px(7)
                      .gap(4)
                      .items_center()
                      .rounded(5)
                      .cursor_pointer()
                      .text_size(11)
                      .tooltip("仅显示有未提交更改的文件")
                      .when(host.onlyChanged, (e) => e.bg(t.selected).text_color(t.accent).font_medium())
                      .when(!host.onlyChanged, (e) =>
                        e.text_color(t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground))
                      )
                      .on_click((_e, cx) => {
                        host.onlyChanged = !host.onlyChanged;
                        cx.notify();
                      })
                      .children([
                        div().size(5).rounded_full().bg(host.onlyChanged ? t.accent : t.blocked),
                        "仅更改",
                      ]),
                  ]
                : []),
            ]),
          host.searchResults
            ? div()
                .text_size(10.5)
                .text_color(t.dim)
                .truncate()
                .child(
                  host.searchResults.mode === "content"
                    ? `${host.searchResults.totalHits}${host.searchResults.truncated ? "+" : ""} 处 · ${host.searchResults.groups.length} 文件`
                    : `${host.searchResults.paths.length}${host.searchResults.truncated ? "+" : ""} 个文件`
                )
            : div().text_size(10.5).text_color(t.dim).truncate().child(folderName),
        ])
    );
}

function renderSearchResults(host, t) {
  const mono = settings().font_family || "JetBrains Mono";
  const q = host.searchQuery.trim();

  if (host.searchError) {
    return div().p(12).text_size(12).text_color(t.blocked).child(`搜索失败：${host.searchError}`);
  }
  if (host.searching && !host.searchResults) {
    return h_flex()
      .p(16)
      .gap(8)
      .items_center()
      .text_size(12)
      .text_color(t.dim)
      .children([svg(ICON("spinner")).size(13).text_color(t.accent).spin(900), "正在搜索…"]);
  }
  if (!host.searchResults) return div();

  if (host.searchResults.mode === "name") {
    const paths = host.searchResults.paths || [];
    if (!paths.length) {
      return div().p(14).text_size(12).text_color(t.dim).child(`未找到包含「${q}」的文件`);
    }
    const cleanRoot = (host.root || "").replace(/\/+$/, "");
    return v_flex()
      .w_full()
      .p(6)
      .gap(2)
      .children(
        paths.map((rel, idx) => {
          const { name, dir } = splitPath(rel);
          const [iconPath, tintKey] = fileIcon(rel);
          const absPath = `${cleanRoot}/${rel}`;
          const gitEntry = host.scm.statusByAbs.get(absPath);
          return h_flex()
            .id(`sr-file-${idx}`)
            .flex_none()
            .px(8)
            .py(6)
            .gap(7)
            .items_center()
            .rounded(7)
            .cursor_pointer()
            .hover((s) => s.bg(t.hover))
            .drag_paths([absPath], { on: host.on ?? null })
            .on_click((_e, cx) => host.showFile(rel, cx))
            .children([
              svg(iconPath).size(13.5).flex_none().text_color(t[tintKey] ?? t.muted),
              v_flex()
                .flex_1()
                .min_w(0)
                .gap(1)
                .children([
                  div().truncate().text_size(12.5).text_color(t.foreground).child(name),
                  ...(dir ? [div().truncate().text_size(10.5).text_color(t.dim).child(dir)] : []),
                ]),
              ...(gitEntry
                ? [
                    div()
                      .text_size(10.5)
                      .font_semibold()
                      .text_color(statusColor(gitEntry.status, t))
                      .child(gitEntry.status),
                  ]
                : []),
            ]);
        })
      );
  }

  const groups = host.searchResults.groups || [];
  if (!groups.length) {
    return div().p(14).text_size(12).text_color(t.dim).child(`未在文件内容中找到「${q}」`);
  }

  return v_flex()
    .w_full()
    .p(6)
    .gap(6)
    .children(
      groups.map((grp, gIdx) => {
        const { name, dir } = splitPath(grp.path);
        const [iconPath, tintKey] = fileIcon(grp.path);
        const collapsed = host.collapsedResults.has(grp.path);
        return v_flex()
          .id(`sr-grp-${gIdx}`)
          .flex_none()
          .rounded(8)
          .bg(t.surface)
          .border_1()
          .border_color(t.border)
          .overflow_hidden()
          .child(
            h_flex()
              .id(`sr-ghdr-${gIdx}`)
              .px(8)
              .py(6)
              .gap(6)
              .items_center()
              .cursor_pointer()
              .hover((s) => s.bg(t.hover))
              .on_click((_e, cx) => {
                if (collapsed) host.collapsedResults.delete(grp.path);
                else host.collapsedResults.add(grp.path);
                cx.notify();
              })
              .children([
                svg(ICON(collapsed ? "chevron-right" : "chevron-down")).size(11.5).flex_none().text_color(t.dim),
                svg(iconPath).size(13).flex_none().text_color(t[tintKey] ?? t.accent),
                div().font_medium().text_size(12).text_color(t.foreground).truncate().child(name),
                ...(dir
                  ? [div().flex_1().min_w(0).truncate().text_size(10.5).text_color(t.dim).child(dir)]
                  : [div().flex_1()]),
                div()
                  .px(5)
                  .h(16)
                  .flex()
                  .flex_none()
                  .items_center()
                  .rounded(8)
                  .bg(t.raised)
                  .text_size(10)
                  .text_color(t.muted)
                  .child(`${grp.hits.length}`),
              ])
          )
          .when(!collapsed, (el) =>
            el.child(
              v_flex()
                .border_t_1()
                .border_color(t.border)
                .children(
                  grp.hits.map((hit, hIdx) =>
                    h_flex()
                      .id(`sr-hit-${gIdx}-${hIdx}`)
                      .px(9)
                      .py(5)
                      .gap(8)
                      .items_center()
                      .cursor_pointer()
                      .hover((s) => s.bg(t.hover))
                      .on_click((_e, cx) =>
                        host.showFile(grp.path, cx, {
                          query: q,
                          line: hit.line,
                          source: true,
                          caseSensitive: host.caseSensitive,
                          regex: host.useRegex,
                        })
                      )
                      .children([
                        div()
                          .w(30)
                          .flex_none()
                          .text_right()
                          .font_family(mono)
                          .text_size(10.5)
                          .text_color(t.dim)
                          .child(`${hit.line}`),
                        div()
                          .flex_1()
                          .min_w(0)
                          .truncate()
                          .font_family(mono)
                          .text_size(11)
                          .text_color(t.foreground)
                          .child(hit.text),
                      ])
                  )
                )
            )
          );
      })
    );
}

function renderInFileFindBar(host, t) {
  const mono = settings().font_family || "JetBrains Mono";
  const count = host.findMatches.length;
  const hasQ = Boolean(host.findQuery.trim());
  const countText = hasQ ? (count > 0 ? `${host.findIdx + 1}/${count}` : "无匹配") : "";

  const optBtn = (id, label, on, tip, fn) =>
    div()
      .id(id)
      .h(20)
      .px(5)
      .flex()
      .flex_none()
      .items_center()
      .rounded(4)
      .cursor_pointer()
      .text_size(10.5)
      .font_medium()
      .tooltip(tip)
      .when(on, (e) => e.bg(t.selected).text_color(t.accent))
      .when(!on, (e) => e.text_color(t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground)))
      .on_click(fn)
      .child(label);

  const navBtn = (id, icon, tip, enabled, fn) =>
    div()
      .id(id)
      .size(22)
      .flex()
      .flex_none()
      .items_center()
      .justify_center()
      .rounded(5)
      .when(enabled, (e) => e.cursor_pointer().text_color(t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground)))
      .when(!enabled, (e) => e.text_color(t.border))
      .tooltip(tip)
      .on_click((_e, cx) => {
        if (enabled) fn(cx);
      })
      .child(svg(ICON(icon)).size(12));

  return v_flex()
    .flex_none()
    .border_b_1()
    .border_color(t.border)
    .bg(t.chrome)
    .child(
      h_flex()
        .px(10)
        .py(6)
        .gap(4)
        .items_center()
        .children([
          h_flex()
            .flex_1()
            .min_w(0)
            .h(28)
            .px(8)
            .gap(5)
            .items_center()
            .rounded(7)
            .bg(t.surface)
            .border_1()
            .border_color(host.findFocused ? t.accent : t.border)
            .children([
              svg(ICON("search")).size(12).flex_none().text_color(host.findFocused ? t.accent : t.dim),
              Input.new(host.findInput).flex_1().min_w(0).h_full().text_size(11.5).text_color(t.foreground),
              optBtn("fopt-cs", "Aa", host.findCase, "区分大小写", (_e, cx) => {
                host.findCase = !host.findCase;
                host.recomputeFind(0, cx, { select: true });
              }),
              optBtn("fopt-rx", ".*", host.findRegex, "正则表达式", (_e, cx) => {
                host.findRegex = !host.findRegex;
                host.recomputeFind(0, cx, { select: true });
              }),
              ...(hasQ
                ? [
                    div()
                      .id("find-clr")
                      .size(16)
                      .flex()
                      .flex_none()
                      .items_center()
                      .justify_center()
                      .rounded(4)
                      .cursor_pointer()
                      .text_color(t.dim)
                      .hover((s) => s.bg(t.hover).text_color(t.foreground))
                      .on_click((_e, cx) => {
                        host.findQuery = "";
                        host.findInput.set_value("");
                        host.findMatches = [];
                        host.findIdx = 0;
                        cx.notify();
                      })
                      .child(svg(ICON("x")).size(10)),
                  ]
                : []),
            ]),
          ...(countText
            ? [
                div()
                  .flex_none()
                  .px(3)
                  .text_size(10.5)
                  .text_color(count > 0 ? t.muted : t.blocked)
                  .child(countText),
              ]
            : []),
          navBtn("find-prev", "arrow-up", "上一处", count > 0, (cx) => host.stepFind(-1, cx)),
          navBtn("find-next", "arrow-down", "下一处", count > 0, (cx) => host.stepFind(1, cx)),
        ])
    )
    .when(count > 0, (el) =>
      el.child(
        div()
          .id("find-hits-scroll")
          .max_h(136)
          .w_full()
          .overflow_y_scrollbar()
          .border_t_1()
          .border_color(t.border)
          .child(
            v_flex()
              .w_full()
              .py(3)
              .children(
                host.findMatches.slice(0, 60).map((m, idx) => {
                  const active = idx === host.findIdx;
                  return h_flex()
                    .id(`fhit-${idx}`)
                    .px(10)
                    .py(4)
                    .gap(8)
                    .items_center()
                    .cursor_pointer()
                    .when(active, (e) => e.bg(t.selected))
                    .when(!active, (e) => e.hover((s) => s.bg(t.hover)))
                    .on_click((_e, cx) => host.jumpToMatch(idx, cx))
                    .children([
                      div()
                        .w(28)
                        .flex_none()
                        .text_right()
                        .font_family(mono)
                        .text_size(10.5)
                        .text_color(active ? t.accent : t.dim)
                        .child(`${m.line}`),
                      h_flex()
                        .flex_1()
                        .min_w(0)
                        .overflow_hidden()
                        .items_center()
                        .font_family(mono)
                        .text_size(11)
                        .children([
                          ...(m.before ? [div().flex_none().text_color(t.muted).child(m.before)] : []),
                          div()
                            .flex_none()
                            .px(2)
                            .rounded(3)
                            .bg(t.accent)
                            .text_color(t.accent_foreground)
                            .font_medium()
                            .child(m.hit),
                          ...(m.after ? [div().flex_1().min_w(0).truncate().text_color(t.muted).child(m.after)] : []),
                        ]),
                    ]);
                })
              )
          )
      )
    );
}

function renderFileToolbar(host, t) {
  const { name, dir } = splitPath(host.file);
  const [iconPath, tintKey] = fileIcon(host.file);
  const absPath = host.fileAbs || (host.root ? `${host.root.replace(/\/+$/, "")}/${host.file}` : null);
  const gitEntry = absPath ? host.scm.statusByAbs.get(absPath) : null;

  const chip = (id, label, on, action) =>
    div()
      .id(id)
      .h(22)
      .px(7)
      .flex()
      .flex_none()
      .items_center()
      .rounded(5)
      .cursor_pointer()
      .text_size(11)
      .bg(on ? t.selected : t.background)
      .text_color(on ? t.foreground : t.muted)
      .hover((s) => s.bg(t.hover))
      .on_click(action)
      .child(label);

  return h_flex()
    .h(36)
    .flex_none()
    .px(10)
    .gap(6)
    .items_center()
    .bg(t.chrome)
    .border_b_1()
    .border_color(t.border)
    .child(
      h_flex()
        .id("files-back")
        .size(24)
        .flex_none()
        .items_center()
        .justify_center()
        .rounded(6)
        .cursor_pointer()
        .text_color(t.muted)
        .hover((s) => s.bg(t.hover).text_color(t.foreground))
        .tooltip("返回文件列表")
        .on_click((_e, cx) => {
          host.showFile(null);
          cx.notify();
        })
        .child(svg(ICON("arrow-left")).size(13.5))
    )
    .child(svg(iconPath).size(13.5).flex_none().text_color(t[tintKey] ?? t.muted))
    .child(
      h_flex()
        .flex_1()
        .min_w(0)
        .gap(5)
        .items_baseline()
        .child(div().font_medium().text_size(12.5).text_color(t.foreground).truncate().child(name))
        .when(Boolean(dir), (el) => el.child(div().flex_1().min_w(0).truncate().text_size(10.5).text_color(t.dim).child(dir)))
    )
    .when(Boolean(gitEntry), (el) =>
      el.child(
        h_flex()
          .id("file-open-diff")
          .h(22)
          .px(7)
          .gap(4)
          .flex_none()
          .items_center()
          .rounded(5)
          .bg(t.surface)
          .border_1()
          .border_color(t.border)
          .cursor_pointer()
          .text_size(11)
          .text_color(t.foreground)
          .hover((s) => s.bg(t.hover).border_color(t.accent))
          .tooltip("查看当前文件的 Git Diff")
          .on_click((_e, cx) => host.openDiff(gitEntry.preferredRow, gitEntry.preferredStaged, cx))
          .children([
            div().size(6).rounded_full().bg(statusColor(gitEntry.status, t)),
            "Diff",
          ])
      )
    )
    .when(Boolean(host.rawText), (el) =>
      el.child(
        h_flex()
          .id("files-toggle-find")
          .size(24)
          .flex_none()
          .items_center()
          .justify_center()
          .rounded(6)
          .cursor_pointer()
          .tooltip("在当前文件中查找内容 (⌘F)")
          .when(host.showFind, (e) => e.bg(t.selected).text_color(t.accent))
          .when(!host.showFind, (e) => e.text_color(t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground)))
          .on_click((_e, cx) => {
            host.showFind = !host.showFind;
            cx.notify();
            if (host.showFind) cx.timer.after(30, () => host.findInput.focus());
          })
          .child(svg(ICON("search")).size(12.5))
      )
    )
    .when(isMarkdown(host.file), (el) =>
      el
        .child(chip("md-preview", "预览", !host.mdSource, (_e, cx) => { host.mdSource = false; cx.notify(); }))
        .child(chip("md-source", "源码", host.mdSource, (_e, cx) => { host.mdSource = true; cx.notify(); }))
        .child(
          h_flex()
            .id("md-pane")
            .size(24)
            .flex_none()
            .items_center()
            .justify_center()
            .rounded(5)
            .cursor_pointer()
            .text_color(t.muted)
            .tooltip("在独立窗格预览 Markdown")
            .hover((s) => s.bg(t.hover).text_color(t.foreground))
            .on_click(() => host.openMdPane())
            .child(svg(ICON("external")).size(12.5))
        )
    );
}

export function renderFilesSubtab(host, t) {
  const hasSearch = Boolean(host.searchQuery.trim());

  if (!host.file) {
    return v_flex()
      .flex_1()
      .min_h(0)
      .child(renderSearchBar(host, t))
      .child(
        div()
          .id("files-tree")
          .flex_1()
          .min_h(0)
          .w_full()
          .overflow_y_scrollbar()
          .child(
            hasSearch
              ? renderSearchResults(host, t)
              : host.onlyChanged
              ? renderChangedOnlyTree(host, t)
              : v_flex()
                  .w_full()
                  .p(6)
                  .gap(1)
                  .children(renderTreeRows(host, "", 0, [], t))
                  .when(Boolean(host.treeError) || !host.entries.get("")?.length, (e) =>
                    e.child(
                      div()
                        .p(12)
                        .text_size(12)
                        .text_color(t.dim)
                        .child(host.treeError || (host.treeLoading ? "正在加载文件…" : host.root ? "无文件" : "无文件夹"))
                    )
                  )
                  .when(host.treeLimited, (e) =>
                    e.child(
                      div()
                        .p(8)
                        .text_size(11)
                        .text_color(t.dim)
                        .child("文件列表已截断：每个文件夹最多 500 项，总计 5000 项")
                    )
                  )
          )
      );
  }

  return v_flex()
    .flex_1()
    .min_h(0)
    .child(renderFileToolbar(host, t))
    .when(Boolean(host.rawText) && host.showFind, (el) => el.child(renderInFileFindBar(host, t)))
    .when(host.markdown !== null && !host.mdSource, (el) =>
      el.child(
        div()
          .id("files-md-scroll")
          .flex_1()
          .min_h(0)
          .w_full()
          .overflow_y_scrollbar()
          .child(
            v_flex()
              .w_full()
              .px(16)
              .py(12)
              .child(
                TextView.markdown(`files-md-${host.mdVersion}`, host.markdown)
                  .selectable()
                  .on_link_click((url, cx) => host.followLink(url, cx))
              )
          )
      )
    )
    .when(host.markdown === null || host.mdSource, (el) =>
      el.child(
        host.code
          ? Editor.new(host.code).flex_1().min_h(0)
          : div().p(12).text_color(t.dim).child(host.fileError || "正在加载文件…")
      )
    );
}
