// Files & Changes — 一体化文件浏览、全文搜索、Markdown 预览与多仓库 Git 更改管理面板。
// 支持全部类型子仓库（Submodule / 多仓库工作区 / 嵌套仓库）、树形/扁平更改视图、
// 悬停显操作、可折叠 Commit 区、文件树「仅更改」过滤，以及可连续 Review/暂存的浮动 Diff 窗。
import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex, EditorState, InputState, TextareaState } from "gpui-base";
import {
  checking,
  closeOverlay,
  exec,
  focused,
  nextCommand,
  openOverlay,
  panes,
  props,
  readTextFile,
  run,
  setShared,
  settings,
  shared,
  spaces,
  theme,
  watchFolder,
  window,
} from "herdr";
import {
  DIFF_CLOSED_KEY,
  OPEN_FILE_KEY,
  SCM_DIRTY_KEY,
  diffLines,
  diffRows,
  fetchScmState,
  renderChangesView,
  renderConfirmView,
  renderDiffView,
  renderMenuRows,
} from "./scm.js";
import {
  LANG,
  PER_FOLDER,
  TOTAL,
  directory,
  findInText,
  isMarkdown,
  lineOffset,
  renderFilesSubtab,
  searchProjectContent,
  searchProjectNames,
} from "./files.js";

const ICON = (name) => `mods/files-md/${name}.svg`;
const SUBTAB_STORAGE_KEY = "files-scm.subtabs";
const VIEWMODE_STORAGE_KEY = "files-scm.viewMode";
const SUMMARY_SHARED_KEY = "files-scm.summary";
const TARGET_SUBTAB_KEY = "files-scm.targetSubtab";

function location() {
  const space = spaces().find((s) => s.active);
  const f = focused();
  const pane = f?.pane ? panes().find((p) => p.pane === f.pane) : null;
  const on =
    f?.pane === null
      ? f.terminal?.includes("/")
        ? f.terminal.split("/")[0]
        : null
      : space?.machine ?? null;
  return { cwd: pane?.cwd || f?.cwd || space?.folder, on, space: space?.id ?? null };
}

const contextKey = (loc = location()) => JSON.stringify(loc);
const repoSummaryKey = (loc = location()) => JSON.stringify({ cwd: loc.cwd ?? null, on: loc.on ?? null });

function emptyScm() {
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

export default class FilesScm extends View {
  init(_props, cx) {
    // Mode 1: Discard confirmation dialog
    const confirm = props()?.confirm;
    if (confirm) {
      this.confirm = confirm;
      this.busy = false;
      this.handle = cx.focus_handle();
      this.handle.focus();
      return;
    }

    // Mode 2: Floating diff window (with prev/next navigation, stage toggle, open full file)
    const d = props()?.diff;
    if (d) {
      this.diffList = Array.isArray(d.list) && d.list.length ? d.list : [d];
      this.diffIdx = Math.max(0, Math.min(d.index ?? 0, this.diffList.length - 1));
      this.diff = this.diffList[this.diffIdx] || d;
      this.rows = [];
      this.diffWidth = 300;
      this.reloading = false;
      this.diffBusy = false;
      this._diffGen = 0;
      this.handle = cx.focus_handle();
      this.handle.focus();
      if (checking()) return;
      this.reloadDiff(cx);
      cx.timer.every(10000, (cx) => this.reloadDiff(cx));
      return;
    }

    // Mode 3: Main unified panel
    this.handle = cx.focus_handle();
    this.subtabs = {};
    try {
      this.subtabs = JSON.parse(localStorage.getItem(SUBTAB_STORAGE_KEY) ?? "{}") || {};
    } catch {
      this.subtabs = {};
    }
    try {
      const savedMode = localStorage.getItem(VIEWMODE_STORAGE_KEY);
      this.changeViewMode = savedMode === "flat" ? "flat" : "tree";
    } catch {
      this.changeViewMode = "tree";
    }

    this.activeTab = "files"; // "files" | "changes"
    this._lastTargetSeq = 0;
    this._lastDiffClosedSeq = 0;
    this._lastDirtySeq = 0;
    this._lastOpenFileSeq = 0;
    this._lastSummaryJson = "";
    this._fileGen = 0;
    this.watchHandle = null;

    // Files state
    this.saved = new Map();
    this.entries = new Map();
    this.folders = new Set();
    this.pending = new Set();
    this.onlyChanged = false;
    this.collapsedChangedOnlyDirs = new Set();
    this.file = null;
    this.fileAbs = null;
    this.code = null;
    this.markdown = null;
    this.mdVersion = 0;
    this.mdSource = false;
    this.fileError = null;
    this.treeError = null;
    this.treeLoading = false;
    this.treeLimited = false;

    // Project search state
    this.searchMode = "content";
    this.searchQuery = "";
    this.searchFocused = false;
    this.caseSensitive = false;
    this.useRegex = false;
    this.searching = false;
    this.searchResults = null;
    this.searchError = null;
    this.collapsedResults = new Set();
    this._searchGen = 0;
    this._debounceGen = 0;

    this.searchInput = InputState.new({ placeholder: "搜索文件内容…" });
    this.searchInput.on("focus", (_e, cx) => { this.searchFocused = true; cx.notify(); });
    this.searchInput.on("blur", (_e, cx) => { this.searchFocused = false; cx.notify(); });
    this.searchInput.on("change", (_e, cx) => {
      this.searchQuery = this.searchInput.value();
      this.scheduleSearch(cx);
      cx.notify();
    });
    this.searchInput.on("submit", (_e, cx) => this.runProjectSearch(cx));

    // In-file find state
    this.rawText = null;
    this.showFind = true;
    this.findQuery = "";
    this.findFocused = false;
    this.findCase = false;
    this.findRegex = false;
    this.findMatches = [];
    this.findIdx = 0;
    this.findInput = InputState.new({ placeholder: "搜索当前文件内容… (⌘F)" });
    this.findInput.on("focus", (_e, cx) => { this.findFocused = true; cx.notify(); });
    this.findInput.on("blur", (_e, cx) => { this.findFocused = false; cx.notify(); });
    this.findInput.on("change", (_e, cx) => {
      this.findQuery = this.findInput.value();
      this.recomputeFind(0, cx, { select: true });
    });
    this.findInput.on("submit", (_e, cx) => this.stepFind(1, cx));

    // SCM state
    this.scm = emptyScm();
    this.selectedRepoId = null;
    this.scmLoading = false;
    this.scmError = null;
    this.busy = false;
    this.syncing = false;
    this.note = null;
    this.repoMenu = false;
    this.commitMenu = false;
    this.commitCollapsed = false;
    this.sCollapsed = false;
    this.uCollapsed = false;
    this.hoveredRowId = null;
    this.collapsedChangeDirs = new Set();
    this.openDiffId = null;
    this.diffWin = null;
    this.message = "";
    this.typing = false;
    this._watchGen = 0;

    this.commitInput = TextareaState.new({ placeholder: "提交信息 (⌘Enter 提交)", rows: 1 });
    this.commitInput.set_auto_grow(1, 5);
    this.commitInput.on("change", (_e, cx) => {
      const had = Boolean(this.message.trim());
      this.message = this.commitInput.value();
      if (had !== Boolean(this.message.trim())) cx.notify();
    });
    this.commitInput.on("submit", (_e, cx) => this.commit(cx));
    this.commitInput.on("focus", (_e, cx) => { this.typing = true; cx.notify(); });
    this.commitInput.on("blur", (_e, cx) => { this.typing = false; cx.notify(); });

    if (checking()) return;
    this.syncContext(cx);
    cx.timer.every(10000, (cx) => {
      this.syncContext(cx);
      this.refreshScm(cx);
      if (this.activeTab === "files" && !this.file) this.refreshTree(cx);
    });
    cx.spawn(async (cx) => {
      for (;;) {
        const cmd = await nextCommand();
        if (cmd === "changes" || cmd === "files") {
          run("layout.select", { stack: "panel-body", child: "files" });
          run("layout.show", { id: "panel" });
          this.setSubtab(cmd, cx);
        } else if (cmd === "toggle-view") {
          this.toggleChangeViewMode(cx);
        } else if (cmd === "only-changed") {
          this.setSubtab("files", cx);
          this.onlyChanged = !this.onlyChanged;
          cx.notify();
        }
      }
    });
  }

  // ---- Diff floating window helpers ---------------------------------------

  setDiffLines(lines) {
    this.rows = diffRows(lines);
    this.diffWidth = Math.max(300, ...this.rows.map((row) => (row.text.length + 1) * 7 + 64));
  }

  reloadDiff(cx) {
    if (this.reloading || !this.diff) return;
    const gen = ++this._diffGen;
    const target = this.diff;
    this.reloading = true;
    cx.spawn(async (cx) => {
      try {
        const lines = await diffLines(target);
        if (gen === this._diffGen) this.setDiffLines(lines);
      } catch {
        if (gen === this._diffGen) this.setDiffLines(["无法预览此差异（文件过大或不可读）"]);
      } finally {
        if (gen === this._diffGen) this.reloading = false;
        cx.notify();
      }
    });
  }

  stepDiff(delta, cx) {
    if (!this.diffList?.length || this.diffList.length < 2) return;
    this.diffIdx = (this.diffIdx + delta + this.diffList.length) % this.diffList.length;
    this.diff = this.diffList[this.diffIdx];
    this.rows = [];
    this.reloading = false;
    cx.notify();
    this.reloadDiff(cx);
  }

  toggleStageInDiff(cx) {
    const d = this.diff;
    if (!d || this.diffBusy || d.conflict) return;
    const cwd = d.gitDir ?? d.root;
    const target = d.gitPath ?? d.path;
    const args = d.staged
      ? d.hasHead !== false
        ? ["restore", "--staged", "--", target]
        : ["rm", "-r", "--cached", "-q", "--", target]
      : ["add", "--", target];
    this.diffBusy = true;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const r = await exec("git", args, { cwd, on: d.on });
        if (r.code !== 0) throw new Error((r.stderr || r.stdout).trim());
        d.staged = !d.staged;
        if (d.staged) d.fresh = false;
        setShared(SCM_DIRTY_KEY, Date.now());
        this.reloading = false;
        this.reloadDiff(cx);
      } catch (e) {
        this.setDiffLines([`操作失败: ${e}`]);
      } finally {
        this.diffBusy = false;
        cx.notify();
      }
    });
  }

  // ---- Main panel helpers -------------------------------------------------

  current(ctx) {
    return this.context === ctx && contextKey() === ctx.key;
  }

  activeRepo() {
    const repos = this.scm.repos || [];
    if (!repos.length) return null;
    if (this.selectedRepoId) {
      const hit = repos.find((r) => r.id === this.selectedRepoId);
      if (hit) return hit;
    }
    return repos.find((r) => r.totalCount > 0) || repos[0];
  }

  selectRepo(repoId, cx) {
    this.selectedRepoId = repoId;
    this.repoMenu = false;
    this.commitMenu = false;
    this.note = null;
    cx.notify();
  }

  toggleChangeViewMode(cx) {
    this.changeViewMode = this.changeViewMode === "tree" ? "flat" : "tree";
    try {
      localStorage.setItem(VIEWMODE_STORAGE_KEY, this.changeViewMode);
    } catch {}
    cx.notify();
  }

  setSubtab(tab, cx) {
    if (tab !== "files" && tab !== "changes") return;
    this.activeTab = tab;
    this.repoMenu = false;
    this.commitMenu = false;
    const sp = this.context?.space;
    if (sp) {
      this.subtabs[sp] = tab;
      try {
        localStorage.setItem(SUBTAB_STORAGE_KEY, JSON.stringify(this.subtabs));
      } catch {}
    }
    if (tab === "changes") this.refreshScm(cx);
    else if (!this.entries.size) this.refreshTree(cx);
    cx.notify();
  }

  consumeTargetSubtab(cx) {
    const req = shared(TARGET_SUBTAB_KEY);
    if (!req || !req.seq || req.seq === this._lastTargetSeq) return;
    const sp = this.context?.space ?? location().space;
    if (req.spaceId && sp && req.spaceId !== sp) return;
    this._lastTargetSeq = req.seq;
    setShared(TARGET_SUBTAB_KEY, null);
    if (req.tab === "files" || req.tab === "changes") {
      this.activeTab = req.tab;
      if (sp) {
        this.subtabs[sp] = req.tab;
        try {
          localStorage.setItem(SUBTAB_STORAGE_KEY, JSON.stringify(this.subtabs));
        } catch {}
      }
      if (req.tab === "changes") this.refreshScm(cx);
    }
  }

  consumeOverlaySignals(cx) {
    const closed = shared(DIFF_CLOSED_KEY);
    if (closed && closed.seq && closed.seq !== this._lastDiffClosedSeq) {
      this._lastDiffClosedSeq = closed.seq;
      if (!closed.id || this.openDiffId === closed.id) {
        this.openDiffId = null;
        this.diffWin = null;
      }
    }
    const dirty = shared(SCM_DIRTY_KEY);
    if (dirty && dirty !== this._lastDirtySeq) {
      this._lastDirtySeq = dirty;
      this.refreshScm(cx);
      this.refreshTree(cx);
    }
    const openReq = shared(OPEN_FILE_KEY);
    if (openReq && openReq.seq && openReq.seq !== this._lastOpenFileSeq) {
      this._lastOpenFileSeq = openReq.seq;
      setShared(OPEN_FILE_KEY, null);
      if (openReq.absPath) {
        const cleanRoot = (this.root || "").replace(/\/+$/, "");
        const rel =
          cleanRoot && openReq.absPath.startsWith(cleanRoot + "/")
            ? openReq.absPath.slice(cleanRoot.length + 1)
            : openReq.path || openReq.absPath;
        this.setSubtab("files", cx);
        this.showFile(rel, cx, { absPath: openReq.absPath });
      }
    }
  }

  broadcastSummary(loc, scm) {
    const payload = {
      key: repoSummaryKey(loc),
      spaceId: loc.space ?? null,
      count: scm.isRepo ? scm.totalCount : 0,
      isRepo: Boolean(scm.isRepo),
      branch: scm.branch ?? null,
    };
    const serialized = JSON.stringify(payload);
    if (serialized === this._lastSummaryJson) return;
    this._lastSummaryJson = serialized;
    setShared(SUMMARY_SHARED_KEY, payload);
  }

  stopWatch() {
    this.watched = null;
    try {
      this.watchHandle?.cancel?.();
    } catch {}
    this.watchHandle = null;
  }

  watch(root, cx) {
    if (!root || this.on || this.watched === root) return;
    this.stopWatch();
    this.watched = root;
    const ctx = this.context;
    cx.spawn(async (cx) => {
      try {
        while (this.context === ctx && this.watched === root) {
          const handle = watchFolder(root);
          this.watchHandle = handle;
          await handle;
          if (!this.current(ctx) || this.watched !== root) break;
          const gen = ++this._watchGen;
          cx.timer.after(220, (cx) => {
            if (gen !== this._watchGen || !this.current(ctx)) return;
            this.refreshScm(cx);
            if (this.activeTab === "files" && !this.file) this.refreshTree(cx);
          });
        }
      } catch {
        if (this.context === ctx && this.watched === root) this.stopWatch();
      }
    });
  }

  syncContext(cx) {
    const loc = location();
    const nextKey = contextKey(loc);
    if (nextKey === this.context?.key) return;

    if (this.context) {
      this.saved.set(this.context.key, {
        folders: this.folders,
        file: this.file,
        fileAbs: this.fileAbs,
      });
    }

    const saved = this.saved.get(nextKey);
    this.context = { key: nextKey, ...loc };
    this.root = loc.cwd;
    this.on = loc.on;

    if (loc.space && (this.subtabs[loc.space] === "files" || this.subtabs[loc.space] === "changes")) {
      this.activeTab = this.subtabs[loc.space];
    } else {
      this.activeTab = "files";
    }
    this.consumeTargetSubtab(cx);

    // Reset tree state
    this.entries = new Map();
    this.folders = new Set(saved?.folders);
    this.pending = new Set();
    this.onlyChanged = false;
    this.collapsedChangedOnlyDirs = new Set();
    this.showFile(null);
    this.stopWatch();
    this.treeError = null;
    this.treeLimited = false;
    this.treeLoading = false;
    this.searchQuery = "";
    this.searchInput.set_value("");
    this.searchResults = null;
    this.searchError = null;
    this.searching = false;
    this._searchGen++;
    this._debounceGen++;

    // Reset SCM state
    this.scm = emptyScm();
    this.selectedRepoId = null;
    this.scmError = null;
    this.scmLoading = false;
    this.note = null;
    this.repoMenu = false;
    this.commitMenu = false;
    this.hoveredRowId = null;
    this.collapsedChangeDirs = new Set();
    this.openDiffId = null;
    if (this.diffWin) {
      closeOverlay(this.diffWin);
      this.diffWin = null;
    }
    this.message = "";
    this.commitInput.set_value("");
    this.broadcastSummary(loc, this.scm);

    if (saved?.file) this.showFile(saved.file, cx, { absPath: saved.fileAbs });

    if (loc.cwd) {
      this.refreshTree(cx);
      this.refreshScm(cx);
    }
  }

  // ---- Tree loading & search ----------------------------------------------

  async loadFolder(path, ctx) {
    const { on, cwd: root } = ctx;
    const entries = await directory(path ? `${root}/${path}` : root, on);
    if (!this.current(ctx) || (path && !this.folders.has(path))) return;
    const used = [...this.entries.entries()]
      .filter(([p]) => p !== path)
      .reduce((n, [, e]) => n + e.length, 0);
    this.entries.set(
      path,
      entries
        .slice(0, Math.max(0, Math.min(PER_FOLDER, TOTAL - used)))
        .sort((a, b) => Number(b.dir) - Number(a.dir) || a.name.localeCompare(b.name))
    );
    if (entries.length > PER_FOLDER || used + entries.length > TOTAL) this.treeLimited = true;
  }

  refreshTree(cx) {
    if (!this.root || this.treeLoading) return;
    const ctx = this.context;
    this.treeLoading = true;
    this.treeLimited = false;
    cx.spawn(async (cx) => {
      try {
        for (const path of ["", ...this.folders]) {
          if (!this.current(ctx)) return;
          await this.loadFolder(path, ctx);
        }
        if (!this.current(ctx)) return;
        this.treeError = null;
        this.watch(this.scm.multiRepo ? this.root : this.scm.root || this.root, cx);
      } catch (e) {
        if (this.current(ctx)) this.treeError = String(e);
      } finally {
        if (this.context === ctx) this.treeLoading = false;
        cx.notify();
      }
    });
  }

  toggleFolder(path, cx) {
    if (this.folders.has(path)) {
      for (const folder of [...this.folders]) {
        if (folder === path || folder.startsWith(path + "/")) {
          this.folders.delete(folder);
          this.entries.delete(folder);
        }
      }
    } else {
      this.folders.add(path);
      if (!this.entries.has(path) && !this.pending.has(path)) {
        const ctx = this.context;
        this.pending.add(path);
        cx.spawn(async (cx) => {
          try {
            await this.loadFolder(path, ctx);
          } catch (e) {
            if (this.current(ctx)) this.treeError = String(e);
          } finally {
            if (this.context === ctx) this.pending.delete(path);
            cx.notify();
          }
        });
      }
    }
    cx.notify();
  }

  scheduleSearch(cx) {
    const q = this.searchQuery.trim();
    if (!q) {
      this._searchGen++;
      this.searching = false;
      this.searchResults = null;
      this.searchError = null;
      return;
    }
    const gen = ++this._debounceGen;
    cx.timer.after(260, (cx) => {
      if (gen === this._debounceGen) this.runProjectSearch(cx);
    });
  }

  runProjectSearch(cx) {
    const q = this.searchQuery.trim();
    if (!q || !this.root) {
      this.searchResults = null;
      this.searching = false;
      cx.notify();
      return;
    }
    const gen = ++this._searchGen;
    const ctx = this.context;
    const mode = this.searchMode;
    this.searching = true;
    this.searchError = null;
    this.collapsedResults = new Set();
    cx.notify();

    cx.spawn(async (cx) => {
      try {
        const res =
          mode === "content"
            ? await searchProjectContent(this.root, this.on, q, {
                caseSensitive: this.caseSensitive,
                regex: this.useRegex,
              })
            : await searchProjectNames(this.root, this.on, q);
        if (gen !== this._searchGen || !this.current(ctx)) return;
        this.searchResults = { mode, ...res };
      } catch (e) {
        if (gen !== this._searchGen || !this.current(ctx)) return;
        this.searchError = String(e?.message || e);
        this.searchResults = null;
      } finally {
        if (gen === this._searchGen && this.current(ctx)) {
          this.searching = false;
          cx.notify();
        }
      }
    });
  }

  clearSearch(cx) {
    this._searchGen++;
    this._debounceGen++;
    this.searchQuery = "";
    this.searchInput.set_value("");
    this.searchResults = null;
    this.searchError = null;
    this.searching = false;
    cx.notify();
  }

  // ---- File preview & in-file find ----------------------------------------

  showFile(path, cx, opts = {}) {
    const gen = ++this._fileGen;
    this.code?.release();
    this.code = null;
    this.file = path;
    this.fileAbs = path ? opts.absPath ?? (this.root ? `${this.root.replace(/\/+$/, "")}/${path}` : path) : null;
    this.fileError = null;
    this.markdown = null;
    this.rawText = null;
    this.mdSource = Boolean(opts.source);
    this.findMatches = [];
    this.findIdx = 0;

    if (!path || !cx) {
      this.showFind = false;
      this.findQuery = "";
      this.findInput?.set_value("");
      return;
    }

    const highlightQuery = (opts.query || "").trim();
    const targetLine = opts.line || 0;
    this.showFind = Boolean(highlightQuery);
    if (opts.caseSensitive !== undefined) this.findCase = Boolean(opts.caseSensitive);
    if (opts.regex !== undefined) this.findRegex = Boolean(opts.regex);
    if (highlightQuery) {
      this.findQuery = highlightQuery;
      this.findInput.set_value(highlightQuery);
    } else {
      this.findQuery = "";
      this.findInput.set_value("");
    }

    const ctx = this.context;
    const absPath = this.fileAbs;
    const on = this.on;
    cx.spawn(async (cx) => {
      try {
        const text = await readTextFile(absPath, { on });
        if (gen !== this._fileGen || !this.current(ctx)) return;
        if (text === null) {
          this.fileError = "此文件已不存在";
          return;
        }
        if (text.includes("\0")) {
          this.fileError = "二进制文件 · 无文本预览";
          return;
        }
        const bounded = text.length > 400000 ? text.slice(0, 400000) + "\n…（文件已截断）" : text;
        this.rawText = bounded;
        if (isMarkdown(path)) {
          this.markdown = text.length > 300000 ? text.slice(0, 300000) + "\n\n…（文件已截断）" : text;
          this.mdVersion = (this.mdVersion ?? 0) + 1;
        }
        const t = theme();
        const ext = path.includes(".") ? path.split(".").pop() : "txt";
        this.code?.release();
        this.code = EditorState.new({
          language: LANG[ext] ?? ext,
          readonly: true,
          value: bounded,
          font_family: settings().font_family,
          font_size: 12,
          syntax: {
            keyword: t.ansi5,
            string: t.ansi2,
            comment: t.dim,
            function: t.ansi4,
            type: t.ansi3,
            number: t.ansi1,
            constant: t.ansi6,
          },
        });

        if (highlightQuery) {
          this.recomputeFind(targetLine, cx, { select: true });
        } else if (targetLine > 0) {
          const start = lineOffset(bounded, targetLine);
          const nextNl = bounded.indexOf("\n", start);
          const end = nextNl >= 0 ? nextNl : bounded.length;
          this.applySelection({ start, end });
        }
      } catch {
        if (gen === this._fileGen && this.current(ctx)) {
          this.fileError = "无法预览此文件（二进制、过大或不可读）";
        }
      } finally {
        if (gen === this._fileGen) cx.notify();
      }
    });
  }

  recomputeFind(preferLine, cx, { select = false } = {}) {
    const q = this.findQuery.trim();
    if (!q || !this.rawText) {
      this.findMatches = [];
      this.findIdx = 0;
      cx.notify();
      return;
    }
    this.findMatches = findInText(this.rawText, q, {
      caseSensitive: this.findCase,
      regex: this.findRegex,
    });
    if (preferLine > 0 && this.findMatches.length > 0) {
      const idx = this.findMatches.findIndex((m) => m.line >= preferLine);
      this.findIdx = idx >= 0 ? idx : 0;
    } else {
      this.findIdx = 0;
    }
    if (select && this.findMatches.length > 0) {
      this.applySelection(this.findMatches[this.findIdx]);
    }
    cx.notify();
  }

  applySelection(hit) {
    if (!hit || !this.code) return;
    try {
      this.code.set_selected_range({ start: hit.start, end: hit.end });
    } catch {}
  }

  stepFind(delta, cx) {
    if (!this.findMatches.length) return;
    this.findIdx = (this.findIdx + delta + this.findMatches.length) % this.findMatches.length;
    const hit = this.findMatches[this.findIdx];
    if (isMarkdown(this.file) && !this.mdSource) this.mdSource = true;
    this.applySelection(hit);
    cx.notify();
  }

  jumpToMatch(idx, cx) {
    if (idx < 0 || idx >= this.findMatches.length) return;
    this.findIdx = idx;
    if (isMarkdown(this.file) && !this.mdSource) this.mdSource = true;
    this.applySelection(this.findMatches[idx]);
    cx.notify();
  }

  followLink(url, cx) {
    if (/^(https?|mailto):/i.test(url)) {
      const w = window()?.platform;
      exec(w === "windows" ? "explorer" : w === "macos" ? "open" : "xdg-open", [url]).catch(() => null);
      return;
    }
    const target = decodeURI(url.split("#")[0]);
    if (!target || target.startsWith("/") || !isMarkdown(target)) return;
    const baseAbs = this.fileAbs || (this.root && this.file ? `${this.root.replace(/\/+$/, "")}/${this.file}` : "");
    if (baseAbs.startsWith("/")) {
      const parts = [...baseAbs.split("/").slice(0, -1), ...target.split("/")];
      const out = [];
      for (const part of parts) {
        if (part === "..") out.pop();
        else if (part && part !== ".") out.push(part);
      }
      const nextAbs = "/" + out.join("/");
      const cleanRoot = (this.root || "").replace(/\/+$/, "");
      const cleanRepo = (this.scm.root || "").replace(/\/+$/, "");
      const nextRel =
        cleanRoot && nextAbs.startsWith(cleanRoot + "/")
          ? nextAbs.slice(cleanRoot.length + 1)
          : cleanRepo && nextAbs.startsWith(cleanRepo + "/")
          ? nextAbs.slice(cleanRepo.length + 1)
          : out.join("/");
      this.showFile(nextRel, cx, { absPath: nextAbs });
      cx.notify();
      return;
    }
    const parts = [...this.file.split("/").slice(0, -1), ...target.split("/")];
    const out = [];
    for (const part of parts) {
      if (part === "..") out.pop();
      else if (part && part !== ".") out.push(part);
    }
    this.showFile(out.join("/"), cx);
    cx.notify();
  }

  openMdPane() {
    if (!this.file) return;
    const abs = this.fileAbs || `${this.root}/${this.file}`;
    run("pane.split", {
      direction: "right",
      mod: "md-preview",
      props: { file: abs, on: this.on ?? null },
    });
  }

  openFileFromScm(f, cx) {
    const abs = f.absPath || (f.gitDir ? `${f.gitDir.replace(/\/+$/, "")}/${f.gitPath ?? f.path}` : null);
    if (!abs) return;
    const cleanRoot = (this.root || "").replace(/\/+$/, "");
    const rel = cleanRoot && abs.startsWith(cleanRoot + "/") ? abs.slice(cleanRoot.length + 1) : f.displayPath || f.path;
    this.setSubtab("files", cx);
    this.showFile(rel, cx, { absPath: abs });
    cx.notify();
  }

  // ---- SCM refresh & git actions ------------------------------------------

  refreshScm(cx) {
    if (!this.root || this.scmLoading || this.busy) return;
    const ctx = this.context;
    this.scmLoading = true;
    cx.spawn(async (cx) => {
      try {
        const next = await fetchScmState({ cwd: ctx.cwd, on: ctx.on });
        if (!this.current(ctx)) return;
        this.scm = next;
        this.scmError = null;
        if (this.selectedRepoId && !next.repos.some((r) => r.id === this.selectedRepoId)) {
          this.selectedRepoId = null;
        }
        this.broadcastSummary(ctx, next);
        if (next.isRepo) {
          this.watch(next.multiRepo ? ctx.cwd : next.root, cx);
        }
        const exists = (id) => {
          if (!id) return false;
          const staged = id.startsWith("s:");
          const list = staged ? next.staged : next.files;
          return list.some((f) => `${staged ? "s" : "u"}:${f.gitDir}:${f.gitPath ?? f.path}` === id);
        };
        if (this.openDiffId && !exists(this.openDiffId)) {
          this.openDiffId = null;
          if (this.diffWin) {
            closeOverlay(this.diffWin);
            this.diffWin = null;
          }
        }
      } catch (e) {
        if (this.current(ctx)) this.scmError = String(e);
      } finally {
        if (this.context === ctx) this.scmLoading = false;
        cx.notify();
      }
    });
  }

  buildDiffItem(f, staged) {
    const path = f.path;
    const parts = path.split("/");
    const repo = (this.scm.repos || []).find((r) => r.root === (f.gitDir ?? f.repoRoot));
    return {
      oid: `${staged ? "s" : "u"}:${f.gitDir}:${f.gitPath ?? path}`,
      path,
      name: parts.pop(),
      dir: parts.join("/"),
      staged,
      status: f.status,
      fresh: Boolean(f.fresh),
      binary: Boolean(f.binary),
      conflict: Boolean(f.conflict),
      gitlink: Boolean(f.gitlink),
      add: f.add ?? 0,
      del: f.del ?? 0,
      root: repo?.root ?? this.scm.root,
      hasHead: repo ? repo.hasHead : this.scm.hasHead,
      repoName: f.repoName ?? repo?.name ?? this.scm.repo ?? "",
      on: this.on ?? null,
      gitDir: f.gitDir ?? repo?.root ?? this.scm.root,
      gitPath: f.gitPath ?? path,
    };
  }

  openDiff(f, staged, cx) {
    this.consumeOverlaySignals(cx);
    const id = `${staged ? "s" : "u"}:${f.gitDir}:${f.gitPath ?? f.path}`;
    if (this.openDiffId === id && this.activeTab === "changes") {
      this.openDiffId = null;
      if (this.diffWin) {
        closeOverlay(this.diffWin);
        this.diffWin = null;
      }
    } else {
      this.openDiffId = id;
      this.note = null;
      const repo = (this.scm.repos || []).find((r) => r.root === (f.gitDir ?? f.repoRoot)) || this.activeRepo();
      const sourceList = repo ? (staged ? repo.staged : repo.files) : [f];
      const list = sourceList.map((row) => this.buildDiffItem(row, staged));
      let index = list.findIndex((it) => it.oid === id);
      if (index < 0) {
        list.unshift(this.buildDiffItem(f, staged));
        index = 0;
      }
      this.diffWin = openOverlay({
        mod: "files-md",
        kind: "window",
        key: "changes-diff",
        width: 820,
        height: 580,
        props: {
          diff: {
            ...list[index],
            list,
            index,
          },
        },
      });
    }
    cx.notify();
  }

  commit(cx, mode = "commit") {
    const repo = this.activeRepo();
    if (!repo) return;
    const hasChanges = repo.staged.length > 0 || repo.files.length > 0;
    if (!hasChanges || !this.message.trim() || this.busy || this.scmLoading || contextKey() !== this.context?.key) return;
    const ctx = this.context;
    const root = repo.root;
    const on = this.on;
    const message = this.message.trim();
    const steps = [...(repo.staged.length > 0 ? [] : [["add", "-A"]]), ["commit", "-m", message]];
    if (mode === "push") steps.push(["push"]);
    if (mode === "sync") steps.push(["pull", "--rebase", "--autostash"], ["push"]);

    this.busy = true;
    this.note = null;
    this.commitMenu = false;
    cx.spawn(async (cx) => {
      try {
        for (const args of steps) {
          const r = await exec("git", args, { cwd: root, on });
          if (r.code !== 0) throw new Error((r.stderr || r.stdout).trim());
        }
        if (this.current(ctx)) {
          this.message = "";
          this.commitInput.set_value("");
        }
      } catch (e) {
        if (this.current(ctx)) this.note = `提交失败: ${e}`;
      } finally {
        this.busy = false;
        this.refreshScm(cx);
        cx.notify();
      }
    });
    cx.notify();
  }

  gitOp(cx, label, argList, cwd) {
    const repo = this.activeRepo();
    const root = cwd ?? repo?.root ?? this.scm.root;
    if (!root || this.busy) return;
    const ctx = this.context;
    const on = this.on;
    const network = ["获取", "拉取", "推送"].includes(label);
    this.busy = true;
    this.note = null;
    this.repoMenu = false;
    this.syncing = network;
    cx.spawn(async (cx) => {
      try {
        for (const args of argList) {
          const r = await exec("git", args, { cwd: root, on });
          if (r.code !== 0) throw new Error((r.stderr || r.stdout).trim());
        }
      } catch (e) {
        if (this.current(ctx)) this.note = `${label}失败: ${e}`;
      } finally {
        this.busy = false;
        this.syncing = false;
        this.refreshScm(cx);
        cx.notify();
      }
    });
    cx.notify();
  }

  stage(cx, f) {
    this.gitOp(cx, "暂存", [["add", "--", f.gitPath ?? f.path]], f.gitDir);
  }
  stageAll(cx) {
    const repo = this.activeRepo();
    if (!repo) return;
    this.gitOp(cx, "暂存", [["add", "-A"]], repo.root);
  }
  stageFolder(cx, repo, folderPath) {
    this.gitOp(cx, "暂存目录", [["add", "--", folderPath]], repo.root);
  }
  unstage(cx, f) {
    const p = f.gitPath ?? f.path;
    const repo = (this.scm.repos || []).find((r) => r.root === f.gitDir) || this.activeRepo();
    const steps = repo?.hasHead ? [["restore", "--staged", "--", p]] : [["rm", "-r", "--cached", "-q", "--", p]];
    this.gitOp(cx, "取消暂存", steps, f.gitDir);
  }
  unstageAll(cx) {
    const repo = this.activeRepo();
    if (!repo) return;
    this.gitOp(
      cx,
      "取消暂存",
      repo.hasHead ? [["reset", "-q"]] : [["rm", "-r", "--cached", "-q", "--", "."]],
      repo.root
    );
  }
  unstageFolder(cx, repo, folderPath) {
    const steps = repo.hasHead
      ? [["restore", "--staged", "--", folderPath]]
      : [["rm", "-r", "--cached", "-q", "--", folderPath]];
    this.gitOp(cx, "取消暂存目录", steps, repo.root);
  }

  askDiscard(cx, opts) {
    const repo = this.activeRepo();
    const targetRoot = opts.gitDir ?? repo?.root ?? this.scm.root;
    if (!targetRoot || this.busy) return;
    if (opts.all && !repo?.files?.length) return;
    if (!opts.all && opts.conflict) {
      this.note = "冲突文件请先手动解决，不能直接丢弃";
      cx.notify();
      return;
    }
    const name = opts.all
      ? `${repo?.name ?? "当前仓库"} 的全部未暂存更改`
      : opts.folderPath
      ? `目录 ${opts.folderPath}`
      : opts.path.split("/").pop();
    openOverlay({
      mod: "files-md",
      kind: "dialog",
      modal: true,
      width: 440,
      height: 185,
      props: {
        confirm: {
          title: opts.all ? `丢弃 ${name}？` : `丢弃对 ${name} 的更改？`,
          detail: opts.all || opts.folderPath
            ? "未暂存的修改将还原；未跟踪的文件/目录将被删除。已暂存的内容不受影响。通常不可撤销。"
            : opts.fresh
            ? "未跟踪的文件将被删除。通常不可撤销。"
            : "工作区修改将还原到索引中的内容，未暂存的改动会丢失。",
          all: Boolean(opts.all),
          folderPath: opts.folderPath ?? null,
          path: opts.path ?? null,
          fresh: Boolean(opts.fresh),
          root: targetRoot,
          on: this.on ?? null,
          gitDir: targetRoot,
          gitPath: opts.gitPath ?? opts.path ?? null,
        },
      },
    });
  }

  // ---- Header renderer ----------------------------------------------------

  renderHeader(t) {
    const scm = this.scm;
    const repo = this.activeRepo();

    const segBtn = (id, label, showBadge, badgeCount) => {
      const on = this.activeTab === id;
      return h_flex()
        .id(`seg-${id}`)
        .h(24)
        .px(9)
        .gap(5)
        .items_center()
        .rounded(6)
        .cursor_pointer()
        .text_size(12)
        .when(on, (e) => e.bg(t.surface).border_1().border_color(t.border).text_color(t.foreground).font_medium())
        .when(!on, (e) => e.text_color(t.muted).hover((s) => s.text_color(t.foreground)))
        .on_click((_e, cx) => this.setSubtab(id, cx))
        .child(label)
        .when(showBadge && badgeCount > 0, (el) =>
          el.child(
            div()
              .px(5)
              .h(15)
              .flex()
              .items_center()
              .rounded(8)
              .bg(t.hover)
              .text_size(10)
              .font_semibold()
              .text_color(t.blocked)
              .child(badgeCount > 99 ? "99+" : String(badgeCount))
          )
        );
    };

    return h_flex()
      .h(40)
      .flex_none()
      .px(8)
      .gap(4)
      .items_center()
      .border_b_1()
      .border_color(t.border)
      .bg(t.chrome)
      // Segmented switch: Files | Changes (badge only shown when resting on Files to avoid triple count noise)
      .child(
        h_flex()
          .p(2)
          .gap(2)
          .flex_none()
          .rounded(8)
          .bg(t.raised)
          .border_1()
          .border_color(t.border)
          .child(segBtn("files", "文件", false, 0))
          .child(segBtn("changes", "更改", this.activeTab !== "changes", scm.isRepo ? scm.totalCount : 0))
      )
      .child(div().flex_1())
      // Active repo branch chip + sync + more menu
      .when(Boolean(repo), (el) =>
        el
          .child(
            h_flex()
              .h(22)
              .px(6)
              .gap(4)
              .flex_none()
              .items_center()
              .rounded(6)
              .bg(t.surface)
              .border_1()
              .border_color(t.border)
              .tooltip(`${repo.label} · 分支 ${repo.branch}`)
              .child(svg("mods/workspace-chrome/git-branch.svg").size(11).flex_none().text_color(t.dim))
              .child(div().text_size(11).text_color(t.muted).max_w(72).truncate().child(repo.branch))
              .when(repo.ahead > 0 || repo.behind > 0, (e) =>
                e.child(
                  div()
                    .text_size(10)
                    .font_medium()
                    .text_color(t.accent)
                    .child(`${repo.behind ? `↓${repo.behind}` : ""}${repo.ahead ? `↑${repo.ahead}` : ""}`)
                )
              )
          )
          .child(
            div()
              .id("repo-sync")
              .size(24)
              .flex_none()
              .flex()
              .items_center()
              .justify_center()
              .rounded(6)
              .cursor_pointer()
              .text_color(t.muted)
              .hover((s) => s.bg(t.hover).text_color(t.foreground))
              .tooltip(`获取 ${repo.name} 远端更新 (Fetch)`)
              .on_click((_e, cx) => this.gitOp(cx, "获取", [["fetch", "--prune"]], repo.root))
              .child(svg(ICON("sync")).size(13.5).when(this.syncing, (e) => e.spin(900)))
          )
          .child(
            div()
              .id("repo-more")
              .size(24)
              .flex_none()
              .flex()
              .items_center()
              .justify_center()
              .rounded(6)
              .cursor_pointer()
              .when(this.repoMenu, (e) => e.bg(t.selected).text_color(t.foreground))
              .when(!this.repoMenu, (e) => e.text_color(t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground)))
              .tooltip("仓库操作")
              .on_click((_e, cx) => {
                this.repoMenu = !this.repoMenu;
                this.commitMenu = false;
                if (this.repoMenu) this.handle.focus();
                cx.notify();
              })
              .child(svg(ICON("ellipsis")).size(13.5))
          )
      );
  }

  render(cx) {
    const t = theme();
    if (this.confirm) return renderConfirmView(this, t);
    if (this.diff) return renderDiffView(this, t);

    if (!checking()) {
      this.syncContext(cx);
      this.consumeTargetSubtab(cx);
      this.consumeOverlaySignals(cx);
    }

    const repo = this.activeRepo();

    return v_flex()
      .id("files")
      .size_full()
      .min_h(0)
      .relative()
      .rounded(10)
      .overflow_hidden()
      .bg(t.background)
      .border_1()
      .border_color(t.border)
      .text_color(t.foreground)
      .text_size(13)
      .track_focus(this.handle)
      .on_key_down((e, cx) => {
        if ((e.keystroke === "cmd-f" || e.keystroke === "ctrl-f") && this.activeTab === "files" && this.file && this.rawText) {
          this.showFind = true;
          cx.notify();
          cx.timer.after(20, () => this.findInput.focus());
          cx.stop_propagation();
          return;
        }
        if (e.key === "escape") {
          if (this.repoMenu || this.commitMenu) {
            this.repoMenu = false;
            this.commitMenu = false;
            cx.stop_propagation();
            cx.notify();
          } else if (this.activeTab === "files" && this.file && this.showFind) {
            this.showFind = false;
            this.handle.focus();
            cx.stop_propagation();
            cx.notify();
          } else if (this.typing) {
            this.typing = false;
            this.handle.focus();
            cx.stop_propagation();
            cx.notify();
          }
        }
        if ((e.key === "enter" || e.key === "return") && e.modifiers?.platform && this.typing) {
          this.commit(cx);
        }
      })
      .child(this.renderHeader(t))
      .when(this.repoMenu && Boolean(repo), (el) =>
        el.child(
          renderMenuRows(
            this,
            [
              [`获取 (${repo.name} Fetch)`, (cx) => this.gitOp(cx, "获取", [["fetch", "--prune"]], repo.root)],
              [`拉取 (${repo.name} Pull --ff-only)`, (cx) => this.gitOp(cx, "拉取", [["pull", "--ff-only"]], repo.root)],
              [`推送 (${repo.name} Push)`, (cx) => this.gitOp(cx, "推送", [["push"]], repo.root)],
              ["全部暂存", (cx) => this.stageAll(cx)],
              ["丢弃全部更改", (cx) => this.askDiscard(cx, { all: true }), true],
              ["刷新状态与目录", (cx) => { this.refreshScm(cx); this.refreshTree(cx); }],
            ],
            t
          )
        )
      )
      .child(this.activeTab === "changes" ? renderChangesView(this, t) : renderFilesSubtab(this, t));
  }
}
