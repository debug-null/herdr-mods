// Orca-style Bot Studio Mod (Herdr GPUI):
//   mode: "topbar"    -> center multi-topic tab bar + 原生对话/底层终端 + right panel toggle
//   mode: "workspace" -> full-size native chat canvas (tool accordions, inline approval, composer, terminal view)
//   mode: "inspector" -> far-right Bot sidebar (主页 / 灵魂与记忆 / 连接器 / 聊天 / 文件 / 设置 + 42px activity rail)
//   mode: "new-topic" -> overlay dialog for creating a side chat

import { View, div, svg, image } from "gpui-kit";
import {
  v_flex,
  h_flex,
  InputState,
  Input,
  TextareaState,
  Textarea,
  ScrollHandle,
  TextView,
} from "gpui-base";
import {
  agents,
  appHome,
  checking,
  closeOverlay,
  exec,
  hc,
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
} from "herdr";
import {
  BOTS_UI_KEY,
  BOTS_VERSION_KEY,
  BOT_AGENT_CATALOG,
  CONNECTOR_CATALOG,
  INSPECTOR_TABS,
  MASCOT_CODES,
  appendMemoryFact,
  avatarIconPath,
  connectorMeta,
  connectorStatusLabel,
  extractSoulIntro,
  formatClockTime,
  formatToolSummaryChip,
  groupMessagesWithDayDividers,
  hexWithAlpha,
  mascotPath,
  normalizeBotUi,
  parseMemoryFacts,
  reconcilePendingMessages,
  removeMemoryFactByIndex,
} from "./helpers.js";
import { cleanupChatTerminals, createBotRuntime } from "./runtime.js";

const stopMouse = (_e, cx) => cx.stop_propagation();
const BOT_CLI = () => `${appHome()}/bots/bot`;

function shQuote(value) {
  const s = String(value ?? "");
  if (!s) return "''";
  return /^[A-Za-z0-9_@%+=:,./-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`;
}

async function runBotCli(subargs, stdinText = null) {
  const argvPart = ["python3", BOT_CLI(), ...subargs].map(shQuote).join(" ");
  const cmd = stdinText !== null ? `printf %s ${shQuote(stdinText)} | ${argvPart}` : argvPart;
  const r = await exec("sh", ["-lc", cmd], { timeout: 25000 });
  if (r.code !== 0) {
    throw new Error((r.stderr || r.stdout || "").trim() || `herdr-bot exit ${r.code}`);
  }
  const out = String(r.stdout || "").trim();
  return out ? JSON.parse(out) : {};
}

function getBotUi() {
  return normalizeBotUi(shared(BOTS_UI_KEY));
}

function findChat(bot, chatId) {
  if (!bot) return null;
  const chats = bot.chats || [];
  if (chatId) {
    const exact = chats.find((c) => c.id === chatId);
    if (exact) return exact;
  }
  return (
    chats.find((c) => c.id === bot.active_chat_id) ||
    bot.active_chat ||
    chats[0] ||
    null
  );
}

function renderBotAvatar(avatar, size, t, accent = t.accent, radius = 8) {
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

function agentMetaOf(agentId) {
  return BOT_AGENT_CATALOG.find((a) => a.id === agentId) || BOT_AGENT_CATALOG[0];
}

function connectorLogo(meta, size = 26) {
  const color = meta?.color || "#6e7681";
  return div()
    .size(size)
    .flex_none()
    .flex()
    .items_center()
    .justify_center()
    .rounded(7)
    .bg(hexWithAlpha(color, "22"))
    .border_1()
    .border_color(hexWithAlpha(color, "46"))
    .text_size(size <= 24 ? 9.5 : 10.5)
    .font_bold()
    .text_color(color)
    .child(meta?.badge || "CX");
}

export default class BotStudioMod extends View {
  init(_props, cx) {
    const p = props() ?? {};
    this.mode = p.mode || "workspace";
    this.handle = cx.focus_handle();
    this.shown = false;
    this.botId = p.botId ? String(p.botId) : "";

    if (this.mode === "topbar") {
      this.initTopbar(cx);
      return;
    }
    if (this.mode === "new-topic") {
      this.initNewTopic(cx);
      return;
    }
    if (this.mode === "inspector") {
      this.initInspector(cx);
      return;
    }
    this.initWorkspace(cx);
  }

  getUi() {
    return getBotUi();
  }

  setUi(patch) {
    const next = { ...getBotUi(), ...patch, v: Date.now() };
    setShared(BOTS_UI_KEY, next);
    return normalizeBotUi(next);
  }

  notifyVersion() {
    setShared(BOTS_VERSION_KEY, Date.now());
  }

  openNewTopicOverlay() {
    const ui = getBotUi();
    if (!ui.active || !ui.botId) return;
    openOverlay({
      mod: "bot-chat",
      kind: "dialog",
      frame: "none",
      width: 380,
      height: 238,
      props: { mode: "new-topic", botId: ui.botId },
    });
  }

  selectBotChat(chatId, cx) {
    const ui = getBotUi();
    if (!ui.active || !ui.botId || !chatId) return;
    this.setUi({ chatId });
    cx?.notify?.();
    cx?.spawn?.(async (cx) => {
      try {
        await runBotCli(["chat-select", ui.botId, chatId, "--json"]);
        this.notifyVersion();
        cx.notify();
      } catch (e) {
        notify({
          title: "切换话题失败",
          body: String(e?.message || e),
          level: "error",
          timeout: 3200,
        });
      }
    });
  }

  archiveBotChat(chatId, cx) {
    const ui = getBotUi();
    if (!ui.active || !ui.botId || !chatId) return;
    const botId = ui.botId;
    cx.spawn(async (cx) => {
      try {
        await cleanupChatTerminals(botId, chatId, terminals(), hc);
        const updatedBot = await runBotCli(["chat-archive", botId, chatId, "--json"]);
        const nowUi = getBotUi();
        if (nowUi.active && nowUi.botId === botId) {
          const stillThere = (updatedBot?.chats || []).some((c) => c.id === nowUi.chatId);
          if (!stillThere || nowUi.chatId === chatId) {
            this.setUi({
              chatId:
                updatedBot?.active_chat_id ||
                updatedBot?.active_chat?.id ||
                `home-${botId}`,
            });
          }
        }
        this.notifyVersion();
        cx.notify();
      } catch (e) {
        notify({
          title: "归档话题失败",
          body: String(e?.message || e),
          level: "error",
          timeout: 3200,
        });
      }
    });
  }

  // ======================= TOPBAR =======================

  initTopbar(cx) {
    this.mode = "topbar";
    this.bot = null;
    this.chats = [];
    this._chatsBotId = "";
    this._syncKey = "";
    this._seenUiV = -1;
    this._loadSeq = 0;
    this.loading = true;
    this.error = null;
    if (checking()) return;
    cx.timer.every(350, (cx) => this.tickTopbar(cx));
  }

  tickTopbar(cx) {
    const ui = getBotUi();
    const ver = shared(BOTS_VERSION_KEY) || 0;
    const key = `${ui.active ? 1 : 0}|${ui.botId || ""}|${ver}`;
    let changed = false;
    if (key !== this._syncKey) {
      this._syncKey = key;
      changed = true;
      this._loadSeq += 1;
      const seq = this._loadSeq;
      if (!ui.active || !ui.botId) {
        this.bot = null;
        this.chats = [];
        this._chatsBotId = "";
        this.loading = false;
      } else {
        const reqBot = ui.botId;
        cx.spawn(async (cx) => {
          try {
            const detail = await runBotCli(["show", reqBot, "--json"]);
            if (seq !== this._loadSeq) return;
            const nowUi = getBotUi();
            if (!nowUi.active || nowUi.botId !== reqBot) return;
            this.bot = detail.bot;
            this.chats = detail.bot?.chats || [];
            this._chatsBotId = reqBot;
            this.loading = false;
            this.error = null;
            cx.notify();
          } catch (e) {
            if (seq !== this._loadSeq) return;
            this.loading = false;
            this.error = String(e?.message || e);
            cx.notify();
          }
        });
      }
    }
    if (ui.v !== this._seenUiV) {
      this._seenUiV = ui.v;
      changed = true;
    }
    if (changed) cx.notify();
  }

  renderTopbar(t) {
    const ui = getBotUi();
    if (!ui.active) {
      return div().id("bot-topbar-idle").size_full().bg(t.chrome).border_b_1().border_color(t.border);
    }
    const chats = this._chatsBotId === ui.botId ? this.chats : [];
    const surface = ui.surface;
    const tabNodes = chats.map((c) => {
      const on = c.id === ui.chatId;
      return h_flex()
        .id(`bot-tab-${c.id}`)
        .h(28)
        .px(10)
        .gap(6)
        .rounded(7)
        .flex_none()
        .items_center()
        .cursor_pointer()
        .border_1()
        .border_color(on ? t.border : t.chrome)
        .bg(on ? t.raised : t.chrome)
        .text_color(on ? t.foreground : t.muted)
        .text_size(12.3)
        .when(!on, (el) => el.hover((s) => s.bg(t.hover)))
        .on_mouse_down("left", stopMouse)
        .on_click((_e, cx) => {
          cx.stop_propagation();
          this.selectBotChat(c.id, cx);
        })
        .child(
          svg(c.is_home ? "mods/bots/icons/house.svg" : "mods/bots/icons/chats.svg")
            .size(13)
            .flex_none()
            .text_color(on ? t.accent : t.dim),
        )
        .child(div().max_w(160).truncate().child(c.title || "对话"))
        .when(!c.is_home, (el) =>
          el.child(
            h_flex()
              .id(`bot-tab-close-${c.id}`)
              .size(16)
              .flex_none()
              .rounded(4)
              .items_center()
              .justify_center()
              .text_color(t.dim)
              .cursor_pointer()
              .tooltip("归档此支线聊天")
              .hover((s) => s.bg(t.hover).text_color(t.foreground))
              .on_mouse_down("left", stopMouse)
              .on_click((e2, cx) => {
                cx.stop_propagation();
                this.archiveBotChat(c.id, cx);
              })
              .child(svg("mods/bots/icons/x.svg").size(9)),
          ),
        );
    });

    return h_flex()
      .id("bot-topbar")
      .size_full()
      .min_w(0)
      .px(10)
      .gap(6)
      .items_center()
      .bg(t.chrome)
      .border_b_1()
      .border_color(t.border)
      .child(
        h_flex()
          .flex_1()
          .min_w(0)
          .h_full()
          .items_center()
          .gap(3)
          .overflow_x_scrollbar()
          .children(tabNodes)
          .child(
            div()
              .id("bot-new-topic-btn")
              .size(26)
              .flex_none()
              .flex()
              .items_center()
              .justify_center()
              .rounded(6)
              .cursor_pointer()
              .text_color(t.dim)
              .tooltip("新建支线聊天（独立会话，共享人设记忆）")
              .hover((s) => s.bg(t.hover).text_color(t.foreground))
              .on_mouse_down("left", stopMouse)
              .on_click((_e, cx) => {
                cx.stop_propagation();
                this.openNewTopicOverlay();
              })
              .child(svg("mods/bots/icons/plus.svg").size(13)),
          ),
      )
      .child(
        h_flex()
          .flex_none()
          .h(28)
          .p(2)
          .gap(2)
          .rounded(7)
          .bg(t.surface)
          .border_1()
          .border_color(t.border)
          .items_center()
          .child(
            h_flex()
              .id("bot-surface-chat")
              .h(22)
              .px(8)
              .gap(5)
              .rounded(5)
              .items_center()
              .cursor_pointer()
              .text_size(11.4)
              .when(surface === "chat", (el) =>
                el.bg(t.raised).text_color(t.foreground).font_medium(),
              )
              .when(surface !== "chat", (el) =>
                el
                  .text_color(t.muted)
                  .hover((s) => s.bg(t.hover).text_color(t.foreground)),
              )
              .on_mouse_down("left", stopMouse)
              .on_click((_e, cx) => {
                cx.stop_propagation();
                this.setUi({ surface: "chat" });
                cx.notify();
              })
              .child(
                svg("mods/bots/icons/chats.svg")
                  .size(12)
                  .text_color(surface === "chat" ? t.accent : t.dim),
              )
              .child("原生对话"),
          )
          .child(
            h_flex()
              .id("bot-surface-terminal")
              .h(22)
              .px(8)
              .gap(5)
              .rounded(5)
              .items_center()
              .cursor_pointer()
              .text_size(11.4)
              .when(surface === "terminal", (el) =>
                el.bg(t.raised).text_color(t.foreground).font_medium(),
              )
              .when(surface !== "terminal", (el) =>
                el
                  .text_color(t.muted)
                  .hover((s) => s.bg(t.hover).text_color(t.foreground)),
              )
              .on_mouse_down("left", stopMouse)
              .on_click((_e, cx) => {
                cx.stop_propagation();
                this.setUi({ surface: "terminal" });
                cx.notify();
              })
              .child(
                svg("mods/bots/icons/terminal.svg")
                  .size(12)
                  .text_color(surface === "terminal" ? t.accent : t.dim),
              )
              .child("底层终端"),
          ),
      )
      .child(
        div()
          .id("bot-toggle-right-btn")
          .size(26)
          .flex_none()
          .flex()
          .items_center()
          .justify_center()
          .rounded(6)
          .cursor_pointer()
          .tooltip("显示 / 隐藏右侧 Bot 边栏")
          .when(ui.rightOpen !== false, (el) => el.bg(t.selected).text_color(t.foreground))
          .when(ui.rightOpen === false, (el) =>
            el.text_color(t.dim).hover((s) => s.bg(t.hover).text_color(t.foreground)),
          )
          .on_mouse_down("left", stopMouse)
          .on_click((_e, cx) => {
            cx.stop_propagation();
            this.setUi({ rightOpen: ui.rightOpen === false });
            cx.notify();
          })
          .child(svg("mods/bots/icons/panel-right.svg").size(14)),
      );
  }

  // ======================= NEW TOPIC OVERLAY =======================

  initNewTopic(cx) {
    this.mode = "new-topic";
    this.creating = false;
    this.shown = false;
    this.titleInput = InputState.new({ placeholder: "输入新话题名称（如：鉴权改造专项）…" });
    this.titleInput.on("submit", (_e, cx) => {
      cx.stop_propagation();
      this.createTopic(cx);
    });
    if (checking()) return;
    this.handle.focus();
    cx.timer.after(16, (cx) => {
      this.shown = true;
      cx.notify();
    });
    cx.timer.after(45, () => this.titleInput?.focus());
  }

  createTopic(cx) {
    if (this.creating || !this.botId) return;
    const title = (this.titleInput?.value() || "").trim() || "支线话题";
    this.creating = true;
    cx.notify();
    const botId = this.botId;
    cx.spawn(async (cx) => {
      try {
        const res = await runBotCli(["chat-new", botId, "--title", title, "--json"]);
        const chatId = res?.chat?.id;
        const cur = getBotUi();
        const next = {
          ...cur,
          active: true,
          botId,
          chatId: chatId || cur.chatId,
          tab: INSPECTOR_TABS.includes(cur.tab) ? cur.tab : "home",
          surface: "chat",
          rightOpen: cur.rightOpen !== false,
          spaceId: spaces().find((s) => s.active)?.id ?? null,
          v: Date.now(),
        };
        setShared(BOTS_UI_KEY, next);
        this.notifyVersion();
        const ov = props()?.overlay;
        if (ov) closeOverlay(ov);
      } catch (e) {
        this.creating = false;
        notify({
          title: "新建话题失败",
          body: String(e?.message || e),
          level: "error",
          timeout: 3400,
        });
        cx.notify();
      }
    });
  }

  renderNewTopic(t) {
    const close = () => {
      const ov = props()?.overlay;
      if (ov) closeOverlay(ov);
    };
    const card = v_flex()
      .id("bot-new-topic-card")
      .w_full()
      .rounded(12)
      .bg(t.popover)
      .border_1()
      .border_color(t.border)
      .overflow_hidden()
      .shadow_lg()
      .text_color(t.foreground)
      .top(this.shown ? 0 : 7)
      .opacity(this.shown ? 1 : 0)
      .transition("opacity", { duration: 160, easing: "ease-out" })
      .spring("top", { response: 170, damping: 0.9 })
      .child(
        h_flex()
          .px(16)
          .pt(13)
          .pb(10)
          .items_center()
          .justify_between()
          .border_b_1()
          .border_color(t.border)
          .child(
            h_flex()
              .gap(8)
              .items_center()
              .child(
                div()
                  .size(24)
                  .flex()
                  .items_center()
                  .justify_center()
                  .rounded(6)
                  .bg(hexWithAlpha(t.accent, "22"))
                  .child(svg("mods/bots/icons/message-plus.svg").size(13).text_color(t.accent)),
              )
              .child(div().text_size(13.5).font_semibold().child("新建支线聊天")),
          )
          .child(
            div()
              .size(24)
              .flex()
              .items_center()
              .justify_center()
              .rounded(6)
              .cursor_pointer()
              .text_color(t.dim)
              .hover((s) => s.bg(t.hover).text_color(t.foreground))
              .on_click(close)
              .child(svg("mods/workspace-chrome/x.svg").size(12)),
          ),
      )
      .child(
        v_flex()
          .px(16)
          .py(12)
          .gap(8)
          .child(
            div()
              .text_size(11.5)
              .text_color(t.muted)
              .child("开启独立会话上下文，共享同一套 SOUL.md 与 MEMORY.md，不会打断主聊天。"),
          )
          .child(
            h_flex()
              .h(34)
              .px(10)
              .rounded(8)
              .bg(t.background)
              .border_1()
              .border_color(this.creating ? t.border : t.accent)
              .items_center()
              .child(
                Input.new(this.titleInput)
                  .flex_1()
                  .min_w(0)
                  .h_full()
                  .text_size(12.5)
                  .text_color(t.foreground),
              ),
          ),
      )
      .child(
        h_flex()
          .h(44)
          .px(16)
          .items_center()
          .justify_between()
          .border_t(1)
          .border_color(t.border)
          .bg(t.chrome)
          .child(div().text_size(11).text_color(t.dim).child("独立 session_id · 绝不串台"))
          .child(
            h_flex()
              .gap(8)
              .child(
                h_flex()
                  .id("bot-topic-cancel")
                  .h(28)
                  .px(10)
                  .items_center()
                  .rounded(7)
                  .border_1()
                  .border_color(t.border)
                  .bg(t.raised)
                  .text_size(11.5)
                  .cursor_pointer()
                  .hover((s) => s.bg(t.hover))
                  .on_click(close)
                  .child("取消"),
              )
              .child(
                h_flex()
                  .id("bot-topic-create")
                  .h(28)
                  .px(11)
                  .items_center()
                  .rounded(7)
                  .bg(t.solid)
                  .text_color(t.solid_foreground)
                  .text_size(11.5)
                  .font_medium()
                  .cursor_pointer()
                  .on_click((_e, cx) => this.createTopic(cx))
                  .child(this.creating ? "创建中…" : "创建"),
              ),
          ),
      );

    return v_flex()
      .id("bot-new-topic-overlay")
      .track_focus(this.handle)
      .size_full()
      .p(8)
      .on_key_down((e, cx) => {
        if (e.key === "escape") {
          cx.stop_propagation();
          close();
        } else if (e.key === "enter" || e.keystroke === "cmd-enter") {
          cx.stop_propagation();
          this.createTopic(cx);
        }
      })
      .child(card);
  }

  // ======================= WORKSPACE (center native chat canvas) =======================

  initWorkspace(cx) {
    this.mode = "workspace";
    this.bot = null;
    this.detail = null;
    this.chats = [];
    this.chat = null;
    this.persona = { soul: "", memory: "" };
    this.templates = [];
    this.connectors = [];
    this.skills = [];
    this.messages = [];
    this.pending = [];
    this.expandedTools = new Set();
    this.hoveredMsgId = null;
    this.copiedMsgId = null;
    this.offline = false;
    this.liveStatus = null;
    this.blockedAsk = null;
    this.terminalAddr = null;
    this.terminalScreen = "";
    this.loading = true;
    this.error = null;
    this.sending = false;
    this.composerFocused = false;
    this.draftEmpty = true;
    this.promptHistory = [];
    this.recallIdx = -1;
    this.showAgentMenu = false;
    this._syncKey = "";
    this._seenUiV = -1;
    this._lastSurface = "chat";
    this._lastMsgSig = "";
    this._lastPreview = "";
    this._lastLiveStatus = null;
    this._lastBlocked = false;
    this._activeBotId = "";
    this._activeChatId = "";
    this._polling = false;
    this._renderedItemCount = 0;

    this.chatScroll = ScrollHandle.new();
    this.termScroll = ScrollHandle.new();

    this.composer = TextareaState.new({
      placeholder: "输入消息…（Enter 发送，Shift+Enter 换行）",
      rows: 2,
    });
    this.composer.set_auto_grow(2, 7);
    this.composer.on("focus", (_e, cx) => {
      this.composerFocused = true;
      cx.notify();
    });
    this.composer.on("blur", (_e, cx) => {
      this.composerFocused = false;
      cx.notify();
    });
    this.composer.on("change", (_e, cx) => {
      const empty = !this.composer.value().trim();
      if (empty !== this.draftEmpty) {
        this.draftEmpty = empty;
        cx.notify();
      }
    });
    this.composer.on("submit", (e, cx) => {
      if (!e.shift) {
        cx.stop_propagation();
        this.submitMessage(cx);
      }
    });

    if (checking()) return;

    this.rt = createBotRuntime({
      appHome,
      exec,
      hc,
      machines,
      spaces,
      terminals,
      agents,
      shared,
      setShared,
      run,
      sleep: (ms) => cx.sleep(ms),
    });

    cx.timer.after(16, (cx) => {
      this.shown = true;
      cx.notify();
    });
    cx.timer.every(350, (cx) => this.tickWorkspace(cx));
    cx.timer.every(2200, (cx) => this.pollTick(cx));

    cx.spawn(async (cx) => {
      for (;;) {
        const raw = String((await nextCommand()) || "").trim();
        if (!raw) continue;
        if (raw.startsWith("say:")) {
          const msg = raw.slice(4).trim();
          if (msg) this.submitMessage(cx, msg);
        } else if (raw === "refresh") {
          this.syncWorkspace(cx);
        } else if (raw === "new-topic") {
          this.openNewTopicOverlay();
        }
      }
    });
  }

  tickWorkspace(cx) {
    const ui = getBotUi();
    const ver = shared(BOTS_VERSION_KEY) || 0;
    const key = `${ui.active ? 1 : 0}|${ui.botId || ""}|${ui.chatId || ""}|${ver}`;
    if (key !== this._syncKey) {
      this._syncKey = key;
      this.syncWorkspace(cx);
      return;
    }
    if (ui.v !== this._seenUiV) {
      const prevSurface = this._lastSurface;
      this._seenUiV = ui.v;
      this._lastSurface = ui.surface;
      if (ui.surface === "terminal" && prevSurface !== "terminal") {
        this.refreshTerminalScreen(cx);
      }
      cx.notify();
    }
  }

  syncWorkspace(cx) {
    const ui = getBotUi();
    if (!ui.active || !ui.botId) {
      this.bot = null;
      this.detail = null;
      this.chat = null;
      this.chats = [];
      this.messages = [];
      this.pending = [];
      this.terminalScreen = "";
      this.loading = false;
      this._activeBotId = "";
      this._activeChatId = "";
      if (cx) cx.notify();
      return;
    }
    const reqBot = ui.botId;
    const reqChat = ui.chatId || "";
    const sameTarget = this.bot && this._activeBotId === reqBot && this._activeChatId === reqChat;
    if (!sameTarget) {
      this.loading = true;
      this.chat = null;
      this.messages = [];
      this.pending = [];
      this.expandedTools = new Set();
      this._lastMsgSig = "";
    }
    if (cx) cx.notify();
    this._loadSeqWorkspace = (this._loadSeqWorkspace || 0) + 1;
    const seq = this._loadSeqWorkspace;
    cx.spawn(async (cx) => {
      try {
        const detail = await this.rt.runLocalBotCli([
          "show",
          reqBot,
          ...(reqChat ? ["--chat", reqChat] : []),
          "--json",
        ]);
        if (seq !== this._loadSeqWorkspace) return;
        const nowUi = getBotUi();
        if (!nowUi.active || nowUi.botId !== reqBot) return;
        const bot = detail.bot;
        let targetId =
          nowUi.chatId ||
          (bot.chats || []).find((c) => c.id === bot.active_chat_id)?.id ||
          bot.active_chat_id ||
          bot.chats?.[0]?.id ||
          "";
        if (reqChat && targetId !== reqChat) {
          // Requested chat disappeared; fall back to active/home chat.
          const nextUi = this.setUi({ chatId: targetId });
          this._seenUiV = nextUi.v;
          this._syncKey = `1|${reqBot}|${targetId}|${shared(BOTS_VERSION_KEY) || 0}`;
          this.syncWorkspace(cx);
          return;
        }
        const chat = findChat(bot, targetId);
        const nowSame = sameTarget && this._activeChatId === (chat?.id || "");
        this.detail = detail;
        this.bot = bot;
        this.chats = bot.chats || [];
        this.persona = detail.persona || { soul: "", memory: "" };
        this.templates = detail.templates || [];
        this.connectors = detail.connectors || [];
        this.skills = detail.skills || [];
        this.chat = chat;
        this._activeBotId = reqBot;
        this._activeChatId = chat?.id || "";
        if (!nowSame) {
          this.messages = detail.cached?.messages || [];
          this.pending = [];
          this.expandedTools = new Set();
          this._lastMsgSig = "";
        }
        this._lastPreview = chat?.last_preview || "";
        this._seenUiV = nowUi.v;
        this._lastSurface = nowUi.surface;
        this.loading = false;
        this.error = null;
        this.showAgentMenu = false;
        cx.notify();
        await this.rt.runLocalBotCli(["mark-read", reqBot]).catch(() => {});
        if (!this._polling) await this.pollOnce(cx, true);
      } catch (e) {
        if (seq !== this._loadSeqWorkspace) return;
        this.error = String(e?.message || e);
        this.loading = false;
        cx.notify();
      }
    });
  }

  activeWorkspaceChat() {
    const ui = getBotUi();
    return findChat(this.bot, ui.chatId || this._activeChatId) || this.chat;
  }

  scrollToBottomSoon(cx) {
    cx.timer.after(45, (cx) => {
      if (this._renderedItemCount > 0) {
        this.chatScroll?.scroll_to_item(this._renderedItemCount - 1);
        cx.notify();
      }
    });
  }

  pollTick(cx) {
    const ui = getBotUi();
    if (!ui.active || !this.bot || !this.chat || this._polling) return;
    this.pollOnce(cx, false);
  }

  async pollOnce(cx, forceScroll = false) {
    const ui = getBotUi();
    if (!ui.active || !this.bot || !this.chat || this._polling) return;
    const polledBotId = this.bot.id;
    const polledChatId = this.chat.id;
    this._polling = true;
    try {
      const state = await this.rt.pollChatState(this.bot, this.chat);
      const nowUi = getBotUi();
      if (
        !nowUi.active ||
        nowUi.botId !== polledBotId ||
        (nowUi.chatId && nowUi.chatId !== polledChatId)
      ) {
        return;
      }
      this.offline = Boolean(state.offline);
      const prevStatus = this.liveStatus;
      const prevBlocked = Boolean(this.blockedAsk);
      this.terminalAddr = state.terminalAddr || null;
      this.liveStatus = state.liveStatus || null;
      this.blockedAsk = state.blockedAsk || null;

      let bump = false;
      if (!state.offline && Array.isArray(state.messages)) {
        const rec = reconcilePendingMessages(state.messages, this.pending, Date.now());
        const prevPendingLen = this.pending.length;
        this.pending = rec.remainingPending;
        this.messages = state.messages;
        if (state.sessionId && !this.chat.session_id) {
          this.chat.session_id = state.sessionId;
        }
        if (state.lastPreview && state.lastPreview !== this.chat.last_preview) {
          this.chat.last_preview = state.lastPreview;
          bump = true;
        }
        if (state.lastPreview && state.lastPreview !== this._lastPreview) {
          this._lastPreview = state.lastPreview;
          bump = true;
        }
        const sig = `${state.messages.length}:${state.messages.at(-1)?.id || ""}:${state.messages.at(-1)?.text?.length || 0}:${this.pending.length}`;
        if (
          sig !== this._lastMsgSig ||
          forceScroll ||
          prevPendingLen !== this.pending.length
        ) {
          this._lastMsgSig = sig;
          await this.rt.runLocalBotCli(["mark-read", polledBotId]).catch(() => {});
          cx.notify();
          this.scrollToBottomSoon(cx);
        }
      }
      if (prevStatus !== this.liveStatus || prevBlocked !== Boolean(this.blockedAsk)) {
        bump = true;
      }
      if (this.terminalAddr && nowUi.surface === "terminal") {
        const scr = await hc(["read", this.terminalAddr]).catch(() => null);
        if (scr?.code === 0 && typeof scr.stdout === "string") {
          this.terminalScreen = scr.stdout;
        }
      } else if (!this.terminalAddr) {
        this.terminalScreen = "";
      }
      if (bump) this.notifyVersion();
      cx.notify();
    } catch {
      // transient polling failures should never freeze the UI
    } finally {
      this._polling = false;
    }
  }

  refreshTerminalScreen(cx) {
    if (!this.terminalAddr) {
      this.terminalScreen = "";
      if (cx) cx.notify();
      return;
    }
    const addr = this.terminalAddr;
    cx.spawn(async (cx) => {
      const scr = await hc(["read", addr]).catch(() => null);
      if (scr?.code === 0 && typeof scr.stdout === "string") {
        this.terminalScreen = scr.stdout;
        cx.notify();
      }
    });
  }

  submitMessage(cx, presetText = null) {
    const text = (presetText != null ? presetText : this.composer?.value() || "").trim();
    if (!text || !this.bot || this.sending) return;
    const ui = getBotUi();
    const chat = this.activeWorkspaceChat();
    if (!chat) return;

    if (this.bot.machine && this.rt && !this.rt.isMachineOnline(this.bot.machine)) {
      notify({
        title: `${this.bot.machine} 当前离线`,
        body: "远端连接恢复后即可发送消息；你仍可查看缓存历史并编辑人设与记忆。",
        level: "warning",
        timeout: 3800,
      });
      return;
    }

    if (presetText == null) {
      this.composer.set_value("");
      this.draftEmpty = true;
    }
    this.promptHistory.unshift(text);
    if (this.promptHistory.length > 40) this.promptHistory.pop();
    this.recallIdx = -1;

    const baseUserCount = this.messages.filter((m) => m.role === "user").length;
    const pid = `pending-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    this.pending = [...this.pending, { id: pid, text, sentAt: Date.now(), baseUserCount }];
    this.sending = true;
    cx.notify();
    this.scrollToBottomSoon(cx);
    const botId = this.bot.id;
    const chatId = chat.id;

    cx.spawn(async (cx) => {
      try {
        const res = await this.rt.sendTurn(botId, chatId, text);
        this.terminalAddr = res.address;
        this.notifyVersion();
      } catch (e) {
        this.pending = this.pending.filter((p) => p.id !== pid);
        notify({
          title: "发送失败",
          body: String(e?.message || e),
          level: "error",
          timeout: 4500,
        });
      } finally {
        this.sending = false;
        cx.notify();
        await this.pollOnce(cx, true);
      }
    });
  }

  interruptBot(cx) {
    if (!this.terminalAddr) return;
    const addr = this.terminalAddr;
    cx.spawn(async (cx) => {
      await hc(["interrupt", addr]).catch(() => {});
      cx.notify();
    });
  }

  peekTerminal() {
    if (!this.terminalAddr) {
      notify({
        title: "终端尚未启动",
        body: "发送第一条消息后会自动在后台隐藏空间启动终端",
        level: "info",
        timeout: 2500,
      });
      return;
    }
    run("terminal.peek", { terminal: this.terminalAddr });
  }

  handleBlockedDecision(choiceIdx, cx) {
    if (choiceIdx == null) {
      this.peekTerminal();
      return;
    }
    if (!this.terminalAddr || !this.blockedAsk) return;
    const askId = this.blockedAsk.id;
    const addr = this.terminalAddr;
    cx.spawn(async (cx) => {
      const ok = await this.rt.answerBlockedPrompt(addr, askId, choiceIdx);
      if (!ok) {
        run("terminal.peek", { terminal: addr });
      }
      await cx.sleep(300);
      await this.pollOnce(cx, false);
      cx.notify();
    });
  }

  switchAgent(agentId, cx) {
    if (!this.bot || this._switchingAgent) return;
    this.showAgentMenu = false;
    if (this.bot.agent === agentId) {
      cx.notify();
      return;
    }
    const botId = this.bot.id;
    this._switchingAgent = true;
    cx.spawn(async (cx) => {
      try {
        const owned = (terminals() || []).filter(
          (tm) => tm.state === "live" && tm.labels?.["herdr.bot"] === botId,
        );
        for (const tm of owned) {
          await hc(["kill", tm.address]).catch(() => {});
          await hc(["rm", tm.address]).catch(() => {});
        }
        const updated = await this.rt.runLocalBotCli([
          "update",
          botId,
          "--agent",
          agentId,
          "--json",
        ]);
        this.bot = updated;
        this.chat = findChat(updated, this._activeChatId) || this.chat;
        this.terminalAddr = null;
        this.terminalScreen = "";
        this._switchingAgent = false;
        this.notifyVersion();
        notify({
          title: "已切换底层 Agent",
          body: `${updated.name || botId} 下一轮将使用 ${agentMetaOf(agentId).name}`,
          level: "success",
          timeout: 2600,
        });
        cx.notify();
      } catch (e) {
        this._switchingAgent = false;
        notify({
          title: "切换 Agent 失败",
          body: String(e?.message || e),
          level: "error",
          timeout: 3800,
        });
        cx.notify();
      }
    });
  }

  renderWorkspaceLoading(t) {
    return v_flex()
      .id("bot-workspace-loading")
      .size_full()
      .min_h(0)
      .bg(t.background)
      .items_center()
      .justify_center()
      .gap(10)
      .child(
        svg("mods/workspace-chrome/spinner.svg").size(18).text_color(t.accent).spin(900),
      )
      .child(div().text_size(12).text_color(t.muted).child("正在加载 Bot 会话…"));
  }

  renderWorkspace(t) {
    const ui = getBotUi();
    if (!ui.active) {
      return div().id("bot-workspace-idle").size_full().bg(t.background);
    }
    if (
      !this.bot ||
      this.loading ||
      (ui.botId && this._activeBotId && ui.botId !== this._activeBotId) ||
      (ui.chatId && this._activeChatId && ui.chatId !== this._activeChatId)
    ) {
      return this.renderWorkspaceLoading(t);
    }
    const bot = this.bot;
    const chat = findChat(bot, ui.chatId || this._activeChatId) || this.chat;
    const accent = bot.color || t.accent;
    const offlineStatic =
      Boolean(bot.machine) && this.rt && !this.rt.isMachineOnline(bot.machine);
    const offlineBanner =
      this.offline || offlineStatic
        ? h_flex()
            .id("bot-offline-banner")
            .flex_none()
            .px(16)
            .py(7)
            .gap(7)
            .items_center()
            .bg(hexWithAlpha(t.blocked || "#ef4444", "10"))
            .border_b_1()
            .border_color(t.border)
            .child(svg("mods/bots/icons/plug.svg").size(12).text_color(t.blocked))
            .child(
              div()
                .text_size(11.3)
                .text_color(t.muted)
                .child(
                  `${bot.machine} 当前离线 · 正在查看本地缓存，连接恢复后即可继续发送消息`,
                ),
            )
        : null;

    return v_flex()
      .id("bot-workspace-root")
      .size_full()
      .min_h(0)
      .w_full()
      .bg(t.background)
      .text_color(t.foreground)
      .text_size(13)
      .child(this.renderWorkspaceBanner(t, bot, chat, accent))
      .when(Boolean(offlineBanner), (el) => el.child(offlineBanner))
      .child(
        ui.surface === "terminal"
          ? this.renderWorkspaceTerminal(t, ui, bot, accent)
          : this.renderWorkspaceChat(t, ui, bot, chat, accent),
      );
  }

  renderWorkspaceBanner(t, bot, chat, accent) {
    return h_flex()
      .id("bot-workspace-banner")
      .h(38)
      .flex_none()
      .px(16)
      .gap(8)
      .items_center()
      .justify_between()
      .border_b_1()
      .border_color(t.border)
      .bg(t.background)
      .child(
        h_flex()
          .min_w(0)
          .flex_1()
          .gap(8)
          .items_center()
          .child(
            div()
              .flex_none()
              .px(7)
              .py(2)
              .rounded(5)
              .bg(hexWithAlpha(t.accent, "22"))
              .text_size(10.8)
              .font_medium()
              .text_color(t.accent)
              .child(chat?.is_home ? "主聊天" : "支线聊天"),
          )
          .child(
            div()
              .min_w(0)
              .truncate()
              .text_size(11.5)
              .text_color(t.muted)
              .child(
                chat?.is_home
                  ? "主聊天：记忆沉淀、定时巡视与外部通知都会汇集到这里。"
                  : "支线聊天：围绕独立专项展开，共享同一套人设与长期记忆。",
              ),
          ),
      )
      .child(
        h_flex()
          .flex_none()
          .gap(6)
          .child(
            h_flex()
              .id("bot-jump-soul")
              .h(26)
              .px(8)
              .gap(5)
              .items_center()
              .rounded(6)
              .border_1()
              .border_color(t.border)
              .bg(t.surface)
              .text_size(11.2)
              .text_color(t.muted)
              .cursor_pointer()
              .hover((s) => s.bg(t.hover).text_color(t.foreground))
              .on_mouse_down("left", stopMouse)
              .on_click((_e, cx) => {
                cx.stop_propagation();
                this.setUi({ tab: "soul", rightOpen: true });
                cx.notify();
              })
              .child(svg("mods/bots/icons/book-open.svg").size(12).text_color(t.muted))
              .child("灵魂与记忆"),
          )
          .child(
            h_flex()
              .id("bot-jump-connectors")
              .h(26)
              .px(8)
              .gap(5)
              .items_center()
              .rounded(6)
              .border_1()
              .border_color(t.border)
              .bg(t.surface)
              .text_size(11.2)
              .text_color(t.muted)
              .cursor_pointer()
              .hover((s) => s.bg(t.hover).text_color(t.foreground))
              .on_mouse_down("left", stopMouse)
              .on_click((_e, cx) => {
                cx.stop_propagation();
                this.setUi({ tab: "connectors", rightOpen: true });
                cx.notify();
              })
              .child(svg("mods/bots/icons/plug.svg").size(12).text_color(t.muted))
              .child(`连接器 (${(this.connectors || []).length})`),
          ),
      );
  }

  renderWorkspaceWelcome(t, accent) {
    const tpl = (this.templates || []).find((x) => x.id === this.bot?.template_id);
    const starters =
      Array.isArray(tpl?.starters) && tpl.starters.length
        ? tpl.starters
        : [
            "你好，先介绍一下你的职责与工作目录",
            "帮我盘点当前最重要的待办与风险点",
          ];
    const intro = extractSoulIntro(this.persona?.soul || "");
    return v_flex()
      .id("bot-welcome")
      .w_full()
      .py(38)
      .px(20)
      .gap(14)
      .items_center()
      .child(renderBotAvatar(this.bot?.avatar, 56, t, accent, 15))
      .child(
        v_flex()
          .gap(4)
          .items_center()
          .child(
            div()
              .text_size(16)
              .font_semibold()
              .text_color(t.foreground)
              .child(this.bot?.name || "Bot"),
          )
          .child(
            div()
              .max_w(420)
              .text_center()
              .text_size(12.3)
              .text_color(t.muted)
              .child(intro),
          ),
      )
      .child(
        v_flex()
          .w_full()
          .max_w(440)
          .gap(6)
          .children(
            starters.map((txt, i) =>
              h_flex()
                .id(`bot-starter-${i}`)
                .px(12)
                .py(8)
                .gap(8)
                .items_center()
                .rounded(9)
                .bg(t.surface)
                .border_1()
                .border_color(t.border)
                .cursor_pointer()
                .hover((s) => s.bg(t.hover).border_color(hexWithAlpha(accent, "66")))
                .on_mouse_down("left", stopMouse)
                .on_click((_e, cx) => {
                  cx.stop_propagation();
                  this.submitMessage(cx, txt);
                })
                .child(svg("mods/bots/icons/send.svg").size(11.5).flex_none().text_color(accent))
                .child(
                  div()
                    .flex_1()
                    .min_w(0)
                    .truncate()
                    .text_size(12)
                    .text_color(t.foreground)
                    .child(txt),
                ),
            ),
          ),
      );
  }

  renderWorkspaceMessage(msg, idx, t, accent, chat) {
    const key = msg.id || `m-${idx}`;
    if (msg.role === "user") {
      return h_flex()
        .id(`bmsg-user-${idx}`)
        .w_full()
        .justify_end()
        .child(
          v_flex()
            .max_w(460)
            .gap(3)
            .items_end()
            .child(
              div()
                .px(13)
                .py(9)
                .rounded(13)
                .bg(t.surface)
                .border_1()
                .border_color(t.border)
                .text_size(13)
                .text_color(t.foreground)
                .child(TextView.markdown(`busr-md-${key}`, msg.text || "").selectable()),
            )
            .child(
              h_flex()
                .gap(5)
                .text_size(10.5)
                .text_color(t.dim)
                .when(Boolean(msg.pending), (el) => el.child("发送中…"))
                .when(!msg.pending && Boolean(msg.time), (el) =>
                  el.child(formatClockTime(msg.time)),
                ),
            ),
        );
    }

    const tools = Array.isArray(msg.tools) ? msg.tools : [];
    const toolsOpen = this.expandedTools.has(key);
    const hot = this.hoveredMsgId === key;
    const showCopy = (hot || this.copiedMsgId === key) && Boolean(msg.text);

    return h_flex()
      .id(`bmsg-asst-${idx}`)
      .w_full()
      .gap(10)
      .items_start()
      .on_hover((on, cx) => {
        if (on) this.hoveredMsgId = key;
        else if (this.hoveredMsgId === key) this.hoveredMsgId = null;
        cx.notify();
      })
      .child(renderBotAvatar(this.bot?.avatar, 28, t, accent, 8))
      .child(
        v_flex()
          .flex_1()
          .min_w(0)
          .gap(7)
          .child(
            h_flex()
              .gap(6)
              .items_center()
              .h(20)
              .child(
                div()
                  .text_size(12.5)
                  .font_semibold()
                  .text_color(t.foreground)
                  .child(this.bot?.name || "Bot"),
              )
              .when(Boolean(msg.time), (el) =>
                el.child(div().text_size(10.5).text_color(t.dim).child(formatClockTime(msg.time))),
              )
              .child(div().flex_1())
              .when(showCopy, (el) =>
                el.child(
                  h_flex()
                    .id(`bcopy-${idx}`)
                    .h(20)
                    .px(6)
                    .gap(3)
                    .items_center()
                    .rounded(5)
                    .bg(t.surface)
                    .border_1()
                    .border_color(t.border)
                    .text_size(10)
                    .text_color(this.copiedMsgId === key ? t.done || accent : t.muted)
                    .cursor_pointer()
                    .hover((s) => s.bg(t.hover).text_color(t.foreground))
                    .on_click((_e, cx) => {
                      cx.write_to_clipboard(msg.text || "");
                      this.copiedMsgId = key;
                      cx.notify();
                      cx.timer.after(1600, (cx) => {
                        if (this.copiedMsgId === key) {
                          this.copiedMsgId = null;
                          cx.notify();
                        }
                      });
                    })
                    .child(svg("mods/bots/icons/copy.svg").size(10))
                    .child(this.copiedMsgId === key ? "已复制" : "复制"),
                ),
              ),
          )
          .when(tools.length > 0, (el) =>
            el.child(
              v_flex()
                .id(`btools-${idx}`)
                .w_full()
                .rounded(10)
                .bg(t.surface)
                .border_1()
                .border_color(t.border)
                .overflow_hidden()
                .child(
                  h_flex()
                    .id(`btools-head-${idx}`)
                    .h(34)
                    .px(11)
                    .gap(8)
                    .items_center()
                    .cursor_pointer()
                    .hover((s) => s.bg(t.hover))
                    .on_mouse_down("left", stopMouse)
                    .on_click((_e, cx) => {
                      cx.stop_propagation();
                      if (this.expandedTools.has(key)) this.expandedTools.delete(key);
                      else this.expandedTools.add(key);
                      cx.notify();
                    })
                    .child(
                      svg(
                        toolsOpen
                          ? "mods/bots/icons/chevron-down.svg"
                          : "mods/bots/icons/chevron-right.svg",
                      )
                        .size(12)
                        .text_color(t.dim),
                    )
                    .child(
                      div()
                        .flex_1()
                        .min_w(0)
                        .truncate()
                        .text_size(11.5)
                        .text_color(t.muted)
                        .child(formatToolSummaryChip(tools)),
                    )
                    .child(div().text_size(10.5).text_color(t.dim).child(`${tools.length} 步`)),
                )
                .when(toolsOpen, (el) =>
                  el.child(
                    v_flex()
                      .w_full()
                      .border_t(1)
                      .border_color(t.border)
                      .bg(t.background)
                      .px(10)
                      .py(8)
                      .gap(5)
                      .children(
                        tools.slice(0, 30).map((tc) =>
                          h_flex()
                            .gap(8)
                            .items_center()
                            .child(
                              div()
                                .flex_none()
                                .px(6)
                                .py(1)
                                .rounded(4)
                                .bg(t.raised)
                                .text_size(10.2)
                                .font_family(settings().font_family ?? "JetBrains Mono")
                                .text_color(t.muted)
                                .child(String(tc.name || "tool")),
                            )
                            .child(
                              div()
                                .flex_1()
                                .min_w(0)
                                .truncate()
                                .text_size(11.3)
                                .font_family(settings().font_family ?? "JetBrains Mono")
                                .text_color(t.dim)
                                .child(String(tc.detail || "")),
                            ),
                        ),
                      ),
                  ),
                ),
            ),
          )
          .when(Boolean(msg.text), (el) =>
            el.child(
              div()
                .w_full()
                .text_size(13.2)
                .text_color(t.foreground)
                .child(TextView.markdown(`bast-md-${key}`, msg.text || "").selectable()),
            ),
          ),
      );
  }

  renderBlockedCard(t, chat) {
    if (this.liveStatus !== "blocked" && !this.blockedAsk) return null;
    const ask = this.blockedAsk;
    return v_flex()
      .id("bot-blocked-card")
      .w_full()
      .rounded(10)
      .bg(hexWithAlpha(t.blocked || "#ef4444", "12"))
      .border_1()
      .border_color(hexWithAlpha(t.blocked || "#ef4444", "55"))
      .p(12)
      .gap(8)
      .child(
        h_flex()
          .items_center()
          .justify_between()
          .gap(8)
          .child(
            h_flex()
              .gap(6)
              .items_center()
              .child(svg("mods/bots/icons/shield.svg").size(14).text_color(t.blocked))
              .child(
                div()
                  .text_size(12)
                  .font_semibold()
                  .text_color(t.blocked)
                  .child("需要权限确认"),
              )
              .child(
                div()
                  .text_size(11)
                  .text_color(t.dim)
                  .child(ask?.text ? "等待你批准或拒绝" : "请在底层终端中处理"),
              ),
          )
          .child(
            div()
              .text_size(10.5)
              .text_color(t.dim)
              .child(chat?.is_home ? "主聊天内联审批" : "支线聊天内联审批"),
          ),
      )
      .when(Boolean(ask?.text), (el) =>
        el.child(
          div()
            .p(9)
            .rounded(7)
            .bg(t.background)
            .border_1()
            .border_color(t.border)
            .font_family(settings().font_family ?? "JetBrains Mono")
            .text_size(11.2)
            .text_color(t.foreground)
            .child(ask.text),
        ),
      )
      .child(
        h_flex()
          .justify_end()
          .gap(8)
          .when(ask && ask.deny_idx != null, (el) =>
            el.child(
              h_flex()
                .id("bot-ask-deny")
                .h(28)
                .px(10)
                .items_center()
                .rounded(7)
                .border_1()
                .border_color(t.border)
                .bg(t.raised)
                .text_size(11.5)
                .text_color(t.foreground)
                .cursor_pointer()
                .hover((s) => s.bg(t.hover))
                .on_click((_e, cx) => this.handleBlockedDecision(ask.deny_idx, cx))
                .child("拒绝"),
            ),
          )
          .when(ask && ask.approve_idx != null, (el) =>
            el.child(
              h_flex()
                .id("bot-ask-approve")
                .h(28)
                .px(11)
                .items_center()
                .rounded(7)
                .bg(t.solid)
                .text_color(t.solid_foreground)
                .text_size(11.5)
                .font_medium()
                .cursor_pointer()
                .hover((s) => s.opacity(0.9))
                .on_click((_e, cx) => this.handleBlockedDecision(ask.approve_idx, cx))
                .child("批准并继续"),
            ),
          )
          .child(
            h_flex()
              .id("bot-ask-peek")
              .h(28)
              .px(10)
              .items_center()
              .rounded(7)
              .border_1()
              .border_color(t.border)
              .bg(t.surface)
              .text_size(11.5)
              .text_color(t.muted)
              .cursor_pointer()
              .hover((s) => s.bg(t.hover).text_color(t.foreground))
              .on_click((_e, cx) => {
                cx.stop_propagation();
                this.peekTerminal();
              })
              .child("弹出终端"),
          ),
      );
  }

  renderAgentMenu(t, accent) {
    if (!this.showAgentMenu) return null;
    return v_flex()
      .id("bot-agent-menu")
      .w_full()
      .rounded(10)
      .bg(t.popover)
      .border_1()
      .border_color(t.border)
      .shadow_lg()
      .p(8)
      .gap(6)
      .child(
        h_flex()
          .items_center()
          .justify_between()
          .px(4)
          .child(
            div()
              .text_size(11)
              .text_color(t.dim)
              .child("切换驱动 Agent（会重启当前 Bot 的后台终端）"),
          )
          .child(
            div()
              .size(18)
              .flex()
              .items_center()
              .justify_center()
              .rounded(4)
              .cursor_pointer()
              .text_color(t.dim)
              .hover((s) => s.bg(t.hover).text_color(t.foreground))
              .on_click((_e, cx) => {
                this.showAgentMenu = false;
                cx.notify();
              })
              .child(svg("mods/bots/icons/x.svg").size(10)),
          ),
      )
      .child(
        h_flex()
          .flex_wrap()
          .gap(5)
          .children(
            BOT_AGENT_CATALOG.map((ag) => {
              const on = (this.bot?.agent || "") === ag.id;
              return h_flex()
                .id(`bw-agent-${ag.id}`)
                .h(28)
                .px(9)
                .gap(6)
                .items_center()
                .rounded(7)
                .cursor_pointer()
                .border_1()
                .border_color(on ? accent : t.border)
                .when(on, (el) => el.bg(hexWithAlpha(accent, "20")).text_color(t.foreground))
                .when(!on, (el) =>
                  el
                    .bg(t.surface)
                    .text_color(t.muted)
                    .hover((s) => s.bg(t.hover).text_color(t.foreground)),
                )
                .on_click((_e, cx) => {
                  cx.stop_propagation();
                  this.switchAgent(ag.id, cx);
                })
                .child(
                  ag.tint
                    ? svg(ag.icon).size(12).text_color(on ? accent : t.muted)
                    : image(ag.icon).w(12).h(12),
                )
                .child(div().text_size(11.5).child(ag.name));
            }),
          ),
      );
  }

  renderComposerBox(t, accent, showStop) {
    const ag = agentMetaOf(this.bot?.agent);
    return v_flex()
      .id("bot-composer-box")
      .w_full()
      .rounded(14)
      .bg(t.chrome)
      .border_1()
      .border_color(this.composerFocused ? accent : t.border)
      .overflow_hidden()
      .child(
        div()
          .px(13)
          .pt(10)
          .pb(4)
          .child(
            Textarea.new(this.composer)
              .w_full()
              .min_w(0)
              .text_size(13)
              .text_color(t.foreground),
          ),
      )
      .child(
        h_flex()
          .px(11)
          .pb(9)
          .pt(4)
          .gap(8)
          .items_center()
          .child(
            h_flex()
              .flex_1()
              .min_w(0)
              .gap(6)
              .items_center()
              .child(
                h_flex()
                  .id("bot-composer-agent")
                  .h(26)
                  .px(8)
                  .gap(5)
                  .items_center()
                  .rounded(7)
                  .bg(t.raised)
                  .border_1()
                  .border_color(t.border)
                  .cursor_pointer()
                  .hover((s) => s.bg(t.hover))
                  .on_mouse_down("left", stopMouse)
                  .on_click((_e, cx) => {
                    cx.stop_propagation();
                    this.showAgentMenu = !this.showAgentMenu;
                    cx.notify();
                  })
                  .child(
                    ag.tint
                      ? svg(ag.icon).size(12).text_color(t.foreground)
                      : image(ag.icon).w(12).h(12),
                  )
                  .child(
                    div()
                      .max_w(150)
                      .truncate()
                      .text_size(11.5)
                      .text_color(t.muted)
                      .child(`${ag.name}${this.bot?.model ? ` · ${this.bot.model}` : ""}`),
                  ),
              )
              .child(
                div()
                  .h(26)
                  .px(8)
                  .gap(5)
                  .flex()
                  .items_center()
                  .rounded(7)
                  .bg(t.raised)
                  .border_1()
                  .border_color(t.border)
                  .child(svg("mods/bots/icons/sparkles.svg").size(12).text_color(t.dim))
                  .child(
                    div()
                      .text_size(11.5)
                      .text_color(t.muted)
                      .child(this.bot?.effort || "默认推理"),
                  ),
              )
              .child(
                div()
                  .h(26)
                  .px(8)
                  .gap(5)
                  .flex()
                  .items_center()
                  .rounded(7)
                  .bg(t.raised)
                  .border_1()
                  .border_color(t.border)
                  .child(svg("mods/bots/icons/shield.svg").size(12).text_color(t.dim))
                  .child(
                    div()
                      .text_size(11.5)
                      .text_color(t.muted)
                      .child(this.terminalAddr ? "后台常驻" : "按需唤醒"),
                  ),
              ),
          )
          .child(
            div()
              .id("bot-composer-send")
              .size(30)
              .flex_none()
              .flex()
              .items_center()
              .justify_center()
              .rounded(8)
              .cursor_pointer()
              .tooltip(showStop ? "中断当前回合" : "发送消息 (Enter)")
              .bg(showStop ? t.blocked : !this.draftEmpty ? accent : t.raised)
              .text_color(showStop || !this.draftEmpty ? "#ffffff" : t.dim)
              .hover((s) => s.opacity(0.9))
              .on_mouse_down("left", stopMouse)
              .on_click((_e, cx) => {
                cx.stop_propagation();
                if (showStop) this.interruptBot(cx);
                else this.submitMessage(cx);
              })
              .child(
                svg(showStop ? "mods/bots/icons/stop.svg" : "mods/bots/icons/arrow-up.svg").size(
                  showStop ? 11 : 14,
                ),
              ),
          ),
      );
  }

  renderWorkspaceChat(t, ui, bot, chat, accent) {
    const merged = reconcilePendingMessages(this.messages, this.pending, Date.now()).merged;
    const grouped = groupMessagesWithDayDividers(merged, Date.now());
    this._renderedItemCount = grouped.length || 1;
    const isWorking = this.liveStatus === "working" || this.sending;
    const showStop = isWorking && this.draftEmpty && Boolean(this.terminalAddr);
    const items = [];
    if (grouped.length === 0) {
      items.push(div().id("bot-welcome-wrap").w_full().child(this.renderWorkspaceWelcome(t, accent)));
    } else {
      for (let gi = 0; gi < grouped.length; gi++) {
        const g = grouped[gi];
        if (g.kind === "day") {
          items.push(
            h_flex()
              .id(`bot-day-${gi}`)
              .w_full()
              .py(4)
              .gap(10)
              .items_center()
              .child(div().flex_1().h(1).bg(t.border))
              .child(div().text_size(10.5).text_color(t.dim).child(g.label))
              .child(div().flex_1().h(1).bg(t.border)),
          );
        } else {
          items.push(this.renderWorkspaceMessage(g.msg, g.index, t, accent, chat));
        }
      }
    }
    const blocked = this.renderBlockedCard(t, chat);
    if (blocked) items.push(blocked);

    return v_flex()
      .id("bot-workspace-chat-surface")
      .flex_1()
      .min_h(0)
      .w_full()
      .child(
        v_flex()
          .id("bot-chat-scroll")
          .flex_1()
          .min_h(0)
          .w_full()
          .overflow_y_scrollbar()
          .track_scroll(this.chatScroll)
          .px(22)
          .py(16)
          .items_center()
          .child(
            v_flex()
              .id("bot-chat-column")
              .w_full()
              .max_w(760)
              .gap(16)
              .children(items),
          ),
      )
      .child(
        div()
          .flex_none()
          .w_full()
          .px(22)
          .pb(16)
          .pt(4)
          .items_center()
          .child(
            v_flex()
              .w_full()
              .max_w(760)
              .gap(8)
              .when(Boolean(this.showAgentMenu), (el) =>
                el.child(this.renderAgentMenu(t, accent)),
              )
              .child(this.renderComposerBox(t, accent, showStop)),
          ),
      );
  }

  renderWorkspaceTerminal(t, ui, bot, accent) {
    const addr = this.terminalAddr;
    const raw = String(this.terminalScreen || "")
      .replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, "")
      .replace(/\r/g, "");
    const lines = raw
      .split("\n")
      .map((ln) =>
        ln
          .replace(/\s+$/g, "")
          .replace(/^[\s▎▕▌▐▔▁]+/, "")
          .replace(/\s{2,}/g, "  ")
          .trim(),
      )
      .filter((ln) => ln.length > 0);
    const tail = lines.slice(-70);

    const card = v_flex()
      .w_full()
      .max_w(760)
      .rounded(12)
      .bg(t.surface)
      .border_1()
      .border_color(t.border)
      .overflow_hidden()
      .child(
        h_flex()
          .h(38)
          .w_full()
          .px(14)
          .gap(8)
          .items_center()
          .border_b_1()
          .border_color(t.border)
          .bg(t.surface)
          .child(svg("mods/bots/icons/terminal.svg").size(14).text_color(accent))
          .child(
            div()
              .text_size(12.3)
              .font_semibold()
              .text_color(t.foreground)
              .child("底层终端 · 后台常驻会话"),
          )
          .child(div().flex_1())
          .when(Boolean(addr), (el) =>
            el.child(
              div()
                .px(6)
                .py(1)
                .rounded(5)
                .bg(t.background)
                .border_1()
                .border_color(t.border)
                .text_size(10.4)
                .font_family(settings().font_family ?? "JetBrains Mono")
                .text_color(t.dim)
                .child(addr),
            ),
          ),
      )
      .child(
        tail.length > 0
          ? v_flex()
              .w_full()
              .max_h(430)
              .overflow_y_scrollbar()
              .bg(t.background)
              .px(14)
              .py(12)
              .gap(0)
              .children(
                tail.map((ln) =>
                  div()
                    .w_full()
                    .font_family(settings().font_family ?? "JetBrains Mono")
                    .text_size(11.3)
                    .text_color(t.muted)
                    .child(ln),
                ),
              )
          : v_flex()
              .w_full()
              .py(36)
              .px(16)
              .items_center()
              .gap(8)
              .bg(t.background)
              .child(svg("mods/bots/icons/terminal.svg").size(24).text_color(t.dim))
              .child(
                div()
                  .text_size(12.3)
                  .font_medium()
                  .text_color(t.muted)
                  .child(addr ? "正在读取后台终端…" : "尚未启动底层终端"),
              )
              .child(
                div()
                  .text_size(11.2)
                  .text_color(t.dim)
                  .text_center()
                  .child(
                    addr
                      ? "稍候会自动刷新屏幕摘要，或点击下方打开原生终端。"
                      : "在「原生对话」发送第一条消息后，会自动在隐藏空间启动终端，不占用任何项目标签页。",
                  ),
              ),
      )
      .child(
        h_flex()
          .w_full()
          .px(14)
          .py(10)
          .gap(8)
          .items_center()
          .border_t(1)
          .border_color(t.border)
          .bg(t.surface)
          .when(Boolean(addr), (el) =>
            el.child(
              h_flex()
                .id("bot-peek-real-term")
                .h(28)
                .px(11)
                .gap(6)
                .items_center()
                .rounded(7)
                .bg(t.solid)
                .text_color(t.solid_foreground)
                .text_size(11.5)
                .font_medium()
                .cursor_pointer()
                .hover((s) => s.opacity(0.9))
                .on_click((_e, cx) => {
                  cx.stop_propagation();
                  this.peekTerminal();
                })
                .child(svg("mods/bots/icons/terminal.svg").size(12))
                .child("打开交互式终端 (Peek)"),
            ),
          )
          .when(Boolean(addr), (el) =>
            el.child(
              h_flex()
                .id("bot-refresh-term")
                .h(28)
                .px(10)
                .gap(5)
                .items_center()
                .rounded(7)
                .border_1()
                .border_color(t.border)
                .bg(t.raised)
                .text_size(11.3)
                .text_color(t.muted)
                .cursor_pointer()
                .hover((s) => s.bg(t.hover).text_color(t.foreground))
                .on_click((_e, cx) => {
                  cx.stop_propagation();
                  this.refreshTerminalScreen(cx);
                })
                .child(svg("mods/bots/icons/refresh.svg").size(12))
                .child("刷新摘要"),
            ),
          )
          .child(div().flex_1())
          .child(
            div()
              .text_size(10.6)
              .text_color(t.dim)
              .child("隐藏空间 __herdr_bots__ · 对 Spaces / Tabs / Agents / 已归档 零泄漏"),
          ),
      );

    return v_flex()
      .id("bot-terminal-view")
      .flex_1()
      .min_h(0)
      .w_full()
      .bg(t.background)
      .child(
        h_flex()
          .flex_1()
          .min_h(0)
          .w_full()
          .items_center()
          .justify_center()
          .p(18)
          .child(card),
      );
  }

  // ======================= INSPECTOR (right Bot sidebar) =======================

  initInspector(cx) {
    this.mode = "inspector";
    this.detail = null;
    this.bot = null;
    this.persona = { soul: "", memory: "" };
    this.connectors = [];
    this.skills = [];
    this.memoryFiles = [];
    this.files = [];
    this.chats = [];
    this.templates = [];
    this.loading = true;
    this.error = null;
    this.soulEditMode = false;
    this.soulDirty = false;
    this.soulSavedFlash = false;
    this.memoryInputOpen = false;
    this.memorySavedFlash = false;
    this.addConnectorBusy = null;
    this.removingConnectorId = null;
    this.confirmDelete = false;
    this.agentMenuOpen = false;
    this.selectedFile = "SOUL.md";
    this.fileContents = {};
    this.fileLoading = null;
    this.fileError = null;
    this._syncKey = "";
    this._seenUiV = -1;
    this._loadingSoul = false;
    this._savingSoul = false;
    this._savingMemory = false;
    this._switchingAgent = false;
    this._tidying = false;
    this._loadSeq = 0;

    this.memoryInput = InputState.new({
      placeholder: "输入一条长期记忆事实，例如：所有接口变更必须检查幂等键…",
    });
    this.memoryInput.on("submit", (_e, cx) => {
      cx.stop_propagation();
      this.addMemoryFact(cx);
    });
    this.soulEditor = TextareaState.new({
      placeholder: "编写 SOUL.md 身份与行为准则…",
      rows: 12,
    });
    this.soulEditor.on("change", (_e, cx) => {
      if (!this._loadingSoul && !this.soulDirty) {
        this.soulDirty = true;
        cx.notify();
      }
    });

    if (checking()) return;
    cx.timer.every(450, (cx) => this.tickInspector(cx));
  }

  tickInspector(cx) {
    const ui = getBotUi();
    const ver = shared(BOTS_VERSION_KEY) || 0;
    const key = `${ui.active ? 1 : 0}|${ui.botId || ""}|${ver}`;
    if (key !== this._syncKey) {
      this._syncKey = key;
      this.reloadInspector(cx);
    }
    if (ui.v !== this._seenUiV) {
      this._seenUiV = ui.v;
      cx.notify();
    }
  }

  reloadInspector(cx) {
    const ui = getBotUi();
    if (!ui.active || !ui.botId) {
      this.bot = null;
      this.detail = null;
      this.loading = false;
      cx.notify();
      return;
    }
    const reqBot = ui.botId;
    const firstLoad = !this.bot || this.bot.id !== reqBot;
    if (firstLoad) {
      this.loading = true;
      this.selectedFile = "SOUL.md";
      this.fileContents = {};
      this.fileLoading = null;
      this.fileError = null;
      this.soulDirty = false;
      this.agentMenuOpen = false;
      this.confirmDelete = false;
      this.memoryInputOpen = false;
      this.removingConnectorId = null;
    }
    this._loadSeq += 1;
    const seq = this._loadSeq;
    cx.spawn(async (cx) => {
      try {
        const detail = await runBotCli(["show", reqBot, "--json"]);
        if (seq !== this._loadSeq) return;
        const nowUi = getBotUi();
        if (!nowUi.active || nowUi.botId !== reqBot) return;
        this.detail = detail;
        this.bot = detail.bot;
        this.persona = detail.persona || { soul: "", memory: "" };
        this.connectors = detail.connectors || [];
        this.skills = detail.skills || [];
        this.memoryFiles = detail.memoryFiles || [];
        this.files = detail.files || [];
        this.chats = detail.bot?.chats || [];
        this.templates = detail.templates || [];
        if (!this.soulDirty) {
          this._loadingSoul = true;
          this.soulEditor.set_value(this.persona.soul || "");
          this._loadingSoul = false;
          this.soulDirty = false;
        }
        this.fileContents["SOUL.md"] = this.persona.soul || "";
        this.fileContents["MEMORY.md"] = this.persona.memory || "";
        if (!this.selectedFile || !this.files.some((f) => f.path === this.selectedFile)) {
          this.selectedFile = "SOUL.md";
        }
        this.loading = false;
        this.error = null;
        cx.notify();
        if (nowUi.tab === "files") this.ensureSelectedFile(cx);
      } catch (e) {
        if (seq !== this._loadSeq) return;
        this.error = String(e?.message || e);
        this.loading = false;
        cx.notify();
      }
    });
  }

  setTab(tab, cx) {
    const next = this.setUi({ tab, rightOpen: true, soulEdit: false });
    this._seenUiV = next.v;
    if (tab === "files") this.ensureSelectedFile(cx);
    if (cx) cx.notify();
  }

  openSoulSub(sub, cx) {
    const next = this.setUi({
      tab: "soul",
      soulSub: sub,
      soulEdit: false,
      rightOpen: true,
    });
    this._seenUiV = next.v;
    if (cx) cx.notify();
  }

  ensureSelectedFile(cx) {
    const path = this.selectedFile;
    if (!path || this.fileContents[path] !== undefined) return;
    const home = this.persona?.home || this.detail?.persona?.home;
    if (!home) return;
    this.fileLoading = path;
    this.fileError = null;
    cx.spawn(async (cx) => {
      try {
        const text = await readTextFile(`${home}/${path}`);
        if (this.selectedFile === path) {
          this.fileContents[path] = text == null ? "（无法读取该文件）" : String(text);
          this.fileLoading = null;
          cx.notify();
        }
      } catch (e) {
        if (this.selectedFile === path) {
          this.fileLoading = null;
          this.fileError = String(e?.message || e);
          cx.notify();
        }
      }
    });
  }

  openFile(path, cx) {
    this.selectedFile = path;
    this.fileError = null;
    const next = this.setUi({ tab: "files", rightOpen: true });
    this._seenUiV = next.v;
    this.ensureSelectedFile(cx);
    cx.notify();
  }

  setSoulSub(sub, cx) {
    const next = this.setUi({ tab: "soul", soulSub: sub, soulEdit: false, rightOpen: true });
    this._seenUiV = next.v;
    cx.notify();
  }

  saveSoul(cx) {
    if (!this.bot || this._savingSoul) return;
    const text = this.soulEditor.value();
    const targetBot = this.bot.id;
    this._savingSoul = true;
    cx.spawn(async (cx) => {
      try {
        await runBotCli(
          ["persona-set", targetBot, "--stdin-json", "--json"],
          JSON.stringify({ soul: text }),
        );
        this.persona = { ...this.persona, soul: text };
        this.fileContents["SOUL.md"] = text;
        this.soulDirty = false;
        this.soulSavedFlash = true;
        this._savingSoul = false;
        this.notifyVersion();
        cx.notify();
        cx.timer.after(2400, (cx) => {
          this.soulSavedFlash = false;
          cx.notify();
        });
      } catch (e) {
        this._savingSoul = false;
        notify({
          title: "保存 SOUL.md 失败",
          body: String(e?.message || e),
          level: "error",
          timeout: 4200,
        });
        cx.notify();
      }
    });
  }

  saveMemoryText(memoryText, cx, toast = null) {
    if (!this.bot || this._savingMemory) return;
    const targetBot = this.bot.id;
    this._savingMemory = true;
    cx.spawn(async (cx) => {
      try {
        await runBotCli(
          ["persona-set", targetBot, "--stdin-json", "--json"],
          JSON.stringify({ memory: memoryText }),
        );
        this.persona = { ...this.persona, memory: memoryText };
        this.fileContents["MEMORY.md"] = memoryText;
        this._savingMemory = false;
        this.memorySavedFlash = true;
        this.notifyVersion();
        if (toast) {
          notify({ title: toast, body: "", level: "info", timeout: 2200 });
        }
        cx.notify();
        cx.timer.after(2200, (cx) => {
          this.memorySavedFlash = false;
          cx.notify();
        });
      } catch (e) {
        this._savingMemory = false;
        notify({
          title: "保存 MEMORY.md 失败",
          body: String(e?.message || e),
          level: "error",
          timeout: 4200,
        });
        cx.notify();
      }
    });
  }

  addMemoryFact(cx) {
    if (!this.bot) return;
    const fact = (this.memoryInput.value() || "").replace(/\s+/g, " ").trim();
    if (!fact) return;
    const cur = this.persona.memory || "";
    const next = appendMemoryFact(cur, fact);
    if (next === cur) {
      notify({ title: "这条记忆已存在", body: "", level: "info", timeout: 2000 });
      return;
    }
    this.memoryInput.set_value("");
    this.memoryInputOpen = false;
    this.saveMemoryText(next, cx, "已记住这条事实");
  }

  forgetMemoryFact(index, cx) {
    const cur = this.persona.memory || "";
    const next = removeMemoryFactByIndex(cur, index);
    if (next === cur) return;
    this.saveMemoryText(next, cx, "已忘记这条记忆");
  }

  toggleConnector(c, cx) {
    if (!c || this._connectorBusyId) return;
    const nextStatus = c.status === "connected" ? "disabled" : "connected";
    this._connectorBusyId = c.id;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        await runBotCli(["connector-update", c.id, "--status", nextStatus, "--json"]);
        this._connectorBusyId = null;
        this.notifyVersion();
        cx.notify();
      } catch (e) {
        this._connectorBusyId = null;
        notify({
          title: "更新连接器失败",
          body: String(e?.message || e),
          level: "error",
          timeout: 3600,
        });
        cx.notify();
      }
    });
  }

  removeConnector(c, cx) {
    if (!c || this._connectorBusyId) return;
    if (this.removingConnectorId !== c.id) {
      this.removingConnectorId = c.id;
      cx.notify();
      cx.timer.after(3200, (cx) => {
        if (this.removingConnectorId === c.id) {
          this.removingConnectorId = null;
          cx.notify();
        }
      });
      return;
    }
    this.removingConnectorId = null;
    this._connectorBusyId = c.id;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        await runBotCli(["connector-remove", c.id, "--json"]);
        this._connectorBusyId = null;
        this.notifyVersion();
        cx.notify();
      } catch (e) {
        this._connectorBusyId = null;
        notify({
          title: "移除连接器失败",
          body: String(e?.message || e),
          level: "error",
          timeout: 3600,
        });
        cx.notify();
      }
    });
  }

  addConnector(kind, cx) {
    if (!this.bot || this.addConnectorBusy) return;
    const meta = connectorMeta(kind);
    this.addConnectorBusy = meta.id;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        await runBotCli(
          [
            "connector-add",
            this.bot.id,
            "--kind",
            meta.id,
            "--name",
            meta.name,
            "--status",
            "connected",
            "--detail",
            meta.detail || "",
            "--how",
            meta.how || "",
            "--json",
          ],
        );
        this.addConnectorBusy = null;
        this.notifyVersion();
        notify({
          title: `已添加连接器：${meta.name}`,
          body: "配置已保存到本地；外部平台绑定可由对应渠道桥接接入。",
          level: "success",
          timeout: 3000,
        });
        cx.notify();
      } catch (e) {
        this.addConnectorBusy = null;
        notify({
          title: "添加连接器失败",
          body: String(e?.message || e),
          level: "error",
          timeout: 3600,
        });
        cx.notify();
      }
    });
  }

  updatePref(field, value, cx) {
    if (!this.bot || this._updatingPref) return;
    const flag = field === "look_around_on" ? "--look-around" : "--tidy-memory";
    this._updatingPref = true;
    cx.spawn(async (cx) => {
      try {
        await runBotCli(["update", this.bot.id, flag, value ? "on" : "off", "--json"]);
        this.bot = { ...this.bot, [field]: Boolean(value) };
        this._updatingPref = false;
        this.notifyVersion();
        cx.notify();
      } catch (e) {
        this._updatingPref = false;
        notify({
          title: "保存设置失败",
          body: String(e?.message || e),
          level: "error",
          timeout: 3600,
        });
        cx.notify();
      }
    });
  }

  setBotMascot(code, cx) {
    if (!this.bot) return;
    const avatar = `mascot:${code}`;
    if (this.bot.avatar === avatar) return;
    const targetBot = this.bot.id;
    cx.spawn(async (cx) => {
      try {
        await runBotCli(["update", targetBot, "--avatar", avatar, "--json"]);
        this.bot = { ...this.bot, avatar };
        this.notifyVersion();
        cx.notify();
      } catch (e) {
        notify({
          title: "切换头像失败",
          body: String(e?.message || e),
          level: "error",
          timeout: 3600,
        });
        cx.notify();
      }
    });
  }

  tidyMemory(cx) {
    if (!this.bot || this._tidying) return;
    this._tidying = true;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const res = await runBotCli(["tidy-memory", this.bot.id, "--json"]);
        this._tidying = false;
        this.notifyVersion();
        notify({
          title: "记忆整理完成",
          body:
            res.removed > 0
              ? `已合并去重 ${res.removed} 条重复记忆，并归档到 ${res.archive_path || "memory/archive.md"}`
              : "MEMORY.md 已经很干净，无需改动",
          level: "info",
          timeout: 3200,
        });
        cx.notify();
      } catch (e) {
        this._tidying = false;
        notify({
          title: "整理记忆失败",
          body: String(e?.message || e),
          level: "error",
          timeout: 3800,
        });
        cx.notify();
      }
    });
  }

  lookAroundNow(cx) {
    if (!this.bot) return;
    this.notifyVersion();
    notify({
      title: "已刷新 Bot 状态",
      body:
        this.bot.look_around_on !== false
          ? "当前巡视计划：每 4 小时（08:00–20:00）；下一条消息或定时触发时自动巡检。"
          : "定时主动巡视当前已关闭；可在设置中开启。",
      level: "info",
      timeout: 3000,
    });
    cx.notify();
  }

  deleteBot(cx) {
    if (!this.bot || this._deleting) return;
    if (!this.confirmDelete) {
      this.confirmDelete = true;
      cx.notify();
      cx.timer.after(3200, (cx) => {
        if (this.confirmDelete) {
          this.confirmDelete = false;
          cx.notify();
        }
      });
      return;
    }
    const bot = this.bot;
    this.confirmDelete = false;
    this._deleting = true;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const owned = (terminals() || []).filter(
          (tm) => tm.state === "live" && tm.labels?.["herdr.bot"] === bot.id,
        );
        for (const tm of owned) {
          await hc(["kill", tm.address]).catch(() => {});
          await hc(["rm", tm.address]).catch(() => {});
        }
        await runBotCli(["delete", bot.id, "--json"]);
        this._deleting = false;
        this.setUi({ active: false, botId: null, chatId: null, tab: "home" });
        this.notifyVersion();
        notify({
          title: `已移除「${bot.name}」`,
          body: "人设与记忆已安全移入 ~/.config/herdr-app/bots/.trash",
          level: "info",
          timeout: 3200,
        });
        cx.notify();
      } catch (e) {
        this._deleting = false;
        notify({
          title: "删除 Bot 失败",
          body: String(e?.message || e),
          level: "error",
          timeout: 3800,
        });
        cx.notify();
      }
    });
  }

  inspectorStatus(bot) {
    if (!bot) return { status: "offline", label: "离线", note: "", doneColor: null };
    const offline =
      Boolean(bot.machine) &&
      !(machines() || []).some((m) => m.name === bot.machine && m.layout === "ready");
    if (offline) {
      return { status: "offline", label: "离线", note: `${bot.machine} · 暂不可达` };
    }
    const liveTerms = (terminals() || []).filter(
      (tm) => tm.state === "live" && tm.labels?.["herdr.bot"] === bot.id,
    );
    const agBy = new Map((agents() || []).map((a) => [a.address, a]));
    const anyBlocked = liveTerms.some((tm) => agBy.get(tm.address)?.status === "blocked");
    if (anyBlocked) {
      return { status: "blocked", label: "等待确认", note: "后台终端正在等待你的权限确认" };
    }
    const anyWorking = liveTerms.some((tm) => agBy.get(tm.address)?.status === "working");
    if (anyWorking) {
      return { status: "working", label: "工作中", note: "后台终端正在执行任务" };
    }
    const hostNote = bot.machine
      ? `在 ${bot.machine} 上运行`
      : bot.look_around_on !== false
        ? "空闲 · 此电脑 · 巡视 每 4 小时"
        : "空闲 · 此电脑 · 按需唤醒";
    if (liveTerms.length > 0) {
      return { status: "online", label: "在线", note: hostNote };
    }
    return { status: "resting", label: "待命", note: hostNote };
  }

  inspectorNeeds(bot) {
    const items = [];
    if (!bot) return items;
    const liveTerms = (terminals() || []).filter(
      (tm) => tm.state === "live" && tm.labels?.["herdr.bot"] === bot.id,
    );
    const agBy = new Map((agents() || []).map((a) => [a.address, a]));
    const blocked = liveTerms.filter((tm) => agBy.get(tm.address)?.status === "blocked");
    if (blocked.length > 0) {
      const addr = blocked[0].address;
      items.push({
        id: "perm",
        icon: "mods/bots/icons/shield.svg",
        title: `权限审批等待处理${blocked.length > 1 ? ` (${blocked.length})` : ""}`,
        sub: "后台终端需要你确认后才会继续执行",
        action: () => run("terminal.peek", { terminal: addr }),
      });
    }
    for (const c of this.connectors || []) {
      if (c.status === "needs_auth") {
        const meta = connectorMeta(c.kind);
        items.push({
          id: `conn-${c.id}`,
          icon: "mods/bots/icons/plug.svg",
          title: `${c.name || meta.name} 需要重新授权`,
          sub: c.detail || "连接器登录状态已失效",
          action: (cx) => this.setTab("connectors", cx),
        });
      }
    }
    return items;
  }

  renderConnectorRow(c, t, compact = false) {
    const meta = connectorMeta(c.kind);
    const ok = c.status === "connected";
    const warn = c.status === "needs_auth";
    return h_flex()
      .id(`bot-conn-row-${c.id}`)
      .px(11)
      .py(9)
      .gap(9)
      .items_start()
      .child(connectorLogo(meta, 26))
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
                  .min_w(0)
                  .truncate()
                  .text_size(12.5)
                  .font_medium()
                  .text_color(t.foreground)
                  .child(c.name || meta.name),
              )
              .child(
                div()
                  .flex_none()
                  .px(6)
                  .py(1)
                  .rounded(99)
                  .bg(
                    ok
                      ? hexWithAlpha(t.done || "#10B981", "22")
                      : warn
                        ? hexWithAlpha(t.blocked || "#ef4444", "22")
                        : t.raised,
                  )
                  .text_size(10)
                  .font_medium()
                  .text_color(ok ? t.done || "#10B981" : warn ? t.blocked : t.muted)
                  .child(connectorStatusLabel(c.status)),
              ),
          )
          .when(Boolean(c.detail), (el) =>
            el.child(
              div()
                .w_full()
                .text_size(11.2)
                .text_color(t.muted)
                .truncate()
                .child(c.detail),
            ),
          )
          .when(Boolean(c.how), (el) =>
            el.child(
              div()
                .w_full()
                .text_size(10.5)
                .text_color(t.dim)
                .truncate()
                .child(`提问方式：${c.how}`),
            ),
          )
          .when(!compact, (el) =>
            el.child(
              h_flex()
                .gap(6)
                .pt(4)
                .child(
                  h_flex()
                    .id(`bot-conn-toggle-${c.id}`)
                    .h(22)
                    .px(7)
                    .items_center()
                    .rounded(5)
                    .border_1()
                    .border_color(t.border)
                    .bg(t.raised)
                    .text_size(10.5)
                    .text_color(t.muted)
                    .cursor_pointer()
                    .hover((s) => s.bg(t.hover).text_color(t.foreground))
                    .on_click((_e, cx) => this.toggleConnector(c, cx))
                    .child(ok ? "停用" : "启用"),
                )
                .child(
                  h_flex()
                    .id(`bot-conn-remove-${c.id}`)
                    .h(22)
                    .px(7)
                    .items_center()
                    .rounded(5)
                    .border_1()
                    .border_color(
                      this.removingConnectorId === c.id
                        ? hexWithAlpha(t.blocked || "#ef4444", "66")
                        : t.border,
                    )
                    .bg(t.raised)
                    .text_size(10.5)
                    .text_color(this.removingConnectorId === c.id ? t.blocked : t.muted)
                    .cursor_pointer()
                    .hover((s) => s.bg(t.hover).text_color(t.foreground))
                    .on_click((_e, cx) => this.removeConnector(c, cx))
                    .child(this.removingConnectorId === c.id ? "再次点击确认移除" : "移除"),
                ),
            ),
          ),
      );
  }

  renderInspector(t) {
    const ui = getBotUi();
    if (!ui.active) {
      return div().id("bot-inspector-idle").size_full().bg(t.chrome);
    }
    if (!this.bot && this.loading) {
      return v_flex()
        .id("bot-inspector-loading")
        .size_full()
        .min_h(0)
        .bg(t.chrome)
        .items_center()
        .justify_center()
        .gap(8)
        .child(svg("mods/workspace-chrome/spinner.svg").size(16).text_color(t.accent).spin(900))
        .child(div().text_size(11.5).text_color(t.dim).child("正在加载 Bot 详情…"));
    }
    const bot = this.bot;
    if (!bot) {
      return v_flex()
        .id("bot-inspector-empty")
        .size_full()
        .min_h(0)
        .bg(t.chrome)
        .items_center()
        .justify_center()
        .p(16)
        .child(
          div()
            .text_size(11.5)
            .text_color(t.blocked)
            .child(this.error ? `加载失败：${this.error}` : "未选择 Bot"),
        );
    }
    const accent = bot.color || t.accent;
    const status = this.inspectorStatus(bot);
    const needs = this.inspectorNeeds(bot);
    const tab = ui.tab;
    const bodyForTab =
      tab === "soul"
        ? this.renderInspectorSoul(t, bot, accent, status)
        : tab === "connectors"
          ? this.renderInspectorConnectors(t, bot, accent)
          : tab === "chats"
            ? this.renderInspectorChats(t, bot, accent)
            : tab === "files"
              ? this.renderInspectorFiles(t, bot, accent)
              : tab === "settings"
                ? this.renderInspectorSettings(t, bot, accent, status)
                : this.renderInspectorHome(t, bot, accent, status, needs);

    const railItems = [
      { id: "home", icon: "mods/bots/icons/house.svg", label: "主页：待处理、人设与连接器概览", badge: needs.length },
      { id: "soul", icon: "mods/bots/icons/book-open.svg", label: "灵魂与记忆（SOUL.md / MEMORY.md / 技能）", badge: 0 },
      { id: "connectors", icon: "mods/bots/icons/plug.svg", label: "连接器：外部消息渠道", badge: (this.connectors || []).filter((c) => c.status === "needs_auth").length },
      { id: "chats", icon: "mods/bots/icons/chats.svg", label: "全部聊天与支线话题", badge: 0 },
      { id: "files", icon: "mods/bots/icons/folder.svg", label: "Bot 文件目录", badge: 0 },
    ];
    const railBtn = (item) => {
      const on = tab === item.id;
      return div()
        .id(`bot-rail-${item.id}`)
        .relative()
        .size(30)
        .rounded(8)
        .flex()
        .items_center()
        .justify_center()
        .cursor_pointer()
        .tooltip(item.label)
        .when(on, (el) => el.bg(t.selected).text_color(t.foreground))
        .when(!on, (el) =>
          el.text_color(t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground)),
        )
        .on_mouse_down("left", stopMouse)
        .on_click((_e, cx) => {
          cx.stop_propagation();
          this.setTab(item.id, cx);
        })
        .child(svg(item.icon).size(15))
        .when(item.badge > 0, (el) =>
          el.child(
            div()
              .absolute()
              .top(1)
              .right(1)
              .min_w(13)
              .h(13)
              .px(3)
              .rounded(99)
              .bg(t.accent)
              .text_color("#ffffff")
              .text_size(8.5)
              .font_bold()
              .flex()
              .items_center()
              .justify_center()
              .child(String(item.badge)),
          ),
        );
    };

    return h_flex()
      .id("bot-inspector-root")
      .size_full()
      .min_w(0)
      .min_h(0)
      .bg(t.chrome)
      .track_focus(this.handle)
      .on_key_down((e, cx) => {
        if (e.keystroke === "cmd-s") {
          cx.stop_propagation();
          if (tab === "soul" && (getBotUi().soulSub || "soul") === "soul") this.saveSoul(cx);
        }
      })
      .child(
        v_flex()
          .id("bot-inspector-panel")
          .flex_1()
          .min_w(0)
          .h_full()
          .min_h(0)
          .child(
            h_flex()
              .id("bot-inspector-header")
              .flex_none()
              .px(14)
              .py(10)
              .gap(10)
              .items_center()
              .border_b_1()
              .border_color(t.border)
              .child(
                div()
                  .relative()
                  .flex_none()
                  .size(36)
                  .child(renderBotAvatar(bot.avatar, 36, t, accent, 10))
                  .child(
                    div()
                      .absolute()
                      .right(-2)
                      .bottom(-2)
                      .size(9)
                      .rounded(99)
                      .bg(
                        status.status === "blocked"
                          ? t.blocked
                          : status.status === "working"
                            ? t.working || accent
                            : status.status === "offline"
                              ? t.dim
                              : t.done || "#10B981",
                      )
                      .border(2)
                      .border_color(t.chrome),
                  ),
              )
              .child(
                v_flex()
                  .flex_1()
                  .min_w(0)
                  .gap(1)
                  .child(
                    h_flex()
                      .gap(6)
                      .items_center()
                      .child(
                        div()
                          .min_w(0)
                          .truncate()
                          .text_size(14)
                          .font_semibold()
                          .text_color(t.foreground)
                          .child(bot.name),
                      )
                      .child(
                        div()
                          .flex_none()
                          .px(6)
                          .py(1)
                          .rounded(99)
                          .bg(
                            status.status === "blocked"
                              ? hexWithAlpha(t.blocked || "#ef4444", "22")
                              : status.status === "offline"
                                ? t.raised
                                : hexWithAlpha(t.done || "#10B981", "22"),
                          )
                          .text_size(10)
                          .font_medium()
                          .text_color(
                            status.status === "blocked"
                              ? t.blocked
                              : status.status === "offline"
                                ? t.dim
                                : t.done || "#10B981",
                          )
                          .child(status.label),
                      ),
                  )
                  .child(
                    div()
                      .w_full()
                      .truncate()
                      .text_size(11.3)
                      .text_color(t.muted)
                      .child(status.note),
                  ),
              )
              .child(
                div()
                  .id("bot-inspector-gear")
                  .size(26)
                  .flex_none()
                  .flex()
                  .items_center()
                  .justify_center()
                  .rounded(6)
                  .cursor_pointer()
                  .tooltip("Bot 设置")
                  .when(tab === "settings", (el) => el.bg(t.selected).text_color(t.foreground))
                  .when(tab !== "settings", (el) =>
                    el.text_color(t.dim).hover((s) => s.bg(t.hover).text_color(t.foreground)),
                  )
                  .on_mouse_down("left", stopMouse)
                  .on_click((_e, cx) => {
                    cx.stop_propagation();
                    this.setTab("settings", cx);
                  })
                  .child(svg("mods/bots/icons/gear.svg").size(14)),
              ),
          )
          .child(
            v_flex()
              .id("bot-inspector-body")
              .flex_1()
              .min_h(0)
              .w_full()
              .overflow_y_scrollbar()
              .px(12)
              .py(12)
              .gap(14)
              .child(bodyForTab),
          ),
      )
      .child(
        v_flex()
          .id("bot-activity-rail")
          .w(42)
          .flex_none()
          .h_full()
          .bg(t.background)
          .border_l(1)
          .border_color(t.border)
          .py(10)
          .gap(6)
          .items_center()
          .children(railItems.map(railBtn))
          .child(div().flex_1())
          .child(
            div()
              .id("bot-rail-settings")
              .size(30)
              .rounded(8)
              .flex()
              .items_center()
              .justify_center()
              .cursor_pointer()
              .tooltip("Bot 设置")
              .when(tab === "settings", (el) => el.bg(t.selected).text_color(t.foreground))
              .when(tab !== "settings", (el) =>
                el.text_color(t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground)),
              )
              .on_mouse_down("left", stopMouse)
              .on_click((_e, cx) => {
                cx.stop_propagation();
                this.setTab("settings", cx);
              })
              .child(svg("mods/bots/icons/gear.svg").size(15)),
          ),
      );
  }

  // -------- Inspector sections --------

  renderSectionTitle(title, actionLabel, actionId, onAction, t) {
    return h_flex()
      .w_full()
      .min_h(20)
      .px(4)
      .items_center()
      .justify_between()
      .child(div().text_size(12).font_medium().text_color(t.muted).child(title))
      .when(Boolean(actionLabel), (el) =>
        el.child(
          h_flex()
            .id(actionId || "sec-action")
            .px(5)
            .py(2)
            .rounded(5)
            .text_size(11.3)
            .font_medium()
            .text_color(t.accent)
            .cursor_pointer()
            .hover((s) => s.bg(t.hover))
            .on_click((_e, cx) => onAction(cx))
            .child(actionLabel),
        ),
      );
  }

  renderInspectorHome(t, bot, accent, status, needs) {
    const facts = parseMemoryFacts(this.persona.memory || "");
    const soulIntro = extractSoulIntro(this.persona.soul || "");
    const root = v_flex().w_full().gap(14);

    // Needs you
    root.child(
      v_flex()
        .w_full()
        .gap(6)
        .child(
          this.renderSectionTitle(
            needs.length > 0 ? `需要你处理 (${needs.length})` : "需要你处理",
            null,
            null,
            null,
            t,
          ),
        )
        .child(
          v_flex()
            .w_full()
            .rounded(10)
            .bg(t.surface)
            .border_1()
            .border_color(t.border)
            .overflow_hidden()
            .when(needs.length === 0, (el) =>
              el.child(
                h_flex()
                  .px(11)
                  .py(9)
                  .gap(7)
                  .items_center()
                  .child(svg("mods/bots/icons/check.svg").size(13).text_color(t.done || "#10B981"))
                  .child(
                    div()
                      .text_size(11.5)
                      .text_color(t.dim)
                      .child("一切正常 · 暂无待处理的权限审批或异常连接器"),
                  ),
              ),
            )
            .children(
              needs.map((it, idx) =>
                h_flex()
                  .id(`bot-need-${it.id}`)
                  .w_full()
                  .px(11)
                  .py(9)
                  .gap(9)
                  .items_center()
                  .cursor_pointer()
                  .hover((s) => s.bg(t.hover))
                  .when(idx > 0, (el) => el.border_t(1).border_color(t.border))
                  .on_click((_e, cx) => {
                    cx.stop_propagation();
                    it.action(cx);
                  })
                  .child(svg(it.icon).size(14).flex_none().text_color(t.blocked))
                  .child(
                    v_flex()
                      .flex_1()
                      .min_w(0)
                      .gap(2)
                      .child(
                        div()
                          .text_size(12.3)
                          .font_medium()
                          .text_color(t.foreground)
                          .truncate()
                          .child(it.title),
                      )
                      .child(
                        div()
                          .text_size(10.8)
                          .text_color(t.dim)
                          .truncate()
                          .child(it.sub),
                      ),
                  )
                  .child(svg("mods/bots/icons/chevron-right.svg").size(12).text_color(t.dim)),
              ),
            ),
        ),
    );

    // Persona & memory quick cards
    root.child(
      v_flex()
        .w_full()
        .gap(6)
        .child(
          this.renderSectionTitle(
            "人设与长期记忆",
            "编辑 SOUL.md →",
            "bot-home-edit-soul",
            (cx) => {
              this.openSoulSub("soul", cx);
            },
            t,
          ),
        )
        .child(
          v_flex()
            .w_full()
            .rounded(10)
            .bg(t.surface)
            .border_1()
            .border_color(t.border)
            .overflow_hidden()
            .child(
              h_flex()
                .id("bot-home-soul")
                .w_full()
                .px(11)
                .py(9)
                .gap(9)
                .items_center()
                .cursor_pointer()
                .hover((s) => s.bg(t.hover))
                .on_click((_e, cx) => {
                  this.openSoulSub("soul", cx);
                })
                .child(svg("mods/bots/icons/book-open.svg").size(14).flex_none().text_color(t.muted))
                .child(
                  v_flex()
                    .flex_1()
                    .min_w(0)
                    .gap(2)
                    .child(
                      div()
                        .text_size(12.5)
                        .font_medium()
                        .text_color(t.foreground)
                        .child("灵魂 (SOUL.md)"),
                    )
                    .child(
                      div()
                        .w_full()
                        .truncate()
                        .text_size(11)
                        .text_color(t.dim)
                        .child(soulIntro),
                    ),
                )
                .child(svg("mods/bots/icons/chevron-right.svg").size(12).text_color(t.dim)),
            )
            .child(
              h_flex()
                .id("bot-home-memory")
                .w_full()
                .px(11)
                .py(9)
                .gap(9)
                .items_center()
                .border_t(1)
                .border_color(t.border)
                .cursor_pointer()
                .hover((s) => s.bg(t.hover))
                .on_click((_e, cx) => {
                  this.openSoulSub("memory", cx);
                })
                .child(svg("mods/bots/icons/sparkles.svg").size(14).flex_none().text_color(t.muted))
                .child(
                  v_flex()
                    .flex_1()
                    .min_w(0)
                    .gap(2)
                    .child(
                      div()
                        .text_size(12.5)
                        .font_medium()
                        .text_color(t.foreground)
                        .child("记忆 (MEMORY.md)"),
                    )
                    .child(
                      div()
                        .w_full()
                        .truncate()
                        .text_size(11)
                        .text_color(t.dim)
                        .child(`已记住 ${facts.length} 条关键事实 · ${(this.memoryFiles || []).length} 个主题文件`),
                    ),
                )
                .child(svg("mods/bots/icons/chevron-right.svg").size(12).text_color(t.dim)),
            )
            .child(
              h_flex()
                .id("bot-home-skills")
                .w_full()
                .px(11)
                .py(9)
                .gap(9)
                .items_center()
                .border_t(1)
                .border_color(t.border)
                .cursor_pointer()
                .hover((s) => s.bg(t.hover))
                .on_click((_e, cx) => {
                  this.openSoulSub("skills", cx);
                })
                .child(svg("mods/bots/icons/cpu.svg").size(14).flex_none().text_color(t.muted))
                .child(
                  v_flex()
                    .flex_1()
                    .min_w(0)
                    .gap(2)
                    .child(
                      div()
                        .text_size(12.5)
                        .font_medium()
                        .text_color(t.foreground)
                        .child("已挂载技能 (Skills)"),
                    )
                    .child(
                      div()
                        .w_full()
                        .truncate()
                        .text_size(11)
                        .text_color(t.dim)
                        .child(
                          (this.skills || []).length
                            ? this.skills.map((s) => s.name).join(" · ")
                            : "尚未挂载专属技能",
                        ),
                    ),
                )
                .child(
                  div()
                    .flex_none()
                    .text_size(11)
                    .text_color(t.dim)
                    .child(`${(this.skills || []).length} 个`),
                )
                .child(svg("mods/bots/icons/chevron-right.svg").size(12).text_color(t.dim)),
            ),
        ),
    );

    // Connectors quick list
    const connRoot = v_flex()
      .w_full()
      .gap(6)
      .child(
        this.renderSectionTitle(
          "连接器（外部消息渠道）",
          "管理 / 添加 →",
          "bot-home-manage-connectors",
          (cx) => this.setTab("connectors", cx),
          t,
        ),
      )
      .child(
        v_flex()
          .w_full()
          .rounded(10)
          .bg(t.surface)
          .border_1()
          .border_color(t.border)
          .overflow_hidden()
          .when((this.connectors || []).length === 0, (el) =>
            el.child(
              h_flex()
                .w_full()
                .px(11)
                .py(10)
                .items_center()
                .justify_between()
                .gap(8)
                .child(div().text_size(11.5).text_color(t.dim).child("尚未添加飞书 / Telegram / Webhook 等外部渠道"))
                .child(
                  h_flex()
                    .id("bot-home-add-connector")
                    .h(24)
                    .px(8)
                    .items_center()
                    .rounded(6)
                    .bg(t.raised)
                    .border_1()
                    .border_color(t.border)
                    .text_size(11)
                    .text_color(t.foreground)
                    .cursor_pointer()
                    .hover((s) => s.bg(t.hover))
                    .on_click((_e, cx) => {
                      cx.stop_propagation();
                      this.addConnectorOpen = true;
                      this.setTab("connectors", cx);
                    })
                    .child("+ 添加"),
                ),
            ),
          )
          .children(
            (this.connectors || []).map((c, idx) =>
              h_flex()
                .id(`bot-home-conn-${c.id}`)
                .w_full()
                .when(idx > 0, (el) => el.border_t(1).border_color(t.border))
                .child(this.renderConnectorRow(c, t, true)),
            ),
          ),
      );
    root.child(connRoot);

    // Schedule / maintenance card
    root.child(
      v_flex()
        .w_full()
        .gap(6)
        .child(this.renderSectionTitle("定时巡视与记忆维护", null, null, null, t))
        .child(
          v_flex()
            .w_full()
            .rounded(10)
            .bg(t.surface)
            .border_1()
            .border_color(t.border)
            .overflow_hidden()
            .child(
              h_flex()
                .w_full()
                .px(11)
                .py(9)
                .gap(9)
                .items_center()
                .child(svg("mods/bots/icons/clock.svg").size(14).flex_none().text_color(t.muted))
                .child(
                  v_flex()
                    .flex_1()
                    .min_w(0)
                    .gap(1)
                    .child(
                      div()
                        .text_size(12.3)
                        .font_medium()
                        .text_color(t.foreground)
                        .child("主动巡视 (Look around)"),
                    )
                    .child(
                      div()
                        .text_size(11)
                        .text_color(t.dim)
                        .child(
                          bot.look_around_on !== false
                            ? "每 4 小时 · 08:00–20:00"
                            : "已关闭 · 可在设置中开启",
                        ),
                    ),
                )
                .child(
                  h_flex()
                    .id("bot-look-around-now")
                    .h(24)
                    .px(8)
                    .items_center()
                    .rounded(6)
                    .border_1()
                    .border_color(t.border)
                    .bg(t.raised)
                    .text_size(11)
                    .text_color(t.foreground)
                    .cursor_pointer()
                    .hover((s) => s.bg(t.hover))
                    .on_click((_e, cx) => this.lookAroundNow(cx))
                    .child("立即巡视"),
                ),
            )
            .child(
              h_flex()
                .w_full()
                .px(11)
                .py(9)
                .gap(9)
                .items_center()
                .border_t(1)
                .border_color(t.border)
                .child(svg("mods/bots/icons/sparkles.svg").size(14).flex_none().text_color(t.muted))
                .child(
                  v_flex()
                    .flex_1()
                    .min_w(0)
                    .gap(1)
                    .child(
                      div()
                        .text_size(12.3)
                        .font_medium()
                        .text_color(t.foreground)
                        .child("整理记忆 (Tidy up)"),
                    )
                    .child(
                      div()
                        .text_size(11)
                        .text_color(t.dim)
                        .child("合并重复记忆，并将重复项安全归档到 memory/archive.md"),
                    ),
                )
                .child(
                  h_flex()
                    .id("bot-tidy-memory-now")
                    .h(24)
                    .px(8)
                    .items_center()
                    .rounded(6)
                    .border_1()
                    .border_color(t.border)
                    .bg(t.raised)
                    .text_size(11)
                    .text_color(t.foreground)
                    .cursor_pointer()
                    .hover((s) => s.bg(t.hover))
                    .on_click((_e, cx) => this.tidyMemory(cx))
                    .child(this._tidying ? "整理中…" : "立即整理"),
                ),
            ),
        )
        .child(
          div()
            .px(4)
            .text_size(11)
            .text_color(t.dim)
            .child(`关联目录：${this.persona?.home || bot.id}`),
        ),
    );
    return root;
  }

  renderInspectorSoul(t, bot, accent, status) {
    const facts = parseMemoryFacts(this.persona.memory || "");
    const curUi = getBotUi();
    const sub = curUi.soulSub || "soul";
    const editOn = Boolean(curUi.soulEdit);
    const seg = (id, label) => {
      const on = sub === id;
      return h_flex()
        .id(`bot-soul-seg-${id}`)
        .flex_1()
        .h(28)
        .items_center()
        .justify_center()
        .rounded(6)
        .cursor_pointer()
        .text_size(11.5)
        .when(on, (el) => el.bg(t.raised).text_color(t.foreground).font_medium())
        .when(!on, (el) => el.text_color(t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground)))
        .on_click((_e, cx) => {
          cx.stop_propagation();
          this.setSoulSub(id, cx);
        })
        .child(label);
    };

    const header = h_flex()
      .w_full()
      .h(32)
      .p(2)
      .gap(2)
      .rounded(8)
      .bg(t.surface)
      .border_1()
      .border_color(t.border)
      .children([
        seg("soul", "灵魂 SOUL.md"),
        seg("memory", `记忆 (${facts.length})`),
        seg("skills", `技能 (${(this.skills || []).length})`),
      ]);

    if (sub === "soul") {
      const soulText = this.persona.soul || "";
      const lines = soulText ? soulText.split(/\r?\n/).length : 0;
      const chars = soulText.length;
      const toolTab = (edit) => {
        const on = editOn === edit;
        return h_flex()
          .id(edit ? "bot-soul-tab-edit" : "bot-soul-tab-read")
          .h(22)
          .px(7)
          .items_center()
          .rounded(5)
          .text_size(11)
          .cursor_pointer()
          .when(on, (el) => el.bg(t.raised).text_color(t.foreground))
          .when(!on, (el) => el.text_color(t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground)))
          .on_click((_e, cx) => {
            cx.stop_propagation();
            const next = this.setUi({ soulEdit: edit });
            this._seenUiV = next.v;
            if (edit) cx.timer.after(40, () => this.soulEditor?.focus());
            cx.notify();
          })
          .child(edit ? "编辑" : "阅读");
      };
      const saveBadge = h_flex()
        .gap(5)
        .items_center()
        .when(this.soulSavedFlash, (el) =>
          el.child(div().text_size(10.8).text_color(t.done || "#10B981").child("已保存 · 下轮生效")),
        )
        .when(!this.soulSavedFlash && this.soulDirty, (el) =>
          el.child(div().text_size(10.8).text_color(t.working || accent).child("未保存")),
        )
        .when(!this.soulSavedFlash && !this.soulDirty, (el) =>
          el.child(div().text_size(10.8).text_color(t.dim).child("已同步")),
        );

      const editorBody = editOn
        ? div()
            .w_full()
            .bg(t.background)
            .border_t(1)
            .border_color(t.border)
            .child(
              Textarea.new(this.soulEditor)
                .w_full()
                .min_w(0)
                .h(252)
                .font_family(settings().font_family ?? "JetBrains Mono")
                .text_size(12)
                .text_color(t.foreground),
            )
        : div()
            .w_full()
            .min_h(160)
            .max_h(360)
            .overflow_y_scrollbar()
            .px(13)
            .py(12)
            .text_size(12.5)
            .text_color(t.foreground)
            .child(
              soulText.trim()
                ? TextView.markdown("bot-inspector-soul-preview", soulText).selectable()
                : div().text_size(11.8).text_color(t.dim).child("尚未填写 SOUL.md，点击右上角「编辑」开始编写。"),
            );
      return v_flex()
        .w_full()
        .gap(10)
        .child(header)
        .child(
          v_flex()
            .w_full()
            .rounded(10)
            .bg(t.surface)
            .border_1()
            .border_color(t.border)
            .overflow_hidden()
            .child(
              h_flex()
                .w_full()
                .h(40)
                .px(11)
                .items_center()
                .justify_between()
                .gap(8)
                .bg(t.surface)
                .child(
                  h_flex()
                    .gap(7)
                    .items_center()
                    .min_w(0)
                    .child(
                      div()
                        .text_size(12)
                        .font_semibold()
                        .font_family(settings().font_family ?? "JetBrains Mono")
                        .text_color(t.foreground)
                        .child("SOUL.md"),
                    )
                    .child(saveBadge),
                )
                .child(
                  h_flex()
                    .gap(2)
                    .p(2)
                    .rounded(7)
                    .bg(t.background)
                    .border_1()
                    .border_color(t.border)
                    .children([toolTab(false), toolTab(true)]),
                ),
            )
            .child(editorBody)
            .child(
              h_flex()
                .w_full()
                .h(34)
                .px(12)
                .items_center()
                .justify_between()
                .border_t(1)
                .border_color(t.border)
                .bg(t.surface)
                .child(
                  div()
                    .text_size(10.8)
                    .text_color(t.dim)
                    .child(`${lines} 行 · ${chars} 字`),
                )
                .child(
                  h_flex()
                    .gap(8)
                    .items_center()
                    .child(
                      div()
                        .text_size(10.5)
                        .text_color(t.dim)
                        .child("保存后下一条消息自动增量注入"),
                    )
                    .child(
                      h_flex()
                        .id("bot-soul-save-btn")
                        .h(24)
                        .px(9)
                        .items_center()
                        .rounded(6)
                        .when(this.soulDirty, (el) =>
                          el.bg(t.solid).text_color(t.solid_foreground).cursor_pointer().hover((s) => s.opacity(0.9)),
                        )
                        .when(!this.soulDirty, (el) =>
                          el.bg(t.raised).text_color(t.dim),
                        )
                        .text_size(11)
                        .font_medium()
                        .when(!this._savingSoul, (el) =>
                          el.on_click((_e, cx) => this.saveSoul(cx)),
                        )
                        .child(this._savingSoul ? "保存中…" : "保存 (⌘S)"),
                    ),
                ),
            ),
        );
    }

    if (sub === "memory") {
      const inputRow = this.memoryInputOpen
        ? h_flex()
            .w_full()
            .gap(6)
            .items_center()
            .px(11)
            .py(8)
            .bg(t.background)
            .child(
              h_flex()
                .flex_1()
                .min_w(0)
                .h(30)
                .px(8)
                .items_center()
                .rounded(7)
                .bg(t.surface)
                .border_1()
                .border_color(t.accent)
                .child(
                  Input.new(this.memoryInput)
                    .flex_1()
                    .min_w(0)
                    .h_full()
                    .text_size(11.5)
                    .text_color(t.foreground),
                ),
            )
            .child(
              h_flex()
                .id("bot-memory-add-confirm")
                .h(28)
                .px(9)
                .items_center()
                .rounded(6)
                .bg(t.solid)
                .text_color(t.solid_foreground)
                .text_size(11)
                .font_medium()
                .cursor_pointer()
                .on_click((_e, cx) => this.addMemoryFact(cx))
                .child("添加"),
            )
        : null;

      const factRows =
        facts.length === 0
          ? [
              div()
                .px(11)
                .py(12)
                .text_size(11.5)
                .text_color(t.dim)
                .child("尚未记录长期记忆事实，点击「+ 添加记忆」记录第一条。"),
            ]
          : facts.map((fact, idx) =>
              h_flex()
                .id(`bot-fact-${idx}`)
                .w_full()
                .px(11)
                .py(9)
                .gap(8)
                .items_start()
                .when(idx > 0, (el) => el.border_t(1).border_color(t.border))
                .child(div().text_size(12).text_color(t.accent).child("•"))
                .child(
                  div()
                    .flex_1()
                    .min_w(0)
                    .text_size(12.2)
                    .text_color(t.foreground)
                    .child(fact),
                )
                .child(
                  h_flex()
                    .id(`bot-fact-forget-${idx}`)
                    .h(22)
                    .px(6)
                    .items_center()
                    .rounded(5)
                    .text_size(10.5)
                    .text_color(t.dim)
                    .cursor_pointer()
                    .hover((s) => s.bg(t.hover).text_color(t.blocked))
                    .on_click((_e, cx) => {
                      cx.stop_propagation();
                      this.forgetMemoryFact(idx, cx);
                    })
                    .child("忘记"),
                ),
            );

      return v_flex()
        .w_full()
        .gap(10)
        .child(header)
        .child(
          v_flex()
            .w_full()
            .gap(6)
            .child(
              this.renderSectionTitle(
                "它知道的事 (MEMORY.md)",
                "+ 添加记忆",
                "bot-add-memory-btn",
                (cx) => {
                  this.memoryInputOpen = !this.memoryInputOpen;
                  cx.notify();
                  if (this.memoryInputOpen) cx.timer.after(30, () => this.memoryInput?.focus());
                },
                t,
              ),
            )
            .child(
              v_flex()
                .w_full()
                .rounded(10)
                .bg(t.surface)
                .border_1()
                .border_color(t.border)
                .overflow_hidden()
                .when(Boolean(inputRow), (el) =>
                  el.child(div().border_b_1().border_color(t.border).child(inputRow)),
                )
                .children(factRows),
            ),
        )
        .child(
          v_flex()
            .w_full()
            .gap(6)
            .child(this.renderSectionTitle("主题记忆文件 (memory/*.md)", null, null, null, t))
            .child(
              v_flex()
                .w_full()
                .rounded(10)
                .bg(t.surface)
                .border_1()
                .border_color(t.border)
                .overflow_hidden()
                .when((this.memoryFiles || []).length === 0, (el) =>
                  el.child(
                    div()
                      .px(11)
                      .py(10)
                      .text_size(11.3)
                      .text_color(t.dim)
                      .child("尚无 memory/*.md 主题记忆文件"),
                  ),
                )
                .children(
                  (this.memoryFiles || []).map((mf, idx) =>
                    h_flex()
                      .id(`bot-memfile-${idx}`)
                      .w_full()
                      .px(11)
                      .py(8)
                      .gap(8)
                      .items_center()
                      .cursor_pointer()
                      .when(idx > 0, (el) => el.border_t(1).border_color(t.border))
                      .hover((s) => s.bg(t.hover))
                      .on_click((_e, cx) => {
                        cx.stop_propagation();
                        this.openFile(mf, cx);
                      })
                      .child(svg("mods/bots/icons/file.svg").size(13).flex_none().text_color(t.muted))
                      .child(
                        div()
                          .flex_1()
                          .min_w(0)
                          .truncate()
                          .text_size(11.5)
                          .font_family(settings().font_family ?? "JetBrains Mono")
                          .text_color(t.foreground)
                          .child(mf),
                      )
                      .child(svg("mods/bots/icons/chevron-right.svg").size(12).text_color(t.dim)),
                  ),
                ),
            ),
        );
    }

    // skills
    const skillRows =
      (this.skills || []).length === 0
        ? [
            div()
              .px(11)
              .py(12)
              .text_size(11.5)
              .text_color(t.dim)
              .child("尚未挂载专属技能（可将技能目录放入该 Bot 的 skills/ 中）"),
          ]
        : this.skills.map((sk, idx) =>
            h_flex()
              .id(`bot-skill-${idx}`)
              .w_full()
              .px(11)
              .py(9)
              .gap(9)
              .items_center()
              .when(idx > 0, (el) => el.border_t(1).border_color(t.border))
              .child(svg("mods/bots/icons/cpu.svg").size(14).flex_none().text_color(t.muted))
              .child(
                v_flex()
                  .flex_1()
                  .min_w(0)
                  .gap(2)
                  .child(
                    div()
                      .text_size(12.2)
                      .font_medium()
                      .text_color(t.foreground)
                      .truncate()
                      .child(sk.name),
                  )
                  .child(
                    div()
                      .w_full()
                      .truncate()
                      .text_size(11)
                      .text_color(t.dim)
                      .child(sk.description || ""),
                  ),
              )
              .child(
                div()
                  .px(6)
                  .py(1.5)
                  .rounded(99)
                  .bg(hexWithAlpha(t.done || "#10B981", "20"))
                  .text_size(10)
                  .font_medium()
                  .text_color(t.done || "#10B981")
                  .child("已启用"),
              ),
          );
    return v_flex()
      .w_full()
      .gap(10)
      .child(header)
      .child(
        v_flex()
          .w_full()
          .gap(6)
          .child(this.renderSectionTitle("专属可用技能 (Skills)", null, null, null, t))
          .child(
            v_flex()
              .w_full()
              .rounded(10)
              .bg(t.surface)
              .border_1()
              .border_color(t.border)
              .overflow_hidden()
              .children(skillRows),
          )
          .child(
            div()
              .px(4)
              .text_size(11)
              .text_color(t.dim)
              .child(`技能存放在 ${this.persona?.home || ""}/skills，仅对该 Bot 生效，不会污染全局或其他项目工作区。`),
          ),
      );
  }

  renderInspectorConnectors(t, bot, accent) {
    const list = this.connectors || [];
    return v_flex()
      .w_full()
      .gap(14)
      .child(
        v_flex()
          .w_full()
          .gap(6)
          .child(this.renderSectionTitle(`已配置的连接器 (${list.length})`, null, null, null, t))
          .child(
            v_flex()
              .w_full()
              .rounded(10)
              .bg(t.surface)
              .border_1()
              .border_color(t.border)
              .overflow_hidden()
              .when(list.length === 0, (el) =>
                el.child(
                  v_flex()
                    .w_full()
                    .px(12)
                    .py(16)
                    .gap(4)
                    .items_center()
                    .child(svg("mods/bots/icons/plug.svg").size(22).text_color(t.dim))
                    .child(
                      div()
                        .text_size(12.3)
                        .font_medium()
                        .text_color(t.muted)
                        .child("尚未配置外部连接器"),
                    )
                    .child(
                      div()
                        .text_size(11.2)
                        .text_color(t.dim)
                        .text_center()
                        .child("从下方渠道目录选择一个平台添加到这个 Bot"),
                    ),
                ),
              )
              .children(
                list.map((c, idx) =>
                  v_flex()
                    .w_full()
                    .when(idx > 0, (el) => el.border_t(1).border_color(t.border))
                    .child(this.renderConnectorRow(c, t, false)),
                ),
              ),
          ),
      )
      .child(
        v_flex()
          .w_full()
          .gap(6)
          .child(this.renderSectionTitle("可接入渠道目录", null, null, null, t))
          .child(
            v_flex()
              .w_full()
              .rounded(10)
              .bg(t.surface)
              .border_1()
              .border_color(t.border)
              .overflow_hidden()
              .children(
                CONNECTOR_CATALOG.map((cat, idx) => {
                  const busy = this.addConnectorBusy === cat.id;
                  return h_flex()
                    .id(`bot-cat-${cat.id}`)
                    .w_full()
                    .px(11)
                    .py(9)
                    .gap(9)
                    .items_center()
                    .when(idx > 0, (el) => el.border_t(1).border_color(t.border))
                    .child(connectorLogo(cat, 26))
                    .child(
                      v_flex()
                        .flex_1()
                        .min_w(0)
                        .gap(2)
                        .child(
                          div()
                            .text_size(12.3)
                            .font_medium()
                            .text_color(t.foreground)
                            .child(cat.name),
                        )
                        .child(
                          div()
                            .w_full()
                            .text_size(11)
                            .text_color(t.dim)
                            .truncate()
                            .child(cat.desc),
                        ),
                    )
                    .child(
                      h_flex()
                        .id(`bot-add-conn-${cat.id}`)
                        .h(26)
                        .px(9)
                        .flex_none()
                        .items_center()
                        .gap(4)
                        .rounded(6)
                        .border_1()
                        .border_color(t.border)
                        .bg(t.raised)
                        .text_size(11)
                        .text_color(t.foreground)
                        .cursor_pointer()
                        .when(!busy && !this.addConnectorBusy, (el) =>
                          el.hover((s) => s.bg(t.hover)).on_click((_e, cx) => this.addConnector(cat.id, cx)),
                        )
                        .when(Boolean(this.addConnectorBusy) && !busy, (el) => el.opacity(0.5))
                        .child(busy ? "添加中…" : "添加"),
                    );
                }),
              ),
          )
          .child(
            div()
              .px(4)
              .text_size(11)
              .text_color(t.dim)
              .child("连接器配置保存在本机 SQLite；外部平台凭据与事件桥接由对应渠道服务完成。"),
          ),
      );
  }

  renderInspectorChats(t, bot, accent) {
    const chats = this.chats || [];
    const ui = getBotUi();
    return v_flex()
      .w_full()
      .gap(14)
      .child(
        v_flex()
          .w_full()
          .gap(6)
          .child(
            this.renderSectionTitle(
              `该 Bot 的全部对话 (${chats.length})`,
              "+ 新建支线聊天",
              "bot-chats-new",
              () => {
                this.openNewTopicOverlay();
              },
              t,
            ),
          )
          .child(
            v_flex()
              .w_full()
              .rounded(10)
              .bg(t.surface)
              .border_1()
              .border_color(t.border)
              .overflow_hidden()
              .children(
                chats.map((c, idx) => {
                  const active = c.id === (ui.chatId || this._activeChatId);
                  return h_flex()
                    .id(`bot-chat-row-${c.id}`)
                    .w_full()
                    .px(11)
                    .py(9)
                    .gap(9)
                    .items_center()
                    .cursor_pointer()
                    .when(active, (el) => el.bg(t.selected))
                    .when(!active, (el) => el.hover((s) => s.bg(t.hover)))
                    .when(idx > 0, (el) => el.border_t(1).border_color(t.border))
                    .on_click((_e, cx) => {
                      cx.stop_propagation();
                      this.selectBotChat(c.id, cx);
                    })
                    .child(
                      svg(c.is_home ? "mods/bots/icons/house.svg" : "mods/bots/icons/chats.svg")
                        .size(14)
                        .flex_none()
                        .text_color(active ? t.accent : t.muted),
                    )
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
                                .min_w(0)
                                .truncate()
                                .text_size(12.4)
                                .when(active, (el) => el.font_medium())
                                .text_color(active ? t.foreground : t.foreground)
                                .child(c.title || "对话"),
                            )
                            .when(active, (el) =>
                              el.child(
                                div()
                                  .px(5)
                                  .py(0.5)
                                  .rounded(4)
                                  .bg(hexWithAlpha(t.accent, "24"))
                                  .text_size(9.5)
                                  .font_medium()
                                  .text_color(t.accent)
                                  .child("当前"),
                              ),
                            ),
                        )
                        .child(
                          div()
                            .w_full()
                            .truncate()
                            .text_size(10.9)
                            .text_color(t.dim)
                            .child(
                              c.is_home
                                ? c.last_preview || "主聊天 · 记忆与通知汇集处"
                                : c.last_preview || "支线聊天 · 共享同一人设与记忆",
                            ),
                        ),
                    )
                    .child(
                      div()
                        .flex_none()
                        .px(6)
                        .py(1)
                        .rounded(99)
                        .bg(c.is_home ? hexWithAlpha(t.accent, "18") : t.raised)
                        .text_size(10)
                        .text_color(c.is_home ? t.accent : t.muted)
                        .child(c.is_home ? "主聊天" : "支线"),
                    )
                    .when(!c.is_home, (el) =>
                      el.child(
                        h_flex()
                          .id(`bot-chat-archive-${c.id}`)
                          .h(22)
                          .px(6)
                          .items_center()
                          .rounded(5)
                          .border_1()
                          .border_color(t.border)
                          .bg(t.raised)
                          .text_size(10.2)
                          .text_color(t.muted)
                          .cursor_pointer()
                          .tooltip("归档并回收此支线聊天的后台终端")
                          .hover((s) => s.bg(t.hover).text_color(t.foreground))
                          .on_mouse_down("left", stopMouse)
                          .on_click((_e, cx) => {
                            cx.stop_propagation();
                            this.archiveBotChat(c.id, cx);
                          })
                          .child("归档"),
                      ),
                    );
                }),
              ),
          )
          .child(
            div()
              .px(4)
              .text_size(11)
              .text_color(t.dim)
              .child("所有主聊天与支线聊天各自绑定独立 session_id，共享同一份 SOUL.md 与 MEMORY.md。"),
          ),
      );
  }

  renderInspectorFiles(t, bot, accent) {
    const files = this.files || [];
    const curPath = this.selectedFile || "SOUL.md";
    const content = this.fileContents[curPath];
    return v_flex()
      .w_full()
      .gap(14)
      .child(
        v_flex()
          .w_full()
          .gap(6)
          .child(
            this.renderSectionTitle(
              "Bot 目录文件",
              "打开目录",
              "bot-files-open-dir",
              () => {
                if (this.persona?.home) run("terminal.open", { folder: this.persona.home });
              },
              t,
            ),
          )
          .child(
            v_flex()
              .w_full()
              .rounded(10)
              .bg(t.surface)
              .border_1()
              .border_color(t.border)
              .overflow_hidden()
              .children(
                files.map((f, idx) => {
                  const on = f.path === curPath;
                  return h_flex()
                    .id(`bot-file-${f.path}`)
                    .w_full()
                    .px(11)
                    .py(8)
                    .gap(9)
                    .items_center()
                    .cursor_pointer()
                    .when(on, (el) => el.bg(t.selected))
                    .when(!on, (el) => el.hover((s) => s.bg(t.hover)))
                    .when(idx > 0, (el) => el.border_t(1).border_color(t.border))
                    .on_click((_e, cx) => {
                      cx.stop_propagation();
                      this.selectedFile = f.path;
                      this.fileError = null;
                      this.ensureSelectedFile(cx);
                      cx.notify();
                    })
                    .child(
                      svg("mods/bots/icons/file.svg")
                        .size(13)
                        .flex_none()
                        .text_color(on ? t.accent : t.muted),
                    )
                    .child(
                      v_flex()
                        .flex_1()
                        .min_w(0)
                        .gap(1)
                        .child(
                          div()
                            .min_w(0)
                            .truncate()
                            .text_size(11.7)
                            .font_family(settings().font_family ?? "JetBrains Mono")
                            .text_color(on ? t.foreground : t.foreground)
                            .child(f.path),
                        )
                        .child(
                          div()
                            .w_full()
                            .truncate()
                            .text_size(10.5)
                            .text_color(t.dim)
                            .child(f.desc || ""),
                        ),
                    )
                    .child(svg("mods/bots/icons/chevron-right.svg").size(12).text_color(t.dim));
                }),
              ),
          ),
      )
      .child(
        v_flex()
          .w_full()
          .gap(6)
          .child(this.renderSectionTitle(`预览 · ${curPath}`, null, null, null, t))
          .child(
            v_flex()
              .w_full()
              .rounded(10)
              .bg(t.background)
              .border_1()
              .border_color(t.border)
              .px(11)
              .py(10)
              .child(
                this.fileError
                  ? div().text_size(11.5).text_color(t.blocked).child(`读取失败：${this.fileError}`)
                  : this.fileLoading === curPath && content === undefined
                    ? h_flex()
                        .gap(7)
                        .items_center()
                        .child(
                          svg("mods/workspace-chrome/spinner.svg")
                            .size(13)
                            .text_color(t.accent)
                            .spin(900),
                        )
                        .child(div().text_size(11.5).text_color(t.dim).child("正在读取文件…"))
                    : div()
                        .w_full()
                        .max_h(340)
                        .overflow_y_scrollbar()
                        .text_size(11.6)
                        .font_family(settings().font_family ?? "JetBrains Mono")
                        .text_color(t.muted)
                        .child(
                          content === undefined
                            ? "点击上方文件以预览内容"
                            : String(content).slice(0, 16000) +
                                (String(content).length > 16000 ? "\n…（已截断预览）" : ""),
                        ),
              ),
          ),
      );
  }

  renderInspectorSettings(t, bot, accent, status) {
    const currentMascot = mascotPath(bot.avatar)
      ? /^mascot:([A-Z][0-9])$/.exec(bot.avatar)?.[1]
      : null;
    const lookOn = bot.look_around_on !== false;
    const tidyOn = bot.tidy_memory_on !== false;
    const ag = agentMetaOf(bot.agent);

    const switchEl = (on) =>
      div()
        .w(34)
        .h(20)
        .rounded(99)
        .p(2)
        .flex()
        .items_center()
        .when(on, (el) => el.bg(t.done || "#10B981").justify_end())
        .when(!on, (el) => el.bg(t.input).justify_start())
        .child(div().size(16).rounded(99).bg("#ffffff"));

    return v_flex()
      .w_full()
      .gap(14)
      .child(
        h_flex()
          .w_full()
          .gap(8)
          .items_center()
          .child(
            h_flex()
              .id("bot-settings-back")
              .h(26)
              .px(8)
              .gap(4)
              .items_center()
              .rounded(6)
              .border_1()
              .border_color(t.border)
              .bg(t.surface)
              .text_size(11.3)
              .text_color(t.muted)
              .cursor_pointer()
              .hover((s) => s.bg(t.hover).text_color(t.foreground))
              .on_click((_e, cx) => {
                cx.stop_propagation();
                this.setTab("home", cx);
              })
              .child(svg("mods/bots/icons/chevron-left.svg").size(12))
              .child("返回主页"),
          )
          .child(div().text_size(12.5).font_semibold().text_color(t.foreground).child("Bot 设置")),
      )
      // Identity / mascot picker
      .child(
        v_flex()
          .w_full()
          .rounded(10)
          .bg(t.surface)
          .border_1()
          .border_color(t.border)
          .p(12)
          .gap(10)
          .child(
            h_flex()
              .gap(11)
              .items_center()
              .child(renderBotAvatar(bot.avatar, 48, t, accent, 13))
              .child(
                v_flex()
                  .flex_1()
                  .min_w(0)
                  .gap(2)
                  .child(
                    div()
                      .text_size(14.5)
                      .font_semibold()
                      .text_color(t.foreground)
                      .child(bot.name),
                  )
                  .child(
                    div()
                      .w_full()
                      .truncate()
                      .text_size(11)
                      .text_color(t.dim)
                      .child(this.persona?.home || bot.id),
                  ),
              ),
          )
          .child(
            div()
              .text_size(11)
              .text_color(t.muted)
              .child("吉祥物头像（Orca 同款插画 · 点击切换）"),
          )
          .child(
            h_flex()
              .w_full()
              .gap(5)
              .overflow_x_scrollbar()
              .children(
                MASCOT_CODES.map((code) => {
                  const on = currentMascot === code;
                  return div()
                    .id(`bot-mascot-${code}`)
                    .size(40)
                    .flex_none()
                    .p(1)
                    .rounded(10)
                    .cursor_pointer()
                    .border(2)
                    .border_color(on ? accent : t.border)
                    .opacity(on ? 1 : 0.85)
                    .hover((s) => s.opacity(1))
                    .on_click((_e, cx) => {
                      cx.stop_propagation();
                      this.setBotMascot(code, cx);
                    })
                    .child(renderBotAvatar(`mascot:${code}`, 34, t, accent, 7));
                }),
              ),
          ),
      )
      // Agent & model
      .child(
        v_flex()
          .w_full()
          .gap(6)
          .child(this.renderSectionTitle("智能体与运行环境", null, null, null, t))
          .child(
            v_flex()
              .w_full()
              .rounded(10)
              .bg(t.surface)
              .border_1()
              .border_color(t.border)
              .overflow_hidden()
              .child(
                h_flex()
                  .id("bot-settings-agent")
                  .w_full()
                  .px(11)
                  .py(9)
                  .gap(9)
                  .items_center()
                  .cursor_pointer()
                  .hover((s) => s.bg(t.hover))
                  .on_click((_e, cx) => {
                    cx.stop_propagation();
                    this.agentMenuOpen = !this.agentMenuOpen;
                    cx.notify();
                  })
                  .child(svg("mods/bots/icons/cpu.svg").size(14).flex_none().text_color(t.muted))
                  .child(
                    v_flex()
                      .flex_1()
                      .min_w(0)
                      .gap(1)
                      .child(
                        div()
                          .text_size(12.3)
                          .font_medium()
                          .text_color(t.foreground)
                          .child("智能体与模型"),
                      )
                      .child(
                        div()
                          .text_size(11)
                          .text_color(t.dim)
                          .child("点击可切换底层驱动 Agent"),
                      ),
                  )
                  .child(
                    div()
                      .flex_none()
                      .text_size(11.3)
                      .text_color(t.muted)
                      .child(`${ag.name}${bot.model ? ` · ${bot.model}` : ""}`),
                  )
                  .child(
                    svg(
                      this.agentMenuOpen
                        ? "mods/bots/icons/chevron-down.svg"
                        : "mods/bots/icons/chevron-right.svg",
                    )
                      .size(12)
                      .text_color(t.dim),
                  ),
              )
              .when(this.agentMenuOpen, (el) =>
                el.child(
                  v_flex()
                    .w_full()
                    .border_t(1)
                    .border_color(t.border)
                    .bg(t.background)
                    .p(6)
                    .gap(2)
                    .children(
                      BOT_AGENT_CATALOG.map((a) => {
                        const on = bot.agent === a.id;
                        return h_flex()
                          .id(`bot-set-agent-${a.id}`)
                          .h(28)
                          .px(8)
                          .gap(7)
                          .items_center()
                          .rounded(6)
                          .cursor_pointer()
                          .when(on, (el) => el.bg(hexWithAlpha(accent, "20")).text_color(t.foreground))
                          .when(!on, (el) =>
                            el.text_color(t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground)),
                          )
                          .on_click((_e, cx) => {
                            cx.stop_propagation();
                            this.agentMenuOpen = false;
                            this.switchAgent(a.id, cx);
                          })
                          .child(
                            a.tint
                              ? svg(a.icon).size(12).text_color(on ? accent : t.muted)
                              : image(a.icon).w(12).h(12),
                          )
                          .child(div().flex_1().text_size(11.8).child(a.name))
                          .when(on, (el) =>
                            el.child(svg("mods/bots/icons/check.svg").size(12).text_color(accent)),
                          );
                      }),
                    ),
                ),
              )
              .child(
                h_flex()
                  .w_full()
                  .px(11)
                  .py(9)
                  .gap(9)
                  .items_center()
                  .border_t(1)
                  .border_color(t.border)
                  .child(svg("mods/bots/icons/shield.svg").size(14).flex_none().text_color(t.muted))
                  .child(
                    div()
                      .flex_1()
                      .text_size(12.3)
                      .font_medium()
                      .text_color(t.foreground)
                      .child("默认权限"),
                  )
                  .child(div().text_size(11.3).text_color(t.muted).child("按 Agent 默认")),
              )
              .child(
                h_flex()
                  .w_full()
                  .px(11)
                  .py(9)
                  .gap(9)
                  .items_center()
                  .border_t(1)
                  .border_color(t.border)
                  .child(svg("mods/bots/icons/terminal.svg").size(14).flex_none().text_color(t.muted))
                  .child(
                    div()
                      .flex_1()
                      .text_size(12.3)
                      .font_medium()
                      .text_color(t.foreground)
                      .child("运行电脑"),
                  )
                  .child(
                    div()
                      .text_size(11.3)
                      .text_color(status.status === "offline" ? t.blocked : t.muted)
                      .child(bot.machine || "此电脑 (This Mac)"),
                  ),
              ),
          )
          .child(
            div()
              .px(4)
              .text_size(11)
              .text_color(t.dim)
              .child(
                bot.machine
                  ? `它的连接器、工具和文件位于 ${bot.machine} 上；离线时自动读取本地缓存并可编辑人设记忆。`
                  : "它的连接器、工具和文件位于此电脑上。",
              ),
          ),
      )
      // Soul & memory shortcuts
      .child(
        v_flex()
          .w_full()
          .gap(6)
          .child(this.renderSectionTitle("灵魂与记忆", null, null, null, t))
          .child(
            v_flex()
              .w_full()
              .rounded(10)
              .bg(t.surface)
              .border_1()
              .border_color(t.border)
              .overflow_hidden()
              .child(
                h_flex()
                  .w_full()
                  .px(11)
                  .py(9)
                  .gap(9)
                  .items_center()
                  .cursor_pointer()
                  .hover((s) => s.bg(t.hover))
                  .on_click((_e, cx) => {
                    this.openSoulSub("soul", cx);
                  })
                  .child(svg("mods/bots/icons/book-open.svg").size(14).flex_none().text_color(t.muted))
                  .child(
                    div()
                      .flex_1()
                      .text_size(12.3)
                      .font_medium()
                      .text_color(t.foreground)
                      .child("灵魂 (SOUL.md)"),
                  )
                  .child(
                    div()
                      .flex_none()
                      .text_size(11.2)
                      .text_color(t.muted)
                      .child("阅读 / 编辑"),
                  )
                  .child(svg("mods/bots/icons/chevron-right.svg").size(12).text_color(t.dim)),
              )
              .child(
                h_flex()
                  .w_full()
                  .px(11)
                  .py(9)
                  .gap(9)
                  .items_center()
                  .border_t(1)
                  .border_color(t.border)
                  .cursor_pointer()
                  .hover((s) => s.bg(t.hover))
                  .on_click((_e, cx) => {
                    this.openSoulSub("memory", cx);
                  })
                  .child(svg("mods/bots/icons/sparkles.svg").size(14).flex_none().text_color(t.muted))
                  .child(
                    div()
                      .flex_1()
                      .text_size(12.3)
                      .font_medium()
                      .text_color(t.foreground)
                      .child("记忆 (MEMORY.md)"),
                  )
                  .child(
                    div()
                      .flex_none()
                      .text_size(11.2)
                      .text_color(t.muted)
                      .child(`${parseMemoryFacts(this.persona.memory || "").length} 条事实`),
                  )
                  .child(svg("mods/bots/icons/chevron-right.svg").size(12).text_color(t.dim)),
              ),
          ),
      )
      // Schedule switches
      .child(
        v_flex()
          .w_full()
          .gap(6)
          .child(this.renderSectionTitle("自动化计划", null, null, null, t))
          .child(
            v_flex()
              .w_full()
              .rounded(10)
              .bg(t.surface)
              .border_1()
              .border_color(t.border)
              .overflow_hidden()
              .child(
                h_flex()
                  .id("bot-pref-look-around")
                  .w_full()
                  .px(11)
                  .py(9)
                  .gap(9)
                  .items_center()
                  .cursor_pointer()
                  .hover((s) => s.bg(t.hover))
                  .on_click((_e, cx) => {
                    cx.stop_propagation();
                    this.updatePref("look_around_on", !lookOn, cx);
                  })
                  .child(svg("mods/bots/icons/clock.svg").size(14).flex_none().text_color(t.muted))
                  .child(
                    v_flex()
                      .flex_1()
                      .min_w(0)
                      .gap(1)
                      .child(
                        div()
                          .text_size(12.3)
                          .font_medium()
                          .text_color(t.foreground)
                          .child("定时主动巡视"),
                      )
                      .child(
                        div()
                          .text_size(11)
                          .text_color(t.dim)
                          .child(lookOn ? "每 4 小时 · 08:00–20:00" : "已关闭"),
                      ),
                  )
                  .child(switchEl(lookOn)),
              )
              .child(
                h_flex()
                  .id("bot-pref-tidy-memory")
                  .w_full()
                  .px(11)
                  .py(9)
                  .gap(9)
                  .items_center()
                  .border_t(1)
                  .border_color(t.border)
                  .cursor_pointer()
                  .hover((s) => s.bg(t.hover))
                  .on_click((_e, cx) => {
                    cx.stop_propagation();
                    this.updatePref("tidy_memory_on", !tidyOn, cx);
                  })
                  .child(svg("mods/bots/icons/sparkles.svg").size(14).flex_none().text_color(t.muted))
                  .child(
                    v_flex()
                      .flex_1()
                      .min_w(0)
                      .gap(1)
                      .child(
                        div()
                          .text_size(12.3)
                          .font_medium()
                          .text_color(t.foreground)
                          .child("自动记忆维护"),
                      )
                      .child(
                        div()
                          .text_size(11)
                          .text_color(t.dim)
                          .child("有新聊天时合并重复记忆并归档"),
                      ),
                  )
                  .child(switchEl(tidyOn)),
              ),
          ),
      )
      .child(
        h_flex()
          .id("bot-delete-btn")
          .w_full()
          .h(34)
          .items_center()
          .justify_center()
          .rounded(9)
          .border_1()
          .border_color(hexWithAlpha(t.blocked || "#ef4444", "55"))
          .bg(hexWithAlpha(t.blocked || "#ef4444", "12"))
          .text_size(11.8)
          .text_color(t.blocked)
          .cursor_pointer()
          .hover((s) => s.opacity(0.88))
          .on_click((_e, cx) => {
            cx.stop_propagation();
            this.deleteBot(cx);
          })
          .child(
            this.confirmDelete
              ? `再次点击确认移除「${bot.name}」（磁盘 SOUL.md / MEMORY.md 会保留备份）`
              : `删除 ${bot.name}…`,
          ),
      );
  }

  // ======================= RENDER ENTRY =======================

  render() {
    const t = theme();
    if (this.mode === "topbar") return this.renderTopbar(t);
    if (this.mode === "new-topic") return this.renderNewTopic(t);
    if (this.mode === "inspector") return this.renderInspector(t);
    return this.renderWorkspace(t);
  }
}
