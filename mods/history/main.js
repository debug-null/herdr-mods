import { View, div, svg, image, list } from "gpui-kit";
import { v_flex, h_flex, InputState, Input, TextView, Scrollbar } from "gpui-base";
import {
  appHome,
  checking,
  exec,
  focused,
  home,
  notify,
  panes,
  run,
   setShared,
  settings,
  shared,
  spaces,
  theme,
} from "herdr";
import {
  buildUnifiedItems,
  countByStatus,
  filterUnifiedItems,
  hostLabel,
  inScopePath,
  normHost,
} from "./helpers.js";

// One entry per agent whose transcripts history.py can read. `resume` builds
// the command that reopens a session in its own folder.
const AGENTS = {
  claude: { name: "Claude", icon: "icons/claude.svg", tint: false, resume: (s) => ["claude", "--resume", s.id] },
  codex: { name: "Codex", icon: "icons/codex.svg", tint: false, resume: (s) => ["codex", "resume", s.id] },
  pi: { name: "Pi", icon: "icons/pi.svg", tint: true, resume: (s) => ["pi", "--session", s.file] },
  omp: { name: "OMP", icon: "icons/pi.svg", tint: true, resume: (s) => ["omp", "--resume", s.id] },
  cursor: { name: "Cursor", icon: "icons/cursor.svg", tint: false, resume: (s) => ["cursor", "agent", "--resume", s.id] },
  opencode: { name: "OpenCode", icon: "icons/opencode.svg", tint: false, resume: (s) => ["opencode", "--session", s.id] },
  antigravity: { name: "Antigravity", icon: "icons/antigravity.svg", tint: false, resume: (s) => ["agy", "--conversation", s.id] },
  devin: { name: "Devin", icon: "icons/devin.png", tint: false, resume: (s) => ["devin", "--resume", s.id] },
};
const SCRIPT = () => `${appHome()}/mods/history/history.py`;
const ARCHIVE_CLI = () => `${appHome()}/archive/archive`;
const REMOTE_SCRIPT_EXPR = '"$HOME/.config/herdr-app/mods/history/history.py"';
const TOOL_LINES = 6;
const PAGE = 100; // sessions shown per "加载更多"
const GLOBAL_WINDOWS = [
  { days: 1, label: "今天" },
  { days: 3, label: "3天" },
  { days: 7, label: "7天" },
  { days: 30, label: "30天" },
  { days: 0, label: "全部" },
];
const STATUS_TABS = [
  { id: "all", label: "全部" },
  { id: "live", label: "运行中" },
  { id: "archived", label: "已归档" },
  { id: "closed", label: "已结束" },
];
const KIND_LABELS = {
  space: "空间",
  tab: "标签页",
  pane: "窗格",
};
const STORE = "history.index";
const PIN_STORE = "history.pins"; // { "host\\0agent\\0id": { at } } — survives restart
const JUMP_STORE = "history.jump"; // { at, host, agent, id, file, turn, _home } from Conversation map
const ARCHIVE_VERSION_STORE = "archive.version";
const ARCHIVE_LIVE_STORE = "archive.live";
const CACHE_TTL_MS = 60_000;
const BG_REFRESH_MS = 45_000;
const SCRIPT_SYNC = "history.script";

function location() {
  const space = spaces().find((s) => s.active);
  const tabIds = new Set((space?.tabs ?? []).map((t) => t.id));
  const mine = panes().filter((p) => tabIds.has(p.tab));
  const focusedPane = mine.find((p) => p.focused) || mine.find((p) => p.cwd) || null;
  const f = focused();
  const cwd =
    focusedPane?.cwd ||
    (f?.pane && mine.some((p) => p.pane === f.pane) ? f.cwd : null) ||
    (space?.folder && space.folder !== "/" ? space.folder : null) ||
    null;
  return { cwd, machine: space?.machine || null, space };
}

function shQuote(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

function hostKey(machine) {
  return normHost(machine);
}

/** Machines that appear in the header spaces list (always includes local). */
function knownHosts() {
  const map = new Map([["local", null]]);
  for (const s of spaces()) map.set(hostKey(s.machine), s.machine || null);
  return [...map.entries()].map(([host, machine]) => ({ host, machine }));
}

function indexStore() {
  const value = shared(STORE);
  return value && typeof value === "object" ? value : { hosts: {} };
}

function scriptStore() {
  const value = shared(SCRIPT_SYNC);
  return value && typeof value === "object" ? value : {};
}

function liveMapStore() {
  const value = shared(ARCHIVE_LIVE_STORE);
  return value && typeof value === "object" && !Array.isArray(value) ? value : {};
}

function cacheFresh(host, { full = false } = {}) {
  const hit = indexStore().hosts?.[host];
  if (!hit?.sessions?.length) return false;
  if (full && hit.full === false) return false;
  return Date.now() - (hit.at || 0) < CACHE_TTL_MS;
}

/** Merge per-host caches into one newest-first list, tagged with `_host` / `_home`. */
function mergeGlobalSessions() {
  const store = indexStore();
  const out = [];
  const seen = new Set();
  for (const { host } of knownHosts()) {
    const hit = store.hosts?.[host];
    if (!hit?.sessions?.length) continue;
    for (const s of hit.sessions) {
      const key = `${host}\0${s.agent}\0${s.id}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ ...s, _host: host, _home: hit.home || null });
    }
  }
  out.sort((a, b) => (b.updated || 0) - (a.updated || 0));
  return out;
}

function sessionHost(session) {
  return normHost(session?._host);
}

function sessionMachine(session) {
  const host = sessionHost(session);
  return host === "local" ? null : host;
}

function pinKey(session) {
  return `${sessionHost(session)}\0${session?.agent || ""}\0${session?.id || ""}`;
}

function pinMap() {
  const value = shared(PIN_STORE);
  return value && typeof value === "object" && !Array.isArray(value) ? value : {};
}

function isPinned(session) {
  if (!session || session.kind === "archive") return false;
  return Boolean(pinMap()[pinKey(session)]);
}

function ago(ms) {
  if (!ms) return "";
  const s = Math.max(0, (Date.now() - ms) / 1000);
  if (s < 60) return "刚刚";
  if (s < 3600) return `${Math.floor(s / 60)} 分钟前`;
  if (s < 86400) return `${Math.floor(s / 3600)} 小时前`;
  if (s < 86400 * 7) return `${Math.floor(s / 86400)} 天前`;
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

function clock(ms) {
  if (!ms) return "";
  const d = new Date(ms), pad = (n) => String(n).padStart(2, "0");
  return `${d.getMonth() + 1}/${d.getDate()} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

const short = (path, homePath) =>
  path && homePath && path.startsWith(homePath) ? "~" + path.slice(homePath.length) : path ?? "";

function notifySafe(cx) {
  if (!cx) return;
  const phase = typeof cx.phase === "function" ? cx.phase() : "event";
  if (phase !== "render" && phase !== "layout") cx.notify();
}

function timeBucket(ms) {
  if (!ms) return "更早";
  const now = new Date();
  const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  if (ms >= todayStart) return "今天";
  if (ms >= todayStart - 86400 * 1000) return "昨天";
  if (ms >= todayStart - 7 * 86400 * 1000) return "近 7 天";
  return "更早";
}

function resumeCommandText(session) {
  const argv = AGENTS[session.agent]?.resume?.(session);
  if (!argv) return null;
  const cmd = argv.map((a) => (/[\s"'$`\\]/.test(a) ? shQuote(a) : a)).join(" ");
  const machine = sessionMachine(session);
  return machine ? `hc run --on ${machine} -- ${cmd}` : cmd;
}

export default class History extends View {
  init(_props, cx) {
    this.home = home();
    this.sessions = [];
    this.archives = [];
    this.lifecycle = [];
    this.agent = "all";
    this.scope = "here";
    this.statusFilter = "all";
    this.query = "";
    this.globalDays = 3;
    this.showTools = true;
    this.msgQuery = "";
    this.msgTyping = false;
    this.open = null;
    this.transcript = null;
    this.typing = false;
    this.host = null;
    this.repo = null;
    this.stale = false;
    this.loadingLabel = null;
    this.shown = PAGE;
    this._refreshGen = 0;
    this._repoGen = 0;
    this._archiveGen = 0;
    this._seenArchiveVer = null;
    this.expandedArchive = null;
    this.confirmDiscardId = null;
    this.start = 0;
    this.top = 0;
    this.drawnTop = Infinity;
    this.handle = cx.focus_handle();
    this.input = InputState.new({ placeholder: "搜索会话标题、目录、机器…" });
    this.input.on("change", (_e, cx) => {
      this.query = this.input.value();
      this.shown = PAGE;
      this._visKey = null;
      cx.notify();
    });
    this.input.on("focus", (_e, cx) => { this.typing = true; cx.notify(); });
    this.input.on("blur", (_e, cx) => { this.typing = false; cx.notify(); });
    this.msgInput = InputState.new({ placeholder: "筛选当前会话内的消息…" });
    this.msgInput.on("change", (_e, cx) => {
      this.msgQuery = this.msgInput.value();
      this.start = 0;
      this.top = 0;
      cx.notify();
    });
    this.msgInput.on("focus", (_e, cx) => { this.msgTyping = true; cx.notify(); });
    this.msgInput.on("blur", (_e, cx) => { this.msgTyping = false; cx.notify(); });
    this._jumpAt = Number(shared(JUMP_STORE)?.at) || 0;

    if (checking()) {
      const { cwd } = location();
      this.cwd = cwd;
      this.root = cwd;
      return;
    }

    this.syncRoot(cx);
    this.refresh(cx, { preferCache: true });
    this.refreshArchiveState(cx);
    cx.timer.every(BG_REFRESH_MS, (cx) => {
      this.refresh(cx, { background: true });
      this.refreshArchiveState(cx);
    });
    cx.timer.every(350, (cx) => {
      this.syncRoot(cx);
      this.syncArchiveVersion(cx);
      this.consumeJump(cx);
    });
  }

  refreshArchiveState(cx) {
    if (checking()) return;
    const gen = ++this._archiveGen;
    cx.spawn(async (cx) => {
      const r = await exec("python3", [ARCHIVE_CLI(), "bundle", "--json"], { timeout: 15000 }).catch(
        () => null,
      );
      if (gen !== this._archiveGen || !r || r.code !== 0) return;
      try {
        const data = JSON.parse(r.stdout || "{}");
        this.archives = Array.isArray(data.archives) ? data.archives : [];
        this.lifecycle = Array.isArray(data.lifecycle) ? data.lifecycle : [];
        this._visKey = null;
        notifySafe(cx);
      } catch {}
    });
  }

  syncArchiveVersion(cx) {
    if (checking()) return;
    const ver = shared(ARCHIVE_VERSION_STORE) || 0;
    if (this._seenArchiveVer === null) {
      this._seenArchiveVer = ver;
      return;
    }
    if (ver !== this._seenArchiveVer) {
      this._seenArchiveVer = ver;
      this.refreshArchiveState(cx);
    }
  }

  consumeJump(cx) {
    const jump = shared(JUMP_STORE);
    if (!jump?.at || jump.at === this._jumpAt) return;
    if (!jump.agent || !jump.file) return;
    this._jumpAt = jump.at;
    const host = jump.host || "local";
    const existing = this.sessions.find(
      (s) =>
        s.agent === jump.agent &&
        (s.id === jump.id || s.file === jump.file) &&
        sessionHost(s) === host,
    );
    const session = existing || {
      agent: jump.agent,
      id: jump.id,
      file: jump.file,
      cwd: jump.cwd || null,
      title: jump.title || "",
      turns: jump.turns || 0,
      updated: jump.updated || Date.now(),
      created: jump.created || jump.updated || Date.now(),
      _host: host,
      _home: jump._home || null,
    };
    this.show(session, cx, { turn: Number(jump.turn) || 0, needle: jump.needle || null });
  }

  setFilter(key, value, cx) {
    if (this[key] === value) return;
    this[key] = value;
    this.shown = PAGE;
    this._visKey = null;
    if (key === "scope") this.refresh(cx, { preferCache: true });
    else cx.notify();
  }

  loadMore(cx) {
    this.shown += PAGE;
    cx.notify();
  }

  computedView() {
    const pins = pinMap();
    const liveMap = liveMapStore();
    const currentHost = this.scope === "global" ? "global" : hostKey(location().machine);
    const key = [
      this.host,
      currentHost,
      this.agent,
      this.scope,
      this.statusFilter,
      this.globalDays,
      this.root || "",
      this.repo || "",
      this.query,
      this.sessions.length,
      this.sessions[0]?.id || "",
      this.sessions[this.sessions.length - 1]?.updated || 0,
      this.archives.length,
      this.archives[0]?.id || "",
      this.lifecycle.length,
      Object.keys(pins).sort().join(","),
      JSON.stringify(liveMap),
    ].join("\0");

    if (
      this._visKey === key &&
      this._visSessionsRef === this.sessions &&
      this._visArchivesRef === this.archives &&
      this._visLifecycleRef === this.lifecycle
    ) {
      return this._visBundle;
    }

    const { items } = buildUnifiedItems({
      sessions: this.sessions,
      archives: this.archives,
      lifecycle: this.lifecycle,
      liveMap,
    });

    const commonOpts = {
      scope: this.scope,
      currentHost,
      root: this.root,
      repo: this.repo,
      agent: this.agent,
      query: this.query,
      globalDays: this.globalDays,
      pins,
    };

    const scopedAll = filterUnifiedItems(items, {
      ...commonOpts,
      statusFilter: "all",
      ignoreStatus: true,
    });
    const statusCounts = countByStatus(scopedAll);
    const visibleItems =
      this.statusFilter === "all"
        ? scopedAll
        : scopedAll.filter((it) => it.status === this.statusFilter);

    // Agent counts across current scope (ignoring agent filter itself)
    const scopeNoAgent = filterUnifiedItems(items, {
      ...commonOpts,
      agent: "all",
      statusFilter: this.statusFilter,
    });
    const agentCounts = {};
    const agentLatest = {};
    let orphanCount = 0;
    for (const it of scopeNoAgent) {
      if (it.kind === "archive") {
        for (const ag of it.agents || []) {
          if (!AGENTS[ag]) continue;
          agentCounts[ag] = (agentCounts[ag] || 0) + 1;
          agentLatest[ag] = Math.max(agentLatest[ag] || 0, it.updated || 0);
        }
      } else {
        if (!it.cwd) orphanCount += 1;
        if (AGENTS[it.agent]) {
          agentCounts[it.agent] = (agentCounts[it.agent] || 0) + 1;
          agentLatest[it.agent] = Math.max(agentLatest[it.agent] || 0, it.updated || 0);
        }
      }
    }
    if (this.scope !== "all" && this.scope !== "global") orphanCount = 0;

    this._visKey = key;
    this._visSessionsRef = this.sessions;
    this._visArchivesRef = this.archives;
    this._visLifecycleRef = this.lifecycle;
    this._visBundle = {
      visibleItems,
      statusCounts,
      agentCounts,
      agentLatest,
      orphanCount,
    };
    return this._visBundle;
  }

  togglePin(session, cx) {
    const map = { ...pinMap() };
    const key = pinKey(session);
    if (map[key]) delete map[key];
    else map[key] = { at: Date.now() };
    setShared(PIN_STORE, map);
    this._visKey = null;
    cx.notify();
  }

  focusLive(session) {
    const live = session?.live;
    if (!live?.address) return;
    if (live.tab) {
      const sp = spaces().find((s) => (s.tabs || []).some((tb) => tb.id === live.tab));
      if (sp && !sp.active) run("space.select", { id: sp.id });
      run("tab.select", { id: live.tab });
    }
    run("pane.focus", { terminal: live.address });
  }

  archiveLivePane(session) {
    const pane = session?.live?.pane;
    if (!pane) return;
    run(`archive.archive-pane-${pane}`);
  }

  restoreArchiveCard(archiveId) {
    if (!archiveId) return;
    run(`archive.restore-${archiveId}`);
  }

  discardArchiveCard(archiveId, withTombstone, cx) {
    this.confirmDiscardId = null;
    cx.notify();
    cx.spawn(async (cx) => {
      const args = [ARCHIVE_CLI(), "discard", archiveId];
      if (withTombstone) args.push("--tombstone");
      const r = await exec("python3", args, { timeout: 15000 }).catch(() => null);
      if (r?.code === 0) {
        notify({
          title: withTombstone ? "已丢弃归档并隐藏会话" : "已移除归档记录",
          body: withTombstone ? "原始磁盘 transcript 未被删除" : "该会话仍可在已结束列表中查看",
          level: "info",
          timeout: 3000,
        });
        this.refreshArchiveState(cx);
      } else {
        notify({
          title: "移除归档失败",
          body: String(r?.stderr || r?.stdout || "未知错误").trim(),
          level: "error",
          timeout: 4000,
        });
      }
    });
  }

  hideSession(session, cx) {
    if (!session?.agent || !session?.id) return;
    const host = sessionHost(session);
    cx.spawn(async (cx) => {
      const r = await exec("python3", [ARCHIVE_CLI(), "hide", host, session.agent, session.id], {
        timeout: 15000,
      }).catch(() => null);
      if (r?.code === 0) {
        if (this.open && this.open.id === session.id && this.open.agent === session.agent) {
          this.open = null;
          this.transcript = null;
        }
        notify({
          title: "已永久隐藏该会话",
          body: `可通过 herdr-archive unhide ${host} ${session.agent} ${session.id} 恢复显示`,
          level: "info",
          timeout: 4000,
        });
        this.refreshArchiveState(cx);
      }
    });
  }

  applyCache(host) {
    if (host === "global") {
      const merged = mergeGlobalSessions();
      if (!merged.length) return false;
      this.sessions = merged;
      this.host = "global";
      this.error = null;
      this.stale = knownHosts().some(({ host: h }) => !cacheFresh(h, { full: true }));
      return true;
    }
    const hit = indexStore().hosts?.[host];
    if (!hit?.sessions?.length) return false;
    this.sessions = hit.sessions.map((s) => ({ ...s, _host: host, _home: hit.home || null }));
    this.host = host;
    this.home = hit.home || this.home;
    this.error = null;
    this.stale = Date.now() - (hit.at || 0) > CACHE_TTL_MS || hit.full === false;
    return true;
  }

  saveCache(host, sessions, { full = true, home: homePath } = {}) {
    if (!sessions?.length) return;
    const next = indexStore();
    const prev = next.hosts?.[host];
    if (!full && prev?.full && prev.sessions?.length >= sessions.length) return;
    next.hosts = {
      ...(next.hosts || {}),
      [host]: { at: Date.now(), sessions, home: homePath ?? this.home, full },
    };
    setShared(STORE, next);
  }

  async ensureRemoteScript(machine) {
    if (!machine) return;
    const localPath = SCRIPT();
    const hashResult = await exec("sh", ["-lc", `shasum -a 256 ${shQuote(localPath)} | awk '{print $1}'`]).catch(() => null);
    const hash = String(hashResult?.stdout || "").trim();
    if (!hash) return;
    const synced = scriptStore();
    if (synced[machine] === hash) return;
    const remote = await exec(
      "sh",
      ["-lc", `f=${REMOTE_SCRIPT_EXPR}; test -f "$f" && shasum -a 256 "$f" | awk '{print $1}' || true`],
      { on: machine },
    ).catch(() => null);
    if (String(remote?.stdout || "").trim() === hash) {
      setShared(SCRIPT_SYNC, { ...synced, [machine]: hash });
      return;
    }
    const b64 = await exec("base64", ["-i", localPath]).catch(() => null);
    const payload = String(b64?.stdout || "").replace(/\s+/g, "");
    if (!payload) return;
    const write = await exec(
      "sh",
      ["-lc", `mkdir -p "$(dirname ${REMOTE_SCRIPT_EXPR})" && printf %s ${shQuote(payload)} | base64 -D > ${REMOTE_SCRIPT_EXPR}.tmp && mv ${REMOTE_SCRIPT_EXPR}.tmp ${REMOTE_SCRIPT_EXPR}`],
      { on: machine, timeout: 60000 },
    ).catch(() => null);
    if (write?.code === 0) setShared(SCRIPT_SYNC, { ...scriptStore(), [machine]: hash });
  }

  historyExecOn(machine, args) {
    const on = machine ? { on: machine, timeout: 120000 } : { timeout: 120000 };
    if (!machine) return exec("python3", [SCRIPT(), ...args], on);
    const argv = args.map(shQuote).join(" ");
    return exec("sh", ["-lc", `python3 ${REMOTE_SCRIPT_EXPR} ${argv}`], on);
  }

  async resolveRepo(cwd, machine) {
    if (!cwd) return null;
    const opts = machine ? { on: machine, cwd, timeout: 15000 } : { cwd, timeout: 15000 };
    const r = await exec("git", ["rev-parse", "--show-toplevel"], opts).catch(() => null);
    if (r?.code === 0) {
      const root = String(r.stdout || "").trim();
      if (root) return root;
    }
    return cwd;
  }

  refresh(cx, opts = {}) {
    if (!opts.background) this.refreshArchiveState(cx);
    if (this.scope === "global") return this.refreshGlobal(cx, opts);

    const { preferCache = false, background = false, narrow = false } = opts;
    const { machine, cwd } = location();
    const host = hostKey(machine);

    if (background && cacheFresh(host, { full: true }) && this.host === host && this.sessions.length) return;

    const gen = ++this._refreshGen;

    if (preferCache && this.applyCache(host)) {
      this._visKey = null;
      notifySafe(cx);
      background || this.refresh(cx, { background: true });
      return;
    }

    if (this.loading && !background) return;
    if (!background) {
      this.loading = true;
      this.loadingLabel = machine ? `正在从 ${machine} 加载…` : "正在加载会话…";
      if (this.host && this.host !== host) {
        if (!this.applyCache(host)) this.sessions = [];
        this.stale = true;
      }
      notifySafe(cx);
    }

    cx.spawn(async (cx) => {
      try {
        if (machine) await this.ensureRemoteScript(machine);
        if (gen !== this._refreshGen && background) return;

        let homePath = home();
        if (machine) {
          const h = await exec("sh", ["-lc", 'printf %s "$HOME"'], { on: machine }).catch(() => null);
          if (h?.code === 0 && h.stdout.trim()) homePath = h.stdout.trim();
        }
        this.home = homePath;

        const have = indexStore().hosts?.[host]?.sessions?.length;
        const useCwd = Boolean(narrow || (!have && cwd && this.scope !== "all" && this.scope !== "global"));
        const args = useCwd && cwd ? ["list", "--cwd", cwd] : ["list"];
        const r = await this.historyExecOn(machine, args);
        if (gen !== this._refreshGen) return;
        if (r.code !== 0) throw new Error((r.stderr || r.stdout || "").trim() || `exit ${r.code}`);
        const sessions = JSON.parse(r.stdout);
        this.sessions = sessions.map((s) => ({ ...s, _host: host, _home: homePath }));
        this._visKey = null;
        this.error = null;
        this.host = host;
        this.stale = false;
        if (!useCwd) this.saveCache(host, sessions, { full: true, home: homePath });
        else if (!have) {
          this.saveCache(host, sessions, { full: false, home: homePath });
          this.refresh(cx, { background: true });
        }
      } catch (e) {
        if (gen !== this._refreshGen) return;
        if (!this.sessions.length) this.error = `无法读取历史：${e}`;
      } finally {
        if (gen === this._refreshGen) {
          this.loading = false;
          this.loadingLabel = null;
          notifySafe(cx);
        }
      }
    });
  }

  refreshGlobal(cx, opts = {}) {
    const { preferCache = false, background = false } = opts;
    const hosts = knownHosts();
    const allFresh = hosts.every(({ host }) => cacheFresh(host, { full: true }));

    if (background && allFresh && this.host === "global" && this.sessions.length) return;

    const gen = ++this._refreshGen;

    if (preferCache && this.applyCache("global")) {
      this._visKey = null;
      notifySafe(cx);
      background || this.refreshGlobal(cx, { background: true });
      return;
    }

    if (this.loading && !background) return;
    if (!background) {
      this.loading = true;
      this.loadingLabel = `正在汇总 ${hosts.length} 台机器…`;
      const merged = mergeGlobalSessions();
      if (merged.length) {
        this.sessions = merged;
        this.host = "global";
      }
      notifySafe(cx);
    }

    cx.spawn(async (cx) => {
      await Promise.all(hosts.map(async ({ host, machine }) => {
        try {
          if (machine) await this.ensureRemoteScript(machine);
          let homePath = home();
          if (machine) {
            const h = await exec("sh", ["-lc", 'printf %s "$HOME"'], { on: machine }).catch(() => null);
            if (h?.code === 0 && h.stdout.trim()) homePath = h.stdout.trim();
          }
          const r = await this.historyExecOn(machine, ["list"]);
          if (r.code !== 0) return;
          const sessions = JSON.parse(r.stdout);
          this.saveCache(host, sessions, { full: true, home: homePath });
        } catch {}
      }));
      if (gen !== this._refreshGen) return;
      this.sessions = mergeGlobalSessions();
      this.host = "global";
      this._visKey = null;
      this.error = this.sessions.length || this.archives.length ? null : "没有会话";
      this.stale = false;
      this.loading = false;
      this.loadingLabel = null;
      notifySafe(cx);
    });
  }

  syncRoot(cx) {
    const { cwd, machine } = location();
    const host = hostKey(machine);
    const cwdChanged = cwd !== this.cwd;
    const hostChanged = this.host != null && host !== this.host;
    this.cwd = cwd;
    this.root = cwd;

    if (!checking()) {
      const repoKey = `${host}\0${cwd || ""}`;
      if (cwdChanged || this.repo == null || this._repoKey !== repoKey) {
        const gen = ++this._repoGen;
        const at = cwd;
        this._repoKey = repoKey;
        cx.spawn(async (cx) => {
          const repo = await this.resolveRepo(at, machine);
          if (gen !== this._repoGen) return;
          this.repo = repo;
          this._visKey = null;
          notifySafe(cx);
        });
      }

      if (hostChanged && this.scope !== "global") {
        this.shown = PAGE;
        this.refresh(cx, { preferCache: true });
      }
    }
  }

  show(session, cx, { turn = null, needle = null } = {}) {
    if (!session?.file) return;
    this.open = session;
    this.transcript = null;
    this.loadError = null;
    this.start = 0;
    this.top = 0;
    this.msgQuery = "";
    this.msgInput.set_value("");
    this._pendingJump = { turn, needle };
    const ref = session.file;
    const machine = sessionMachine(session);
    cx.spawn(async (cx) => {
      try {
        const r = await this.historyExecOn(machine, ["show", session.agent, ref]);
        if (r.code !== 0) throw new Error((r.stderr || r.stdout || "").trim() || `exit ${r.code}`);
        if (this.open !== session) return;
        this.transcript = JSON.parse(r.stdout);
        const pending = this._pendingJump;
        this._pendingJump = null;
        if (pending && this.transcript?.messages) {
          const turns = [];
          this.transcript.messages.forEach((m, i) => { if (m.role === "user") turns.push(i); });
          let msg = null;
          const needle = (pending.needle || "").trim();
          if (needle) {
            const hit = turns.find((i) => (this.transcript.messages[i].text || "").includes(needle.slice(0, 40)));
            if (hit != null) msg = hit;
          }
          if (msg == null && pending.turn != null && turns.length) {
            const idx = Math.min(Math.max(0, pending.turn), turns.length - 1);
            const aligned = pending.turn >= turns.length
              ? turns.length - 1
              : (session.turns && session.turns > turns.length
                ? Math.min(turns.length - 1, Math.max(0, pending.turn - (session.turns - turns.length)))
                : idx);
            msg = turns[aligned];
          }
          if (msg != null) {
            const turnNo = turns.indexOf(msg);
            this.start = turnNo <= 0 ? 0 : msg;
            this.top = msg;
          }
        }
      } catch (e) { if (this.open === session) this.loadError = String(e); }
      cx.notify();
    });
    cx.notify();
  }

  resume(session) {
    const argv = AGENTS[session.agent]?.resume?.(session);
    if (!argv) return;
    const host = sessionHost(session);
    const machine = sessionMachine(session);
    const space =
      spaces().find((s) => s.active && hostKey(s.machine) === host) ||
      spaces().find((s) => hostKey(s.machine) === host) ||
      location().space;
    if (machine) {
      notify({ title: "历史", body: `在 ${machine} 上恢复会话`, level: "info", timeout: 3000 });
    }
    run("tab.new", {
      argv,
      ...(space?.id ? { space: space.id } : {}),
      ...(session.cwd ? { folder: session.cwd } : {}),
    });
  }

  copyResume(session, cx) {
    const cmd = resumeCommandText(session);
    if (!cmd) return;
    cx.write_to_clipboard(cmd);
    notify({ title: "已复制恢复命令", body: cmd, level: "success", timeout: 2200 });
  }

  quickResume(s, hot, t) {
    return h_flex().id(`resume-${sessionHost(s)}-${s.agent}-${s.id}`).h(24).flex_none().gap(4).items_center().justify_center().rounded(6).cursor_pointer()
      .when(hot, (el) => el.px(9).bg(t.solid).text_color(t.solid_foreground).text_size(11.5))
      .when(!hot, (el) => el.w(24).text_color(t.dim))
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click((_e, cx) => { cx.stop_propagation(); this.resume(s); })
      .child(svg("mods/history/resume.svg").size(hot ? 10 : 11))
      .when(hot, (el) => el.child("继续"));
  }

  liveSessionRow(s, t) {
    const key = `live-${sessionHost(s)}-${s.agent}-${s.id}`;
    const hot = this.hot === key;
    const pinned = isPinned(s);
    const homePath = s._home || this.home;
    const showWhere = this.scope === "global" || this.scope === "all" || !s.cwd || pinned;

    return h_flex()
      .id(`session-${key}`)
      .flex_none()
      .px(8)
      .py(7)
      .gap(8)
      .items_center()
      .rounded(8)
      .cursor_pointer()
      .hover((st) => st.bg(t.hover))
      .on_click(() => this.focusLive(s))
      .on_hover((hovered, cx) => {
        if (hovered) this.hot = key;
        else if (this.hot === key) this.hot = null;
        cx.notify();
      })
      .child(
        div()
          .id(`pin-${key}`)
          .size(22)
          .flex_none()
          .flex()
          .items_center()
          .justify_center()
          .rounded(5)
          .cursor_pointer()
          .text_size(12)
          .text_color(pinned ? t.accent : t.dim)
          .hover((st) => st.bg(t.hover).text_color(t.foreground))
          .tooltip(pinned ? "取消置顶" : "置顶（重启仍在）")
          .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
          .on_click((_e, cx) => {
            cx.stop_propagation();
            this.togglePin(s, cx);
          })
          .child(pinned ? "★" : "☆"),
      )
      .child(this.icon(s.agent, 16, t))
      .child(
        v_flex()
          .flex_1()
          .min_w(0)
          .gap(2)
          .child(
            h_flex()
              .gap(6)
              .items_center()
              .child(
                div()
                  .flex_none()
                  .px(5)
                  .py(1)
                  .rounded(4)
                  .bg(t.surface)
                  .border_1()
                  .border_color(t.done || t.accent)
                  .text_size(10)
                  .text_color(t.done || t.accent)
                  .child("● 运行中"),
              )
              .child(div().flex_1().min_w(0).text_size(12.5).truncate().child(s.title || "(untitled)")),
          )
          .child(
            h_flex()
              .gap(6)
              .text_size(11)
              .text_color(t.dim)
              .child(div().flex_none().child(ago(s.updated)))
              .child(div().flex_none().child(`· ${s.turns || 0} 次提问`))
              .when(this.scope === "global" || pinned, (el) =>
                el.child(div().flex_none().child(`· ${hostLabel(sessionHost(s))}`)),
              )
              .when(showWhere, (el) =>
                el.child(
                  div()
                    .min_w(0)
                    .truncate()
                    .child(`· ${s.cwd ? short(s.cwd, homePath) : "未归属"}`),
                ),
              ),
          ),
      )
      .when(hot, (el) =>
        el
          .child(
            h_flex()
              .id(`peek-${key}`)
              .h(24)
              .px(7)
              .flex_none()
              .items_center()
              .rounded(6)
              .border_1()
              .border_color(t.border)
              .bg(t.surface)
              .text_size(11)
              .text_color(t.muted)
              .hover((st) => st.bg(t.hover).text_color(t.foreground))
              .tooltip("查看历史对话内容")
              .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
              .on_click((_e, cx) => {
                cx.stop_propagation();
                this.show(s, cx);
              })
              .child("对话"),
          )
          .when(Boolean(s.live?.pane), (e2) =>
            e2.child(
              h_flex()
                .id(`archlive-${key}`)
                .h(24)
                .px(7)
                .flex_none()
                .items_center()
                .rounded(6)
                .border_1()
                .border_color(t.border)
                .bg(t.surface)
                .text_size(11)
                .text_color(t.muted)
                .hover((st) => st.bg(t.hover).text_color(t.foreground))
                .tooltip("归档此窗格并释放内存")
                .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
                .on_click((_e, cx) => {
                  cx.stop_propagation();
                  this.archiveLivePane(s);
                })
                .child("归档"),
            ),
          ),
      )
      .child(
        h_flex()
          .id(`focus-${key}`)
          .h(24)
          .px(hot ? 9 : 7)
          .flex_none()
          .items_center()
          .justify_center()
          .rounded(6)
          .bg(hot ? t.solid : t.raised)
          .text_color(hot ? t.solid_foreground : t.muted)
          .text_size(11)
          .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
          .on_click((_e, cx) => {
            cx.stop_propagation();
            this.focusLive(s);
          })
          .child("跳转"),
      );
  }

  archiveCardRow(item, t) {
    const key = `archive-${item.id}`;
    const expanded = this.expandedArchive === item.id;
    const confirming = this.confirmDiscardId === item.id;
    const badgeColor =
      item.confidenceBadge === "精确"
        ? t.done || t.accent
        : item.confidenceBadge === "推断"
          ? t.working || t.accent
          : t.dim;
    const kindText = KIND_LABELS[item.archiveKind] || "归档";
    const linked = item.linkedSessions || [];

    return v_flex()
      .id(key)
      .flex_none()
      .mx(2)
      .my(2)
      .p(9)
      .gap(7)
      .rounded(8)
      .bg(t.surface)
      .border_1()
      .border_color(t.border)
      .child(
        h_flex()
          .gap(8)
          .items_center()
          .child(
            AGENTS[item.agent]
              ? this.icon(item.agent, 16, t)
              : svg("mods/history/terminal.svg").size(15).flex_none().text_color(t.muted),
          )
          .child(
            v_flex()
              .flex_1()
              .min_w(0)
              .gap(3)
              .child(div().w_full().text_size(12.5).font_medium().truncate().child(item.title))
              .child(
                h_flex()
                  .gap(5)
                  .items_center()
                  .text_size(10.5)
                  .text_color(t.dim)
                  .child(
                    div()
                      .flex_none()
                      .px(5)
                      .py(1)
                      .rounded(4)
                      .bg(t.raised)
                      .text_size(10)
                      .text_color(t.muted)
                      .child(kindText),
                  )
                  .child(
                    div()
                      .flex_none()
                      .px(5)
                      .py(1)
                      .rounded(4)
                      .border_1()
                      .border_color(badgeColor)
                      .text_size(10)
                      .text_color(badgeColor)
                      .child(item.confidenceBadge),
                  )
                  .child(div().flex_none().child(ago(item.updated)))
                  .child(div().flex_none().child(`· ${item.terminalCount}端`))
                  .when(this.scope === "global" || item._host !== "local", (el) =>
                    el.child(div().flex_none().child(`· ${hostLabel(item._host)}`)),
                  )
                  .when(Boolean(item.cwd), (el) =>
                    el.child(div().min_w(0).truncate().child(`· ${short(item.cwd, this.home)}`)),
                  ),
              ),
          )
          .when(linked.length === 1, (el) =>
            el.child(
              h_flex()
                .id(`${key}-view`)
                .h(25)
                .px(8)
                .flex_none()
                .items_center()
                .rounded(6)
                .border_1()
                .border_color(t.border)
                .bg(t.background)
                .text_size(11)
                .text_color(t.muted)
                .cursor_pointer()
                .hover((st) => st.bg(t.hover).text_color(t.foreground))
                .on_click((_e, cx) => this.show(linked[0], cx))
                .child("对话"),
            ),
          )
          .when(linked.length > 1, (el) =>
            el.child(
              h_flex()
                .id(`${key}-expand`)
                .h(25)
                .px(8)
                .flex_none()
                .items_center()
                .rounded(6)
                .border_1()
                .border_color(expanded ? t.accent : t.border)
                .bg(expanded ? t.selected : t.background)
                .text_size(11)
                .text_color(expanded ? t.foreground : t.muted)
                .cursor_pointer()
                .hover((st) => st.bg(t.hover).text_color(t.foreground))
                .on_click((_e, cx) => {
                  this.expandedArchive = expanded ? null : item.id;
                  cx.notify();
                })
                .child(`对话 ${linked.length}`),
            ),
          )
          .child(
            h_flex()
              .id(`${key}-restore`)
              .h(25)
              .px(10)
              .flex_none()
              .items_center()
              .rounded(6)
              .bg(t.solid)
              .text_color(t.solid_foreground)
              .text_size(11.5)
              .font_medium()
              .cursor_pointer()
              .hover((st) => st.opacity(0.9))
              .on_click(() => this.restoreArchiveCard(item.id))
              .child("恢复"),
          )
          .child(
            div()
              .id(`${key}-discard-btn`)
              .size(24)
              .flex_none()
              .flex()
              .items_center()
              .justify_center()
              .rounded(6)
              .cursor_pointer()
              .text_color(t.dim)
              .tooltip("丢弃此归档记录")
              .hover((st) => st.bg(t.hover).text_color(t.foreground))
              .on_click((_e, cx) => {
                this.confirmDiscardId = confirming ? null : item.id;
                cx.notify();
              })
              .child(svg("mods/history/x.svg").size(11)),
          ),
      )
      .when(expanded && linked.length > 1, (el) =>
        el.child(
          v_flex()
            .pt(4)
            .gap(3)
            .border_t(1)
            .border_color(t.border)
            .children(
              linked.map((ls, idx) =>
                h_flex()
                  .id(`${key}-ls-${idx}`)
                  .px(6)
                  .py(4)
                  .gap(6)
                  .items_center()
                  .rounded(6)
                  .cursor_pointer()
                  .hover((st) => st.bg(t.hover))
                  .on_click((_e, cx) => this.show(ls, cx))
                  .child(this.icon(ls.agent, 13, t))
                  .child(div().flex_1().min_w(0).text_size(11.5).truncate().child(ls.title || ls.id))
                  .child(div().flex_none().text_size(10.5).text_color(t.accent).child("查看对话 ›")),
              ),
            ),
        ),
      )
      .when(confirming, (el) =>
        el.child(
          h_flex()
            .pt(6)
            .gap(6)
            .items_center()
            .justify_between()
            .border_t(1)
            .border_color(t.border)
            .text_size(11)
            .child(div().text_color(t.muted).truncate().child("移除此归档？（不删除磁盘文件）"))
            .child(
              h_flex()
                .gap(5)
                .flex_none()
                .child(
                  h_flex()
                    .id(`${key}-dc-only`)
                    .h(22)
                    .px(7)
                    .items_center()
                    .rounded(5)
                    .border_1()
                    .border_color(t.border)
                    .bg(t.raised)
                    .text_color(t.foreground)
                    .cursor_pointer()
                    .hover((st) => st.bg(t.hover))
                    .on_click((_e, cx) => this.discardArchiveCard(item.id, false, cx))
                    .child("仅移除归档"),
                )
                .when(linked.length > 0, (e2) =>
                  e2.child(
                    h_flex()
                      .id(`${key}-dc-tomb`)
                      .h(22)
                      .px(7)
                      .items_center()
                      .rounded(5)
                      .bg(t.solid)
                      .text_color(t.solid_foreground)
                      .cursor_pointer()
                      .hover((st) => st.opacity(0.9))
                      .on_click((_e, cx) => this.discardArchiveCard(item.id, true, cx))
                      .child("移除并隐藏会话"),
                  ),
                )
                .child(
                  h_flex()
                    .id(`${key}-dc-cancel`)
                    .h(22)
                    .px(6)
                    .items_center()
                    .rounded(5)
                    .text_color(t.dim)
                    .cursor_pointer()
                    .hover((st) => st.bg(t.hover).text_color(t.foreground))
                    .on_click((_e, cx) => {
                      this.confirmDiscardId = null;
                      cx.notify();
                    })
                    .child("取消"),
                ),
            ),
        ),
      );
  }

  sessionRow(s, t) {
    if (s.kind === "archive") return this.archiveCardRow(s, t);
    if (s.status === "live") return this.liveSessionRow(s, t);

    const key = `${sessionHost(s)}-${s.agent}-${s.id}`;
    const hot = this.hot === key;
    const pinned = isPinned(s);
    const homePath = s._home || this.home;
    const showWhere = this.scope === "global" || this.scope === "all" || !s.cwd || pinned;
    return h_flex().id(`session-${key}`).flex_none().px(8).py(7).gap(8).items_center().rounded(8).cursor_pointer()
      .hover((st) => st.bg(t.hover)).on_click((_e, cx) => this.show(s, cx))
      .on_hover((hovered, cx) => {
        if (hovered) this.hot = key; else if (this.hot === key) this.hot = null;
        cx.notify();
      })
      .child(div().id(`pin-${key}`).size(22).flex_none().flex().items_center().justify_center().rounded(5)
        .cursor_pointer().text_size(12).text_color(pinned ? t.accent : t.dim)
        .hover((st) => st.bg(t.hover).text_color(t.foreground))
        .tooltip(pinned ? "取消置顶" : "置顶（重启仍在）")
        .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
        .on_click((_e, cx) => { cx.stop_propagation(); this.togglePin(s, cx); })
        .child(pinned ? "★" : "☆"))
      .child(this.icon(s.agent, 16, t))
      .child(v_flex().flex_1().min_w(0).gap(2)
        .child(div().text_size(12.5).truncate().child(s.title || "(untitled)"))
        .child(h_flex().gap(6).text_size(11).text_color(t.dim)
          .child(div().flex_none().child(ago(s.updated)))
          .child(div().flex_none().child(`· ${s.turns} 次提问`))
          .when(this.scope === "global" || pinned, (el) => el.child(div().flex_none().child(`· ${hostLabel(sessionHost(s))}`)))
          .when(showWhere, (el) => el.child(div().min_w(0).truncate().child(`· ${s.cwd ? short(s.cwd, homePath) : "未归属"}`)))))
      .when(hot, (el) => el.child(
        div().id(`hide-${key}`).size(22).flex_none().flex().items_center().justify_center().rounded(5)
          .cursor_pointer().text_color(t.dim)
          .hover((st) => st.bg(t.hover).text_color(t.foreground))
          .tooltip("永久隐藏此会话（Tombstone）")
          .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
          .on_click((_e, cx) => { cx.stop_propagation(); this.hideSession(s, cx); })
          .child(svg("mods/history/x.svg").size(10.5))
      ))
      .when(Boolean(AGENTS[s.agent]?.resume), (el) => el.child(this.quickResume(s, hot, t)));
  }

  moreRow(shown, total, t) {
    return h_flex().id("history-more").flex_none().mt(4).mx(2).h(32).px(12).gap(8).items_center().justify_center()
      .rounded(8).border_1().border_color(t.border).cursor_pointer().text_size(12).text_color(t.muted)
      .hover((st) => st.bg(t.hover).text_color(t.foreground))
      .on_click((_e, cx) => this.loadMore(cx))
      .child(`加载更多 · 已显示 ${shown}/${total}`);
  }

  icon(agent, size, t) {
    const a = AGENTS[agent];
    if (!a) return div().size(size);
    return a.tint ? svg(a.icon).size(size).flex_none().text_color(t.foreground) : image(a.icon).size(size).flex_none();
  }

  chip(id, label, on, t, action, icon) {
    return h_flex().id(id).h(24).px(8).gap(5).flex_none().items_center().rounded(6).cursor_pointer().text_size(11.5)
      .bg(on ? t.selected : t.background).text_color(on ? t.foreground : t.muted).border_1().border_color(on ? t.border : t.background)
      .hover((s) => s.bg(t.hover)).on_click(action)
      .when(Boolean(icon), (el) => el.child(icon)).child(label);
  }

  header(t, children) {
    return h_flex().h(42).flex_none().px(14).gap(8).items_center().border_b(1).border_color(t.border).children(children);
  }

  groupLabelFor(item) {
    if (isPinned(item)) return "已置顶";
    if (this.statusFilter === "all") {
      if (item.status === "live") return "运行中";
      if (item.status === "archived") return "已归档";
    }
    return timeBucket(item.updated);
  }

  renderList(t) {
    const { visibleItems: all, statusCounts, agentCounts: counts, agentLatest: latest, orphanCount } =
      this.computedView();
    const limit = Math.min(this.shown || PAGE, all.length);
    const rows = all.slice(0, limit);
    const more = all.length - rows.length;

    const present = Object.keys(AGENTS)
      .filter((a) => counts[a])
      .sort((a, b) => (latest[b] || 0) - (latest[a] || 0));
    const winLabel = GLOBAL_WINDOWS.find((w) => w.days === this.globalDays)?.label || `${this.globalDays}天`;
    const empty = this.error
      || (this.loading && !this.sessions.length && !this.archives.length ? (this.loadingLabel || "正在加载会话…")
        : this.scope !== "all" && this.scope !== "global" && !this.root ? "无当前目录"
          : this.query ? "没有匹配的会话或归档"
            : this.statusFilter === "archived" ? "当前范围内没有已归档记录（右键终端或按 ⌘⇧A 可归档）"
              : this.statusFilter === "live" ? "当前范围内没有运行中的智能体会话"
                : this.scope === "here" ? "此目录没有会话"
                  : this.scope === "repo" ? "此仓库没有会话"
                    : this.scope === "global" ? `${winLabel}没有会话`
                      : "没有会话");
    const pathHint = this.scope === "repo" ? (this.repo || this.root) : this.root;

    const groupedChildren = [];
    let lastGroup = null;
    for (const s of rows) {
      const grp = this.groupLabelFor(s);
      if (grp !== lastGroup) {
        lastGroup = grp;
        groupedChildren.push(
          div()
            .id(`hgrp-${grp}`)
            .flex_none()
            .px(8)
            .pt(groupedChildren.length ? 10 : 4)
            .pb(3)
            .text_size(10.5)
            .font_medium()
            .text_color(t.dim)
            .child(grp),
        );
      }
      groupedChildren.push(this.sessionRow(s, t));
    }

    return v_flex().size_full().min_h(0)
      .child(this.header(t, [
        div().font_semibold().child("历史"),
        div().px(5).py(1).rounded(4).border_1().border_color(t.border).text_size(10).text_color(t.muted).child(`${all.length}`),
        div().flex_1(),
        this.chip("scope-here", "本目录", this.scope === "here", t, (_e, cx) => this.setFilter("scope", "here", cx)),
        this.chip("scope-repo", "本仓库", this.scope === "repo", t, (_e, cx) => this.setFilter("scope", "repo", cx)),
        this.chip("scope-all", "全部", this.scope === "all", t, (_e, cx) => this.setFilter("scope", "all", cx)),
        this.chip("scope-global", "全局", this.scope === "global", t, (_e, cx) => this.setFilter("scope", "global", cx)),
        div().id("history-refresh").size(24).flex().items_center().justify_center().rounded(6).cursor_pointer().text_color(t.dim)
          .hover((s) => s.bg(t.hover).text_color(t.foreground)).on_click((_e, cx) => this.refresh(cx))
          .child(svg("mods/history/history.svg").size(14).when(this.loading, (el) => el.spin(900))),
      ]))
      .when(this.scope === "global", (el) => el.child(
        h_flex().flex_none().px(10).py(6).gap(4).items_center().border_b_1().border_color(t.border)
          .child(div().text_size(10.5).text_color(t.dim).truncate().flex_1().child(knownHosts().map((h) => hostLabel(h.host)).join(" · ")))
          .children(GLOBAL_WINDOWS.map((w) =>
            div()
              .id(`gwin-${w.days}`)
              .h(20)
              .px(6)
              .flex()
              .flex_none()
              .items_center()
              .rounded(5)
              .cursor_pointer()
              .text_size(10.5)
              .when(this.globalDays === w.days, (e) => e.bg(t.selected).text_color(t.foreground).font_medium())
              .when(this.globalDays !== w.days, (e) => e.text_color(t.dim).hover((s) => s.bg(t.hover).text_color(t.foreground)))
              .on_click((_e, cx) => this.setFilter("globalDays", w.days, cx))
              .child(w.label)
          ))
      ))
      .when(this.scope !== "all" && this.scope !== "global" && Boolean(pathHint), (el) => el.child(div().flex_none().px(14).py(6).border_b(1).border_color(t.border)
        .text_size(11).text_color(t.dim).truncate().child(short(pathHint, this.home))))
      .when(Boolean(this.loadingLabel && this.sessions.length), (el) => el.child(
        div().flex_none().px(14).py(5).border_b(1).border_color(t.border).text_size(11).text_color(t.muted).child(this.loadingLabel)))
      .child(v_flex().flex_none().px(10).pt(10).pb(8).gap(7).border_b(1).border_color(t.border)
        .child(h_flex().id("history-search").h(30).px(9).gap(6).items_center().rounded(8).bg(t.surface).border_1().border_color(this.typing ? t.accent : t.border).cursor_text()
          .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
          .child(svg("mods/history/search.svg").size(12.5).flex_none().text_color(this.typing ? t.accent : t.dim))
          .child(Input.new(this.input).flex_1().min_w(0).h_full().text_size(12).text_color(t.foreground))
          .when(Boolean(this.query), (el) => el.child(
            div().id("history-search-clear").size(18).flex().flex_none().items_center().justify_center().rounded(4).cursor_pointer()
              .text_color(t.dim).hover((s) => s.bg(t.hover).text_color(t.foreground))
              .on_click((_e, cx) => { this.input.set_value(""); this.query = ""; this.shown = PAGE; this._visKey = null; cx.notify(); })
              .child(svg("mods/history/x.svg").size(11))
          )))
        .child(
          h_flex()
            .id("history-status-tabs")
            .gap(4)
            .items_center()
            .children(
              STATUS_TABS.map((st) => {
                const cnt = statusCounts[st.id] ?? 0;
                const active = this.statusFilter === st.id;
                const label = st.id === "all" ? `全部 ${cnt}` : `${st.label} ${cnt}`;
                return h_flex()
                  .id(`status-${st.id}`)
                  .h(23)
                  .px(8)
                  .flex_none()
                  .items_center()
                  .rounded(6)
                  .cursor_pointer()
                  .text_size(11)
                  .when(active, (el) => el.bg(t.selected).text_color(t.foreground).font_medium().border_1().border_color(t.border))
                  .when(!active, (el) => el.text_color(t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground)))
                  .on_click((_e, cx) => this.setFilter("statusFilter", st.id, cx))
                  .child(label);
              }),
            ),
        )
        .child(h_flex().id("history-agents").gap(4).overflow_x_scrollbar()
          .child(this.chip("agent-all", "全部", this.agent === "all", t, (_e, cx) => this.setFilter("agent", "all", cx)))
          .children(present.map((a) => this.chip(`agent-${a}`, `${AGENTS[a].name} ${counts[a]}`, this.agent === a, t,
            (_e, cx) => this.setFilter("agent", this.agent === a ? "all" : a, cx), this.icon(a, 13, t))))
          .when(orphanCount > 0, (el) => el.child(div().text_size(11).text_color(t.dim).px(4).child(`未归属 ${orphanCount}`)))))
      .child(div().id("history-list").flex_1().min_h(0).w_full().overflow_y_scrollbar()
        .child(v_flex().w_full().p(6).gap(2)
          .when(!rows.length, (row) => row.child(div().p(12).text_color(t.dim).child(empty)))
          .children(groupedChildren)
          .when(more > 0, (row) => row.child(this.moreRow(rows.length, all.length, t)))));
  }

  message(m, i, t) {
    const agent = AGENTS[this.open.agent]?.name ?? "智能体";
    if (m.role === "tool") {
      const lines = m.text.split("\n"), shown = lines.slice(0, TOOL_LINES);
      return v_flex().flex_none().mx(12).px(10).py(5).rounded(6).bg(t.surface).border_1().border_color(t.border)
        .font_family(settings().font_family ?? "JetBrains Mono").text_size(10.5).text_color(t.dim)
        .children(shown.map((line) => div().truncate().child(`▸ ${line}`)))
        .when(lines.length > TOOL_LINES, (el) => el.child(div().child(`… 还有 ${lines.length - TOOL_LINES} 条工具调用`)));
    }
    const user = m.role === "user";
    return v_flex().flex_none().mx(12).gap(4).when(user, (el) => el.px(10).py(8).rounded(8).bg(t.raised))
      .child(h_flex().gap(6).text_size(10.5).text_color(t.dim)
        .child(div().font_semibold().text_color(user ? t.accent : t.muted).child(user ? "你" : agent))
        .child(div().child(clock(m.time))))
      .child(div().text_size(12.5).text_color(t.foreground).child(TextView.markdown(`msg-${i}`, m.text).selectable()));
  }

  renderSession(t) {
    const s = this.open, a = AGENTS[s.agent], can = Boolean(a?.resume);
    const isLive = s.status === "live" && Boolean(s.live?.address);
    const pinned = isPinned(s);
    const tr = this.transcript;
    const homePath = s._home || this.home;
    const mq = this.msgQuery.trim().toLowerCase();
    const rawMsgs = tr?.messages || [];
    const filteredMsgs = rawMsgs.filter((m) => {
      if (!this.showTools && m.role === "tool") return false;
      if (mq && !(m.text || "").toLowerCase().includes(mq)) return false;
      return true;
    });

    return v_flex().size_full().min_h(0)
      .child(this.header(t, [
        div().id("history-back").size(24).flex_none().flex().items_center().justify_center().rounded(6).cursor_pointer().text_size(16).text_color(t.muted)
          .hover((st) => st.bg(t.hover).text_color(t.foreground)).on_click((_e, cx) => { this.open = null; this.transcript = null; this.msgQuery = ""; cx.notify(); }).child("‹"),
        this.icon(s.agent, 16, t),
        div().flex_1().min_w(0).font_semibold().truncate().child(s.title || "(untitled)"),
        ...(!isLive
          ? [
              div()
                .id("history-detail-hide")
                .size(26)
                .flex_none()
                .flex()
                .items_center()
                .justify_center()
                .rounded(6)
                .cursor_pointer()
                .text_color(t.dim)
                .hover((st) => st.bg(t.hover).text_color(t.foreground))
                .tooltip("永久隐藏此会话（Tombstone）")
                .on_click((_e, cx) => this.hideSession(s, cx))
                .child(svg("mods/history/x.svg").size(12)),
            ]
          : []),
        div().id("history-pin").size(26).flex_none().flex().items_center().justify_center().rounded(6).cursor_pointer()
          .text_size(14).text_color(pinned ? t.accent : t.dim)
          .hover((st) => st.bg(t.hover).text_color(t.foreground))
          .tooltip(pinned ? "取消置顶" : "置顶（重启仍在）")
          .on_click((_e, cx) => this.togglePin(s, cx))
          .child(pinned ? "★" : "☆"),
      ]))
      .child(h_flex().flex_none().px(12).py(8).gap(6).items_center().border_b_1().border_color(t.border).text_size(11).text_color(t.dim)
        .child(v_flex().flex_1().min_w(0).gap(2)
          .child(div().truncate().child([hostLabel(sessionHost(s)), short(s.cwd, homePath) || "未知文件夹"].filter(Boolean).join(" · ")))
          .child(div().truncate().child(`${a?.name ?? s.agent} · ${clock(s.created)} → ${ago(s.updated)} · ${s.turns || 0} 轮`)))
        .when(can, (el) => el.child(
          div().id("history-copy-resume").size(28).flex_none().flex().items_center().justify_center().rounded(7)
            .border_1().border_color(t.border).bg(t.surface).text_color(t.muted).cursor_pointer()
            .tooltip("复制恢复命令")
            .hover((st) => st.bg(t.hover).text_color(t.foreground))
            .on_click((_e, cx) => this.copyResume(s, cx))
            .child(svg("mods/history/copy.svg").size(13))
        ))
        .when(isLive, (el) =>
          el.child(
            div()
              .id("history-focus-live")
              .h(28)
              .px(12)
              .flex_none()
              .flex()
              .items_center()
              .rounded(7)
              .text_size(12)
              .font_medium()
              .bg(t.solid)
              .text_color(t.solid_foreground)
              .cursor_pointer()
              .on_click(() => this.focusLive(s))
              .child("跳转运行中"),
          ),
        )
        .when(!isLive, (el) =>
          el.child(
            div().id("history-resume").h(28).px(12).flex_none().flex().items_center().rounded(7).text_size(12).font_medium()
              .bg(can ? t.solid : t.raised).text_color(can ? t.solid_foreground : t.dim).when(can, (e2) => e2.cursor_pointer())
              .on_click(() => this.resume(s)).child(can ? "继续" : "仅查看"),
          ),
        ))
      .when(Boolean(tr?.messages?.length), (el) => el.child(
        h_flex().flex_none().px(10).py(7).gap(6).items_center().border_b_1().border_color(t.border).bg(t.chrome)
          .child(h_flex().id("history-msg-search").flex_1().min_w(0).h(26).px(8).gap(5).items_center().rounded(6)
            .bg(t.surface).border_1().border_color(this.msgTyping ? t.accent : t.border)
            .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
            .child(svg("mods/history/search.svg").size(12).flex_none().text_color(this.msgTyping ? t.accent : t.dim))
            .child(Input.new(this.msgInput).flex_1().min_w(0).h_full().text_size(11.5).text_color(t.foreground))
            .when(Boolean(this.msgQuery), (e) => e.child(
              div().id("history-msg-clear").size(16).flex().flex_none().items_center().justify_center().rounded(4).cursor_pointer()
                .text_color(t.dim).hover((st) => st.bg(t.hover).text_color(t.foreground))
                .on_click((_e, cx) => { this.msgInput.set_value(""); this.msgQuery = ""; this.start = 0; this.top = 0; cx.notify(); })
                .child(svg("mods/history/x.svg").size(10))
            )))
          .child(h_flex().id("history-toggle-tools").h(26).px(8).gap(4).flex_none().items_center().rounded(6).cursor_pointer()
            .border_1().border_color(this.showTools ? t.border : t.accent)
            .bg(this.showTools ? t.surface : t.selected)
            .text_size(11).text_color(this.showTools ? t.muted : t.foreground)
            .tooltip(this.showTools ? "点击隐藏工具调用，只看纯对话" : "点击显示工具调用记录")
            .on_click((_e, cx) => { this.showTools = !this.showTools; this.start = 0; this.top = 0; cx.notify(); })
            .child(svg("mods/history/terminal.svg").size(11.5))
            .child(this.showTools ? "含工具" : "纯对话"))
      ))
      .when(!tr, (el) => el.child(div().px(14).py(12).text_color(this.loadError ? t.ansi1 : t.dim).child(this.loadError ?? "正在加载对话记录…")))
      .when(Boolean(tr && (tr.total > tr.messages.length || mq)), (el) => el.child(div().flex_none().px(14).pt(6).text_size(11).text_color(t.dim)
        .child(mq ? `匹配 ${filteredMsgs.length} / ${rawMsgs.length} 条消息` : `显示最近 ${tr.messages.length}/${tr.total} 条`)))
      .when(Boolean(tr && !filteredMsgs.length), (el) => el.child(div().px(14).py(12).text_color(t.dim).child(mq ? "当前会话没有匹配的消息" : "没有消息")))
      .when(Boolean(filteredMsgs.length), (el) => el.child(this.renderTranscript(filteredMsgs, t)));
  }

  renderTranscript(messages, t) {
    const turns = [];
    messages.forEach((m, i) => { if (m.role === "user") turns.push(i); });
    const start = Math.min(this.start, messages.length - 1), shown = messages.length - start;
    if (this.drawnTop !== Infinity) this.top = this.drawnTop;
    this.drawnTop = Infinity;
    let current = 0;
    turns.forEach((i, k) => { if (i <= this.top) current = k; });
    const id = `history-transcript-${start}`;
    return h_flex().flex_1().min_h(0)
      .child(v_flex().flex_1().min_w(0).h_full()
        .when(start > 0, (el) => el.child(h_flex().id("history-earlier").flex_none().mx(12).mt(8).h(26).px(10).gap(6).items_center().justify_center()
          .rounded(6).border_1().border_color(t.border).cursor_pointer().text_size(11).text_color(t.muted)
          .hover((st) => st.bg(t.hover).text_color(t.foreground))
          .on_click((_e, cx) => { this.start = 0; this.top = 0; cx.notify(); })
          .child(`↑ 显示更早的 ${start} 条`)))
        .child(div().id(`${id}-box`).relative().flex_1().min_h(0)
          .on_scroll_wheel((_e, cx) => { cx.notify(); cx.timer.after(50, (cx) => cx.notify()); })
          .child(list(id, shown, (i) => `m${start + i}`, (i) => {
            const at = start + i;
            if (at < this.drawnTop) this.drawnTop = at;
            return div().w_full().pt(i === 0 ? 12 : 0).pb(i === shown - 1 ? 12 : 10).child(this.message(messages[at], at, t));
          }).size_full())
          .child(Scrollbar.vertical(id).absolute().inset_0())))
      .when(turns.length > 0, (el) => el.child(this.conversationMap(turns, messages, current, t)));
  }

  conversationMap(turns, messages, current, t) {
    return v_flex().id("history-conversation-map").w(24).flex_none().h_full().py(10).items_center().justify_center()
      .border_l(1).border_color(t.border).bg(t.chrome)
      .tooltip("会话地图")
      .children(turns.map((i, k) => {
        const on = k === current;
        const text = (messages[i].text || "").replace(/\s+/g, " ").trim();
        const title = text.length > 28 ? `${text.slice(0, 28)}…` : (text || `第 ${k + 1} 轮`);
        const tip = `Turn ${k + 1}/${turns.length} · ${title}${text.length > 28 ? `\n${text.slice(0, 120)}${text.length > 120 ? "…" : ""}` : ""}`;
        return div().id(`turn-${k}`).w_full().flex_1().min_h(6).max_h(16).flex().items_center().justify_center().cursor_pointer()
          .on_click((_e, cx) => { this.start = k === 0 ? 0 : i; this.top = i; cx.notify(); })
          .tooltip(tip)
          .child(div().flex_none().rounded(99).h(on ? 3 : 2)
            .w(on ? 18 : 11).bg(on ? t.accent : t.muted)
            .hover((s) => s.w(18).bg(t.accent)));
      }));
  }

  render() {
    const t = theme();
    return v_flex().id("history").size_full().min_h(0).rounded(10).overflow_hidden().bg(t.background).border_1().border_color(t.border)
      .text_color(t.foreground).text_size(13).track_focus(this.handle)
      .on_key_down((e, cx) => {
        if (e.key !== "escape") return;
        if (this.typing) { this.typing = false; this.handle.focus(); }
        else if (this.msgTyping) { this.msgTyping = false; this.handle.focus(); }
        else if (this.confirmDiscardId) { this.confirmDiscardId = null; }
        else if (this.open) { this.open = null; this.transcript = null; this.msgQuery = ""; }
        else return;
        cx.stop_propagation(); cx.notify();
      })
      .child(this.open ? this.renderSession(t) : this.renderList(t));
  }
}
