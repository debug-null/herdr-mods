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
  run,
  setShared,
  shared,
  terminals,
  theme,
} from "herdr";
import {
  BOTS_VERSION_KEY,
  BOT_AGENT_CATALOG,
  BOT_PALETTE,
  SHELF_NODE_ID,
  arrangeSidebarBots,
  avatarIconPath,
  computeBotsShelfPx,
  deriveBotRuntimeState,
  hexWithAlpha,
} from "./helpers.js";

const BOT_CLI = () => `${appHome()}/bots/bot`;

function shQuote(val) {
  return `'${String(val ?? "").replace(/'/g, `'\\''`)}'`;
}

async function runBotCli(subargs) {
  const cmd = ["python3", BOT_CLI(), ...subargs].map(shQuote).join(" ");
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

export default class BotsShelfView extends View {
  init(_props, cx) {
    const p = props() ?? {};
    this.mode = p.mode || "shelf";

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
    this.confirmDeleteId = null;
    this.lastOrderIds = [];
    this._seenVer = -1;
    this._lastPx = -1;
    try {
      const saved = localStorage.getItem("bots.shelf.open");
      this.shelfOpen = saved == null ? true : saved === "true";
    } catch {
      this.shelfOpen = true;
    }

    if (checking()) return;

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
    cx.timer.every(15000, (cx) => this.loadBundle(cx, false));

    cx.spawn(async () => {
      for (;;) {
        const cmd = await nextCommand();
        this.handleCommand(cmd, cx);
      }
    });
  }

  handleCommand(raw, cx) {
    const cmd = String(raw || "").trim();
    if (!cmd) return;
    if (cmd === "bump") {
      setShared(BOTS_VERSION_KEY, Date.now());
      this.loadBundle(cx, false);
    } else if (cmd === "new") {
      this.openCreateModal();
    } else if (cmd === "close-create") {
      setShared("bots.close_create", Date.now());
      if (this._createOverlayId) {
        closeOverlay(this._createOverlayId);
        this._createOverlayId = null;
      }
    } else if (cmd === "open") {
      if (this.bots.length) this.openBotChat(this.bots[0].id);
      else this.openCreateModal();
    } else if (cmd.startsWith("chat-")) {
      this.openBotChat(cmd.slice("chat-".length));
    }
  }

  loadBundle(cx, isModal) {
    cx.spawn(async (cx) => {
      try {
        const data = await runBotCli(["bundle", "--json"]);
        if (Array.isArray(data.templates) && data.templates.length) {
          this.templates = data.templates;
        }
        if (!isModal && Array.isArray(data.bots)) {
          const grew = data.bots.length > this.bots.length;
          this.bots = data.bots;
          if (grew && !this.shelfOpen) {
            this.shelfOpen = true;
            try {
              localStorage.setItem("bots.shelf.open", "true");
            } catch {}
          }
          this._lastPx = -1;
          this.syncShelfHeight();
        }
        cx.notify();
      } catch {}
    });
  }

  syncShelfHeight() {
    if (this.mode !== "shelf" || checking()) return;
    const node = findNode(layout(), SHELF_NODE_ID);
    if (!node) return;
    const wantPx = computeBotsShelfPx({
      open: this.shelfOpen,
      count: this.bots.length,
      collapsedRail: isSidebarNarrow(),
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

  openBotChat(botId) {
    if (!botId) return;
    setShared("bots.close_create", Date.now());
    if (this._createOverlayId) {
      closeOverlay(this._createOverlayId);
      this._createOverlayId = null;
    }
    openOverlay({
      mod: "bot-chat",
      kind: "window",
      frame: "none",
      key: `bot-chat-${botId}`,
      keep: true,
      props: { botId },
    });
  }

  deleteBotRow(bot, cx) {
    if (this.confirmDeleteId !== bot.id) {
      this.confirmDeleteId = bot.id;
      cx.notify();
      cx.timer.after(3200, (cx) => {
        if (this.confirmDeleteId === bot.id) {
          this.confirmDeleteId = null;
          cx.notify();
        }
      });
      return;
    }
    this.confirmDeleteId = null;
    this.bots = this.bots.filter((b) => b.id !== bot.id);
    this._lastPx = -1;
    this.syncShelfHeight();
    cx.notify();

    cx.spawn(async (cx) => {
      // Terminate any live background terminals owned by this bot
      const owned = terminals().filter((tm) => tm.state === "live" && tm.labels?.["herdr.bot"] === bot.id);
      for (const tm of owned) {
        await hc(["kill", tm.address]).catch(() => {});
        await hc(["rm", tm.address]).catch(() => {});
      }
      await runBotCli(["delete", bot.id, "--json"]).catch(() => {});
      setShared(BOTS_VERSION_KEY, Date.now());
      notify({
        title: `已移除「${bot.name}」`,
        body: "人设与记忆已备份至 ~/.config/herdr-app/bots/.trash",
        level: "info",
        timeout: 3200,
      });
      this.loadBundle(cx, false);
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

    cx.spawn(async () => {
      try {
        const created = await runBotCli(args);
        setShared(BOTS_VERSION_KEY, Date.now());
        const ov = props()?.overlay;
        if (ov) closeOverlay(ov);
        if (created?.id) {
          this.openBotChat(created.id);
        }
      } catch (e) {
        this.creating = false;
        notify({ title: "创建 Bot 失败", body: String(e?.message || e), level: "error" });
        cx.notify();
      }
    });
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

  // ---------- Top-Left Shelf Render ----------

  renderBotRow({ bot, state }, t) {
    const hot = this.hotId === bot.id;
    const confirmingDel = this.confirmDeleteId === bot.id;
    const accent = bot.color || "#3B82F6";

    const dotColor =
      state.status === "blocked"
        ? t.blocked || "#EF4444"
        : state.status === "working"
          ? t.working || accent
          : state.status === "unread"
            ? accent
            : state.status === "idle"
              ? t.done || "#10B981"
              : null;

    const subColor =
      state.status === "blocked"
        ? t.blocked
        : state.status === "working"
          ? t.working || t.foreground
          : state.status === "unread"
            ? t.foreground
            : t.dim;

    return h_flex()
      .id(`bot-row-${bot.id}`)
      .h(40)
      .px(8)
      .gap(9)
      .flex_none()
      .rounded(8)
      .items_center()
      .cursor_pointer()
      .hover((s) => s.bg(t.hover))
      .on_hover((on, cx) => {
        if (on) this.hotId = bot.id;
        else if (this.hotId === bot.id) this.hotId = null;
        cx.notify();
      })
      .on_click(() => this.openBotChat(bot.id))
      .child(
        div()
          .relative()
          .size(28)
          .flex_none()
          .flex()
          .items_center()
          .justify_center()
          .rounded(8)
          .bg(hexWithAlpha(accent, "20"))
          .border_1()
          .border_color(hexWithAlpha(accent, "52"))
          .child(svg(avatarIconPath(bot.avatar)).size(14).text_color(accent))
          .when(Boolean(dotColor), (el) =>
            el.child(
              div()
                .absolute()
                .right(-2)
                .bottom(-2)
                .size(8)
                .rounded(99)
                .bg(dotColor)
                .border(1.5)
                .border_color(t.chrome),
            ),
          ),
      )
      .child(
        v_flex()
          .flex_1()
          .min_w(0)
          .gap(1)
          .child(
            h_flex()
              .gap(5)
              .items_center()
              .child(
                div()
                  .min_w(0)
                  .truncate()
                  .text_size(12.5)
                  .font_medium()
                  .text_color(t.foreground)
                  .child(bot.name),
              )
              .when(Boolean(state.machine), (el) =>
                el.child(
                  div()
                    .flex_none()
                    .px(4)
                    .py(0.5)
                    .rounded(4)
                    .bg(t.raised)
                    .text_size(9.5)
                    .text_color(state.status === "offline" ? t.dim : t.muted)
                    .child(state.machine),
                ),
              ),
          )
          .child(
            div()
              .w_full()
              .truncate()
              .text_size(11)
              .text_color(subColor)
              .child(state.subtitle),
          ),
      )
      .when(!hot && !confirmingDel && Boolean(state.ageText), (el) =>
        el.child(div().flex_none().text_size(10.5).text_color(t.dim).child(state.ageText)),
      )
      .when(hot || confirmingDel, (el) =>
        el.child(
          div()
            .id(`bot-del-${bot.id}`)
            .px(confirmingDel ? 6 : 4)
            .py(3)
            .rounded(5)
            .text_size(10.5)
            .text_color(confirmingDel ? t.blocked : t.dim)
            .bg(confirmingDel ? t.raised : t.chrome + "00")
            .tooltip(confirmingDel ? "再次点击确认移除" : "移除此 Bot")
            .hover((s) => s.bg(t.raised).text_color(confirmingDel ? t.blocked : t.foreground))
            .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
            .on_click((_e, cx) => {
              cx.stop_propagation();
              this.deleteBotRow(bot, cx);
            })
            .child(
              confirmingDel
                ? "确认?"
                : svg("mods/bots/icons/trash.svg").size(12),
            ),
        ),
      );
  }

  render() {
    if ((props() ?? {}).mode === "create" || this.mode === "create") {
      return this.renderCreateModal();
    }

    const t = theme();
    const collapsed = isSidebarNarrow();
    const allTerms = terminals();
    const allAgents = agents();
    const allMachines = machines();
    const nowMs = Date.now();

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
        .on_click(() => {
          if (arranged.length) this.openBotChat(arranged[0].bot.id);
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
        this.hoveredList = on;
        cx.notify();
      })
      .child(
        h_flex()
          .id("bots-shelf-header")
          .h(36)
          .pl(16)
          .pr(10)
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
            svg("mods/bots/icons/bot.svg")
              .size(13.5)
              .flex_none()
              .text_color(urgentTotal > 0 ? t.accent : this.overHeader ? t.foreground : t.muted),
          )
          .child(
            div()
              .text_size(12)
              .font_semibold()
              .text_color(this.overHeader ? t.foreground : t.muted)
              .child("Bots"),
          )
          .when(urgentTotal > 0, (el) =>
            el.child(
              div()
                .px(5)
                .py(0.5)
                .rounded(99)
                .bg(hexWithAlpha(t.accent, "24"))
                .text_size(10)
                .font_semibold()
                .text_color(t.accent)
                .child(String(urgentTotal)),
            ),
          )
          .when(urgentTotal === 0 && arranged.length > 0, (el) =>
            el.child(div().text_size(11).text_color(t.dim).child(String(arranged.length))),
          )
          .child(div().flex_1())
          .child(
            h_flex()
              .id("bots-new-btn")
              .h(22)
              .px(arranged.length === 0 ? 8 : 5)
              .gap(3)
              .items_center()
              .rounded(6)
              .cursor_pointer()
              .bg(arranged.length === 0 ? t.raised : t.chrome + "00")
              .text_size(11)
              .text_color(arranged.length === 0 ? t.foreground : t.dim)
              .tooltip("新建常驻个人 Bot")
              .hover((s) => s.bg(t.hover).text_color(t.foreground))
              .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
              .on_click((_e, cx) => {
                cx.stop_propagation();
                this.openCreateModal();
              })
              .child(svg("mods/workspace-chrome/plus.svg").size(12.5))
              .when(arranged.length === 0, (el) => el.child("新建")),
          )
          .when(arranged.length > 0, (el) =>
            el.child(
              svg(
                `mods/workspace-chrome/chevron-${this.shelfOpen ? "down" : "right"}.svg`,
              )
                .size(11)
                .flex_none()
                .text_color(this.overHeader ? t.foreground : t.dim),
            ),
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
            .gap(2)
            .overflow_y_scrollbar()
            .children(arranged.map((item) => this.renderBotRow(item, t))),
        ),
      );
  }
}
