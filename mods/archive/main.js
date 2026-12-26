// Herdr Archive — background auto-archive controller + T3-style left-sidebar Archive Shelf
// + searchable Archive Browser + Markdown conversation preview + active-work confirm dialog.

import { View, div, svg, image } from "gpui-kit";
import { v_flex, h_flex, InputState, Input, TextView } from "gpui-base";
import {
  appHome,
  checking,
  closeOverlay,
  exec,
  focused,
  hc,
  home,
  layout,
  machines,
  nextCommand,
  notify,
  openOverlay,
  panes,
  props,
  run,
  setShared,
  settings,
  shared,
  spaces,
  terminals,
  theme,
} from "herdr";
import {
  SCRIPT_SYNC_KEY,
  VERSION_KEY,
  buildRemoteSyncCommands,
  createController,
  shQuote,
} from "./controller.js";
import {
  AGENT_ICONS,
  BROWSER_PAGE,
  SHELF_FIRST,
  SHELF_MORE,
  computeShelfHeightPx,
  filterShelfArchives,
  formatShelfRow,
  sliceShelfRows,
} from "./shelf-helpers.js";

const CLI_PATH = () => `${appHome()}/archive/archive`;
const RESOLVE_PATH = () => `${appHome()}/archive/resolve.py`;
const HISTORY_SCRIPT = () => `${appHome()}/mods/history/history.py`;
const REMOTE_RESOLVE_EXPR = '"$HOME/.config/herdr-app/archive/resolve.py"';
const REMOTE_HISTORY_EXPR = '"$HOME/.config/herdr-app/mods/history/history.py"';
const SHELF_BLOCK_ID = "archive-shelf";

function findLayoutNode(node, id) {
  if (node?.id === id) return node;
  for (const child of node?.children ?? []) {
    const hit = findLayoutNode(child, id);
    if (hit) return hit;
  }
  return null;
}

const isSidebarNarrow = () => (findLayoutNode(layout(), "sidebar")?.size?.px ?? Infinity) < 160;

function drawAgentIcon(agent, size, t) {
  const meta = AGENT_ICONS[agent];
  if (!meta) {
    return svg("mods/workspace-chrome/terminal.svg")
      .size(size)
      .flex_none()
      .text_color(t.muted);
  }
  return meta.tint
    ? svg(meta.icon).size(size).flex_none().text_color(t.foreground)
    : image(meta.icon).w(size).h(size).flex_none();
}

async function ensureRemoteScriptFile(machine, localPath, remoteExpr, syncKey) {
  if (!machine) return;
  const hashRes = await exec("sh", [
    "-lc",
    `(shasum -a 256 ${shQuote(localPath)} 2>/dev/null || sha256sum ${shQuote(localPath)}) | awk '{print $1}'`,
  ]).catch(() => null);
  const hash = String(hashRes?.stdout || "").trim();
  if (!hash) return;
  const synced = shared(syncKey) || {};
  if (synced[machine] === hash) return;

  const remote = await exec(
    "sh",
    ["-lc", buildRemoteSyncCommands(remoteExpr, "").hashCmd],
    { on: machine },
  ).catch(() => null);
  if (String(remote?.stdout || "").trim() === hash) {
    setShared(syncKey, { ...synced, [machine]: hash });
    return;
  }

  const b64 = await exec("base64", ["-i", localPath]).catch(() => null);
  const payload = String(b64?.stdout || "").replace(/\s+/g, "");
  if (!payload) return;
  const write = await exec(
    "sh",
    ["-lc", buildRemoteSyncCommands(remoteExpr, payload).writeCmd],
    { on: machine, timeout: 60000 },
  ).catch(() => null);
  if (write?.code === 0) {
    setShared(syncKey, { ...(shared(syncKey) || {}), [machine]: hash });
  }
}

async function runResolveOn(machine, infos) {
  const jsonInput = JSON.stringify(infos);
  if (!machine) {
    const cmd = `printf %s ${shQuote(jsonInput)} | python3 ${shQuote(RESOLVE_PATH())}`;
    const r = await exec("sh", ["-lc", cmd], { timeout: 30000 });
    if (r.code !== 0) throw new Error((r.stderr || r.stdout || "").trim() || `exit ${r.code}`);
    return JSON.parse(r.stdout);
  }
  await ensureRemoteScriptFile(machine, RESOLVE_PATH(), REMOTE_RESOLVE_EXPR, SCRIPT_SYNC_KEY);
  const cmd = `printf %s ${shQuote(jsonInput)} | python3 ${REMOTE_RESOLVE_EXPR}`;
  const r = await exec("sh", ["-lc", cmd], { on: machine, timeout: 45000 });
  if (r.code !== 0) throw new Error((r.stderr || r.stdout || "").trim() || `exit ${r.code}`);
  return JSON.parse(r.stdout);
}

async function runArchiveCli(subargs, stdinObj = null) {
  const argvPart = [CLI_PATH(), ...subargs].map(shQuote).join(" ");
  const cmd =
    stdinObj !== null
      ? `printf %s ${shQuote(JSON.stringify(stdinObj))} | python3 ${argvPart}`
      : `python3 ${argvPart}`;
  const r = await exec("sh", ["-lc", cmd], { timeout: 30000 });
  if (r.code !== 0) {
    throw new Error((r.stderr || r.stdout || "").trim() || `herdr-archive exited ${r.code}`);
  }
  const out = String(r.stdout || "").trim();
  return out ? JSON.parse(out) : {};
}

async function loadConversationTranscript(machine, term) {
  if (!term?.agent || !term?.session_id) return [];
  if (machine) {
    await ensureRemoteScriptFile(
      machine,
      HISTORY_SCRIPT(),
      REMOTE_HISTORY_EXPR,
      "history.script",
    );
  }
  const scriptExpr = machine ? REMOTE_HISTORY_EXPR : shQuote(HISTORY_SCRIPT());
  const execOpts = machine ? { on: machine, timeout: 45000 } : { timeout: 45000 };

  let ref = term.transcript_path || null;
  if (!ref) {
    const listCmd = term.cwd
      ? `python3 ${scriptExpr} list --cwd ${shQuote(term.cwd)}`
      : `python3 ${scriptExpr} list`;
    const lr = await exec("sh", ["-lc", listCmd], execOpts).catch(() => null);
    if (lr?.code === 0 && lr.stdout) {
      try {
        const listData = JSON.parse(lr.stdout);
        const hit = (listData || []).find(
          (s) => s.agent === term.agent && s.id === term.session_id,
        );
        if (hit?.file) ref = hit.file;
      } catch {}
    }
  }
  if (!ref) return [];

  const showCmd = `python3 ${scriptExpr} show ${shQuote(term.agent)} ${shQuote(ref)}`;
  const sr = await exec("sh", ["-lc", showCmd], execOpts);
  if (sr.code !== 0) throw new Error((sr.stderr || sr.stdout || "").trim() || `exit ${sr.code}`);
  const parsed = JSON.parse(sr.stdout);
  return Array.isArray(parsed?.messages) ? parsed.messages : Array.isArray(parsed) ? parsed : [];
}

export default class ArchiveView extends View {
  init(_props, cx) {
    const p = props() ?? {};
    this.mode = p.mode || "ctrl";

    if (this.mode === "confirm") {
      this.handle = cx.focus_handle();
      if (!checking()) this.handle.focus();
      return;
    }

    if (this.mode === "preview") {
      this.handle = cx.focus_handle();
      this.previewArchive = null;
      this.previewMessages = null;
      this.previewError = null;
      if (!checking()) {
        this.handle.focus();
        this.fetchPreview(p.archiveId, cx);
      }
      return;
    }

    if (this.mode === "browser") {
      this.handle = cx.focus_handle();
      this.archives = [];
      this.query = "";
      this.selectedIdx = 0;
      this.browserLimit = BROWSER_PAGE;
      this.confirmClearKind = null; // "30d" | "all" | null
      this.hotId = null;
      this.restoringId = null;
      this.searchInput = InputState.new({ placeholder: "搜索已归档会话、项目、机器…" });
      this.searchInput.on("change", (_e, cx) => {
        this.query = this.searchInput.value();
        this.selectedIdx = 0;
        this.browserLimit = BROWSER_PAGE;
        this.confirmClearKind = null;
        cx.notify();
      });
      if (!checking()) {
        this.searchInput.focus();
        this.loadShelfData(cx);
      }
      return;
    }

    if (this.mode === "shelf") {
      this.archives = [];
      this.hotId = null;
      this.overHeader = false;
      this.restoringId = null;
      this.shelfLimit = SHELF_FIRST;
      this._seenVer = -1;
      this._appliedPx = null;
      this._manualPx = (() => {
        try {
          return Number(localStorage.getItem("archive.shelf.manualPx") || 0) || null;
        } catch {
          return null;
        }
      })();
      this._prevCount = 0;
      try {
        const saved = localStorage.getItem("archive.shelf.opened");
        this.shelfOpen = saved === "true";
      } catch {
        this.shelfOpen = false;
      }
      if (checking()) return;
      this.loadShelfData(cx);
      cx.timer.every(300, (cx) => {
        const ver = shared(VERSION_KEY) || 0;
        if (ver !== this._seenVer) {
          this._seenVer = ver;
          this.loadShelfData(cx);
        } else {
          this.syncShelfHeight(cx);
        }
      });
      cx.timer.every(30000, (cx) => cx.notify());
      return;
    }

    // Default: headless controller (`archive-ctrl` in floating)
    if (checking()) return;

    this.ctrl = createController({
      now: () => Date.now(),
      sleep: (ms) => cx.sleep(ms),
      appHome,
      machines,
      spaces,
      panes,
      terminals,
      shared,
      setShared,
      notify,
      run,
      hc,
      resolveTerminals: runResolveOn,
      cli: runArchiveCli,
    });

    this._syncingLive = false;
    const triggerLiveSync = () => {
      if (this._syncingLive) return;
      this._syncingLive = true;
      cx.spawn(async () => {
        try {
          await this.ctrl.syncLiveCache();
        } catch {}
        this._syncingLive = false;
      });
    };

    triggerLiveSync();
    cx.timer.every(1500, () => triggerLiveSync());

    cx.spawn(async () => {
      for (;;) {
        const cmd = await nextCommand();
        this.dispatchCommand(cmd, cx);
      }
    });
  }

  // ---------- Shelf / Browser / Preview Data Helpers ----------

  loadShelfData(cx) {
    cx.spawn(async (cx) => {
      try {
        const list = await runArchiveCli(["ls", "--state", "archived", "--json"]);
        const nextList = Array.isArray(list) ? list : [];
        // Auto-unfold shelf when a brand-new item lands so the user sees it immediately
        
        this._prevCount = nextList.length;
        this.archives = nextList;
        if (this.restoringId && !this.archives.some((a) => a.id === this.restoringId)) {
          this.restoringId = null;
        }
        if (this.mode === "shelf") {
          if (!this._manualPx) this._appliedPx = null;
          this.syncShelfHeight(cx);
        }
        cx.notify();
      } catch {}
    });
  }

  syncShelfHeight(cx = null) {
    if (this.mode !== "shelf" || checking()) return;
    const node = findLayoutNode(layout(), SHELF_BLOCK_ID);
    if (!node) return;
    const livePx = Number(node.size?.px || 0);
    if (isSidebarNarrow()) {
      if (this._appliedPx !== 34 && (!livePx || Math.abs(livePx - 34) > 1)) {
        this._appliedPx = 34;
        run("layout.resize", { id: SHELF_BLOCK_ID, px: 34 });
      }
      return;
    }
    if (this._appliedPx !== null && livePx > 0 && Math.abs(livePx - this._appliedPx) > 3) {
      this._appliedPx = livePx;
      if (livePx <= 42) {
        this.shelfOpen = false;
        try {
          localStorage.setItem("archive.shelf.opened", "false");
        } catch {}
      } else {
        this.shelfOpen = true;
        this._manualPx = Math.round(livePx);
        try {
          localStorage.setItem("archive.shelf.opened", "true");
          localStorage.setItem("archive.shelf.manualPx", String(this._manualPx));
        } catch {}
      }
      cx?.notify();
      return;
    }
    const effectiveOpen = this.shelfOpen && this.archives.length > 0;
    const sliced = sliceShelfRows(this.archives, this.shelfLimit);
    const wantPx = !effectiveOpen
      ? 34
      : this._manualPx && this._manualPx > 42
        ? this._manualPx
        : computeShelfHeightPx({
            open: true,
            count: sliced.visible.length,
            hasMore: sliced.remaining > 0,
            collapsedRail: false,
          });
    if (this._appliedPx !== wantPx && (!livePx || Math.abs(livePx - wantPx) > 1)) {
      this._appliedPx = wantPx;
      run("layout.resize", { id: SHELF_BLOCK_ID, px: wantPx });
    }
  }

  toggleShelf(cx) {
    this.shelfOpen = !this.shelfOpen;
    if (!this.shelfOpen) this.shelfLimit = SHELF_FIRST;
    try {
      localStorage.setItem("archive.shelf.opened", String(this.shelfOpen));
    } catch {}
    this._appliedPx = null;
    this.syncShelfHeight(cx);
    cx.notify();
  }

  clearArchivesFromBrowser(kind, cx) {
    if (this.confirmClearKind !== kind) {
      this.confirmClearKind = kind;
      cx.notify();
      cx.timer.after(3500, (cx) => {
        if (this.confirmClearKind === kind) {
          this.confirmClearKind = null;
          cx.notify();
        }
      });
      return;
    }
    this.confirmClearKind = null;
    const subargs =
      kind === "30d" ? ["clear", "--older-than-days", "30", "--json"] : ["clear", "--json"];
    cx.spawn(async (cx) => {
      const res = await runArchiveCli(subargs).catch(() => null);
      setShared(VERSION_KEY, Date.now());
      this.loadShelfData(cx);
      if (res && typeof res.cleared === "number") {
        notify({
          title: "已清理归档列表",
          body: `已移除 ${res.cleared} 条记录（原始聊天文件保留在磁盘）`,
          level: "info",
          timeout: 3000,
        });
      }
    });
  }

  triggerRestoreFromUi(archiveId, cx) {
    if (!archiveId) return;
    this.restoringId = archiveId;
    cx.notify();
    if (this.mode === "browser" || this.mode === "preview") {
      const ov = props()?.overlay;
      if (ov) closeOverlay(ov);
    }
    run(`archive.restore-${archiveId}`);
  }

  discardFromUi(archiveId, cx) {
    if (!archiveId) return;
    this.archives = this.archives.filter((a) => a.id !== archiveId);
    if (this.mode === "shelf") {
      if (!this._manualPx) this._appliedPx = null;
      this.syncShelfHeight(cx);
    }
    cx.notify();
    cx.spawn(async (cx) => {
      await runArchiveCli(["discard", archiveId]).catch(() => {});
      setShared(VERSION_KEY, Date.now());
      this.loadShelfData(cx);
    });
  }

  openPreviewDialog(archiveId) {
    openOverlay({
      mod: "archive",
      kind: "dialog",
      width: 700,
      height: 560,
      props: { mode: "preview", archiveId },
    });
  }

  openBrowserDialog() {
    openOverlay({
      mod: "archive",
      kind: "dialog",
      width: 560,
      height: 440,
      props: { mode: "browser" },
    });
  }

  fetchPreview(archiveId, cx) {
    cx.spawn(async (cx) => {
      try {
        const rec = await runArchiveCli(["show", archiveId, "--json"]);
        this.previewArchive = rec;
        const terms = (rec?.terminals || []).filter((t) => t.session_id && AGENT_ICONS[t.agent]);
        if (!terms.length) {
          this.previewMessages = [];
          cx.notify();
          return;
        }
        const msgs = await loadConversationTranscript(rec.machine || null, terms[0]);
        this.previewMessages = msgs;
      } catch (e) {
        this.previewError = String(e?.message || e);
      }
      cx.notify();
    });
  }

  // ---------- Headless Controller Command Dispatch ----------

  openConfirmDialog(plan) {
    const prefix = plan.smartClose ? "smart-close-force" : "archive-force";
    const forceCmd = `archive.${prefix}-${plan.kind}-${plan.targetId}`;
    openOverlay({
      mod: "archive",
      kind: "dialog",
      width: 440,
      height: 280,
      props: {
        mode: "confirm",
        title: plan.smartClose
          ? `关闭并自动归档「${plan.archive.title}」？`
          : `归档「${plan.archive.title}」？`,
        warnings: plan.warnings,
        terminalCount: plan.terminals.length,
        confirmCommand: forceCmd,
      },
    });
  }

  dispatchCommand(raw, cx) {
    const cmd = String(raw || "").trim();
    if (!cmd) return;
    if (cmd === "bump") {
      setShared(VERSION_KEY, Date.now());
      return;
    }

    if (cmd.startsWith("restore-")) {
      const archiveId = cmd.slice("restore-".length);
      cx.spawn(async () => {
        try {
          const res = await this.ctrl.restoreArchive(archiveId);
          if (res?.summary) {
            notify({ title: "已恢复会话", body: res.summary, level: "success", timeout: 3500 });
          }
          await this.ctrl.syncLiveCache();
        } catch (e) {
          notify({
            title: "恢复归档失败",
            body: String(e?.message || e),
            level: "error",
            timeout: 5500,
          });
        }
      });
      return;
    }

    const f = focused();
    const activeSpace = spaces().find((s) => s.active);
    const activeTab = activeSpace?.tabs?.find((t) => t.active);

    let isSmartClose = false;
    let force = false;
    let kind = null;
    let targetId = null;

    const parseTarget = (rest) => {
      if (rest === "tab") return { k: "tab", id: f?.tab || activeTab?.id || null };
      if (rest === "space") return { k: "space", id: f?.space || activeSpace?.id || null };
      if (rest === "pane") return { k: "pane", id: f?.pane || null };
      if (rest.startsWith("tab-")) return { k: "tab", id: rest.slice(4) };
      if (rest.startsWith("space-")) return { k: "space", id: rest.slice(6) };
      if (rest.startsWith("pane-")) return { k: "pane", id: rest.slice(5) };
      return { k: null, id: null };
    };

    if (cmd.startsWith("smart-close-force-")) {
      isSmartClose = true;
      force = true;
      const p = parseTarget(cmd.slice("smart-close-force-".length));
      kind = p.k;
      targetId = p.id;
    } else if (cmd.startsWith("smart-close-")) {
      isSmartClose = true;
      const p = parseTarget(cmd.slice("smart-close-".length));
      kind = p.k;
      targetId = p.id;
    } else if (cmd.startsWith("archive-force-")) {
      force = true;
      const p = parseTarget(cmd.slice("archive-force-".length));
      kind = p.k;
      targetId = p.id;
    } else if (cmd.startsWith("archive-")) {
      const p = parseTarget(cmd.slice("archive-".length));
      kind = p.k;
      targetId = p.id;
    }

    if (!kind || !targetId) return;

    cx.spawn(async () => {
      try {
        const res = isSmartClose
          ? await this.ctrl.smartClose(kind, targetId, {
              force,
              onConfirmNeeded: (plan) => this.openConfirmDialog(plan),
            })
          : await this.ctrl.archiveTarget(kind, targetId, {
              force,
              onConfirmNeeded: (plan) => this.openConfirmDialog(plan),
            });
        if (!res?.needsConfirm && res?.archived && res?.summary) {
          notify({
            title: isSmartClose ? "已自动归档至左侧栏" : "已归档至左侧栏",
            body: res.summary,
            level: "info",
            timeout: 3200,
          });
        }
        await this.ctrl.syncLiveCache();
      } catch (e) {
        notify({
          title: "归档失败",
          body: String(e?.message || e),
          level: "error",
          timeout: 5500,
        });
      }
    });
  }

  // ---------- Views ----------

  renderShelfRow(rec, t) {
    const row = formatShelfRow(rec);
    const hot = this.hotId === rec.id;
    const restoring = this.restoringId === rec.id;

    return h_flex()
      .id(`arch-row-${rec.id}`)
      .px(8)
      .h(30)
      .flex_none()
      .rounded(8)
      .items_center()
      .gap(8)
      .cursor_pointer()
      .hover((s) => s.bg(t.hover))
      .on_hover((on, cx) => {
        if (on) this.hotId = rec.id;
        else if (this.hotId === rec.id) this.hotId = null;
        cx.notify();
      })
      .on_click((_e, cx) => this.triggerRestoreFromUi(rec.id, cx))
      .child(
        restoring
          ? svg("mods/workspace-chrome/spinner.svg").size(14).flex_none().text_color(t.accent).spin(900)
          : drawAgentIcon(row.agent, 15, t),
      )
      .child(
        h_flex()
          .flex_1()
          .min_w(0)
          .gap(4)
          .items_center()
          .child(
            div()
              .min_w(0)
              .flex_1()
              .truncate()
              .text_size(12.5)
              .text_color(hot ? t.foreground : t.muted)
              .child(row.primaryText),
          )
          .when(!hot && Boolean(row.secondaryText), (el) =>
            el.child(
              div()
                .max_w(68)
                .truncate()
                .text_size(11)
                .text_color(t.dim)
                .child(row.secondaryText),
            ),
          ),
      )
      .when(!hot && Boolean(row.ageText), (el) =>
        el.child(div().flex_none().text_size(11).text_color(t.dim).child(row.ageText)),
      )
      .when(hot, (el) =>
        el
          .when(row.canPreview, (e2) =>
            e2.child(
              div()
                .id(`arch-prev-${rec.id}`)
                .p(3)
                .rounded(4)
                .text_color(t.dim)
                .tooltip("查看对话内容")
                .hover((s) => s.bg(t.raised).text_color(t.foreground))
                .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
                .on_click((_e, cx) => {
                  cx.stop_propagation();
                  this.openPreviewDialog(rec.id);
                })
                .child(svg("mods/workspace-chrome/file-text.svg").size(12)),
            ),
          )
          .child(
            div()
              .id(`arch-del-${rec.id}`)
              .p(3)
              .rounded(4)
              .text_color(t.dim)
              .tooltip("移除此归档")
              .hover((s) => s.bg(t.raised).text_color(t.foreground))
              .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
              .on_click((_e, cx) => {
                cx.stop_propagation();
                this.discardFromUi(rec.id, cx);
              })
              .child(svg("mods/workspace-chrome/x.svg").size(12)),
          ),
      );
  }

  renderShelf() {
    const t = theme();
    const count = this.archives.length;
    const collapsed = isSidebarNarrow();

    if (collapsed) {
      return h_flex()
        .id("archive-shelf-rail")
        .size_full()
        .bg(t.chrome)
        .border_t(1)
        .border_color(t.border)
        .items_center()
        .justify_center()
        .gap(3)
        .cursor_pointer()
        .hover((s) => s.bg(t.hover))
        .tooltip(`已归档 (${count})`)
        .on_click(() => this.openBrowserDialog())
        .child(svg("mods/workspace-chrome/archive.svg").size(13).text_color(t.dim))
        .when(count > 0, (el) =>
          el.child(div().text_size(10.5).text_color(t.muted).child(String(count))),
        );
    }

    const livePx = Number(findLayoutNode(layout(), SHELF_BLOCK_ID)?.size?.px || 0);
    return v_flex()
      .id("archive-shelf-root")
      .size_full()
      .min_h(0)
      .bg(t.chrome)
      .border_b(1)
      .border_color(t.border)
      .text_size(12.5)
      .on_size_change((_size, cx) => this.syncShelfHeight(cx))
      .child(
        h_flex()
          .id("archive-shelf-header")
          .h(34)
          .px(16)
          .gap(7)
          .flex_none()
          .items_center()
          .cursor_pointer()
          .on_hover((on, cx) => {
            this.overHeader = on;
            cx.notify();
          })
          .on_click((_e, cx) => this.toggleShelf(cx))
          .child(
            svg("mods/workspace-chrome/archive.svg")
              .size(12.5)
              .flex_none()
              .text_color(this.overHeader ? t.foreground : t.dim),
          )
          .child(
            div()
              .flex_1()
              .text_size(11.5)
              .font_medium()
              .text_color(this.overHeader ? t.foreground : t.dim)
              .child("已归档"),
          )
          .when(count > 0, (el) =>
            el.child(
              div()
                .id("archive-open-browser")
                .p(3)
                .rounded(4)
                .text_color(t.dim)
                .tooltip("搜索与管理全部归档")
                .hover((s) => s.bg(t.hover).text_color(t.foreground))
                .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
                .on_click((_e, cx) => {
                  cx.stop_propagation();
                  this.openBrowserDialog();
                })
                .child(svg("mods/workspace-chrome/search.svg").size(11.5)),
            ),
          )
          .child(div().text_size(11).text_color(t.dim).child(String(count)))
          .child(
            svg(
              `mods/workspace-chrome/chevron-${this.shelfOpen && count > 0 ? "down" : "right"}.svg`,
            )
              .size(11)
              .flex_none()
              .text_color(this.overHeader ? t.foreground : t.dim),
          ),
      )
      .when(this.shelfOpen && count > 0, (el) => {
        const visibleLimit = Math.max(
          this.shelfLimit,
          livePx > 42 ? Math.ceil(Math.max(0, livePx - 38) / 30) + 2 : this.shelfLimit,
        );
        const sliced = sliceShelfRows(this.archives, visibleLimit);
        const stepCount = Math.min(SHELF_MORE, sliced.remaining);
        return el.child(
          v_flex()
            .id("archive-shelf-list")
            .flex_1()
            .min_h(0)
            .px(8)
            .pb(4)
            .gap(1)
            .overflow_y_scrollbar()
            .mode("always")
            .children(sliced.visible.map((rec) => this.renderShelfRow(rec, t)))
            .when(sliced.remaining > 0, (e2) =>
              e2.child(
                h_flex()
                  .id("archive-shelf-more")
                  .h(26)
                  .px(8)
                  .mt(2)
                  .flex_none()
                  .items_center()
                  .justify_between()
                  .rounded(6)
                  .cursor_pointer()
                  .text_size(11)
                  .text_color(t.dim)
                  .hover((s) => s.bg(t.hover).text_color(t.foreground))
                  .on_click((_e, cx) => {
                    this.shelfLimit = Math.max(this.shelfLimit, visibleLimit) + SHELF_MORE;
                    if (!this._manualPx) this._appliedPx = null;
                    this.syncShelfHeight(cx);
                    cx.notify();
                  })
                  .child(`显示更多 (+${stepCount})`)
                  .child(`还有 ${sliced.remaining} 条`),
              ),
            ),
        );
      });
  }

  renderBrowser() {
    const t = theme();
    const filtered = filterShelfArchives(this.archives, this.query);
    const page = sliceShelfRows(filtered, this.browserLimit || BROWSER_PAGE);
    const shownList = page.visible;
    const clampedIdx = Math.min(Math.max(0, this.selectedIdx), Math.max(0, shownList.length - 1));

    return v_flex()
      .id("archive-browser")
      .track_focus(this.handle)
      .size_full()
      .min_h(0)
      .rounded(10)
      .bg(t.popover)
      .text_color(t.foreground)
      .text_size(12.5)
      .on_key_down((e, cx) => {
        if (e.key === "escape") {
          const ov = props()?.overlay;
          if (ov) closeOverlay(ov);
        } else if (e.key === "down" && filtered.length) {
          const nextIdx = (clampedIdx + 1) % filtered.length;
          if (nextIdx >= this.browserLimit) this.browserLimit += BROWSER_PAGE;
          this.selectedIdx = nextIdx;
        } else if (e.key === "up" && filtered.length) {
          const prevIdx = (clampedIdx - 1 + filtered.length) % filtered.length;
          if (prevIdx >= this.browserLimit) this.browserLimit = filtered.length;
          this.selectedIdx = prevIdx;
        } else if (e.key === "enter" && shownList[clampedIdx]) {
          this.triggerRestoreFromUi(shownList[clampedIdx].id, cx);
        } else {
          return;
        }
        cx.stop_propagation();
        cx.notify();
      })
      .child(
        h_flex()
          .h(46)
          .px(14)
          .gap(8)
          .flex_none()
          .items_center()
          .border_b(1)
          .border_color(t.border)
          .child(svg("mods/workspace-chrome/search.svg").size(14).text_color(t.dim))
          .child(
            Input.new(this.searchInput)
              .flex_1()
              .min_w(0)
              .h_full()
              .text_size(13)
              .text_color(t.foreground),
          )
          .child(
            div()
              .px(6)
              .py(2)
              .rounded(4)
              .bg(t.surface)
              .text_size(10.5)
              .text_color(t.dim)
              .child(`${filtered.length} / 200 条上限`),
          ),
      )
      .child(
        div()
          .id("archive-browser-scroll")
          .flex_1()
          .min_h(0)
          .w_full()
          .overflow_y_scrollbar()
          .child(
            v_flex()
              .p(8)
              .gap(2)
              .when(!shownList.length, (el) =>
                el.child(
                  div()
                    .p(16)
                    .text_color(t.dim)
                    .child(this.query ? "没有匹配的 Herdr 归档" : "暂无已归档会话"),
                ),
              )
              .children(
                shownList.map((rec, idx) => {
                  const row = formatShelfRow(rec);
                  const selected = idx === clampedIdx;
                  return h_flex()
                    .id(`ab-row-${rec.id}`)
                    .h(38)
                    .px(10)
                    .gap(9)
                    .rounded(8)
                    .items_center()
                    .cursor_pointer()
                    .when(selected, (el) => el.bg(t.selected))
                    .hover((s) => s.bg(t.hover))
                    .on_click((_e, cx) => this.triggerRestoreFromUi(rec.id, cx))
                    .child(drawAgentIcon(row.agent, 16, t))
                    .child(
                      v_flex()
                        .flex_1()
                        .min_w(0)
                        .gap(1)
                        .child(div().truncate().font_medium().child(row.primaryText))
                        .child(
                          div()
                            .truncate()
                            .text_size(11)
                            .text_color(t.dim)
                            .child(
                              [row.secondaryText, rec.terminals?.[0]?.cwd]
                                .filter(Boolean)
                                .join(" · "),
                            ),
                        ),
                    )
                    .when(row.canPreview, (el) =>
                      el.child(
                        h_flex()
                          .id(`ab-prev-${rec.id}`)
                          .h(24)
                          .px(8)
                          .items_center()
                          .rounded(6)
                          .border_1()
                          .border_color(t.border)
                          .bg(t.surface)
                          .text_size(11)
                          .text_color(t.muted)
                          .hover((s) => s.bg(t.hover).text_color(t.foreground))
                          .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
                          .on_click((_e, cx) => {
                            cx.stop_propagation();
                            this.openPreviewDialog(rec.id);
                          })
                          .child("查看对话"),
                      ),
                    )
                    .child(
                      h_flex()
                        .id(`ab-rest-${rec.id}`)
                        .h(24)
                        .px(9)
                        .items_center()
                        .rounded(6)
                        .bg(t.solid)
                        .text_color(t.solid_foreground)
                        .text_size(11)
                        .child("恢复"),
                    )
                    .child(
                      div()
                        .id(`ab-del-${rec.id}`)
                        .p(4)
                        .rounded(5)
                        .text_color(t.dim)
                        .hover((s) => s.bg(t.raised).text_color(t.foreground))
                        .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
                        .on_click((_e, cx) => {
                          cx.stop_propagation();
                          this.discardFromUi(rec.id, cx);
                        })
                        .child(svg("mods/workspace-chrome/x.svg").size(12)),
                    );
                }),
              )
              .when(page.remaining > 0, (el) =>
                el.child(
                  h_flex()
                    .id("ab-load-more")
                    .mt(4)
                    .h(30)
                    .px(12)
                    .items_center()
                    .justify_center()
                    .rounded(7)
                    .border_1()
                    .border_color(t.border)
                    .cursor_pointer()
                    .text_size(11.5)
                    .text_color(t.muted)
                    .hover((s) => s.bg(t.hover).text_color(t.foreground))
                    .on_click((_e, cx) => {
                      this.browserLimit += BROWSER_PAGE;
                      cx.notify();
                    })
                    .child(`加载更多 · 已显示 ${shownList.length}/${filtered.length}`),
                ),
              ),
          ),
      )
      .child(
        h_flex()
          .h(32)
          .px(14)
          .items_center()
          .justify_between()
          .border_t(1)
          .border_color(t.border)
          .text_size(11)
          .text_color(t.dim)
          .child("↑↓ 选择 · Enter 恢复会话 · 自动保留最近 200 条")
          .when(this.archives.length > 0, (el) =>
            el.child(
              h_flex()
                .gap(6)
                .items_center()
                .child(
                  div()
                    .id("ab-clear-30d")
                    .px(7)
                    .py(2)
                    .rounded(5)
                    .cursor_pointer()
                    .text_color(this.confirmClearKind === "30d" ? t.blocked : t.muted)
                    .hover((s) => s.bg(t.hover).text_color(t.foreground))
                    .on_click((_e, cx) => this.clearArchivesFromBrowser("30d", cx))
                    .child(
                      this.confirmClearKind === "30d" ? "再点确认清理30天前" : "清理30天前",
                    ),
                )
                .child(
                  div()
                    .id("ab-clear-all")
                    .px(7)
                    .py(2)
                    .rounded(5)
                    .cursor_pointer()
                    .text_color(this.confirmClearKind === "all" ? t.blocked : t.muted)
                    .hover((s) => s.bg(t.hover).text_color(t.foreground))
                    .on_click((_e, cx) => this.clearArchivesFromBrowser("all", cx))
                    .child(this.confirmClearKind === "all" ? "再点确认清空全部" : "清空全部"),
                ),
            ),
          ),
      );
  }

  renderPreview() {
    const t = theme();
    const rec = this.previewArchive;
    const msgs = this.previewMessages;
    const row = rec ? formatShelfRow(rec) : null;

    return v_flex()
      .id("archive-preview")
      .track_focus(this.handle)
      .size_full()
      .min_h(0)
      .rounded(10)
      .bg(t.popover)
      .text_color(t.foreground)
      .text_size(12.5)
      .on_key_down((e, cx) => {
        if (e.key === "escape") {
          const ov = props()?.overlay;
          if (ov) closeOverlay(ov);
          cx.stop_propagation();
        }
      })
      .child(
        h_flex()
          .h(46)
          .px(16)
          .gap(10)
          .flex_none()
          .items_center()
          .border_b(1)
          .border_color(t.border)
          .child(drawAgentIcon(row?.agent || "shell", 16, t))
          .child(
            v_flex()
              .flex_1()
              .min_w(0)
              .child(div().font_semibold().truncate().child(row?.primaryText || "对话预览"))
              .when(Boolean(row?.secondaryText), (el) =>
                el.child(div().text_size(11).text_color(t.dim).truncate().child(row.secondaryText)),
              ),
          )
          .when(Boolean(rec?.id), (el) =>
            el.child(
              h_flex()
                .id("preview-restore-btn")
                .h(28)
                .px(12)
                .items_center()
                .rounded(7)
                .bg(t.solid)
                .text_color(t.solid_foreground)
                .text_size(12)
                .font_medium()
                .cursor_pointer()
                .hover((s) => s.opacity(0.9))
                .on_click((_e, cx) => this.triggerRestoreFromUi(rec.id, cx))
                .child("恢复此会话"),
            ),
          ),
      )
      .child(
        div()
          .id("archive-preview-scroll")
          .flex_1()
          .min_h(0)
          .w_full()
          .overflow_y_scrollbar()
          .child(
            v_flex()
              .p(14)
              .gap(10)
              .when(Boolean(this.previewError), (el) =>
                el.child(div().text_color(t.blocked).child(`读取对话失败：${this.previewError}`)),
              )
              .when(!this.previewError && msgs === null, (el) =>
                el.child(div().text_color(t.dim).child("正在加载归档对话记录…")),
              )
              .when(!this.previewError && Array.isArray(msgs) && msgs.length === 0, (el) =>
                el.child(div().text_color(t.dim).child("暂无可展示的对话消息记录")),
              )
              .children(
                (msgs || []).slice(-120).map((m, i) => {
                  if (m.role === "tool") {
                    return div()
                      .px(10)
                      .py(5)
                      .rounded(6)
                      .bg(t.surface)
                      .border_1()
                      .border_color(t.border)
                      .font_family(settings().font_family ?? "JetBrains Mono")
                      .text_size(10.5)
                      .text_color(t.dim)
                      .truncate()
                      .child(`▸ ${String(m.text || "").split("\n")[0]}`);
                  }
                  const isUser = m.role === "user";
                  return v_flex()
                    .gap(4)
                    .when(isUser, (el) => el.px(10).py(8).rounded(8).bg(t.raised))
                    .child(
                      div()
                        .text_size(10.5)
                        .font_semibold()
                        .text_color(isUser ? t.accent : t.muted)
                        .child(isUser ? "你" : AGENT_ICONS[row?.agent]?.name || "智能体"),
                    )
                    .child(
                      div()
                        .text_size(12.5)
                        .text_color(t.foreground)
                        .child(TextView.markdown(`arch-msg-${i}`, m.text || "").selectable()),
                    );
                }),
              ),
          ),
      );
  }

  confirmYes() {
    const p = props() ?? {};
    if (p.overlay) closeOverlay(p.overlay);
    if (p.confirmCommand) run(p.confirmCommand);
  }

  confirmCancel() {
    const p = props() ?? {};
    if (p.overlay) closeOverlay(p.overlay);
  }

  renderConfirm() {
    const t = theme();
    const p = props() ?? {};
    const warnings = Array.isArray(p.warnings) ? p.warnings : [];

    const btn = (id, label, bg, fg, borderCol, onClick) =>
      h_flex()
        .id(id)
        .h(30)
        .px(14)
        .items_center()
        .rounded(7)
        .border_1()
        .border_color(borderCol)
        .bg(bg)
        .text_color(fg)
        .text_size(12)
        .font_medium()
        .cursor_pointer()
        .hover((s) => s.opacity(0.9))
        .on_click(onClick)
        .child(label);

    return v_flex()
      .id("archive-confirm")
      .track_focus(this.handle)
      .size_full()
      .min_h(0)
      .p(18)
      .gap(12)
      .rounded(10)
      .bg(t.popover)
      .text_color(t.foreground)
      .text_size(12.5)
      .on_key_down((e, cx) => {
        if (e.key === "enter") this.confirmYes();
        else if (e.key === "escape") this.confirmCancel();
        else return;
        cx.stop_propagation();
      })
      .child(
        h_flex()
          .items_center()
          .justify_between()
          .child(
            div()
              .text_size(14.5)
              .font_semibold()
              .truncate()
              .child(p.title || "确认关闭并归档活跃终端？"),
          )
          .child(div().text_size(11).text_color(t.dim).child("Esc")),
      )
      .child(
        div()
          .text_size(12)
          .text_color(t.muted)
          .child("会话将自动保存到左侧「已归档」以便随时恢复，以下正在运行的任务将被终止："),
      )
      .child(
        div()
          .id("archive-confirm-list")
          .flex_1()
          .min_h(0)
          .w_full()
          .overflow_y_scrollbar()
          .rounded(8)
          .border_1()
          .border_color(t.border)
          .bg(t.surface)
          .p(8)
          .child(
            v_flex()
              .gap(6)
              .children(
                warnings.map((w, idx) =>
                  v_flex()
                    .id(`warn-${idx}`)
                    .gap(2)
                    .child(
                      h_flex()
                        .gap(6)
                        .items_center()
                        .child(
                          div()
                            .px(5)
                            .py(1)
                            .rounded(4)
                            .bg(t.raised)
                            .text_size(10.5)
                            .text_color(t.accent)
                            .child(w.address || "终端"),
                        )
                        .child(div().flex_1().min_w(0).truncate().font_medium().child(w.reason || "活跃进程")),
                    )
                    .when(Boolean(w.title), (el) =>
                      el.child(div().text_size(11).text_color(t.dim).truncate().child(w.title)),
                    ),
                ),
              ),
          ),
      )
      .child(
        h_flex()
          .justify_end()
          .gap(8)
          .child(btn("archive-cancel", "取消", t.raised, t.foreground, t.border, () => this.confirmCancel()))
          .child(
            btn("archive-yes", "确认归档", t.solid, t.solid_foreground, t.solid, () =>
              this.confirmYes(),
            ),
          ),
      );
  }

  render() {
    const m = (props() ?? {}).mode || this.mode;
    if (m === "shelf") return this.renderShelf();
    if (m === "browser") return this.renderBrowser();
    if (m === "preview") return this.renderPreview();
    if (m === "confirm") return this.renderConfirm();
    return div().size(0);
  }
}
