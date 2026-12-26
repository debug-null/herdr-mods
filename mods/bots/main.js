// Bots at the top of the sidebar: who they are, what each is doing, and the
// side tasks it sent out. A click shows the bot's own terminal. Also the
// "new bot" and "import from Orca" dialogs.

import { View, div, svg, image } from "gpui-kit";
import { v_flex, h_flex, InputState, Input } from "gpui-base";
import {
  agents,
  appHome,
  checking,
  closeOverlay,
  exec,
  focused,
  hc,
  layout,
  machines,
  nextCommand,
  notify,
  openOverlay,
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
  BOTS_SPACES_KEY,
  BOTS_VERSION_KEY,
  BOT_AGENT_CATALOG,
  BOT_PALETTE,
  SHELF,
  SHELF_NODE_ID,
  agentLeft,
  avatarIconPath,
  botView,
  formatElapsed,
  hexWithAlpha,
  homeTerminal,
  mascotPath,
  shelfHeight,
} from "./helpers.js";
import { BotSettings } from "./settings.js";

const BOT_CLI = () => `${appHome()}/bots/bot`;

function shQuote(val) {
  return `'${String(val ?? "").replace(/'/g, `'\\''`)}'`;
}

async function runBotCli(subargs, stdinText = null) {
  const argvPart = ["python3", BOT_CLI(), ...subargs].map(shQuote).join(" ");
  const cmd = stdinText !== null ? `printf %s ${shQuote(stdinText)} | ${argvPart}` : argvPart;
  const r = await exec("sh", ["-lc", cmd], { timeout: 20000 });
  if (r.code !== 0) {
    throw new Error((r.stderr || r.stdout || "").trim() || `herdr-bot exit ${r.code}`);
  }
  const out = String(r.stdout || "").trim();
  return out ? JSON.parse(out) : {};
}

function findNode(node, id) {
  if (node?.id === id) return node;
  for (const child of node?.children ?? []) {
    const hit = findNode(child, id);
    if (hit) return hit;
  }
  return null;
}

const isSidebarNarrow = () => (findNode(layout(), "sidebar")?.size?.px ?? Infinity) < 160;

function renderBotAvatar(avatar, size, t, accent = t.accent, radius = 9) {
  const mp = mascotPath(avatar);
  if (mp) {
    return div()
      .size(size)
      .flex_none()
      .rounded(radius)
      .overflow_hidden()
      .bg(t.surface)
      .border_1()
      .border_color(t.border)
      .child(image(mp).w(size - 2).h(size - 2).rounded(radius - 1));
  }
  return div()
    .size(size)
    .flex_none()
    .flex()
    .items_center()
    .justify_center()
    .rounded(radius)
    .bg(hexWithAlpha(accent, "22"))
    .border_1()
    .border_color(hexWithAlpha(accent, "52"))
    .child(svg(avatarIconPath(avatar)).size(Math.round(size * 0.5)).text_color(accent));
}

function renderOverlayAvatar(avatar, size, t, accent = t.accent, radius = 8) {
  const mp = mascotPath(avatar);
  if (mp) {
    return div()
      .size(size)
      .flex_none()
      .flex()
      .items_center()
      .justify_center()
      .rounded(radius)
      .overflow_hidden()
      .bg(hexWithAlpha(accent, "22"))
      .border_1()
      .border_color(hexWithAlpha(accent, "48"))
      .child(svg("mods/bots/icons/bot.svg").size(Math.round(size * 0.55)).text_color(accent));
  }
  return renderBotAvatar(avatar, size, t, accent, radius);
}

const TONE = {
  needs: (t) => t.blocked,
  working: (t) => t.working,
  waiting: (t) => t.muted,
  done: (t) => t.done,
  idle: (t) => t.dim,
  off: (t) => t.dim,
};

const stop = (_e, cx) => cx.stop_propagation();

export default class BotsShelfView extends View {
  init(_props, cx) {
    const p = props() ?? {};
    this.mode = p.mode || "shelf";
    if (this.mode === "settings") {
      this.settings = new BotSettings();
      this.settings.init(cx);
      return;
    }

    if (this.mode === "import") {
      this.handle = cx.focus_handle();
      this.orcaBots = [];
      this.loadingOrca = true;
      this.orcaError = null;
      this.importingId = null;
      this.importingAll = false;
      this.shown = false;
      if (checking()) return;
      this.handle.focus();
      cx.timer.after(16, (cx) => {
        this.shown = true;
        cx.notify();
      });
      this.loadOrca(cx);
      return;
    }

    if (this.mode === "create") {
      this.handle = cx.focus_handle();
      this.templates = [];
      this.selectedTpl = "chief";
      this.selectedAgent = "opencode";
      this.selectedMachine = null;
      this.selectedColor = BOT_PALETTE[0];
      this.customTypedName = false;
      this.creating = false;
      this.shown = false;
      this.nameFocused = false;
      this.nameInput = InputState.new({ placeholder: "给你的 Bot 起个名字（如：幕僚长）", value: "幕僚长" });
      this.nameInput.on("focus", (_e, cx) => {
        this.nameFocused = true;
        cx.notify();
      });
      this.nameInput.on("blur", (_e, cx) => {
        this.nameFocused = false;
        cx.notify();
      });
      this.nameInput.on("change", (_e, cx) => {
        this.customTypedName = true;
        cx.notify();
      });
      this.nameInput.on("submit", (_e, cx) => {
        cx.stop_propagation();
        this.submitCreate(cx);
      });
      if (checking()) return;
      this._openedAt = Date.now();
      this.handle.focus();
      cx.timer.after(16, (cx) => {
        this.shown = true;
        cx.notify();
      });
      cx.timer.after(45, () => this.nameInput?.focus());
      this.loadBundle(cx, true);
      cx.timer.every(250, () => {
        const closedAt = Number(shared("bots.close_create") || 0);
        if (closedAt > this._openedAt) {
          const ov = props()?.overlay;
          if (ov) closeOverlay(ov);
        }
      });
      cx.spawn(async () => {
        for (;;) {
          const cmd = String((await nextCommand()) || "").trim();
          if (cmd === "close-create") {
            const ov = props()?.overlay;
            if (ov) closeOverlay(ov);
          }
        }
      });
      return;
    }

    this.bots = [];
    this.hot = null;
    this.opening = null;
    this._seenVer = -1;
    this._lastPx = -1;
    this.shelfOpen = localStorage.getItem("bots.shelf.open") !== "false";
    if (checking()) return;

    this.loadBundle(cx, false);
    cx.timer.every(600, (cx) => {
      const ver = shared(BOTS_VERSION_KEY) || 0;
      if (ver !== this._seenVer) {
        this._seenVer = ver;
        this.loadBundle(cx, false);
      }
      this.publishSpaces();
      this.syncShelfHeight();
    });
    // Minutes on side tasks, and the session each bot would resume.
    cx.timer.every(30000, (cx) => cx.notify());
    cx.timer.every(60000, () => runBotCli(["sync"]).catch(() => {}));
    cx.spawn(async () => {
      for (;;) this.handleCommand(await nextCommand(), cx);
    });
  }

  loadBundle(cx, isModal) {
    cx.spawn(async (cx) => {
      try {
        const data = await runBotCli(["bundle", "--json"]);
        if (isModal) this.templates = data.templates || [];
        else this.bots = data.bots || [];
        cx.notify();
      } catch (e) {
        if (!isModal && !this.bots.length) this.loadError = String(e?.message || e);
        cx.notify();
      }
    });
  }

  /** Bots have their own place here, so the Spaces and Agents lists leave them out. */
  publishSpaces() {
    const map = {};
    for (const tm of terminals()) {
      const id = tm.labels?.["herdr.bot"];
      if (id && tm.state === "live" && tm.labels["herdr.space"]) map[id] = tm.labels["herdr.space"];
    }
    if (JSON.stringify(shared(BOTS_SPACES_KEY) ?? {}) !== JSON.stringify(map)) setShared(BOTS_SPACES_KEY, map);
  }

  syncShelfHeight() {
    if (this.mode !== "shelf" || checking()) return;
    const node = findNode(layout(), SHELF_NODE_ID);
    const all = terminals();
    const px = shelfHeight({
      open: this.shelfOpen,
      narrow: isSidebarNarrow(),
      taskCounts: this.bots.map((bot) => botView(bot, { terminals: all }).tasks.length),
    });
    if (node && this._lastPx !== px && node.size?.px !== px) run("layout.resize", { id: SHELF_NODE_ID, px });
    this._lastPx = px;
  }

  handleCommand(raw, cx) {
    const cmd = String(raw || "").trim();
    if (cmd === "bump") this.loadBundle(cx, false);
    else if (cmd === "new") this.openCreateModal();
    else if (cmd === "import") this.openImportModal();
    else if (cmd === "open" || cmd === "") {
      const all = terminals();
      const bot = this.bots.find((b) => botView(b, { terminals: all }).tone === "needs") || this.bots[0];
      if (bot) this.openBot(bot, cx);
      else this.openCreateModal();
    } else {
      const id = /^chat-(.+)$/.exec(cmd)?.[1];
      // A bot made a moment ago may not be in the list yet.
      const bot = this.bots.find((b) => b.id === id) || (id && { id, name: id });
      if (bot) this.openBot(bot, cx);
    }
  }

  /** Its terminal in the middle, what it is up to on the right. */
  openBot(bot, cx) {
    const show = (space, tab) => {
      if (space) run("space.select", { id: space });
      if (tab) run("tab.select", { id: tab });
      this.publishSpaces();
      // After the tab bar has restored this space's own panel.
      cx.timer.after(120, () => {
        run("layout.select", { stack: "panel-body", child: "bot-inspector" });
        run("layout.show", { id: "panel" });
      });
    };
    const term = homeTerminal(terminals(), bot.id);
    if (term && !agentLeft(term)) return show(term.labels["herdr.space"], term.labels["herdr.tab"]);
    if (this.opening) return;
    this.opening = bot.id;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const made = await runBotCli(["open", bot.id, "--focus"]);
        show(made.space, made.tab);
      } catch (e) {
        notify({ title: `${bot.name}没能启动`, body: String(e?.message || e), level: "error", timeout: 6000 });
      }
      this.opening = null;
      cx.notify();
    });
  }

  closeTask(task, cx) {
    if (task.state !== "done" && this.confirmClose !== task.address) {
      this.confirmClose = task.address;
      cx.timer.after(2600, (cx) => {
        if (this.confirmClose === task.address) this.confirmClose = null;
        cx.notify();
      });
      return cx.notify();
    }
    this.confirmClose = null;
    hc(["kill", task.address]).catch(() => {});
    cx.notify();
  }

  toggleShelf(cx) {
    if (!this.bots.length) return this.openCreateModal();
    this.shelfOpen = !this.shelfOpen;
    localStorage.setItem("bots.shelf.open", String(this.shelfOpen));
    this.syncShelfHeight();
    cx.notify();
  }

  openCreateModal() {
    if (this._createOverlayId) {
      closeOverlay(this._createOverlayId);
      this._createOverlayId = null;
    }
    this._createOverlayId = openOverlay({
      mod: "bots",
      kind: "dialog",
      frame: "none",
      width: 536,
      height: 496,
      props: { mode: "create" },
    });
  }

  openImportModal() {
    if (this._importOverlayId) {
      closeOverlay(this._importOverlayId);
      this._importOverlayId = null;
    }
    this._importOverlayId = openOverlay({
      mod: "bots",
      kind: "dialog",
      frame: "none",
      width: 520,
      height: 470,
      props: { mode: "import" },
    });
  }

  loadOrca(cx) {
    cx.spawn(async (cx) => {
      try {
        const items = await runBotCli(["orca-list", "--json"]);
        this.orcaBots = Array.isArray(items) ? items : [];
        this.loadingOrca = false;
        this.orcaError = null;
      } catch (e) {
        this.loadingOrca = false;
        this.orcaError = String(e?.message || e);
      }
      cx.notify();
    });
  }

  importOrcaItem(item, cx, force = false) {
    if (!item || this.importingId || this.importingAll) return;
    this.importingId = item.id;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const args = ["import-orca", item.id, "--json", ...(force ? ["--force"] : [])];
        const res = await runBotCli(args);
        this.importingId = null;
        const created = res?.bot;
        setShared(BOTS_VERSION_KEY, Date.now());
        if (created?.id) {
          notify({
            title: `已导入「${created.name}」`,
            body: "SOUL.md、MEMORY.md、memory/ 与 skills/ 已复制到 Herdr 工作目录",
            level: "success",
            timeout: 3000,
          });
          const ov = props()?.overlay;
          if (ov) closeOverlay(ov);
          run(`bots.chat-${created.id}`);
        } else {
          this.loadOrca(cx);
          cx.notify();
        }
      } catch (e) {
        this.importingId = null;
        notify({ title: "导入失败", body: String(e?.message || e), level: "error", timeout: 4200 });
        cx.notify();
      }
    });
  }

  importAllOrca(cx) {
    if (this.importingAll || this.importingId) return;
    this.importingAll = true;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const res = await runBotCli(["import-orca-all", "--json"]);
        const importedCount = (Array.isArray(res) ? res : []).filter((x) => x.imported).length;
        this.importingAll = false;
        setShared(BOTS_VERSION_KEY, Date.now());
        this.loadOrca(cx);
        this.loadBundle(cx, false);
        if (importedCount > 0) {
          notify({
            title: `已导入 ${importedCount} 个 Bot`,
            body: "内容已复制到 ~/.config/herdr-app/bots/，可在左侧 Bots 列表查看",
            level: "success",
            timeout: 3400,
          });
        } else {
          notify({
            title: "没有新的 Bot 需要导入",
            body: "~/.orca/bots 中的 Bot 已全部同步",
            level: "info",
            timeout: 2600,
          });
        }
      } catch (e) {
        this.importingAll = false;
        notify({ title: "批量导入失败", body: String(e?.message || e), level: "error", timeout: 4200 });
      }
      cx.notify();
    });
  }

  pickTemplate(tpl, cx) {
    this.selectedTpl = tpl.id;
    this.selectedAgent = tpl.default_agent || "opencode";
    this.selectedColor = tpl.color || BOT_PALETTE[0];
    if (!this.customTypedName || !this.nameInput.value().trim()) {
      this.nameInput.set_value(tpl.name);
      this.customTypedName = false;
    }
    cx.notify();
  }

  submitCreate(cx) {
    if (this.creating) return;
    const rawName = (this.nameInput?.value() || "").trim();
    if (!rawName) {
      this.nameInput?.focus();
      return;
    }
    this.creating = true;
    cx.notify();

    const tpl = this.templates.find((x) => x.id === this.selectedTpl);
    const args = [
      "create",
      "--name",
      rawName,
      "--template",
      this.selectedTpl,
      "--agent",
      this.selectedAgent,
      "--color",
      this.selectedColor,
      ...(tpl?.avatar ? ["--avatar", tpl.avatar] : []),
      ...(this.selectedMachine ? ["--machine", this.selectedMachine] : []),
      "--json",
    ];

    cx.spawn(async (cx) => {
      try {
        const created = await runBotCli(args);
        setShared(BOTS_VERSION_KEY, Date.now());
        const ov = props()?.overlay;
        if (ov) closeOverlay(ov);
        if (created?.id) {
          run(`bots.chat-${created.id}`);
        }
      } catch (e) {
        this.creating = false;
        notify({ title: "创建 Bot 失败", body: String(e?.message || e), level: "error" });
        cx.notify();
      }
    });
  }

  // ---------- Import from ~/.orca/bots Modal Render ----------

  renderImportModal() {
    const t = theme();
    const rows = this.orcaBots.map((item) => {
      const importing = this.importingId === item.id;
      const importedId = item.imported_bot_id;
      const busy = importing || this.importingAll;
      const label = importing
        ? "导入中…"
        : importedId
          ? "重新同步"
          : "导入";
      return h_flex()
        .id(`orca-item-${item.id}`)
        .px(10)
        .py(8)
        .gap(9)
        .rounded(9)
        .bg(t.surface)
        .border_1()
        .border_color(t.border)
        .items_center()
        .child(renderOverlayAvatar(item.avatar || "mascot:N1", 32, t, t.accent, 8))
        .child(
          v_flex()
            .flex_1()
            .min_w(0)
            .gap(2)
            .child(
              h_flex()
                .gap(6)
                .items_center()
                .child(div().font_semibold().text_size(12.5).text_color(t.foreground).truncate().child(item.name))
                .child(div().text_size(10.5).text_color(t.dim).child(item.id))
                .child(
                  div()
                    .px(5)
                    .py(0.5)
                    .rounded(4)
                    .bg(t.raised)
                    .border_1()
                    .border_color(t.border)
                    .text_size(10)
                    .text_color(t.muted)
                    .child(item.agent || "opencode"),
                ),
            )
            .child(
              div()
                .text_size(11)
                .text_color(t.dim)
                .truncate()
                .child(
                  `${(item.skills || []).length ? `${(item.skills || []).length} 个技能 · ` : ""}${
                    (item.memoryFiles || []).length
                      ? `${(item.memoryFiles || []).length} 个记忆文件 · `
                      : ""
                  }${item.hasSoul ? "SOUL.md 就绪" : "无 SOUL.md"}`,
                ),
            ),
        )
        .when(Boolean(importedId), (el) =>
          el.child(
            div()
              .px(7)
              .py(2)
              .rounded(99)
              .bg(hexWithAlpha(t.done || "#10B981", "20"))
              .text_size(10.5)
              .font_medium()
              .text_color(t.done || "#10B981")
              .child("已导入"),
          ),
        )
        .child(
          h_flex()
            .id(`orca-import-${item.id}`)
            .h(28)
            .px(10)
            .flex_none()
            .items_center()
            .rounded(7)
            .bg(importedId ? t.raised : t.solid)
            .text_color(importedId ? t.muted : t.solid_foreground)
            .border_1()
            .border_color(importedId ? t.border : t.solid)
            .text_size(11.5)
            .font_medium()
            .cursor_pointer()
            .when(!busy, (el) =>
              el
                .hover((s) => s.opacity(0.9))
                .on_click((_e, cx) => this.importOrcaItem(item, cx, Boolean(importedId))),
            )
            .when(busy, (el) => el.opacity(0.6))
            .child(label),
        );
    });

    const body = this.loadingOrca
      ? v_flex()
          .py(28)
          .items_center()
          .gap(8)
          .child(svg("mods/workspace-chrome/spinner.svg").size(16).text_color(t.accent).spin(900))
          .child(div().text_size(12).text_color(t.dim).child("正在扫描 ~/.orca/bots…"))
      : this.orcaError
        ? v_flex()
            .py(24)
            .items_center()
            .gap(8)
            .child(
              div()
                .text_size(12)
                .text_color(t.blocked)
                .child(`读取 ~/.orca/bots 失败：${this.orcaError}`),
            )
            .child(
              h_flex()
                .id("orca-retry-btn")
                .h(28)
                .px(10)
                .items_center()
                .rounded(7)
                .bg(t.raised)
                .border_1()
                .border_color(t.border)
                .text_size(11.5)
                .cursor_pointer()
                .on_click((_e, cx) => {
                  this.loadingOrca = true;
                  this.orcaError = null;
                  cx.notify();
                  this.loadOrca(cx);
                })
                .child("重试"),
            )
        : rows.length === 0
          ? v_flex()
              .py(28)
              .items_center()
              .gap(4)
              .child(div().text_size(12.5).font_medium().text_color(t.muted).child("未在 ~/.orca/bots 下找到可导入的 Bot"))
              .child(div().text_size(11.5).text_color(t.dim).child("可先用「新建」创建一个 Herdr Bot"))
          : v_flex()
              .flex_1()
              .min_h(0)
              .gap(6)
              .overflow_y_scrollbar()
              .children(rows);

    const card = v_flex()
      .id("bot-import-card")
      .relative()
      .flex_1()
      .min_h(0)
      .w_full()
      .rounded(13)
      .bg(t.popover)
      .border_1()
      .border_color(t.border)
      .overflow_hidden()
      .shadow_lg()
      .text_color(t.foreground)
      .text_size(12.5)
      .top(this.shown ? 0 : 7)
      .opacity(this.shown ? 1 : 0)
      .transition("opacity", { duration: 160, easing: "ease-out" })
      .spring("top", { response: 170, damping: 0.9 })
      .child(
        h_flex()
          .px(18)
          .pt(15)
          .pb(11)
          .items_center()
          .justify_between()
          .border_b(1)
          .border_color(t.border)
          .child(
            h_flex()
              .gap(9)
              .items_center()
              .child(
                div()
                  .size(26)
                  .flex()
                  .items_center()
                  .justify_center()
                  .rounded(7)
                  .bg(hexWithAlpha(t.accent, "22"))
                  .child(svg("mods/bots/icons/arrow-down.svg").size(14).text_color(t.accent)),
              )
              .child(div().text_size(14.5).font_semibold().child("从 ~/.orca/bots 导入")),
          )
          .child(
            div()
              .id("bot-import-close")
              .size(24)
              .flex()
              .items_center()
              .justify_center()
              .rounded(6)
              .cursor_pointer()
              .text_color(t.dim)
              .hover((s) => s.bg(t.hover).text_color(t.foreground))
              .on_click(() => {
                const ov = props()?.overlay;
                if (ov) closeOverlay(ov);
              })
              .child(svg("mods/workspace-chrome/x.svg").size(12)),
          ),
      )
      .child(
        v_flex()
          .flex_1()
          .min_h(0)
          .px(18)
          .py(12)
          .gap(10)
          .child(
            div()
              .text_size(11.5)
              .text_color(t.dim)
              .child(
                "读取 ~/.orca/bots 下已有的 Bot，复制其 SOUL.md、MEMORY.md、memory/ 与 skills/ 到 ~/.config/herdr-app/bots/；绝不改动 Orca 原目录。",
              ),
          )
          .child(body),
      )
      .child(
        h_flex()
          .h(46)
          .px(18)
          .items_center()
          .justify_between()
          .border_t(1)
          .border_color(t.border)
          .bg(t.chrome)
          .child(div().text_size(11).text_color(t.dim).child(rows.length ? `共 ${rows.length} 个 Orca Bot` : ""))
          .child(
            h_flex()
              .gap(8)
              .child(
                h_flex()
                  .id("orca-import-all-btn")
                  .h(30)
                  .px(11)
                  .items_center()
                  .rounded(7)
                  .border_1()
                  .border_color(t.border)
                  .bg(t.raised)
                  .text_size(12)
                  .cursor_pointer()
                  .hover((s) => s.bg(t.hover))
                  .when(!this.loadingOrca && !this.importingAll && this.orcaBots.length > 0, (el) =>
                    el.on_click((_e, cx) => this.importAllOrca(cx)),
                  )
                  .when(this.importingAll, (el) => el.opacity(0.6))
                  .child(this.importingAll ? "正在导入…" : "全部导入"),
              )
              .child(
                h_flex()
                  .id("orca-import-done-btn")
                  .h(30)
                  .px(12)
                  .items_center()
                  .rounded(7)
                  .bg(t.solid)
                  .text_color(t.solid_foreground)
                  .text_size(12)
                  .font_medium()
                  .cursor_pointer()
                  .on_click(() => {
                    const ov = props()?.overlay;
                    if (ov) closeOverlay(ov);
                  })
                  .child("完成"),
              ),
          ),
      );

    return v_flex()
      .id("bot-import-overlay")
      .track_focus(this.handle)
      .size_full()
      .p(8)
      .on_key_down((e, cx) => {
        if (e.key === "escape") {
          cx.stop_propagation();
          const ov = props()?.overlay;
          if (ov) closeOverlay(ov);
        }
      })
      .child(card);
  }

  // ---------- Create Modal Render ----------

  renderCreateModal() {
    const t = theme();
    const tpls = this.templates.length
      ? this.templates
      : [
          { id: "chief", name: "幕僚长", tagline: "统筹多项目进展、拆解方案与把关", avatar: "crown", color: "#3B82F6", default_agent: "opencode" },
          { id: "engineer", name: "研发助手", tagline: "代码实现、Bug 定位与自动化测试", avatar: "code", color: "#10B981", default_agent: "claude" },
          { id: "inspector", name: "代码巡检员", tagline: "只读代码审查、安全隐患与日志诊断", avatar: "shield", color: "#D97706", default_agent: "devin" },
          { id: "custom", name: "自定义助手", tagline: "从空白人设打造专属长期搭档", avatar: "bot", color: "#8B5CF6", default_agent: "opencode" },
        ];
    const knownMachines = machines();

    const tplCard = (tpl) => {
      const on = this.selectedTpl === tpl.id;
      const accent = tpl.color || t.accent;
      return h_flex()
        .id(`tpl-${tpl.id}`)
        .flex_1()
        .min_w(0)
        .p(10)
        .gap(9)
        .rounded(9)
        .items_center()
        .cursor_pointer()
        .bg(on ? hexWithAlpha(accent, "16") : t.surface)
        .border_1()
        .border_color(on ? accent : t.border)
        .hover((s) => s.bg(on ? hexWithAlpha(accent, "1E") : t.hover))
        .on_click((_e, cx) => this.pickTemplate(tpl, cx))
        .child(
          div()
            .size(30)
            .flex_none()
            .flex()
            .items_center()
            .justify_center()
            .rounded(8)
            .bg(hexWithAlpha(accent, "24"))
            .border_1()
            .border_color(hexWithAlpha(accent, "55"))
            .child(svg(avatarIconPath(tpl.avatar)).size(15).text_color(accent)),
        )
        .child(
          v_flex()
            .flex_1()
            .min_w(0)
            .gap(2)
            .child(div().text_size(12.5).font_semibold().text_color(t.foreground).truncate().child(tpl.name))
            .child(div().text_size(10.8).text_color(t.dim).truncate().child(tpl.tagline)),
        );
    };

    const rows = [];
    for (let i = 0; i < tpls.length; i += 2) {
      rows.push(
        h_flex()
          .gap(8)
          .children(tpls.slice(i, i + 2).map(tplCard)),
      );
    }

    const card = v_flex()
      .id("bot-create-card")
      .relative()
      .flex_1()
      .min_h(0)
      .w_full()
      .rounded(13)
      .bg(t.popover)
      .border_1()
      .border_color(t.border)
      .overflow_hidden()
      .shadow_lg()
      .text_color(t.foreground)
      .text_size(12.5)
      .top(this.shown ? 0 : 7)
      .opacity(this.shown ? 1 : 0)
      .transition("opacity", { duration: 160, easing: "ease-out" })
      .spring("top", { response: 170, damping: 0.9 })
      .child(
        h_flex()
          .px(18)
          .pt(15)
          .pb(11)
          .items_center()
          .justify_between()
          .border_b(1)
          .border_color(t.border)
          .child(
            h_flex()
              .gap(9)
              .items_center()
              .child(
                div()
                  .size(26)
                  .flex()
                  .items_center()
                  .justify_center()
                  .rounded(7)
                  .bg(hexWithAlpha(this.selectedColor, "22"))
                  .child(svg("mods/bots/icons/bot.svg").size(14).text_color(this.selectedColor)),
              )
              .child(div().text_size(14.5).font_semibold().child("新建常驻个人 Bot")),
          )
          .child(
            div()
              .id("bot-create-close")
              .size(24)
              .flex()
              .items_center()
              .justify_center()
              .rounded(6)
              .cursor_pointer()
              .text_color(t.dim)
              .hover((s) => s.bg(t.hover).text_color(t.foreground))
              .on_click(() => {
                const ov = props()?.overlay;
                if (ov) closeOverlay(ov);
              })
              .child(svg("mods/workspace-chrome/x.svg").size(12)),
          ),
      )
      .child(
        v_flex()
          .flex_1()
          .min_h(0)
          .px(18)
          .py(14)
          .gap(13)
          .overflow_y_scrollbar()
          .child(
            v_flex()
              .gap(6)
              .child(div().text_size(11.5).font_medium().text_color(t.muted).child("选择角色模板"))
              .children(rows),
          )
          .child(
            h_flex()
              .gap(10)
              .items_center()
              .child(
                v_flex()
                  .flex_1()
                  .gap(5)
                  .child(div().text_size(11.5).font_medium().text_color(t.muted).child("显示名称"))
                  .child(
                    h_flex()
                      .h(33)
                      .px(10)
                      .items_center()
                      .rounded(8)
                      .bg(t.background)
                      .border_1()
                      .border_color(this.nameFocused ? this.selectedColor : t.input)
                      .child(
                        Input.new(this.nameInput)
                          .flex_1()
                          .min_w(0)
                          .h_full()
                          .text_size(12.5)
                          .text_color(t.foreground),
                      ),
                  ),
              )
              .child(
                v_flex()
                  .gap(5)
                  .child(div().text_size(11.5).font_medium().text_color(t.muted).child("标识色彩"))
                  .child(
                    h_flex()
                      .h(33)
                      .gap(6)
                      .items_center()
                      .children(
                        BOT_PALETTE.map((col, idx) =>
                          div()
                            .id(`bcol-${idx}`)
                            .size(this.selectedColor === col ? 20 : 17)
                            .rounded(99)
                            .bg(col)
                            .cursor_pointer()
                            .when(this.selectedColor === col, (el) =>
                              el.border(2).border_color(t.foreground),
                            )
                            .on_click((_e, cx) => {
                              this.selectedColor = col;
                              cx.notify();
                            }),
                        ),
                      ),
                  ),
              ),
          )
          .child(
            v_flex()
              .gap(5)
              .child(div().text_size(11.5).font_medium().text_color(t.muted).child("运行机器（跨机支持）"))
              .child(
                h_flex()
                  .gap(6)
                  .children(
                    (knownMachines.length ? knownMachines : [{ name: null, layout: "ready" }]).map(
                      (m) => {
                        const mName = m.name ?? null;
                        const active = this.selectedMachine === mName;
                        const online = m.layout === "ready";
                        const label = mName || "本机 (This Mac)";
                        return h_flex()
                          .id(`bmach-${mName || "local"}`)
                          .h(28)
                          .px(10)
                          .gap(6)
                          .items_center()
                          .rounded(7)
                          .cursor_pointer()
                          .border_1()
                          .border_color(active ? this.selectedColor : t.border)
                          .bg(active ? hexWithAlpha(this.selectedColor, "18") : t.surface)
                          .hover((s) => s.bg(t.hover))
                          .on_click((_e, cx) => {
                            this.selectedMachine = mName;
                            cx.notify();
                          })
                          .child(
                            div()
                              .size(6)
                              .rounded(99)
                              .bg(online ? t.done || "#10B981" : t.dim),
                          )
                          .child(
                            div()
                              .text_size(11.5)
                              .text_color(active ? t.foreground : t.muted)
                              .child(label),
                          );
                      },
                    ),
                  ),
              ),
          )
          .child(
            v_flex()
              .gap(5)
              .child(div().text_size(11.5).font_medium().text_color(t.muted).child("底层驱动 Agent"))
              .child(
                h_flex()
                  .gap(6)
                  .overflow_x_scrollbar()
                  .children(
                    BOT_AGENT_CATALOG.map((ag) => {
                      const on = this.selectedAgent === ag.id;
                      return h_flex()
                        .id(`bag-${ag.id}`)
                        .h(29)
                        .px(10)
                        .gap(6)
                        .flex_none()
                        .items_center()
                        .rounded(7)
                        .cursor_pointer()
                        .border_1()
                        .border_color(on ? this.selectedColor : t.border)
                        .bg(on ? hexWithAlpha(this.selectedColor, "18") : t.surface)
                        .hover((s) => s.bg(t.hover))
                        .on_click((_e, cx) => {
                          this.selectedAgent = ag.id;
                          cx.notify();
                        })
                        .child(
                          ag.tint
                            ? svg(ag.icon).size(13.5).text_color(t.foreground)
                            : image(ag.icon).w(13.5).h(13.5),
                        )
                        .child(
                          div()
                            .text_size(11.5)
                            .font_medium()
                            .text_color(on ? t.foreground : t.muted)
                            .child(ag.name),
                        );
                    }),
                  ),
              ),
          ),
      )
      .child(
        h_flex()
          .h(46)
          .px(18)
          .items_center()
          .justify_between()
          .border_t(1)
          .border_color(t.border)
          .bg(t.chrome)
          .child(div().text_size(11).text_color(t.dim).child("独立 SOUL.md 与 MEMORY.md · 后台无痕常驻"))
          .child(
            h_flex()
              .gap(8)
              .child(
                h_flex()
                  .id("bot-create-cancel")
                  .h(30)
                  .px(12)
                  .items_center()
                  .rounded(7)
                  .border_1()
                  .border_color(t.border)
                  .bg(t.raised)
                  .text_size(12)
                  .cursor_pointer()
                  .hover((s) => s.bg(t.hover))
                  .on_click(() => {
                    const ov = props()?.overlay;
                    if (ov) closeOverlay(ov);
                  })
                  .child("取消"),
              )
              .child(
                h_flex()
                  .id("bot-create-submit")
                  .h(30)
                  .px(14)
                  .items_center()
                  .rounded(7)
                  .bg(t.solid)
                  .text_color(t.solid_foreground)
                  .text_size(12)
                  .font_medium()
                  .cursor_pointer()
                  .hover((s) => s.opacity(0.9))
                  .on_click((_e, cx) => this.submitCreate(cx))
                  .child(this.creating ? "正在创建…" : "创建并打开对话"),
              ),
          ),
      );

    return v_flex()
      .id("bot-create-overlay")
      .track_focus(this.handle)
      .size_full()
      .p(8)
      .on_key_down((e, cx) => {
        if (e.key === "escape") {
          cx.stop_propagation();
          const ov = props()?.overlay;
          if (ov) closeOverlay(ov);
        } else if (e.key === "enter" || e.keystroke === "cmd-enter") {
          cx.stop_propagation();
          this.submitCreate(cx);
        }
      })
      .child(card);
  }

  // ---------- Shelf ----------

  iconButton(id, icon, tooltip, t, onClick, size = 24) {
    return div()
      .id(id)
      .size(size)
      .flex_none()
      .flex()
      .items_center()
      .justify_center()
      .rounded(6)
      .cursor_pointer()
      .text_color(t.dim)
      .tooltip(tooltip)
      .hover((s) => s.bg(t.hover).text_color(t.foreground))
      .on_mouse_down("left", stop)
      .on_click((_e, cx) => {
        cx.stop_propagation();
        onClick(cx);
      })
      .child(svg(`mods/bots/icons/${icon}.svg`).size(13));
  }

  onHover(el, key) {
    return el.on_hover((on, cx) => {
      if (on) this.hot = key;
      else if (this.hot === key) this.hot = null;
      cx.notify();
    });
  }

  renderBot(bot, view, t, activeSpace, activeTerm) {
    const key = `bot-${bot.id}`;
    const opening = this.opening === bot.id;
    const space = view.term?.labels?.["herdr.space"];
    const here = Boolean(space && space === activeSpace);
    const onHome = here && !view.tasks.some((k) => k.address === activeTerm);
    const accent = bot.color || t.accent;
    const loud = view.tone === "needs" || view.tone === "done";

    const row = h_flex()
        .id(key)
        .h(SHELF.row - 2)
        .mb(2)
        .flex_none()
        .px(8)
        .gap(10)
        .rounded(8)
        .items_center()
        .cursor_pointer()
        .when(onHome, (el) => el.bg(t.selected))
        .when(!onHome, (el) => el.hover((s) => s.bg(t.hover)))
        .on_click((_e, cx) => this.openBot(bot, cx))
      .child(
        div()
          .flex_none()
          .when(view.tone === "off" && !opening, (el) => el.opacity(0.55))
          .child(renderBotAvatar(bot.avatar, 28, t, accent, 8)),
      )
      .child(
        v_flex()
          .flex_1()
          .min_w(0)
          .gap(1)
          .child(div().truncate().text_size(13).font_medium().text_color(t.foreground).child(bot.name))
          .child(
            div()
              .w_full()
              .truncate()
              .text_size(11.5)
              .text_color(opening ? t.muted : loud ? TONE[view.tone](t) : view.tone === "working" ? t.foreground : t.muted)
              .child(opening ? "正在启动" : view.text),
          ),
      )
      .when((opening || view.tone === "working"), (el) =>
        el.child(svg("mods/workspace-chrome/spinner.svg").size(12).mx(6).flex_none().text_color(t.working).spin(900)),
      )
      .when(loud, (el) => el.child(div().size(7).mx(8).flex_none().rounded(4).bg(TONE[view.tone](t))));

    return v_flex()
      .id(`${key}-group`)
      .flex_none()
      .child(row)
      .children(view.tasks.map((task) => this.renderTask(task, t, task.address === activeTerm)));
  }

  renderTask(task, t, active) {
    const key = `task-${task.address}`;
    const hot = this.hot === key;
    const confirming = this.confirmClose === task.address;
    const note = confirming
      ? "再点一次停止"
      : task.state === "needs"
        ? task.trust ? "等你信任目录" : "等你处理"
        : task.state === "done"
          ? task.reported ? "已回报" : "已停下"
          : formatElapsed(task.startedMs);
    return this.onHover(
      h_flex()
        .id(key)
        .h(SHELF.task - 2)
        .mb(2)
        .ml(22)
        .pl(12)
        .pr(4)
        .gap(8)
        .flex_none()
        .rounded(7)
        .items_center()
        .cursor_pointer()
        .when(active, (el) => el.bg(t.selected))
        .when(!active, (el) => el.hover((s) => s.bg(t.hover)))
        .tooltip(task.cwd)
        .on_click(() => run("agent.focus", { terminal: task.address })),
      key,
    )
      .child(
        task.state === "working"
          ? svg("mods/workspace-chrome/spinner.svg").size(11).flex_none().text_color(t.working).spin(900)
          : task.state === "done"
            ? svg("mods/bots/icons/check.svg").size(12).flex_none().text_color(task.reported ? t.done : t.dim)
            : div().size(7).mx(2).flex_none().rounded(4).bg(t.blocked),
      )
      .child(
        div()
          .flex_1()
          .min_w(0)
          .truncate()
          .text_size(12)
          .text_color(active || task.state !== "done" ? t.foreground : t.muted)
          .child(task.title),
      )
      .when(!hot || confirming, (el) =>
        el.child(
          div()
            .flex_none()
            .pr(4)
            .text_size(11)
            .text_color(confirming || task.state === "needs" ? t.blocked : t.dim)
            .child(note),
        ),
      )
      .when(hot, (el) =>
        el.child(this.iconButton(`${key}-x`, "x", task.state === "done" ? "关闭支线" : "停止支线", t, (cx) => this.closeTask(task, cx), 20)),
      );
  }

  render() {
    if (this.mode === "settings") return this.settings.render();
    if (this.mode === "create") return this.renderCreateModal();
    if (this.mode === "import") return this.renderImportModal();

    const t = theme();
    const all = terminals();
    const views = this.bots.map((bot) => ({ bot, view: botView(bot, { terminals: all, agents: agents(), bots: this.bots }) }));
    const needs = views.filter((x) => x.view.tone === "needs").length;

    if (isSidebarNarrow()) {
      return h_flex()
        .id("bots-rail")
        .size_full()
        .bg(t.chrome)
        .items_center()
        .justify_center()
        .cursor_pointer()
        .hover((s) => s.bg(t.hover))
        .tooltip(needs ? `${needs} 个 Bot 等你处理` : "Bots")
        .on_click((_e, cx) => this.handleCommand("open", cx))
        .child(svg("mods/bots/icons/bot.svg").size(15).text_color(needs ? t.blocked : t.muted));
    }

    const space = spaces().find((s) => s.active);
    return v_flex()
      .id("bots-shelf")
      .size_full()
      .min_h(0)
      .bg(t.chrome)
      .border_b(1)
      .border_color(t.border)
      .child(
        this.onHover(
          h_flex()
            .id("bots-shelf-header")
            .h(SHELF.header)
            .pl(16)
            .pr(8)
            .gap(4)
            .flex_none()
            .items_center()
            .cursor_pointer()
            .on_click((_e, cx) => this.toggleShelf(cx)),
          "header",
        )
          .child(div().text_size(12).text_color(this.hot === "header" ? t.foreground : t.muted).child("Bots"))
          .when(this.bots.length > 0, (el) =>
            el.child(
              svg(`mods/bots/icons/chevron-${this.shelfOpen ? "down" : "right"}.svg`)
                .size(11)
                .text_color(this.hot === "header" ? t.muted : t.dim),
            ),
          )
          .child(div().flex_1())
          .when(!this.shelfOpen && needs > 0, (el) =>
            el.child(div().pr(4).text_size(11).text_color(t.blocked).child(`${needs} 个等你`)),
          )
          .child(this.iconButton("bots-import-btn", "arrow-down", "从 Orca 导入", t, () => this.openImportModal()))
          .child(this.iconButton("bots-new-btn", "plus", "新建 Bot", t, () => this.openCreateModal())),
      )
      .when(this.shelfOpen && views.length > 0, (el) =>
        el.child(
          v_flex()
            .id("bots-shelf-list")
            .flex_1()
            .min_h(0)
            .px(8)
            .overflow_y_scrollbar()
            .mode("always")
            .children(views.map(({ bot, view }) => this.renderBot(bot, view, t, space?.id, focused()?.terminal))),
        ),
      );
  }
}
