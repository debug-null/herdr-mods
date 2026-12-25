// Persistent Draggable Floating Bot Chat Window (`mods/bot-chat`).
// Combines messenger-grade chat bubbles, multi-topic switching, live tool chips,
// blocked-permission handling, and built-in SOUL.md / MEMORY.md Markdown Editor.

import { View, div, svg, image } from "gpui-kit";
import {
  v_flex,
  h_flex,
  InputState,
  Input,
  TextareaState,
  Textarea,
  EditorState,
  Editor,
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
  BOTS_VERSION_KEY,
  BOT_AGENT_CATALOG,
  avatarIconPath,
  extractSoulIntro,
  formatClockTime,
  formatToolSummaryChip,
  groupMessagesWithDayDividers,
  hexWithAlpha,
  reconcilePendingMessages,
} from "./helpers.js";
import { cleanupChatTerminals, createBotRuntime } from "./runtime.js";

const stopMouse = (_e, cx) => cx.stop_propagation();

export default class BotChatWindow extends View {
  init(_props, cx) {
    const p = props() ?? {};
    this.botId = String(p.botId || "").trim();
    this.bot = null;
    this.persona = { soul: "", memory: "" };
    this.templates = [];
    this.messages = [];
    this.pending = [];
    this.expandedTools = new Set();
    this.hoveredMsgId = null;
    this.copiedMsgId = null;

    this.tabView = "chat"; // "chat" | "persona"
    this.personaDoc = "soul"; // "soul" | "memory"
    this.personaDirty = false;
    this.personaSavedFlash = false;

    this.showChatsMenu = false;
    this.showNewTopicBox = false;
    this.showAgentMenu = false;
    this.minimized = false;
    this.shown = false;

    this.offline = false;
    this.liveStatus = null;
    this.terminalAddr = null;
    this.blockedAsk = null;
    this.sending = false;
    this.composerFocused = false;
    this.draftEmpty = true;
    this.promptHistory = [];
    this.recallIdx = -1;
    this._lastMsgSig = "";
    this._polling = false;

    this.handle = cx.focus_handle();
    this.chatScroll = ScrollHandle.new();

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

    this.topicInput = InputState.new({ placeholder: "输入新话题名称，回车创建…" });
    this.topicInput.on("submit", (_e, cx) => {
      cx.stop_propagation();
      this.createNewTopic(cx);
    });

    this.personaEditor = EditorState.new({
      language: "markdown",
      value: "",
      line_numbers: false,
      folding: false,
      soft_wrap: true,
      font_size: 12.5,
    });
    this.personaEditor.on("change", (_e, cx) => {
      if (!this._loadingPersonaEditor && !this.personaDirty) {
        this.personaDirty = true;
        cx.notify();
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
    cx.timer.after(60, () => this.composer?.focus());

    this.bootstrap(cx);
    cx.timer.every(2000, (cx) => this.pollTick(cx));

    cx.spawn(async () => {
      for (;;) {
        const raw = await nextCommand();
        const cmd = String(raw || "").trim();
        if (!cmd) continue;
        if (cmd === "close") {
          const ov = props()?.overlay;
          if (ov) closeOverlay(ov);
        } else if (cmd === "view:persona") {
          this.tabView = "persona";
          this.minimized = false;
          cx.notify();
        } else if (cmd === "view:chat") {
          this.tabView = "chat";
          this.minimized = false;
          cx.notify();
        } else if (cmd === "min") {
          this.minimized = true;
          cx.notify();
        } else if (cmd === "expand") {
          this.minimized = false;
          cx.notify();
        } else if (cmd.startsWith("say:")) {
          const msg = cmd.slice(4).trim();
          if (msg) {
            this.tabView = "chat";
            this.minimized = false;
            this.submitMessage(cx, msg);
          }
        }
      }
    });
  }

  activeChat() {
    if (!this.bot) return null;
    return (
      (this.bot.chats || []).find((c) => c.id === this.bot.active_chat_id) ||
      this.bot.active_chat ||
      this.bot.chats?.[0] ||
      null
    );
  }

  syncEditorText(docKind) {
    this._loadingPersonaEditor = true;
    const val = docKind === "memory" ? this.persona.memory || "" : this.persona.soul || "";
    this.personaEditor.set_value(val);
    this._loadingPersonaEditor = false;
    this.personaDirty = false;
  }

  bootstrap(cx) {
    if (!this.botId) return;
    cx.spawn(async (cx) => {
      try {
        const res = await this.rt.runLocalBotCli(["show", this.botId, "--json"]);
        this.bot = res.bot;
        this.persona = res.persona || { soul: "", memory: "" };
        this.templates = res.templates || [];
        if (res.cached?.messages?.length) {
          this.messages = res.cached.messages;
        }
        this.syncEditorText(this.personaDoc);
        cx.notify();
        this.scrollToBottomSoon(cx);
        await this.rt.runLocalBotCli(["mark-read", this.botId]).catch(() => {});
        setShared(BOTS_VERSION_KEY, Date.now());
        await this.pollOnce(cx, true);
      } catch (e) {
        notify({ title: "加载 Bot 失败", body: String(e?.message || e), level: "error" });
      }
    });
  }

  scrollToBottomSoon(cx) {
    cx.timer.after(40, (cx) => {
      if (this._renderedItemCount > 0) {
        this.chatScroll?.scroll_to_item(this._renderedItemCount - 1);
        cx.notify();
      }
    });
  }

  pollTick(cx) {
    if (this._polling || !this.bot) return;
    this.pollOnce(cx, false);
  }

  async pollOnce(cx, forceScroll = false) {
    const chat = this.activeChat();
    if (!this.bot || !chat || this._polling) return;
    this._polling = true;
    try {
      const state = await this.rt.pollChatState(this.bot, chat);
      this.offline = Boolean(state.offline);
      this.terminalAddr = state.terminalAddr;
      this.liveStatus = state.liveStatus;
      this.blockedAsk = state.blockedAsk;

      if (!state.offline && Array.isArray(state.messages)) {
        const rec = reconcilePendingMessages(state.messages, this.pending, Date.now());
        const prevPendingLen = this.pending.length;
        this.pending = rec.remainingPending;
        this.messages = state.messages;

        if (state.sessionId && !chat.session_id) {
          chat.session_id = state.sessionId;
        }
        if (state.lastPreview && state.lastPreview !== chat.last_preview) {
          chat.last_preview = state.lastPreview;
          setShared(BOTS_VERSION_KEY, Date.now());
        }

        const sig = `${state.messages.length}:${state.messages.at(-1)?.id || ""}:${state.messages.at(-1)?.text?.length || 0}:${this.pending.length}`;
        if (sig !== this._lastMsgSig || forceScroll || prevPendingLen !== this.pending.length) {
          this._lastMsgSig = sig;
          await this.rt.runLocalBotCli(["mark-read", this.botId]).catch(() => {});
          cx.notify();
          this.scrollToBottomSoon(cx);
          return;
        }
      }
      cx.notify();
    } catch {
      // Keep UI responsive on transient polling failures
    } finally {
      this._polling = false;
    }
  }

  submitMessage(cx, presetText = null) {
    const text = (presetText != null ? presetText : this.composer.value()).trim();
    if (!text || !this.bot) return;
    const chat = this.activeChat();
    if (!chat) return;

    if (this.bot.machine && !this.rt.isMachineOnline(this.bot.machine)) {
      notify({
        title: `${this.bot.machine} 当前离线`,
        body: "远端连接恢复后即可发送消息；你仍可查看历史消息和编辑人设记忆。",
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

    cx.spawn(async (cx) => {
      try {
        const res = await this.rt.sendTurn(this.bot.id, chat.id, text);
        this.terminalAddr = res.address;
        setShared(BOTS_VERSION_KEY, Date.now());
      } catch (e) {
        this.pending = this.pending.filter((p) => p.id !== pid);
        notify({ title: "发送失败", body: String(e?.message || e), level: "error", timeout: 4500 });
      } finally {
        this.sending = false;
        cx.notify();
        await this.pollOnce(cx, true);
      }
    });
  }

  interruptBot(cx) {
    if (!this.terminalAddr) return;
    cx.spawn(async (cx) => {
      await hc(["interrupt", this.terminalAddr]).catch(() => {});
      cx.notify();
    });
  }

  peekTerminal() {
    if (!this.terminalAddr) {
      notify({ title: "终端尚未启动", body: "发送第一条消息后将自动启动后台终端", level: "info", timeout: 2500 });
      return;
    }
    run("terminal.peek", { terminal: this.terminalAddr });
  }

  handleBlockedDecision(choiceIdx, cx) {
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
    });
  }

  switchChat(chatId, cx) {
    this.showChatsMenu = false;
    this.showNewTopicBox = false;
    if (!this.bot || chatId === this.bot.active_chat_id) {
      cx.notify();
      return;
    }
    cx.spawn(async (cx) => {
      try {
        this.bot = await this.rt.runLocalBotCli(["chat-select", this.bot.id, chatId, "--json"]);
        const detail = await this.rt.runLocalBotCli(["show", this.bot.id, "--json"]);
        this.messages = detail.cached?.messages || [];
        this.pending = [];
        this._lastMsgSig = "";
        setShared(BOTS_VERSION_KEY, Date.now());
        cx.notify();
        this.scrollToBottomSoon(cx);
        await this.pollOnce(cx, true);
      } catch (e) {
        notify({ title: "切换话题失败", body: String(e?.message || e), level: "error" });
      }
    });
  }

  createNewTopic(cx) {
    const title = (this.topicInput.value() || "").trim();
    if (!title || !this.bot) return;
    this.topicInput.set_value("");
    this.showNewTopicBox = false;
    this.showChatsMenu = false;
    cx.spawn(async (cx) => {
      try {
        const res = await this.rt.runLocalBotCli(["chat-new", this.bot.id, "--title", title, "--json"]);
        this.bot = res.bot;
        this.messages = [];
        this.pending = [];
        this._lastMsgSig = "";
        setShared(BOTS_VERSION_KEY, Date.now());
        cx.notify();
        this.composer?.focus();
      } catch (e) {
        notify({ title: "新建话题失败", body: String(e?.message || e), level: "error" });
      }
    });
  }

  archiveTopic(chatId, cx) {
    if (!this.bot) return;
    cx.spawn(async (cx) => {
      try {
        await cleanupChatTerminals(this.bot.id, chatId, terminals(), hc);
        this.bot = await this.rt.runLocalBotCli(["chat-archive", this.bot.id, chatId, "--json"]);
        const detail = await this.rt.runLocalBotCli(["show", this.bot.id, "--json"]);
        this.messages = detail.cached?.messages || [];
        this.pending = [];
        setShared(BOTS_VERSION_KEY, Date.now());
        cx.notify();
      } catch {}
    });
  }

  switchAgent(agentId, cx) {
    this.showAgentMenu = false;
    if (!this.bot || this.bot.agent === agentId) {
      cx.notify();
      return;
    }
    const prevAddr = this.terminalAddr;
    cx.spawn(async (cx) => {
      try {
        if (prevAddr) {
          await hc(["kill", prevAddr]).catch(() => {});
          await hc(["rm", prevAddr]).catch(() => {});
        }
        this.bot = await this.rt.runLocalBotCli([
          "update",
          this.bot.id,
          "--agent",
          agentId,
          "--json",
        ]);
        this.terminalAddr = null;
        setShared(BOTS_VERSION_KEY, Date.now());
        notify({
          title: "已切换底层 Agent",
          body: `${this.bot.name} 下一轮将使用 ${agentId}`,
          level: "success",
          timeout: 2400,
        });
        cx.notify();
      } catch (e) {
        notify({ title: "切换 Agent 失败", body: String(e?.message || e), level: "error" });
      }
    });
  }

  savePersonaDoc(cx) {
    if (!this.bot) return;
    const text = this.personaEditor.value();
    if (this.personaDoc === "memory") this.persona.memory = text;
    else this.persona.soul = text;

    const payload =
      this.personaDoc === "memory" ? { memory: text } : { soul: text };
    cx.spawn(async (cx) => {
      try {
        await this.rt.runLocalBotCli(
          ["persona-set", this.bot.id, "--stdin-json", "--json"],
          JSON.stringify(payload),
        );
        this.personaDirty = false;
        this.personaSavedFlash = true;
        setShared(BOTS_VERSION_KEY, Date.now());
        cx.notify();
        cx.timer.after(2500, (cx) => {
          this.personaSavedFlash = false;
          cx.notify();
        });
      } catch (e) {
        notify({ title: "保存失败", body: String(e?.message || e), level: "error" });
      }
    });
  }

  // ---------- Sub-Views ----------

  renderHeader(t) {
    const bot = this.bot;
    const accent = bot?.color || "#3B82F6";
    const chat = this.activeChat();
    const agMeta = BOT_AGENT_CATALOG.find((a) => a.id === (chat?.agent || bot?.agent)) || BOT_AGENT_CATALOG[0];
    const isWorking = this.liveStatus === "working" || this.sending;
    const isBlocked = this.liveStatus === "blocked";

    return h_flex()
      .id("bot-chat-header")
      .h(50)
      .px(14)
      .gap(9)
      .flex_none()
      .items_center()
      .bg(t.chrome)
      .border_b(1)
      .border_color(t.border)
      .child(
        div()
          .relative()
          .size(30)
          .flex_none()
          .flex()
          .items_center()
          .justify_center()
          .rounded(9)
          .bg(hexWithAlpha(accent, "22"))
          .border_1()
          .border_color(hexWithAlpha(accent, "58"))
          .child(svg(avatarIconPath(bot?.avatar)).size(15).text_color(accent))
          .child(
            div()
              .absolute()
              .right(-2)
              .bottom(-2)
              .size(8.5)
              .rounded(99)
              .bg(
                isBlocked
                  ? t.blocked
                  : isWorking
                    ? t.working || accent
                    : this.offline
                      ? t.dim
                      : this.terminalAddr
                        ? t.done || "#10B981"
                        : t.muted,
              )
              .border(1.5)
              .border_color(t.chrome),
          ),
      )
      .child(
        v_flex()
          .min_w(0)
          .gap(1)
          .child(
            h_flex()
              .gap(6)
              .items_center()
              .child(
                div()
                  .text_size(13.5)
                  .font_semibold()
                  .text_color(t.foreground)
                  .truncate()
                  .child(bot?.name || this.botId || "Bot"),
              )
              .when(Boolean(bot?.machine), (el) =>
                el.child(
                  div()
                    .px(5)
                    .py(0.5)
                    .rounded(4)
                    .bg(t.raised)
                    .text_size(10)
                    .text_color(this.offline ? t.blocked : t.muted)
                    .child(this.offline ? `${bot.machine} · 离线` : bot.machine),
                ),
              ),
          )
          .child(
            h_flex()
              .gap(6)
              .items_center()
              .text_size(10.5)
              .text_color(t.dim)
              .when(isWorking, (el) =>
                el
                  .child(svg("mods/workspace-chrome/spinner.svg").size(10).text_color(accent).spin(900))
                  .child(div().text_color(accent).child("正在思考…")),
              )
              .when(!isWorking && isBlocked, (el) =>
                el.child(div().text_color(t.blocked).child("等待权限确认")),
              )
              .when(!isWorking && !isBlocked, (el) =>
                el.child(
                  div().child(this.terminalAddr ? "后台常驻在线" : "按需自动唤醒"),
                ),
              ),
          ),
      )
      .child(div().flex_1())
      // Topic Chat switcher pill
      .child(
        h_flex()
          .id("bot-topic-pill")
          .h(26)
          .px(8)
          .gap(4)
          .items_center()
          .rounded(7)
          .border_1()
          .border_color(this.showChatsMenu ? accent : t.border)
          .bg(this.showChatsMenu ? t.selected : t.surface)
          .text_size(11.5)
          .cursor_pointer()
          .hover((s) => s.bg(t.hover))
          .on_mouse_down("left", stopMouse)
          .on_click((_e, cx) => {
            this.showChatsMenu = !this.showChatsMenu;
            this.showAgentMenu = false;
            cx.notify();
          })
          .child(div().max_w(86).truncate().child(chat?.title || "主对话"))
          .child(svg("mods/workspace-chrome/chevron-down.svg").size(10).text_color(t.dim)),
      )
      // Agent switcher pill
      .child(
        h_flex()
          .id("bot-agent-pill")
          .h(26)
          .px(8)
          .gap(5)
          .items_center()
          .rounded(7)
          .border_1()
          .border_color(this.showAgentMenu ? accent : t.border)
          .bg(this.showAgentMenu ? t.selected : t.surface)
          .text_size(11.5)
          .cursor_pointer()
          .hover((s) => s.bg(t.hover))
          .on_mouse_down("left", stopMouse)
          .on_click((_e, cx) => {
            this.showAgentMenu = !this.showAgentMenu;
            this.showChatsMenu = false;
            cx.notify();
          })
          .child(
            agMeta.tint
              ? svg(agMeta.icon).size(12).text_color(t.foreground)
              : image(agMeta.icon).w(12).h(12),
          )
          .child(agMeta.name),
      )
      // Chat / Persona toggle
      .child(
        h_flex()
          .id("bot-persona-toggle")
          .h(26)
          .px(8)
          .gap(4)
          .items_center()
          .rounded(7)
          .border_1()
          .border_color(this.tabView === "persona" ? accent : t.border)
          .bg(this.tabView === "persona" ? hexWithAlpha(accent, "1A") : t.surface)
          .text_size(11.5)
          .text_color(this.tabView === "persona" ? t.foreground : t.muted)
          .cursor_pointer()
          .tooltip("查看并在线编辑 SOUL.md 与 MEMORY.md")
          .hover((s) => s.bg(t.hover).text_color(t.foreground))
          .on_mouse_down("left", stopMouse)
          .on_click((_e, cx) => {
            this.tabView = this.tabView === "persona" ? "chat" : "persona";
            this.showChatsMenu = false;
            this.showAgentMenu = false;
            cx.notify();
          })
          .child(svg("mods/bots/icons/book-open.svg").size(12))
          .child("人设"),
      )
      // Peek raw terminal
      .child(
        div()
          .id("bot-peek-term")
          .size(26)
          .flex()
          .items_center()
          .justify_center()
          .rounded(6)
          .cursor_pointer()
          .text_color(t.dim)
          .tooltip("弹出底层终端视图 (Peek)")
          .hover((s) => s.bg(t.hover).text_color(t.foreground))
          .on_mouse_down("left", stopMouse)
          .on_click(() => this.peekTerminal())
          .child(svg("mods/workspace-chrome/terminal.svg").size(13)),
      )
      // Minimize
      .child(
        div()
          .id("bot-win-min")
          .size(26)
          .flex()
          .items_center()
          .justify_center()
          .rounded(6)
          .cursor_pointer()
          .text_color(t.dim)
          .tooltip("收起为迷你浮条")
          .hover((s) => s.bg(t.hover).text_color(t.foreground))
          .on_mouse_down("left", stopMouse)
          .on_click((_e, cx) => {
            this.minimized = true;
            cx.notify();
          })
          .child(svg("mods/workspace-chrome/minus.svg").size(12)),
      )
      // Close overlay (bot keeps running in background)
      .child(
        div()
          .id("bot-win-close")
          .size(26)
          .flex()
          .items_center()
          .justify_center()
          .rounded(6)
          .cursor_pointer()
          .text_color(t.dim)
          .tooltip("关闭聊天窗口（Bot 继续在后台待命）")
          .hover((s) => s.bg(t.hover).text_color(t.foreground))
          .on_mouse_down("left", stopMouse)
          .on_click(() => {
            const ov = props()?.overlay;
            if (ov) closeOverlay(ov);
          })
          .child(svg("mods/workspace-chrome/x.svg").size(12.5)),
      );
  }

  renderDropdownBars(t) {
    const accent = this.bot?.color || t.accent;
    if (this.showChatsMenu) {
      const chats = this.bot?.chats || [];
      return v_flex()
        .id("bot-chats-dropdown")
        .flex_none()
        .px(14)
        .py(10)
        .gap(6)
        .bg(t.surface)
        .border_b(1)
        .border_color(t.border)
        .on_mouse_down("left", stopMouse)
        .child(
          h_flex()
            .items_center()
            .justify_between()
            .child(
              div()
                .text_size(11)
                .font_medium()
                .text_color(t.dim)
                .child("话题对话（共享同一套 SOUL.md 与 MEMORY.md）"),
            )
            .child(
              h_flex()
                .id("bot-new-topic-toggle")
                .h(22)
                .px(8)
                .gap(4)
                .items_center()
                .rounded(5)
                .bg(t.raised)
                .text_size(11)
                .text_color(t.foreground)
                .cursor_pointer()
                .hover((s) => s.bg(t.hover))
                .on_click((_e, cx) => {
                  this.showNewTopicBox = !this.showNewTopicBox;
                  cx.notify();
                  if (this.showNewTopicBox) cx.timer.after(30, () => this.topicInput?.focus());
                })
                .child(svg("mods/bots/icons/message-plus.svg").size(11))
                .child("新建话题"),
            ),
        )
        .when(this.showNewTopicBox, (el) =>
          el.child(
            h_flex()
              .gap(6)
              .items_center()
              .child(
                h_flex()
                  .flex_1()
                  .h(28)
                  .px(9)
                  .items_center()
                  .rounded(6)
                  .bg(t.background)
                  .border_1()
                  .border_color(accent)
                  .child(Input.new(this.topicInput).flex_1().h_full().text_size(12).text_color(t.foreground)),
              )
              .child(
                h_flex()
                  .id("bot-topic-create-go")
                  .h(28)
                  .px(10)
                  .items_center()
                  .rounded(6)
                  .bg(t.solid)
                  .text_color(t.solid_foreground)
                  .text_size(11.5)
                  .cursor_pointer()
                  .on_click((_e, cx) => this.createNewTopic(cx))
                  .child("创建"),
              ),
          ),
        )
        .child(
          h_flex()
            .gap(6)
            .overflow_x_scrollbar()
            .children(
              chats.map((c) => {
                const active = c.id === this.bot?.active_chat_id;
                return h_flex()
                  .id(`bchat-opt-${c.id}`)
                  .h(27)
                  .px(9)
                  .gap(6)
                  .flex_none()
                  .items_center()
                  .rounded(6)
                  .border_1()
                  .border_color(active ? accent : t.border)
                  .bg(active ? hexWithAlpha(accent, "18") : t.background)
                  .text_size(11.5)
                  .cursor_pointer()
                  .hover((s) => s.bg(t.hover))
                  .on_click((_e, cx) => this.switchChat(c.id, cx))
                  .child(div().max_w(130).truncate().child(c.title))
                  .when(!c.is_home, (el) =>
                    el.child(
                      div()
                        .id(`bchat-arch-${c.id}`)
                        .p(2)
                        .rounded(4)
                        .text_color(t.dim)
                        .hover((s) => s.text_color(t.blocked))
                        .on_click((_e, cx) => {
                          cx.stop_propagation();
                          this.archiveTopic(c.id, cx);
                        })
                        .child(svg("mods/workspace-chrome/x.svg").size(10)),
                    ),
                  );
              }),
            ),
        );
    }

    if (this.showAgentMenu) {
      return h_flex()
        .id("bot-agent-dropdown")
        .flex_none()
        .px(14)
        .py(8)
        .gap(6)
        .items_center()
        .bg(t.surface)
        .border_b(1)
        .border_color(t.border)
        .on_mouse_down("left", stopMouse)
        .child(div().text_size(11).text_color(t.dim).child("切换驱动 Agent："))
        .children(
          BOT_AGENT_CATALOG.map((ag) => {
            const on = this.bot?.agent === ag.id;
            return h_flex()
              .id(`bag-switch-${ag.id}`)
              .h(26)
              .px(9)
              .gap(5)
              .items_center()
              .rounded(6)
              .border_1()
              .border_color(on ? accent : t.border)
              .bg(on ? hexWithAlpha(accent, "18") : t.background)
              .text_size(11.5)
              .cursor_pointer()
              .hover((s) => s.bg(t.hover))
              .on_click((_e, cx) => this.switchAgent(ag.id, cx))
              .child(
                ag.tint
                  ? svg(ag.icon).size(12).text_color(t.foreground)
                  : image(ag.icon).w(12).h(12),
              )
              .child(ag.name);
          }),
        );
    }

    return null;
  }

  renderEmptyWelcome(t) {
    const bot = this.bot;
    const accent = bot?.color || "#3B82F6";
    const tpl = this.templates.find((x) => x.id === bot?.template_id);
    const starters = tpl?.starters || [
      "你好，先介绍一下你的工作目录与职责",
      "帮我盘点当前项目的待办与风险点",
    ];
    const intro = extractSoulIntro(this.persona.soul);

    return v_flex()
      .w_full()
      .py(34)
      .px(24)
      .gap(14)
      .items_center()
      .justify_center()
      .child(
        div()
          .size(52)
          .flex()
          .items_center()
          .justify_center()
          .rounded(15)
          .bg(hexWithAlpha(accent, "20"))
          .border_1()
          .border_color(hexWithAlpha(accent, "55"))
          .child(svg(avatarIconPath(bot?.avatar)).size(24).text_color(accent)),
      )
      .child(
        v_flex()
          .gap(4)
          .items_center()
          .child(div().text_size(15).font_semibold().text_color(t.foreground).child(bot?.name || "个人助手"))
          .child(
            div()
              .max_w(380)
              .text_size(12)
              .text_color(t.muted)
              .text_center()
              .child(intro),
          ),
      )
      .child(
        v_flex()
          .w_full()
          .max_w(400)
          .mt(4)
          .gap(6)
          .children(
            starters.map((promptText, idx) =>
              h_flex()
                .id(`starter-${idx}`)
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
                .on_click((_e, cx) => this.submitMessage(cx, promptText))
                .child(svg("mods/bots/icons/send.svg").size(11.5).flex_none().text_color(accent))
                .child(div().flex_1().min_w(0).text_size(12).text_color(t.foreground).truncate().child(promptText)),
            ),
          ),
      );
  }

  renderMessageItem(msg, idx, t) {
    const bot = this.bot;
    const accent = bot?.color || "#3B82F6";
    const key = msg.id || `m-${idx}`;
    const hot = this.hoveredMsgId === key;

    if (msg.role === "user") {
      return h_flex()
        .id(`bmsg-wrap-${idx}`)
        .w_full()
        .justify_end()
        .px(14)
        .py(4)
        .child(
          v_flex()
            .max_w(420)
            .gap(3)
            .items_end()
            .child(
              div()
                .px(13)
                .py(9)
                .rounded(13)
                .bg(hexWithAlpha(accent, "1E"))
                .border_1()
                .border_color(hexWithAlpha(accent, "48"))
                .text_size(12.8)
                .text_color(t.foreground)
                .child(TextView.markdown(`busr-md-${key}`, msg.text || "").selectable()),
            )
            .child(
              h_flex()
                .gap(5)
                .text_size(10)
                .text_color(t.dim)
                .when(Boolean(msg.pending), (el) => el.child("发送中…"))
                .when(!msg.pending && Boolean(msg.time), (el) => el.child(formatClockTime(msg.time))),
            ),
        );
    }

    const tools = Array.isArray(msg.tools) ? msg.tools : [];
    const toolsOpen = this.expandedTools.has(key);
    const chipLabel = formatToolSummaryChip(tools);

    return v_flex()
      .id(`bmsg-wrap-${idx}`)
      .w_full()
      .px(14)
      .py(5)
      .gap(6)
      .on_hover((on, cx) => {
        if (on) this.hoveredMsgId = key;
        else if (this.hoveredMsgId === key) this.hoveredMsgId = null;
        cx.notify();
      })
      .child(
        h_flex()
          .gap(7)
          .items_center()
          .child(
            div()
              .size(22)
              .flex_none()
              .flex()
              .items_center()
              .justify_center()
              .rounded(6)
              .bg(hexWithAlpha(accent, "20"))
              .child(svg(avatarIconPath(bot?.avatar)).size(12).text_color(accent)),
          )
          .child(div().text_size(11.5).font_semibold().text_color(t.foreground).child(bot?.name || "Bot"))
          .when(Boolean(msg.time), (el) =>
            el.child(div().text_size(10.5).text_color(t.dim).child(formatClockTime(msg.time))),
          )
          .child(div().flex_1())
          .when((hot || this.copiedMsgId === key) && Boolean(msg.text), (el) =>
            el.child(
              h_flex()
                .id(`bcopy-${idx}`)
                .h(20)
                .px(6)
                .gap(3)
                .items_center()
                .rounded(5)
                .bg(t.surface)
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
        el
          .child(
            h_flex()
              .id(`btools-chip-${idx}`)
              .ml(29)
              .h(24)
              .px(9)
              .gap(5)
              .items_center()
              .rounded(6)
              .bg(t.surface)
              .border_1()
              .border_color(toolsOpen ? accent : t.border)
              .text_size(11)
              .text_color(t.muted)
              .cursor_pointer()
              .hover((s) => s.bg(t.hover).text_color(t.foreground))
              .on_click((_e, cx) => {
                if (toolsOpen) this.expandedTools.delete(key);
                else this.expandedTools.add(key);
                cx.notify();
              })
              .child(
                svg(`mods/workspace-chrome/chevron-${toolsOpen ? "down" : "right"}.svg`).size(10),
              )
              .child(chipLabel),
          )
          .when(toolsOpen, (e2) =>
            e2.child(
              v_flex()
                .ml(29)
                .p(8)
                .gap(3)
                .rounded(7)
                .bg(t.surface)
                .border_1()
                .border_color(t.border)
                .font_family(settings().font_family ?? "JetBrains Mono")
                .text_size(10.8)
                .text_color(t.dim)
                .children(
                  tools.slice(0, 20).map((tc) =>
                    div()
                      .truncate()
                      .child(`▸ ${tc.name}${tc.detail ? ` · ${tc.detail}` : ""}`),
                  ),
                ),
            ),
          ),
      )
      .when(Boolean(msg.text), (el) =>
        el.child(
          div()
            .ml(29)
            .text_size(12.8)
            .text_color(t.foreground)
            .child(TextView.markdown(`bast-md-${key}`, msg.text).selectable()),
        ),
      );
  }

  renderBlockedBanner(t) {
    if (this.liveStatus !== "blocked") return null;
    const ask = this.blockedAsk;
    return v_flex()
      .id("bot-blocked-banner")
      .flex_none()
      .mx(12)
      .mb(6)
      .p(10)
      .gap(7)
      .rounded(10)
      .bg(hexWithAlpha(t.blocked || "#EF4444", "14"))
      .border_1()
      .border_color(hexWithAlpha(t.blocked || "#EF4444", "55"))
      .on_mouse_down("left", stopMouse)
      .child(
        h_flex()
          .items_center()
          .justify_between()
          .child(
            div()
              .text_size(11.5)
              .font_semibold()
              .text_color(t.blocked)
              .child("智能体正在等待你的权限确认"),
          )
          .child(
            h_flex()
              .gap(6)
              .when(ask && ask.approve_idx != null, (el) =>
                el.child(
                  h_flex()
                    .id("bot-ask-approve")
                    .h(24)
                    .px(9)
                    .items_center()
                    .rounded(6)
                    .bg(t.solid)
                    .text_color(t.solid_foreground)
                    .text_size(11)
                    .cursor_pointer()
                    .on_click((_e, cx) => this.handleBlockedDecision(ask.approve_idx, cx))
                    .child("批准 (Yes)"),
                ),
              )
              .when(ask && ask.deny_idx != null, (el) =>
                el.child(
                  h_flex()
                    .id("bot-ask-deny")
                    .h(24)
                    .px(9)
                    .items_center()
                    .rounded(6)
                    .border_1()
                    .border_color(t.border)
                    .bg(t.raised)
                    .text_size(11)
                    .cursor_pointer()
                    .on_click((_e, cx) => this.handleBlockedDecision(ask.deny_idx, cx))
                    .child("拒绝"),
                ),
              )
              .child(
                h_flex()
                  .id("bot-ask-peek")
                  .h(24)
                  .px(9)
                  .items_center()
                  .rounded(6)
                  .border_1()
                  .border_color(t.border)
                  .bg(t.surface)
                  .text_size(11)
                  .cursor_pointer()
                  .hover((s) => s.bg(t.hover))
                  .on_click(() => this.peekTerminal())
                  .child("弹出终端处理"),
              ),
          ),
      )
      .when(Boolean(ask?.text), (el) =>
        el.child(
          div()
            .p(7)
            .rounded(6)
            .bg(t.background)
            .font_family(settings().font_family ?? "JetBrains Mono")
            .text_size(10.8)
            .text_color(t.muted)
            .child(ask.text),
        ),
      );
  }

  renderChatView(t) {
    const accent = this.bot?.color || "#3B82F6";
    const { merged } = reconcilePendingMessages(this.messages, this.pending, Date.now());
    const grouped = groupMessagesWithDayDividers(merged, Date.now());
    this._renderedItemCount = grouped.length || 1;
    const isWorking = this.liveStatus === "working" || this.sending;
    const showStop = isWorking && this.draftEmpty && Boolean(this.terminalAddr);

    const streamChildren = !grouped.length
      ? [div().id("bot-empty-wrap").w_full().child(this.renderEmptyWelcome(t))]
      : grouped.map((g, gIdx) => {
          if (g.kind === "day") {
            return h_flex()
              .id(`bday-${gIdx}`)
              .w_full()
              .px(16)
              .py(8)
              .gap(10)
              .items_center()
              .child(div().flex_1().h(1).bg(t.border))
              .child(div().text_size(10.5).text_color(t.dim).child(g.label))
              .child(div().flex_1().h(1).bg(t.border));
          }
          return this.renderMessageItem(g.msg, g.index, t);
        });

    const banner = this.renderBlockedBanner(t);

    return v_flex()
      .flex_1()
      .min_h(0)
      .w_full()
      .on_mouse_down("left", stopMouse)
      .child(
        v_flex()
          .id("bot-chat-scroll")
          .flex_1()
          .min_h(0)
          .w_full()
          .py(6)
          .overflow_y_scrollbar()
          .track_scroll(this.chatScroll)
          .children(streamChildren),
      )
      .when(Boolean(banner), (el) => el.child(banner))
      .child(
        div()
          .flex_none()
          .px(12)
          .pb(12)
          .pt(4)
          .child(
            h_flex()
              .px(11)
              .py(8)
              .gap(9)
              .items_end()
              .rounded(12)
              .bg(t.background)
              .border_1()
              .border_color(this.composerFocused ? accent : t.input)
              .on_key_down((e, cx) => {
                if (e.key === "up" && this.draftEmpty && this.promptHistory.length) {
                  this.recallIdx = Math.min(this.recallIdx + 1, this.promptHistory.length - 1);
                  this.composer.set_value(this.promptHistory[this.recallIdx]);
                  this.draftEmpty = false;
                  cx.stop_propagation();
                  cx.notify();
                }
              })
              .child(
                Textarea.new(this.composer)
                  .flex_1()
                  .min_w(0)
                  .text_size(12.8)
                  .text_color(t.foreground),
              )
              .child(
                div()
                  .id("bot-composer-cta")
                  .size(30)
                  .flex_none()
                  .flex()
                  .items_center()
                  .justify_center()
                  .rounded(8)
                  .cursor_pointer()
                  .bg(showStop ? t.blocked : !this.draftEmpty ? accent : t.raised)
                  .text_color(showStop || !this.draftEmpty ? "#FFFFFF" : t.dim)
                  .tooltip(showStop ? "中断当前回合" : "发送消息 (Enter)")
                  .hover((s) => s.opacity(0.9))
                  .on_click((_e, cx) => {
                    if (showStop) this.interruptBot(cx);
                    else this.submitMessage(cx);
                  })
                  .child(
                    svg(showStop ? "mods/bots/icons/stop.svg" : "mods/bots/icons/send.svg").size(
                      showStop ? 11 : 13.5,
                    ),
                  ),
              ),
          ),
      );
  }

  renderPersonaView(t) {
    const accent = this.bot?.color || "#3B82F6";
    const docTab = (id, label, desc) => {
      const on = this.personaDoc === id;
      return h_flex()
        .id(`pdoc-${id}`)
        .h(28)
        .px(11)
        .gap(6)
        .items_center()
        .rounded(7)
        .cursor_pointer()
        .border_1()
        .border_color(on ? accent : t.border)
        .bg(on ? hexWithAlpha(accent, "18") : t.surface)
        .text_size(12)
        .font_medium()
        .text_color(on ? t.foreground : t.muted)
        .hover((s) => s.bg(t.hover))
        .on_click((_e, cx) => {
          if (this.personaDoc === id) return;
          if (this.personaDirty) this.savePersonaDoc(cx);
          this.personaDoc = id;
          this.syncEditorText(id);
          cx.notify();
        })
        .child(label)
        .child(div().text_size(10.5).font_normal().text_color(t.dim).child(desc));
    };

    return v_flex()
      .flex_1()
      .min_h(0)
      .w_full()
      .p(14)
      .gap(10)
      .on_mouse_down("left", stopMouse)
      .child(
        h_flex()
          .items_center()
          .justify_between()
          .child(
            h_flex()
              .gap(8)
              .children([
                docTab("soul", "SOUL.md", "人设与边界"),
                docTab("memory", "MEMORY.md", "长期记忆"),
              ]),
          )
          .child(
            h_flex()
              .gap(8)
              .items_center()
              .when(this.personaSavedFlash, (el) =>
                el.child(
                  div()
                    .text_size(11)
                    .text_color(t.done || accent)
                    .child("已保存 · 下轮对话自动生效"),
                ),
              )
              .child(
                h_flex()
                  .id("persona-save-btn")
                  .h(28)
                  .px(12)
                  .items_center()
                  .rounded(7)
                  .bg(this.personaDirty ? accent : t.raised)
                  .text_color(this.personaDirty ? "#FFFFFF" : t.muted)
                  .text_size(12)
                  .font_medium()
                  .cursor_pointer()
                  .on_click((_e, cx) => this.savePersonaDoc(cx))
                  .child("保存生效 (⌘S)"),
              ),
          ),
      )
      .child(
        div()
          .flex_1()
          .min_h(0)
          .w_full()
          .rounded(10)
          .overflow_hidden()
          .border_1()
          .border_color(t.border)
          .bg(t.background)
          .p(8)
          .child(Editor.new(this.personaEditor).size_full()),
      );
  }

  renderMinimizedBar(t) {
    const bot = this.bot;
    const accent = bot?.color || "#3B82F6";
    const isWorking = this.liveStatus === "working" || this.sending;
    const isBlocked = this.liveStatus === "blocked";

    return div()
      .p(6)
      .child(
        h_flex()
          .id("bot-chat-minimized")
          .w(310)
          .h(44)
          .px(12)
          .gap(9)
          .items_center()
          .rounded(12)
          .bg(t.popover)
          .border_1()
          .border_color(isBlocked ? t.blocked : accent)
          .shadow_lg()
          .child(
            div()
              .size(26)
              .flex()
              .items_center()
              .justify_center()
              .rounded(7)
              .bg(hexWithAlpha(accent, "22"))
              .child(svg(avatarIconPath(bot?.avatar)).size(13.5).text_color(accent)),
          )
          .child(
            div()
              .flex_1()
              .min_w(0)
              .truncate()
              .text_size(12.5)
              .font_semibold()
              .text_color(t.foreground)
              .child(bot?.name || this.botId),
          )
          .when(isWorking, (el) =>
            el.child(svg("mods/workspace-chrome/spinner.svg").size(12).text_color(accent).spin(900)),
          )
          .when(isBlocked, (el) =>
            el.child(div().text_size(10.5).text_color(t.blocked).child("需确认")),
          )
          .child(
            h_flex()
              .id("bot-win-expand")
              .h(24)
              .px(8)
              .items_center()
              .rounded(6)
              .bg(t.raised)
              .text_size(11)
              .text_color(t.foreground)
              .cursor_pointer()
              .on_mouse_down("left", stopMouse)
              .on_click((_e, cx) => {
                this.minimized = false;
                cx.notify();
              })
              .child("展开"),
          ),
      );
  }

  render() {
    const t = theme();
    if (this.minimized) {
      return this.renderMinimizedBar(t);
    }

    const dropdown = this.renderDropdownBars(t);

    const card = v_flex()
      .id("bot-chat-window-card")
      .relative()
      .flex_1()
      .min_h(0)
      .w_full()
      .rounded(14)
      .bg(t.popover)
      .border_1()
      .border_color(t.border)
      .overflow_hidden()
      .shadow_lg()
      .text_color(t.foreground)
      .text_size(12.8)
      .top(this.shown ? 0 : 8)
      .opacity(this.shown ? 1 : 0)
      .transition("opacity", { duration: 160, easing: "ease-out" })
      .spring("top", { response: 170, damping: 0.9 })
      .child(this.renderHeader(t))
      .when(Boolean(dropdown), (el) => el.child(dropdown))
      .child(
        this.tabView === "persona" ? this.renderPersonaView(t) : this.renderChatView(t),
      );

    return v_flex()
      .id("bot-chat-root")
      .track_focus(this.handle)
      .w(560)
      .h(664)
      .p(8)
      .on_key_down((e, cx) => {
        if (e.keystroke === "cmd-s" && this.tabView === "persona") {
          cx.stop_propagation();
          this.savePersonaDoc(cx);
        } else if (e.key === "escape") {
          if (this.showChatsMenu || this.showAgentMenu) {
            this.showChatsMenu = false;
            this.showAgentMenu = false;
            cx.stop_propagation();
            cx.notify();
          }
        }
      })
      .child(card);
  }
}
