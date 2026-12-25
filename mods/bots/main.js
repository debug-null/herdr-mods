// Top-left Bots Sidebar Shelf + Spring-Animated New-Bot Creation Modal.
// Mounted right below `brand` at the very top of `layouts/scm.json` sidebar.

import { View, div, svg, image } from "gpui-kit";
import { v_flex, h_flex, InputState, Input } from "gpui-base";
import {
  agents,
  appHome,
  checking,
  closeOverlay,
  exec,
  hc,
  layout,
  machines,
  nextCommand,
  notify,
  openOverlay,
  props,
  readTextFile,
  run,
  setShared,
  settings,
  shared,
  spaces,
  terminals,
  theme,
  writeTextFile,
} from "herdr";
import {
  BOTS_PREV_PANEL_KEY,
  BOTS_UI_KEY,
  BOTS_VERSION_KEY,
  BOT_AGENT_CATALOG,
  BOT_PALETTE,
  SHELF_NODE_ID,
  arrangeSidebarBots,
  avatarIconPath,
  computeBotsShelfPx,
  deriveBotRuntimeState,
  hexWithAlpha,
  mascotPath,
  normalizeBotUi,
} from "./helpers.js";
import { createBotRuntime, findBotTerminal } from "./runtime.js";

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

function botSubChats(bot) {
  return (bot?.chats || []).filter((c) => !c.is_home);
}

function countExpandedSubRows(bots, expandedIds) {
  let total = 0;
  for (const bot of bots || []) {
    if (expandedIds?.has(bot.id)) total += botSubChats(bot).length;
  }
  return total;
}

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
      .child(image(mp).w(size).h(size));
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

export default class BotsShelfView extends View {
  init(_props, cx) {
    const p = props() ?? {};
    this.mode = p.mode || "shelf";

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
    this.templates = [];
    this.hoveredList = false;
    this.hotId = null;
    this.overHeader = false;
    this.lastOrderIds = [];
    this._seenVer = -1;
    this._lastPx = -1;
    this._loadedOnce = false;
    this._prevPanel = shared(BOTS_PREV_PANEL_KEY) || null;
    this._lastLayoutKey = "";
    this._lastUiV = -1;
    this.expandedIds = new Set();
    try {
      const rawExpanded = JSON.parse(localStorage.getItem("bots.expanded") ?? "[]");
      if (Array.isArray(rawExpanded)) {
        for (const id of rawExpanded) if (typeof id === "string") this.expandedIds.add(id);
      }
    } catch {}
    try {
      const saved = localStorage.getItem("bots.shelf.open");
      this.shelfOpen = saved == null ? true : saved === "true";
    } catch {
      this.shelfOpen = true;
    }

    if (checking()) return;

    this.runtime = createBotRuntime({
      run,
      exec,
      hc,
      terminals,
      spaces,
      agents,
      appHome,
      readTextFile,
      writeTextFile,
    });

    this.quickInput = InputState.new({ placeholder: "给 Bot 发消息…" });
    this.quickInput.on("submit", (_e, cx) => {
      cx.stop_propagation();
      this.sendQuickMessage(cx);
    });
    this.sendingQuick = false;

    this.loadBundle(cx, false);
    cx.timer.every(600, (cx) => {
      const ver = shared(BOTS_VERSION_KEY) || 0;
      if (ver !== this._seenVer) {
        this._seenVer = ver;
        this.loadBundle(cx, false);
      } else {
        this.syncShelfHeight();
      }
    });
    cx.timer.every(140, (cx) => this.tickLayout(cx));
    cx.timer.every(15000, (cx) => {
      this.loadBundle(cx, false);
      this.syncPeers(cx);
    });

    cx.spawn(async () => {
      for (;;) {
        const cmd = await nextCommand();
        this.handleCommand(cmd, cx);
      }
    });
  }

  // ---------- Shared Bot workspace state & layout orchestration ----------

  getUi() {
    return normalizeBotUi(shared(BOTS_UI_KEY));
  }

  setUi(patch) {
    const next = { ...this.getUi(), ...patch, v: Date.now() };
    setShared(BOTS_UI_KEY, next);
    return normalizeBotUi(next);
  }

  persistExpanded() {
    try {
      localStorage.setItem("bots.expanded", JSON.stringify([...this.expandedIds]));
    } catch {}
  }

  toggleExpand(botId, cx) {
    if (this.expandedIds.has(botId)) this.expandedIds.delete(botId);
    else this.expandedIds.add(botId);
    this.persistExpanded();
    this.syncShelfHeight();
    if (cx) cx.notify();
  }

  selectBot(botId, chatId, cx) {
    if (!botId) return;
    const bot = this.bots.find((b) => b.id === botId);
    const cur = this.getUi();
    const sameBot = cur.active && cur.botId === botId;
    let targetChat = chatId || (sameBot && cur.chatId ? cur.chatId : null);
    if (!targetChat && bot) {
      targetChat =
        (bot.chats || []).find((c) => c.id === bot.active_chat_id)?.id ||
        bot.active_chat?.id ||
        bot.chats?.[0]?.id ||
        `home-${bot.id}`;
    }
    if (!targetChat && sameBot) targetChat = cur.chatId;
    const next = {
      ...cur,
      active: true,
      botId,
      chatId: targetChat || (sameBot ? cur.chatId : `home-${botId}`),
      tab: sameBot ? cur.tab : "home",
      soulSub: sameBot ? cur.soulSub : "soul",
      soulEdit: sameBot ? cur.soulEdit : false,
      surface: sameBot ? cur.surface : "chat",
      rightOpen: sameBot ? cur.rightOpen !== false : true,
      spaceId: sameBot ? cur.spaceId : null,
      v: Date.now(),
    };
    this.expandedIds.add(botId);
    this.persistExpanded();
    if (!this.shelfOpen) {
      this.shelfOpen = true;
      try {
        localStorage.setItem("bots.shelf.open", "true");
      } catch {}
    }
    setShared(BOTS_UI_KEY, next);
    this._lastUiV = next.v;
    this._lastLayoutKey = `${next.active ? 1 : 0}|${next.rightOpen !== false ? 1 : 0}`;
    this.syncShelfHeight();
    this.activateBotChat(bot, next.chatId, cx);
    if (cx) cx.notify();
  }

  /**
   * Show a chat as a REAL Herdr terminal: the bot owns a space, the chat owns a
   * tab in it, and the agent runs in that tab's terminal.
   */
  activateBotChat(bot, chatId, cx) {
    if (!bot) return;
    const chat =
      (bot.chats || []).find((c) => c.id === chatId) ||
      (bot.chats || []).find((c) => c.id === bot.active_chat_id) ||
      (bot.chats || [])[0];
    if (!chat) {
      notify({
        title: `${bot.name} 还没有可用话题`,
        body: "请先在右侧面板新建一个话题",
        level: "warn",
        timeout: 3000,
      });
      return;
    }
    cx?.spawn(async (cx) => {
      try {
        const made = await this.runtime.activateChat({ bot, chat });
        const cur = this.getUi();
        const patched = this.setUi({
          chatId: chat.id,
          spaceId: made.spaceId || cur.spaceId,
        });
        this._lastUiV = patched.v;
        this._lastLayoutKey = `1|${patched.rightOpen !== false ? 1 : 0}`;
        this.applyLayout(patched, true);
        setShared(BOTS_VERSION_KEY, Date.now());
        this.loadBundle(cx, false);
        this.syncPeers(cx);
      } catch (e) {
        notify({
          title: "启动 Bot 终端失败",
          body: String(e?.message || e),
          level: "error",
          timeout: 5000,
        });
      }
      cx.notify();
    });
  }

  /** Herdr's own message passing: `hc send` into the bot's live terminal. */
  sendQuickMessage(cx) {
    const text = (this.quickInput?.value() || "").trim();
    if (!text) return;
    const ui = this.getUi();
    const bot = this.bots.find((b) => b.id === ui.botId);
    if (!bot) {
      notify({ title: "请先选择一个 Bot", level: "info", timeout: 2200 });
      return;
    }
    const chat =
      (bot.chats || []).find((c) => c.id === ui.chatId) ||
      (bot.chats || []).find((c) => c.id === bot.active_chat_id) ||
      (bot.chats || [])[0];
    if (!chat) return;
    this.sendingQuick = true;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        await this.runtime.sendToChat({ bot, chat, text });
        this.quickInput.set_value("");
        notify({
          title: `已发送给 ${bot.name}`,
          body: text.length > 40 ? `${text.slice(0, 40)}…` : text,
          level: "success",
          timeout: 2400,
        });
      } catch (e) {
        notify({
          title: "发送失败",
          body: String(e?.message || e),
          level: "error",
          timeout: 5000,
        });
      }
      this.sendingQuick = false;
      cx.notify();
    });
  }

  /** Refresh every bot's PEERS.md so agents can message each other. */
  syncPeers(cx) {
    if (!this.bots?.length) return;
    cx.spawn(async () => {
      try {
        await this.runtime.syncPeers(this.bots);
      } catch {}
    });
  }

  exitBot(cx) {
    const cur = this.getUi();
    if (!cur.active) return;
    const next = this.setUi({ active: false });
    this._lastUiV = next.v;
    this._lastLayoutKey = `0|1`;
    this.applyLayout(next, true);
    if (cx) cx.notify();
  }

  ensureHiddenNode(id, wantHidden) {
    const n = findNode(layout(), id);
    if (!n) return;
    if (Boolean(n.hidden) !== Boolean(wantHidden)) {
      run(wantHidden ? "layout.hide" : "layout.show", { id });
    }
  }

  /** Quick-send box: sends through Herdr's own `hc send` into the bot terminal. */
  renderQuickSend(t, ui) {
    const bot = this.bots.find((b) => b.id === ui?.botId);
    if (!bot) return null;
    const live = findBotTerminal(terminals(), bot.id, ui.chatId);
    const addr = live?.address || null;
    return h_flex()
      .id("bots-quick-send")
      .flex_none()
      .px(8)
      .pb(6)
      .pt(2)
      .gap(6)
      .items_center()
      .border_t(1)
      .border_color(t.border)
      .child(
        h_flex()
          .flex_1()
          .min_w(0)
          .h(26)
          .px(8)
          .gap(6)
          .items_center()
          .rounded(7)
          .border_1()
          .border_color(t.border)
          .bg(t.raised)
          .child(
            svg("mods/bots/icons/terminal.svg")
              .size(12)
              .flex_none()
              .text_color(addr ? t.accent : t.dim),
          )
          .child(
            div()
              .flex_1()
              .min_w(0)
              .child(
                Input.new(this.quickInput).w_full().text_size(11.5),
              ),
          ),
      )
      .child(
        div()
          .id("bots-quick-send-btn")
          .size(26)
          .flex()
          .items_center()
          .justify_center()
          .rounded(7)
          .bg(t.solid)
          .text_color(t.solid_foreground)
          .cursor_pointer()
          .hover((s) => s.opacity(0.88))
          .tooltip(`通过 hc send 发送到 ${bot.name} 的真实终端`)
          .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
          .on_click((_e, cx) => {
            cx.stop_propagation();
            this.sendQuickMessage(cx);
          })
          .child(svg("mods/bots/icons/arrow-up.svg").size(12)),
      );
  }

  applyLayout(ui, _force = false) {
    if (checking()) return;
    const norm = normalizeBotUi(ui);
    // The bot's terminal lives in the normal terminal surface: never hide it.
    const botSpaceActive = this.isBotSpaceActive(norm);
    if (botSpaceActive) {
      if (!this._prevPanel) {
        const panel = findNode(layout(), "panel");
        const pbody = findNode(layout(), "panel-body");
        if (panel || pbody) {
          this._prevPanel = {
            shown: Boolean(panel && !panel.hidden),
            active: pbody?.active || "files",
            px: Number(panel?.size?.px || 368),
          };
          setShared(BOTS_PREV_PANEL_KEY, this._prevPanel);
        }
      }
      const pbody = findNode(layout(), "panel-body");
      if (pbody && pbody.active !== "bot-inspector") {
        run("layout.select", { stack: "panel-body", child: "bot-inspector" });
      }
      const panel = findNode(layout(), "panel");
      if (panel) {
        const px = Number(panel.size?.px || 0);
        if (Math.abs(px - 398) > 0.5) run("layout.resize", { id: "panel", px: 398 });
        if (norm.rightOpen !== false) {
          if (panel.hidden) run("layout.show", { id: "panel" });
        } else if (!panel.hidden) {
          run("layout.hide", { id: "panel" });
        }
      }
    } else {
      if (this._prevPanel) {
        const prev = this._prevPanel;
        const panel = findNode(layout(), "panel");
        const pbody = findNode(layout(), "panel-body");
        if (panel) {
          const px = Number(panel.size?.px || 0);
          const wantPx = Number(prev.px || 368);
          if (Math.abs(px - wantPx) > 0.5) run("layout.resize", { id: "panel", px: wantPx });
          if (
            prev.shown &&
            prev.active &&
            prev.active !== "bot-inspector" &&
            pbody &&
            pbody.active !== prev.active
          ) {
            run("layout.select", { stack: "panel-body", child: prev.active });
          }
          if (prev.shown) {
            if (panel.hidden) run("layout.show", { id: "panel" });
          } else if (!panel.hidden) {
            run("layout.hide", { id: "panel" });
          }
        }
        this._prevPanel = null;
        setShared(BOTS_PREV_PANEL_KEY, null);
      }
    }
  }

  /** True when the shown space is the selected bot's own space. */
  isBotSpaceActive(ui) {
    if (!ui?.active || !ui?.botId || !ui?.spaceId) return false;
    const activeSpace = spaces().find((s) => s.active)?.id ?? null;
    if (!activeSpace) return false;
    if (activeSpace === ui.spaceId) return true;
    // Remote ids are shown as `<machine>/<id>`; the bot may store the local id.
    const local = activeSpace.includes("/") ? activeSpace.split("/").slice(1).join("/") : activeSpace;
    return local === ui.spaceId;
  }

  tickLayout(cx) {
    const ui = this.getUi();
    const botSpaceActive = this.isBotSpaceActive(ui);
    const key = `${botSpaceActive ? 1 : 0}|${ui.rightOpen !== false ? 1 : 0}`;
    if (key !== this._lastLayoutKey) {
      this._lastLayoutKey = key;
      this.applyLayout(ui, true);
    }
    if (ui.active && ui.botId) {
      const bot = this.bots.find((b) => b.id === ui.botId);
      if (bot && bot.chats && bot.chats.length && ui.chatId && !bot.chats.some((c) => c.id === ui.chatId)) {
        const fallback =
          bot.chats.find((c) => c.id === bot.active_chat_id)?.id || bot.chats[0].id;
        if (fallback && fallback !== ui.chatId) {
          this.setUi({ chatId: fallback });
          cx.notify();
        }
      }
    }
    if (ui.v !== this._lastUiV) {
      this._lastUiV = ui.v;
      cx.notify();
    }
  }

  handleCommand(raw, cx) {
    const cmd = String(raw || "").trim();
    if (!cmd) return;
    if (cmd === "bump") {
      setShared(BOTS_VERSION_KEY, Date.now());
      this.loadBundle(cx, false);
    } else if (cmd === "activate") {
      const ui = this.getUi();
      const bot = this.bots.find((b) => b.id === ui.botId);
      if (bot) this.activateBotChat(bot, ui.chatId, cx);
    } else if (cmd === "new") {
      this.openCreateModal();
    } else if (cmd === "import") {
      this.openImportModal();
    } else if (cmd === "close-create") {
      setShared("bots.close_create", Date.now());
      if (this._createOverlayId) {
        closeOverlay(this._createOverlayId);
        this._createOverlayId = null;
      }
    } else if (cmd === "open") {
      if (this.bots.length) {
        const cur = this.getUi();
        const pick = this.bots.find((b) => b.id === cur.botId) || this.bots[0];
        this.selectBot(pick.id, null, cx);
      } else {
        this.openCreateModal();
      }
    } else if (cmd === "exit") {
      this.exitBot(cx);
    } else if (cmd === "right") {
      const ui = this.getUi();
      if (!ui.active) return;
      const next = this.setUi({ rightOpen: ui.rightOpen === false });
      this.applyLayout(next, true);
      this._lastUiV = next.v;
      this._lastLayoutKey = `1|${next.rightOpen !== false ? 1 : 0}`;
      cx.notify();
    } else if (cmd.startsWith("tab:")) {
      const tab = cmd.slice("tab:".length);
      const ui = this.getUi();
      if (!ui.active) return;
      const next = this.setUi({ tab, rightOpen: true });
      this.applyLayout(next, true);
      this._lastUiV = next.v;
      this._lastLayoutKey = `1|1`;
      cx.notify();
    } else if (cmd.startsWith("surface:")) {
      const surface = cmd.slice("surface:".length) === "terminal" ? "terminal" : "chat";
      const ui = this.getUi();
      if (!ui.active) return;
      this.setUi({ surface });
      cx.notify();
    } else if (cmd.startsWith("sub:")) {
      const soulSub = ["soul", "memory", "skills"].includes(cmd.slice(4))
        ? cmd.slice(4)
        : "soul";
      const ui = this.getUi();
      if (!ui.active) return;
      const next = this.setUi({ tab: "soul", soulSub, soulEdit: false, rightOpen: true });
      this.applyLayout(next, true);
      this._lastUiV = next.v;
      this._lastLayoutKey = "1|1";
      cx.notify();
    } else if (cmd === "soul-edit:on" || cmd === "soul-edit:off") {
      const ui = this.getUi();
      if (!ui.active) return;
      const next = this.setUi({
        tab: "soul",
        soulSub: "soul",
        soulEdit: cmd.endsWith(":on"),
        rightOpen: true,
      });
      this.applyLayout(next, true);
      this._lastUiV = next.v;
      this._lastLayoutKey = "1|1";
      cx.notify();
    } else if (cmd.startsWith("send:")) {
      const text = cmd.slice(5).trim();
      if (!text) return;
      this.quickInput.set_value(text);
      this.sendQuickMessage(cx);
    } else if (cmd.startsWith("topic:")) {
      const chatId = cmd.slice(6).trim();
      const ui = this.getUi();
      if (!chatId) return;
      const bot = this.bots.find((b) => b.id === ui.botId) || this.bots[0];
      if (bot) this.selectBot(bot.id, chatId, cx);
    } else if (cmd.startsWith("chat-")) {
      this.selectBot(cmd.slice("chat-".length), null, cx);
    }
  }

  loadBundle(cx, isModal) {
    this._loadSeq = (this._loadSeq || 0) + 1;
    const seq = this._loadSeq;
    cx.spawn(async (cx) => {
      try {
        const data = await runBotCli(["bundle", "--json"]);
        if (seq !== this._loadSeq) return;
        if (Array.isArray(data.templates) && data.templates.length) {
          this.templates = data.templates;
        }
        if (!isModal && Array.isArray(data.bots)) {
          const prevCount = this.bots.length;
          this.bots = data.bots;
          this._loadedOnce = true;
          const grew = data.bots.length > prevCount;
          if (grew && !this.shelfOpen) {
            this.shelfOpen = true;
            try {
              localStorage.setItem("bots.shelf.open", "true");
            } catch {}
          }
          const ui = this.getUi();
          if (ui.active && ui.botId) {
            if (!data.bots.some((b) => b.id === ui.botId)) {
              const next = this.setUi({ active: false, botId: null, chatId: null });
              this._lastUiV = next.v;
              this._lastLayoutKey = `0|1`;
              this.applyLayout(next, true);
            } else {
              this.expandedIds.add(ui.botId);
              this.persistExpanded();
            }
          }
          this._lastPx = -1;
          this.syncShelfHeight();
          if (cx) cx.notify();
        } else if (cx) {
          cx.notify();
        }
      } catch {}
    });
  }

  syncShelfHeight() {
    if (this.mode !== "shelf" || checking()) return;
    const node = findNode(layout(), SHELF_NODE_ID);
    if (!node) return;
    const subRows = countExpandedSubRows(this.bots, this.expandedIds);
    const ui = this.getUi();
    const wantPx = computeBotsShelfPx({
      open: this.shelfOpen,
      count: this.bots.length,
      subRows,
      collapsedRail: isSidebarNarrow(),
      quickSend: Boolean(ui.active && ui.botId),
    });
    if (this._lastPx !== wantPx && node.size?.px !== wantPx) {
      this._lastPx = wantPx;
      run("layout.resize", { id: SHELF_NODE_ID, px: wantPx });
    }
  }

  toggleShelf(cx) {
    if (!this.bots.length) {
      this.openCreateModal();
      return;
    }
    this.shelfOpen = !this.shelfOpen;
    try {
      localStorage.setItem("bots.shelf.open", String(this.shelfOpen));
    } catch {}
    this._lastPx = -1;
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
          const cur = this.getUi();
          this.expandedIds.add(created.id);
          this.persistExpanded();
          const next = {
            ...cur,
            active: true,
            botId: created.id,
            chatId:
              created.active_chat_id ||
              created.active_chat?.id ||
              `home-${created.id}`,
            tab: "home",
            surface: "chat",
            rightOpen: true,
            spaceId: spaces().find((s) => s.active)?.id ?? null,
            v: Date.now(),
          };
          setShared(BOTS_UI_KEY, next);
          this._lastUiV = next.v;
          this._lastLayoutKey = `1|1`;
          this.applyLayout(next, true);
          this.loadBundle(cx, false);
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

  openBotChat(botId, cx = null) {
    if (!botId) return;
    setShared("bots.close_create", Date.now());
    if (this._createOverlayId) {
      closeOverlay(this._createOverlayId);
      this._createOverlayId = null;
    }
    this.selectBot(botId, null, cx);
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
          this.openBotChat(created.id, cx);
          this.loadBundle(cx, false);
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

  // ---------- Top-Left Shelf Render (Orca-style 48px cards + nested subthreads) ----------

  renderBotRow({ bot, state }, t, ui) {
    const hot = this.hotId === bot.id;
    const accent = bot.color || "#3B82F6";
    const selected = Boolean(ui?.active && ui?.botId === bot.id);
    const subs = botSubChats(bot);
    const expanded = this.expandedIds.has(bot.id);

    const dotColor =
      state.status === "blocked"
        ? t.blocked || "#EF4444"
        : state.status === "working"
          ? t.working || accent
          : state.status === "unread"
            ? accent
            : state.status === "idle"
              ? t.done || "#10B981"
              : state.status === "offline"
                ? t.dim
                : null;

    const subColor =
      state.status === "blocked"
        ? t.blocked
        : state.status === "working"
          ? t.working || accent
          : state.status === "unread"
            ? t.foreground
            : state.status === "offline"
              ? t.dim
              : t.muted;

    const mainRow = h_flex()
      .id(`bot-row-${bot.id}`)
      .h(48)
      .min_h(48)
      .flex_none()
      .px(8)
      .py(4)
      .gap(9)
      .rounded(9)
      .items_center()
      .cursor_pointer()
      .when(selected, (el) => el.bg(t.selected))
      .when(!selected, (el) => el.hover((s) => s.bg(t.hover)))
      .on_hover((on, cx) => {
        if (on) this.hotId = bot.id;
        else if (this.hotId === bot.id) this.hotId = null;
        cx.notify();
      })
      .on_click((_e, cx) => this.selectBot(bot.id, null, cx))
      .child(
        div()
          .relative()
          .flex_none()
          .size(32)
          .child(renderBotAvatar(bot.avatar, 32, t, accent, 9))
          .when(Boolean(dotColor), (el) =>
            el.child(
              div()
                .absolute()
                .right(-2)
                .bottom(-2)
                .size(9)
                .rounded(99)
                .bg(dotColor)
                .border(2)
                .border_color(t.chrome),
            ),
          ),
      )
      .child(
        v_flex()
          .flex_1()
          .min_w(0)
          .gap(2)
          .child(
            h_flex()
              .gap(5)
              .items_center()
              .child(
                div()
                  .min_w(0)
                  .truncate()
                  .text_size(13)
                  .font_semibold()
                  .text_color(selected ? t.foreground : t.foreground)
                  .child(bot.name),
              )
              .when(Boolean(state.machine), (el) =>
                el.child(
                  div()
                    .flex_none()
                    .px(5)
                    .py(0.5)
                    .rounded(4)
                    .bg(t.raised)
                    .border_1()
                    .border_color(t.border)
                    .text_size(9.5)
                    .text_color(state.status === "offline" ? t.dim : t.muted)
                    .child(state.machine),
                ),
              )
              .when(Boolean(state.terminalAddr), (el) =>
                el.child(
                  div()
                    .flex_none()
                    .px(5)
                    .py(0.5)
                    .rounded(4)
                    .bg(t.raised)
                    .border_1()
                    .border_color(t.border)
                    .font_family(settings().font_family ?? "JetBrains Mono")
                    .text_size(9.5)
                    .text_color(t.dim)
                    .tooltip("该 Bot 的真实 Herdr 终端地址")
                    .child(state.terminalAddr),
                ),
              ),
          )
          .child(
            div()
              .w_full()
              .truncate()
              .text_size(11.5)
              .text_color(subColor)
              .child(state.subtitle || ""),
          ),
      )
      .child(
        v_flex()
          .flex_none()
          .items_end()
          .justify_center()
          .gap(1)
          .when(Boolean(state.ageText) || subs.length > 0, (el) =>
            el
              .when(Boolean(state.ageText), (e2) =>
                e2.child(div().text_size(10.5).text_color(t.dim).child(state.ageText)),
              )
              .when(subs.length > 0, (e2) =>
                e2.child(
                  div()
                    .id(`bot-fold-${bot.id}`)
                    .size(18)
                    .flex()
                    .items_center()
                    .justify_center()
                    .rounded(4)
                    .cursor_pointer()
                    .text_color(expanded || hot ? t.foreground : t.muted)
                    .hover((s) => s.bg(t.hover).text_color(t.foreground))
                    .tooltip(expanded ? "收起支线话题" : `展开 ${subs.length} 个支线话题`)
                    .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
                    .on_click((_e, cx) => {
                      cx.stop_propagation();
                      this.toggleExpand(bot.id, cx);
                    })
                    .child(
                      svg(
                        expanded
                          ? "mods/bots/icons/chevron-down.svg"
                          : "mods/bots/icons/chevron-right.svg",
                      ).size(12),
                    ),
                ),
              ),
          ),
      );

    const subsView =
      subs.length > 0 && expanded
        ? v_flex()
            .id(`bot-subs-${bot.id}`)
            .pl(22)
            .pr(4)
            .pb(2)
            .gap(1)
            .flex_none()
            .children(
              subs.map((c) => {
                const activeSub = selected && ui?.chatId === c.id;
                return h_flex()
                  .id(`bot-sub-${c.id}`)
                  .h(28)
                  .pl(9)
                  .pr(7)
                  .gap(7)
                  .rounded(7)
                  .items_center()
                  .cursor_pointer()
                  .border_l(1)
                  .border_color(activeSub ? t.accent : t.border)
                  .when(activeSub, (el) => el.bg(t.selected))
                  .when(!activeSub, (el) => el.hover((s) => s.bg(t.hover)))
                  .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
                  .on_click((_e, cx) => {
                    cx.stop_propagation();
                    this.selectBot(bot.id, c.id, cx);
                  })
                  .child(
                    svg(
                      c.is_home
                        ? "mods/bots/icons/house.svg"
                        : "mods/bots/icons/chats.svg",
                    )
                      .size(12.5)
                      .flex_none()
                      .text_color(activeSub ? t.accent : t.dim),
                  )
                  .child(
                    div()
                      .flex_1()
                      .min_w(0)
                      .truncate()
                      .text_size(12)
                      .when(activeSub, (el) => el.font_medium())
                      .text_color(activeSub ? t.foreground : t.muted)
                      .child(c.title || "支线话题"),
                  );
              }),
            )
        : null;

    return v_flex()
      .id(`bot-item-${bot.id}`)
      .flex_none()
      .gap(0)
      .child(mainRow)
      .when(Boolean(subsView), (el) => el.child(subsView));
  }

  render() {
    if ((props() ?? {}).mode === "create" || this.mode === "create") {
      return this.renderCreateModal();
    }
    if ((props() ?? {}).mode === "import" || this.mode === "import") {
      return this.renderImportModal();
    }

    const t = theme();
    const collapsed = isSidebarNarrow();
    const allTerms = terminals();
    const allAgents = agents();
    const allMachines = machines();
    const nowMs = Date.now();
    const ui = this.getUi();

    const withState = this.bots.map((bot) => ({
      bot,
      state: deriveBotRuntimeState(bot, {
        terminals: allTerms,
        agents: allAgents,
        machines: allMachines,
        nowMs,
      }),
    }));

    const arranged = arrangeSidebarBots(withState, {
      hovered: this.hoveredList,
      previousOrderIds: this.lastOrderIds,
    });
    if (!this.hoveredList) {
      this.lastOrderIds = arranged.map((x) => x.bot.id);
    }

    const urgentTotal = arranged.filter((x) => x.state.urgent >= 1).length;
    const attentionTotal = arranged.filter(
      (x) => x.state.status === "blocked" || x.state.status === "unread",
    ).length;

    if (collapsed) {
      return h_flex()
        .id("bots-rail")
        .size_full()
        .bg(t.chrome)
        .border_b(1)
        .border_color(t.border)
        .items_center()
        .justify_center()
        .gap(3)
        .cursor_pointer()
        .hover((s) => s.bg(t.hover))
        .tooltip(`Bots (${arranged.length})`)
        .on_click((_e, cx) => {
          if (arranged.length) this.selectBot(arranged[0].bot.id, null, cx);
          else this.openCreateModal();
        })
        .child(
          svg("mods/bots/icons/bot.svg")
            .size(14.5)
            .text_color(urgentTotal > 0 ? t.accent : t.muted),
        )
        .when(arranged.length > 0, (el) =>
          el.child(div().text_size(10.5).text_color(t.muted).child(String(arranged.length))),
        );
    }

    return v_flex()
      .id("bots-shelf")
      .size_full()
      .min_h(0)
      .bg(t.chrome)
      .border_b(1)
      .border_color(t.border)
      .text_size(12.5)
      .on_hover((on, cx) => {
        if (this.hoveredList !== on) {
          this.hoveredList = on;
          cx.notify();
        }
      })
      .child(
        h_flex()
          .id("bots-shelf-header")
          .h(36)
          .pl(12)
          .pr(8)
          .gap(5)
          .flex_none()
          .items_center()
          .cursor_pointer()
          .on_hover((on, cx) => {
            if (this.overHeader !== on) {
              this.overHeader = on;
              cx.notify();
            }
          })
          .on_click((_e, cx) => this.toggleShelf(cx))
          .child(
            div()
              .size(18)
              .flex()
              .items_center()
              .justify_center()
              .text_color(this.overHeader ? t.foreground : t.dim)
              .child(
                svg(
                  this.shelfOpen
                    ? "mods/bots/icons/chevron-down.svg"
                    : "mods/bots/icons/chevron-right.svg",
                ).size(12),
              ),
          )
          .child(
            div()
              .text_size(12)
              .font_semibold()
              .text_color(this.overHeader ? t.foreground : t.muted)
              .child("Bots"),
          )
          .child(div().flex_1())
          .child(div().text_size(11).text_color(t.dim).child(String(arranged.length)))
          .when(attentionTotal > 0, (el) =>
            el.child(
              div()
                .px(6)
                .py(0.5)
                .rounded(99)
                .bg(hexWithAlpha(t.accent, "24"))
                .text_size(10)
                .font_semibold()
                .text_color(t.accent)
                .child(`${attentionTotal} 需处理`),
            ),
          )
          .child(
            div()
              .id("bots-import-btn")
              .size(24)
              .flex()
              .items_center()
              .justify_center()
              .rounded(6)
              .cursor_pointer()
              .text_color(t.dim)
              .tooltip("从 ~/.orca/bots 导入现有 Bot")
              .hover((s) => s.bg(t.hover).text_color(t.foreground))
              .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
              .on_click((_e, cx) => {
                cx.stop_propagation();
                this.openImportModal();
              })
              .child(svg("mods/bots/icons/arrow-down.svg").size(13)),
          )
          .child(
            div()
              .id("bots-new-btn")
              .size(24)
              .flex()
              .items_center()
              .justify_center()
              .rounded(6)
              .cursor_pointer()
              .text_color(t.dim)
              .tooltip("新建常驻个人 Bot")
              .hover((s) => s.bg(t.hover).text_color(t.foreground))
              .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
              .on_click((_e, cx) => {
                cx.stop_propagation();
                this.openCreateModal();
              })
              .child(svg("mods/bots/icons/plus.svg").size(13)),
          ),
      )
      .when(this.shelfOpen && arranged.length > 0, (el) =>
        el.child(
          v_flex()
            .id("bots-shelf-list")
            .flex_1()
            .min_h(0)
            .px(8)
            .pb(6)
            .gap(1)
            .overflow_y_scrollbar()
            .children(arranged.map((item) => this.renderBotRow(item, t, ui))),
        ),
      )
      .when(this.shelfOpen && arranged.length > 0, (el) =>
        el.child(this.renderQuickSend(t, ui)),
      );
  }
}
