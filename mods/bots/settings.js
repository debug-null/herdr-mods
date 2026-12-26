// The right panel of the bot whose space is shown: what needs the owner, what
// is going on and what got done, then its tools, persona, memory and settings.
// The conversation itself is the bot's terminal.

import { div, svg, image } from "gpui-kit";
import { v_flex, h_flex, InputState, Input, TextareaState, Textarea, TextView } from "gpui-base";
import {
  agents,
  appHome,
  checking,
  closeOverlay,
  exec,
  hc,
  home,
  layout,
  notify,
  props,
  readTextFile,
  run,
  setShared,
  settings,
  shared,
  spaces,
  terminals,
  theme,
  watchFolder,
  window,
} from "herdr";
import {
  AVATAR_ICONS,
  BOTS_SPACES_KEY,
  BOTS_VERSION_KEY,
  BOT_AGENT_CATALOG,
  BOT_PALETTE,
  MASCOT_CODES,
  avatarIconPath,
  clockText,
  lastOutput,
  botView,
  formatElapsed,
  hexWithAlpha,
  homeTerminal,
  mascotPath,
} from "./helpers.js";
import { appendMemoryFact, parseMemoryFactMeta, parseMemoryFacts, removeMemoryFactByIndex } from "./memory.js";

const TABS = [
  ["now", "现状与定时"],
  ["tools", "工具与 MCP"],
  ["self", "人设与记忆"],
  ["settings", "设置"],
];

const shQuote = (v) => `'${String(v ?? "").replace(/'/g, `'\\''`)}'`;

function findNode(node, id) {
  if (node?.id === id) return node;
  for (const child of node?.children ?? []) {
    const hit = findNode(child, id);
    if (hit) return hit;
  }
  return null;
}

async function botCli(args, stdin = null) {
  let r;
  if (stdin === null) {
    r = await exec("python3", [`${appHome()}/bots/bot`, ...args], { timeout: 60000 });
  } else {
    const line = ["python3", `${appHome()}/bots/bot`, ...args].map(shQuote).join(" ");
    r = await exec("sh", ["-c", `printf %s ${shQuote(stdin)} | ${line}`], { timeout: 60000 });
  }
  if (r.code !== 0) throw new Error((r.stderr || r.stdout || "").trim().replace(/^herdr-bot: /, "") || `exit ${r.code}`);
  const out = String(r.stdout || "").trim();
  return out ? JSON.parse(out) : {};
}

function avatarOf(bot, size, t, radius = 8) {
  const mascot = mascotPath(bot.avatar);
  const accent = bot.color || t.accent;
  const box = div().size(size).flex_none().flex().items_center().justify_center().rounded(radius).overflow_hidden().border_1();
  if (mascot) {
    return box
      .bg(t.raised)
      .border_color(hexWithAlpha(accent, "78"))
      .child(image(mascot).w(size - 6).h(size - 6).rounded(Math.max(3, radius - 3)));
  }
  return box
    .bg(hexWithAlpha(accent, "22"))
    .border_color(hexWithAlpha(accent, "52"))
    .child(svg(avatarIconPath(bot.avatar)).size(Math.round(size * 0.5)).text_color(accent));
}

/** The `settings` mode of the bots mod; main.js forwards init and render. */
export class BotSettings {
  init(cx) {
    const p = props() ?? {};
    this.isDrawer = p.mode === "drawer";
    this.fixedBotId = p.botId || null;
    this._cache = {};
    this.bots = [];
    this.bot = null;
    this.persona = { soul: "", memory: "" };
    this.skills = [];
    this.tab = ["now", "tools", "self", "settings"].includes(p.tab) ? p.tab : "now";
    this.log = [];
    this.mcp = [];
    this.inherited = [];
    this.schedule = [];
    this.live = {};
    this.hot = null;
    this.focusedInput = null;
    this.shown = !this.isDrawer;
    this._seenTabAt = shared("bots.inspector.tab")?.at || 0;
    if (this.isDrawer) this.handle = cx.focus_handle();

    this.mcpInput = this.input("mcp", "URL 或启动命令", (cx) => this.addMcp(cx));
    this.timeInput = this.input("time", "09:00", (cx) => this.addSchedule(cx));
    this.planInput = this.input("plan", "要做什么", (cx) => this.addSchedule(cx));
    this.soulInput = this.textarea("soul", 22, "它是谁、怎么工作、不能做什么");
    this.soulInput.on("change", (_e, cx) => {
      this.soulDirty = this.soulInput.value() !== this.persona.soul;
      cx.notify();
    });
    this.factInput = this.input("fact", "记一条长期有效的事实或偏好", (cx) => this.addFact(cx));
    this.nameInput = this.input("name", "Bot 名称", (cx) => this.saveName(cx));
    this.modelInput = this.input("model", "留空则用该 Agent 的默认模型", (cx) => this.saveModel(cx));
    if (checking()) return;

    if (this.isDrawer) {
      this.handle?.focus();
      cx.timer.after(16, (cx) => {
        this.shown = true;
        cx.notify();
      });
      const initialBotId = this.shownBot();
      this._key = `${initialBotId}|${shared(BOTS_VERSION_KEY) || 0}`;
      this.load(initialBotId, cx);
    }

    cx.timer.every(120, (cx) => {
      if (window()?.visible === false) return;
      if (!this.isDrawer) {
        const req = shared("bots.inspector.tab");
        if (req?.at > (this._seenTabAt || 0) && ["now", "tools", "self", "settings"].includes(req.tab)) {
          this._seenTabAt = req.at;
          if (req.botId) this._pendingTab = req.tab;
          this.tab = req.tab;
          this.editing = false;
          cx.notify();
        }
      }
      const botId = this.shownBot();
      if (!this.isDrawer && !botId && !this._primedEmpty) {
        this._primedEmpty = true;
        cx.spawn(async (cx) => {
          try {
            const bundle = await botCli(["bundle", "--json"]);
            if (!this.bots.length && Array.isArray(bundle.bots) && bundle.bots.length) {
              this.bots = bundle.bots;
              const nextId = this.shownBot();
              if (nextId) {
                this._key = `${nextId}|${shared(BOTS_VERSION_KEY) || 0}`;
                this.load(nextId, cx);
              }
            }
          } catch {}
        });
      }
      const key = `${botId}|${shared(BOTS_VERSION_KEY) || 0}`;
      if (key === this._key) return;
      this._key = key;
      this.load(botId, cx);
    });
    cx.timer.every(2500, (cx) => {
      if (window()?.visible === false || !this.isPanelVisible()) return;
      if (!this.bot || this.busy || this._checkingJobs) return;
      this._checkingJobs = true;
      cx.spawn(async (cx) => {
        try {
          const raw = await readTextFile(`${appHome()}/sched/jobs.json`).catch(() => null);
          if (this._lastJobsRaw === undefined) {
            this._lastJobsRaw = raw;
          } else if (raw !== this._lastJobsRaw) {
            this._lastJobsRaw = raw;
            if (this.bot && this.shownBot() === this.bot.id && !this.busy) {
              this.load(this.bot.id, cx);
            }
          }
        } finally {
          this._checkingJobs = false;
        }
      });
    });
    cx.timer.every(4000, (cx) => this.readLive(cx));
    cx.timer.every(30000, (cx) => {
      if (window()?.visible === false || !this.isPanelVisible()) return;
      cx.notify();
    });
  }

  isPanelVisible() {
    if (this.isDrawer) return true;
    const root = layout();
    const panel = findNode(root, "panel");
    const body = findNode(root, "panel-body");
    return Boolean(panel && !panel.hidden && body?.active === "bot-inspector");
  }

  applyDetail(detail, botId, { resetEditing = false } = {}) {
    if (Array.isArray(detail.bots)) this.bots = detail.bots;
    this.bot = this.bots.find((b) => b.id === botId) || detail.bot;
    this.persona = detail.persona || { soul: "", memory: "" };
    this.skills = detail.skills || [];
    this.log = detail.log || [];
    this.mcp = detail.mcp || [];
    this.inherited = detail.mcpInherited || [];
    this.schedule = detail.schedule || [];
    if (resetEditing) {
      this.error = null;
      this.editing = false;
      this.soulExpanded = false;
      this.avatarsExpanded = false;
      this.soulDirty = false;
      this.confirmDelete = false;
      this.live = {};
      this.needsRestart = false;
    }
    if (this.focusedInput !== "name") this.nameInput.set_value(this.bot?.name || "");
    if (this.focusedInput !== "model") this.modelInput.set_value(this.bot?.model || "");
    if (!this.soulDirty) this.soulInput.set_value(this.persona.soul || "");
  }

  watchBotHome(botId, homeDir, cx) {
    if (!botId || !homeDir) {
      this._watchPending?.cancel?.();
      this._watchPending = null;
      this._watchHome = null;
      return;
    }
    if (this._watchHome === homeDir) return;
    this._watchPending?.cancel?.();
    this._watchHome = homeDir;
    const pending = watchFolder(homeDir);
    this._watchPending = pending;
    cx.spawn(async (cx) => {
      let current = pending;
      try {
        for (;;) {
          await current;
          if (this._watchPending !== current || this.shownBot() !== botId) return;
          if (!this.busy && !this.editing) {
            this._reloadAt = Date.now();
            const stamp = this._reloadAt;
            cx.timer.after(250, (cx) => {
              if (this._reloadAt === stamp && this.shownBot() === botId && !this.busy && !this.editing) {
                this.load(botId, cx);
              }
            });
          }
          current = watchFolder(homeDir);
          this._watchPending = current;
        }
      } catch {}
      if (this._watchPending === current) {
        this._watchPending = null;
        this._watchHome = null;
      }
    });
  }

  /** The panel follows the space on screen, or the most recently clicked bot / first bot. */
  shownBot() {
    if (this.fixedBotId) return this.fixedBotId;
    const active = spaces().find((x) => x.active)?.id;
    const map = shared(BOTS_SPACES_KEY) || {};
    const bySpace = Object.keys(map).find((id) => map[id] === active);
    if (bySpace) return bySpace;
    return shared("bots.inspector.bot")?.botId || this.bots[0]?.id || null;
  }

  /** The newest line each working side task printed. */
  readLive(cx) {
    if (window()?.visible === false || !this.isPanelVisible()) return;
    if (!this.bot || this.tab !== "now" || this.reading) return;
    const working = botView(this.bot, { terminals: terminals() }).tasks.filter((k) => k.state === "working");
    if (!working.length) return;
    this.reading = true;
    cx.spawn(async (cx) => {
      for (const k of working) {
        const r = await hc(["read", k.address, "--lines", "0"]).catch(() => null);
        const line = lastOutput(r?.stdout);
        if (line) this.live[k.address] = line;
      }
      this.reading = false;
      cx.notify();
    });
  }

  input(id, placeholder, onSubmit) {
    const state = InputState.new({ placeholder });
    this.trackFocus(state, id);
    state.on("submit", (_e, cx) => {
      cx.stop_propagation();
      onSubmit(cx);
    });
    return state;
  }

  textarea(id, rows, placeholder) {
    const state = TextareaState.new({ placeholder, rows });
    this.trackFocus(state, id);
    return state;
  }

  trackFocus(state, id) {
    state.on("focus", (_e, cx) => {
      this.focusedInput = id;
      cx.notify();
    });
    state.on("blur", (_e, cx) => {
      if (this.focusedInput === id) this.focusedInput = null;
      cx.notify();
    });
  }

  load(botId, cx) {
    if (!botId) {
      this.bot = null;
      this.watchBotHome(null, null, cx);
      return cx.notify();
    }
    const switched = this.bot?.id !== botId;
    const hadBot = Boolean(this.bot);
    if (switched) {
      const cached = this._cache?.[botId];
      if (this._pendingTab) {
        this.tab = this._pendingTab;
        this._pendingTab = null;
      } else if (hadBot && !this.fixedBotId) {
        this.tab = "now";
      }
      if (cached) {
        this.applyDetail(cached, botId, { resetEditing: true });
      } else {
        this.bot = null;
        this.error = null;
        this.editing = false;
        this.soulExpanded = false;
        this.avatarsExpanded = false;
        this.soulDirty = false;
        this.confirmDelete = false;
        this.live = {};
        this.needsRestart = false;
      }
      cx.notify();
    }
    cx.spawn(async (cx) => {
      try {
        const detail = await botCli(["show", botId, "--json"]);
        if (!this._cache) this._cache = {};
        this._cache[botId] = detail;
        if (this.shownBot() !== botId) return;
        this.applyDetail(detail, botId, { resetEditing: false });
        if (this.persona.home) this.watchBotHome(botId, this.persona.home, cx);
      } catch (e) {
        this.error = String(e?.message || e);
      }
      cx.notify();
    });
  }

  /** Runs one change; `busy` keeps a second click out until it is done. */
  act(name, cx, work, failed) {
    if (this.busy) return;
    this.busy = name;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        await work(cx);
        setShared(BOTS_VERSION_KEY, Date.now());
      } catch (e) {
        notify({ title: failed, body: String(e?.message || e), level: "error", timeout: 6000 });
      }
      this.busy = null;
      cx.notify();
    });
  }

  // ---------- Actions ----------

  answer(entry, text, cx) {
    this.act(`answer-${entry.id}`, cx, async () => {
      await botCli(["answer", String(entry.id), text]);
      this.log = this.log.map((e) => (e.id === entry.id ? { ...e, state: "working" } : e));
    }, "没能答复");
  }

  mcpAct(args, cx) {
    this.act("mcp", cx, async () => {
      this.mcp = await botCli(["mcp", args[0], this.bot.id, ...args.slice(1)]);
      this.needsRestart = true;
    }, "MCP 没能保存");
  }

  addMcp(cx) {
    const value = this.mcpInput.value().trim();
    if (!value) return this.mcpInput.focus();
    this.mcpAct(["add", value], cx);
    this.mcpInput.set_value("");
  }

  restart(cx) {
    this.act("restart", cx, async () => {
      await botCli(["restart", this.bot.id]);
      this.needsRestart = false;
    }, "没能重启");
  }

  addSchedule(cx) {
    const text = this.planInput.value().trim();
    if (!text) return this.planInput.focus();
    this.act("schedule", cx, async () => {
      this.schedule = await botCli(["schedule", "add", this.bot.id, "--daily", this.timeInput.value().trim() || "09:00", text]);
      this.planInput.set_value("");
      this.planning = false;
    }, "没能加上定时");
  }

  removeSchedule(job, cx) {
    this.act("schedule", cx, async () => {
      this.schedule = await botCli(["schedule", "rm", this.bot.id, job.id]);
    }, "没能删除定时");
  }

  saveSoul(cx) {
    const soul = this.soulInput.value();
    this.act("soul", cx, async () => {
      await botCli(["persona-set", this.bot.id, "--stdin-json", "--json"], JSON.stringify({ soul }));
      this.persona = { ...this.persona, soul };
      this.soulDirty = false;
      this.editing = false;
    }, "人设没能保存");
  }

  saveMemory(memory, cx) {
    if (memory === this.persona.memory) return;
    this.act("memory", cx, async () => {
      await botCli(["persona-set", this.bot.id, "--stdin-json", "--json"], JSON.stringify({ memory }));
      this.persona = { ...this.persona, memory };
    }, "记忆没能保存");
  }

  addFact(cx) {
    const fact = this.factInput.value().trim();
    if (!fact) return;
    this.saveMemory(appendMemoryFact(this.persona.memory, fact), cx);
    this.factInput.set_value("");
  }

  saveName(cx) {
    const name = this.nameInput.value().trim();
    if (!name || name === this.bot?.name) return;
    this.update(["--name", name], cx);
  }

  tidyMemory(cx) {
    this.act("tidy", cx, async () => {
      const res = await botCli(["tidy-memory", this.bot.id, "--json"]);
      const removed = Number(res?.removed || 0);
      notify({
        title: removed > 0 ? `已归档 ${removed} 条重复记忆` : "没有重复记忆",
        body: removed > 0 ? "重复条目已移至 memory/archive.md" : "MEMORY.md 已经很整洁",
        level: removed > 0 ? "success" : "info",
        timeout: 3000,
      });
    }, "记忆整理失败");
  }

  saveModel(cx) {
    const nextModel = this.modelInput.value().trim();
    if (homeTerminal(terminals(), this.bot?.id)) this.needsRestart = true;
    this.update(["--model", nextModel], cx);
  }

  switchAgent(agentId, cx) {
    if (!this.bot || this.bot.agent === agentId) return;
    if (homeTerminal(terminals(), this.bot.id)) this.needsRestart = true;
    this.update(["--agent", agentId, "--model", ""], cx);
  }

  update(args, cx) {
    this.act("update", cx, async () => {
      await botCli(["update", this.bot.id, ...args, "--json"]);
    }, "设置没能保存");
  }

  remove(cx) {
    if (!this.confirmDelete) {
      this.confirmDelete = true;
      cx.timer.after(3500, (cx) => {
        this.confirmDelete = false;
        cx.notify();
      });
      return cx.notify();
    }
    const bot = this.bot;
    this.act("delete", cx, async () => {
      for (const tm of terminals()) {
        if (tm.state === "live" && [tm.labels?.["herdr.bot"], tm.labels?.["herdr.bot_owner"]].includes(bot.id)) {
          await hc(["kill", tm.address]).catch(() => {});
        }
      }
      await botCli(["delete", bot.id, "--json"]);
      this.bot = null;
      if (this.isDrawer) {
        const ov = props()?.overlay;
        if (ov) closeOverlay(ov);
      } else {
        run("layout.hide", { id: "panel" });
      }
      notify({ title: `已删除${bot.name}`, body: "人设和记忆移到了 bots/.trash，可以找回", level: "info", timeout: 4000 });
    }, "没能删除");
  }

  // ---------- Parts ----------

  hover(el, key) {
    return el.on_hover((on, cx) => {
      if (on) this.hot = key;
      else if (this.hot === key) this.hot = null;
      cx.notify();
    });
  }

  heading(text, t, action = null) {
    return h_flex()
      .w_full()
      .h(20)
      .items_center()
      .child(div().flex_1().text_size(12).text_color(t.dim).child(text))
      .when(Boolean(action), (el) => el.child(action));
  }

  link(id, label, t, onClick) {
    return div()
      .id(id)
      .flex_none()
      .text_size(12)
      .text_color(t.accent)
      .cursor_pointer()
      .hover((x) => x.opacity(0.8))
      .on_click((_e, cx) => {
        onClick(cx);
        cx.notify();
      })
      .child(label);
  }

  xButton(id, tooltip, key, t, onClick) {
    return div()
      .id(id)
      .flex_none()
      .size(20)
      .flex()
      .items_center()
      .justify_center()
      .rounded(5)
      .cursor_pointer()
      .tooltip(tooltip)
      .text_color(this.hot === key ? t.muted : t.dim)
      .hover((x) => x.bg(t.hover).text_color(t.blocked))
      .on_click((_e, cx) => {
        cx.stop_propagation();
        onClick(cx);
      })
      .child(svg("mods/bots/icons/x.svg").size(12));
  }

  line(id, state, t) {
    return this.field(id, t, div().px(9).h(28).child(Input.new(state).w_full().h_full().text_size(12.5).text_color(t.foreground)));
  }

  /** Icon, title with details under it, and something short on the right. */
  entry(id, t, { icon = null, title, details = [], side = null, onClick = null, card = false, topAlign = true }) {
    return h_flex()
      .id(id)
      .w_full()
      .px(10)
      .py(8)
      .gap(10)
      .when(topAlign, (el) => el.items_start())
      .when(!topAlign, (el) => el.items_center())
      .rounded(9)
      .when(card, (el) => el.bg(t.surface).border_1().border_color(t.border))
      .when(Boolean(onClick), (el) => el.cursor_pointer().hover((x) => x.bg(t.hover)).on_click((_e, cx) => onClick(cx)))
      .when(Boolean(icon), (el) => el.child(h_flex().w(14).h(topAlign ? 19 : 16).flex_none().items_center().justify_center().child(icon)))
      .child(
        v_flex()
          .flex_1()
          .min_w(0)
          .gap(2)
          .child(typeof title === "string" ? div().w_full().text_size(12.5).text_color(t.foreground).child(title) : title)
          .children(details.filter(Boolean)),
      )
      .when(Boolean(side), (el) => el.child(typeof side === "string" ? div().flex_none().pt(topAlign ? 1 : 0).text_size(11.5).text_color(t.dim).child(side) : side));
  }

  sectionCard(t, ...children) {
    return v_flex()
      .w_full()
      .p(12)
      .gap(8)
      .rounded(10)
      .bg(t.surface)
      .border_1()
      .border_color(t.border)
      .children(children.filter(Boolean));
  }

  badge(label, t, { color = null, bg = null } = {}) {
    return div()
      .flex_none()
      .px(5)
      .py(1)
      .rounded(4)
      .bg(bg || t.raised)
      .border_1()
      .border_color(bg ? hexWithAlpha(color || t.border, "35") : t.border)
      .text_size(10)
      .font_medium()
      .text_color(color || t.muted)
      .child(label);
  }

  smallIconButton(id, icon, tooltip, t, onClick, { off = false } = {}) {
    return div()
      .id(id)
      .size(26)
      .flex_none()
      .flex()
      .items_center()
      .justify_center()
      .rounded(7)
      .border_1()
      .border_color(t.border)
      .bg(t.surface)
      .text_color(off ? t.dim : t.muted)
      .tooltip(tooltip)
      .when(!off, (el) =>
        el
          .cursor_pointer()
          .hover((s) => s.bg(t.hover).text_color(t.foreground))
          .on_click((_e, cx) => onClick(cx)),
      )
      .when(off, (el) => el.opacity(0.5))
      .child(svg(`mods/bots/icons/${icon}.svg`).size(13));
  }

  hint(text, t) {
    return div().w_full().text_size(12).text_color(t.muted).child(text);
  }

  button(id, label, t, onClick, { primary = false, danger = false, off = false } = {}) {
    return h_flex()
      .id(id)
      .h(28)
      .px(12)
      .flex_none()
      .items_center()
      .rounded(7)
      .text_size(12)
      .font_medium()
      .when(primary && !off, (el) => el.bg(t.solid).text_color(t.solid_foreground).hover((s) => s.opacity(0.9)))
      .when(primary && off, (el) => el.bg(t.raised).text_color(t.dim))
      .when(!primary, (el) =>
        el.border_1().border_color(danger ? hexWithAlpha(t.blocked, "66") : t.border).text_color(danger ? t.blocked : t.foreground).hover((s) => s.bg(t.hover)),
      )
      .when(!off, (el) => el.cursor_pointer().on_click((_e, cx) => onClick(cx)))
      .child(label);
  }

  chip(id, on, t, onClick) {
    return h_flex()
      .id(id)
      .h(26)
      .px(9)
      .gap(6)
      .flex_none()
      .items_center()
      .rounded(7)
      .border_1()
      .border_color(on ? t.accent : t.border)
      .when(on, (el) => el.bg(hexWithAlpha(t.accent, "1c")))
      .cursor_pointer()
      .text_size(12)
      .text_color(on ? t.foreground : t.muted)
      .hover((s) => s.text_color(t.foreground))
      .on_click((_e, cx) => {
        onClick(cx);
        cx.notify();
      });
  }

  field(id, t, child) {
    return div()
      .w_full()
      .rounded(8)
      .bg(t.background)
      .border_1()
      .border_color(this.focusedInput === id ? t.accent : t.input)
      .child(child);
  }

  // ---------- Pages ----------

  renderNow(t, bot, view) {
    const entryOf = (k) => this.log.find((e) => e.terminal === k.address && e.kind === "task");
    const needs = view.tasks.filter((k) => k.state === "needs");
    const running = view.tasks.filter((k) => k.state === "working");
    const done = this.log.filter((e) => e.state === "done").slice(0, this.allDone ? 30 : 5);
    const doneCount = this.log.filter((e) => e.state === "done").length;
    const small = (text, color = t.muted) => div().w_full().text_size(12).text_color(color).child(text);
    const mono = (text) =>
      div().w_full().truncate().font_family(settings().font_family ?? "JetBrains Mono").text_size(11).text_color(t.dim).child(text);

    return v_flex()
      .w_full()
      .gap(14)
      .when(needs.length > 0 || view.term?.status === "blocked", (el) =>
        el.child(
          v_flex()
            .w_full()
            .gap(8)
            .when(view.term?.status === "blocked", (e2) =>
              e2.child(this.askCard("home", t, `${bot.name}在终端里等你确认`, "", [["去看看", () => run("agent.focus", { terminal: view.term.address })]])),
            )
            .children(
              needs.map((k) => {
                const e = entryOf(k);
                const look = ["看过程", () => run("agent.focus", { terminal: k.address })];
                if (k.trust) return this.askCard(k.address, t, `「${k.title}」等你确认信任这个目录`, k.cwd.replace(home(), "~"), [["去确认", look[1]]]);
                const picks = e?.state === "blocked" ? e.options.map((o) => [o, (cx) => this.answer(e, o, cx)]) : [];
                return this.askCard(k.address, t, k.title, e?.state === "blocked" ? e.summary : "在终端里等你确认", [...picks, look]);
              }),
            ),
        ),
      )
      .child(
        v_flex()
          .w_full()
          .gap(6)
          .child(
            this.heading(
              "进行中",
              t,
              h_flex()
                .gap(10)
                .flex_none()
                .items_center()
                .when(running.length > 0, (el) =>
                  el.child(div().text_size(11).text_color(t.working).child(`${running.length} 个`)),
                )
                .when(!bot.machine, (el) =>
                  el.child(this.link("now-spawn", "+ 派支线", t, () => run(`bots.spawn-${bot.id}`))),
                ),
            ),
          )
          .children(
            running.map((k) =>
              this.entry(`now-${k.address}`, t, {
                card: true,
                icon: svg("mods/workspace-chrome/spinner.svg").size(11).text_color(t.working).spin(900),
                title: k.title,
                details: [small(k.cwd.split("/").pop() || ""), this.live[k.address] && mono(this.live[k.address])],
                side: formatElapsed(k.startedMs),
                onClick: () => run("agent.focus", { terminal: k.address }),
              }),
            ),
          )
          .when(!running.length, (el) =>
            el.child(
              this.sectionCard(
                t,
                small(view.tone === "working" ? view.text : "没有在做的事，直接在终端里交代就行。"),
              ),
            ),
          ),
      )
      .when(done.length > 0, (el) =>
        el.child(
          v_flex()
            .w_full()
            .gap(6)
            .child(
              this.heading("最近完成", t, doneCount > 5 ? this.link("all-done", this.allDone ? "收起" : `全部 ${doneCount}`, t, () => (this.allDone = !this.allDone)) : null),
            )
            .children(
              done.map((e) => {
                const open = this.openEntry === e.id;
                return this.entry(`done-${e.id}`, t, {
                  card: true,
                  icon: svg("mods/bots/icons/check.svg").size(12).text_color(t.done),
                  title: e.title,
                  details: [open ? small(e.summary) : small(e.summary.split("\n")[0]).truncate()],
                  side: h_flex()
                    .gap(4)
                    .flex_none()
                    .items_center()
                    .child(div().text_size(11).text_color(t.dim).child(clockText(e.updated_at)))
                    .child(svg(`mods/bots/icons/chevron-${open ? "down" : "right"}.svg`).size(11).text_color(t.dim)),
                  onClick: (cx) => {
                    this.openEntry = open ? null : e.id;
                    cx.notify();
                  },
                });
              }),
            ),
        ),
      )
      .child(
        v_flex()
          .w_full()
          .gap(6)
          .child(
            this.heading("接下来", t, this.link("plan-add", this.planning ? "取消" : "添加定时", t, (cx) => {
              this.planning = !this.planning;
              if (this.planning) cx.timer.after(40, () => this.planInput.focus());
            })),
          )
          .when(Boolean(this.planning), (el) =>
            el.child(
              this.sectionCard(
                t,
                this.line("plan", this.planInput, t),
                h_flex()
                  .w_full()
                  .gap(8)
                  .items_center()
                  .child(div().flex_none().text_size(12).text_color(t.muted).child("每天"))
                  .child(div().w(72).flex_none().child(this.line("time", this.timeInput, t)))
                  .child(div().flex_1())
                  .child(this.button("plan-save", "添加", t, (cx) => this.addSchedule(cx), { primary: true, off: this.busy === "schedule" })),
              ),
            ),
          )
          .children(
            this.schedule.map((j) => {
              const key = `job-${j.id}`;
              return this.hover(
                this.entry(key, t, {
                  card: true,
                  topAlign: false,
                  title: j.text,
                  details: [small(j.when)],
                  side: this.xButton(`${key}-x`, "删除这个定时", key, t, (cx) => this.removeSchedule(j, cx)),
                }),
                key,
              );
            }),
          )
          .when(!this.schedule.length && !this.planning, (el) =>
            el.child(this.sectionCard(t, small("没有定时任务。"))),
          ),
      );
  }

  askCard(id, t, title, body, picks) {
    return v_flex()
      .w_full()
      .p(12)
      .gap(5)
      .rounded(10)
      .bg(hexWithAlpha(t.blocked, "14"))
      .border_1()
      .border_color(hexWithAlpha(t.blocked, "45"))
      .child(
        h_flex()
          .w_full()
          .gap(7)
          .items_center()
          .child(div().size(7).flex_none().rounded(4).bg(t.blocked))
          .child(div().flex_1().min_w(0).text_size(12.5).font_medium().text_color(t.foreground).child(title)),
      )
      .when(Boolean(body), (el) => el.child(div().w_full().pl(14).text_size(12).text_color(t.muted).child(body)))
      .child(
        h_flex()
          .w_full()
          .pl(14)
          .pt(6)
          .gap(6)
          .flex_wrap()
          .children(picks.map(([label, go], i) => this.button(`ask-${id}-${i}`, label, t, go, { primary: i === 0, off: String(this.busy || "").startsWith("answer") }))),
      );
  }

  renderTools(t, bot) {
    const sub = (text) =>
      div().w_full().truncate().font_family(settings().font_family ?? "JetBrains Mono").text_size(11).text_color(t.dim).child(text);
    const homeOnlyMcp = ["opencode", "devin", "omp"].includes(bot.agent);
    return v_flex()
      .w_full()
      .gap(16)
      .when(this.needsRestart, (el) => el.child(this.restartRow(t, bot)))
      .child(
        v_flex()
          .w_full()
          .gap(6)
          .child(this.heading(`${bot.name}自己的 MCP`, t, this.mcp.length > 0 ? div().text_size(11).text_color(t.dim).child(`${this.mcp.length} 个`) : null))
          .children(
            this.mcp.map((m) => {
              const key = `mcp-${m.name}`;
              const isHttp = Boolean(m.url);
              const hasEnv = Boolean(m.env && Object.keys(m.env).length > 0);
              return this.hover(
                this.entry(key, t, {
                  card: true,
                  topAlign: false,
                  title: h_flex()
                    .w_full()
                    .gap(5)
                    .items_center()
                    .child(div().min_w(0).truncate().text_size(12.5).font_medium().text_color(m.enabled ? t.foreground : t.muted).child(m.name))
                    .child(this.badge(isHttp ? "HTTP" : "CLI", t, { color: isHttp ? t.accent : t.muted }))
                    .when(hasEnv, (el) => el.child(this.badge("ENV", t, { color: t.done, bg: hexWithAlpha(t.done, "14") }))),
                  details: [sub(m.url || [m.command, ...(m.args || [])].join(" "))],
                  side: h_flex()
                    .gap(10)
                    .flex_none()
                    .items_center()
                    .child(this.xButton(`${key}-x`, "移除", key, t, (cx) => this.mcpAct(["rm", m.name], cx)))
                    .child(this.toggle(`${key}-on`, m.enabled, t, (cx) => this.mcpAct([m.enabled ? "off" : "on", m.name], cx))),
                }),
                key,
              );
            }),
          )
          .when(!this.mcp.length, (el) => el.child(this.hint("还没有添加专属 MCP。", t)))
          .child(
            v_flex()
              .w_full()
              .pt(2)
              .gap(4)
              .child(
                h_flex()
                  .w_full()
                  .gap(8)
                  .items_center()
                  .child(div().flex_1().min_w(0).child(this.line("mcp", this.mcpInput, t)))
                  .child(this.button("mcp-add", "添加", t, (cx) => this.addMcp(cx), { off: this.busy === "mcp" })),
              )
              .child(div().w_full().text_size(11).text_color(t.dim).child("支持 https://… 或 KEY=val npx -y …"))
              .when(homeOnlyMcp, (el) =>
                el.child(div().w_full().text_size(11).text_color(t.dim).child("当前 Agent 的自有 MCP 仅在 Bot 主目录生效")),
              ),
          ),
      )
      .child(
        v_flex()
          .w_full()
          .gap(6)
          .child(this.heading(`${bot.name}自己的技能`, t, this.link("skills-open", "打开目录", t, () => exec("sh", ["-c", 'mkdir -p "$1" && open "$1"', "sh", `${this.persona.home}/skills`]))))
          .children(
            this.skills.map((sk) =>
              this.entry(`skill-${sk.name}`, t, {
                card: true,
                title: sk.name,
                details: [div().w_full().text_size(11.5).text_color(t.muted).child(sk.description || "")],
              }),
            ),
          )
          .when(!this.skills.length, (el) =>
            el.child(this.hint("还没有。把技能文件夹放进目录就能用，它派出的 Agent 也能用。", t)),
          ),
      )
      .when(this.inherited.length > 0, (el) =>
        el.child(
          v_flex()
            .w_full()
            .gap(6)
            .child(this.heading("Agent 全局自带的 MCP", t, div().text_size(11).text_color(t.dim).child(`${this.inherited.length} 个`)))
            .child(
              h_flex()
                .w_full()
                .flex_wrap()
                .gap(5)
                .children(
                  this.inherited.map((name) =>
                    div()
                      .flex_none()
                      .px(6)
                      .py(2)
                      .rounded(5)
                      .bg(t.surface)
                      .border_1()
                      .border_color(t.input)
                      .text_size(11)
                      .text_color(t.muted)
                      .child(name),
                  ),
                ),
            ),
        ),
      );
  }

  toggle(id, on, t, onClick) {
    return h_flex()
      .id(id)
      .w(30)
      .h(18)
      .p(2)
      .flex_none()
      .items_center()
      .rounded(9)
      .cursor_pointer()
      .tooltip(on ? "停用" : "启用")
      .bg(on ? t.accent : t.input)
      .when(on, (el) => el.justify_end())
      .on_click((_e, cx) => {
        cx.stop_propagation();
        onClick(cx);
      })
      .child(div().size(14).rounded(7).bg(on ? "#ffffff" : t.muted));
  }

  restartRow(t, bot) {
    const busy = this.busy === "restart";
    return h_flex()
      .w_full()
      .p(10)
      .gap(10)
      .items_center()
      .rounded(9)
      .bg(hexWithAlpha(t.accent, "14"))
      .border_1()
      .border_color(hexWithAlpha(t.accent, "40"))
      .child(div().flex_1().min_w(0).text_size(12).text_color(t.foreground).child(`重启${bot.name}后生效，对话会接着原来的。`))
      .child(this.button("bot-restart", busy ? "正在重启" : "现在重启", t, (cx) => this.restart(cx), { primary: true, off: busy }));
  }

  renderSelf(t) {
    if (this.editing) return this.renderSoul(t);
    return v_flex().w_full().gap(20).child(this.renderSoul(t)).child(this.renderMemory(t));
  }

  renderSoul(t) {
    if (this.editing) {
      return v_flex()
        .w_full()
        .gap(10)
        .child(this.heading("编辑 SOUL.md", t))
        .child(
          this.field(
            "soul",
            t,
            Textarea.new(this.soulInput)
              .w_full()
              .h(340)
              .px(10)
              .py(8)
              .font_family(settings().font_family ?? "JetBrains Mono")
              .text_size(12)
              .text_color(t.foreground),
          ),
        )
        .child(
          h_flex()
            .w_full()
            .gap(8)
            .items_center()
            .child(div().flex_1().min_w(0).text_size(11.5).text_color(t.muted).child("正在运行的 Bot 会马上收到更新"))
            .child(this.button("soul-cancel", "取消", t, (cx) => {
              this.soulInput.set_value(this.persona.soul || "");
              this.soulDirty = false;
              this.editing = false;
              cx.notify();
            }))
            .child(
              this.button("soul-save", this.busy === "soul" ? "正在保存" : "保存", t, (cx) => this.saveSoul(cx), {
                primary: true,
                off: !this.soulDirty || this.busy === "soul",
              }),
            ),
        );
    }
    const fullSoul = String(this.persona.soul || "").replace(/^\s*# .*\n+/, "").trim();
    const soulLines = fullSoul ? fullSoul.split(/\r?\n/) : [];
    const soulIsLong = soulLines.length > 5 || fullSoul.length > 220;
    const shownSoul = this.soulExpanded || !soulIsLong ? fullSoul : soulLines.slice(0, 4).join("\n").slice(0, 220);
    return v_flex()
      .w_full()
      .gap(6)
      .child(
        this.heading(
          "人设（SOUL.md）",
          t,
          h_flex()
            .gap(10)
            .flex_none()
            .items_center()
            .when(soulIsLong, (el) =>
              el.child(
                this.link("soul-toggle", this.soulExpanded ? "收起" : "展开全文", t, () => {
                  this.soulExpanded = !this.soulExpanded;
                }),
              ),
            )
            .child(
              this.link("soul-edit", "编辑", t, (cx) => {
                this.editing = true;
                cx.timer.after(40, () => this.soulInput.focus());
              }),
            ),
        ),
      )
      .child(
        this.sectionCard(
          t,
          div()
            .w_full()
            .text_size(12.5)
            .text_color(t.foreground)
            .child(
              fullSoul
                ? TextView.markdown(
                    `soul-${this.bot.id}-${this.soulExpanded ? "full" : "short"}`,
                    !this.soulExpanded && soulIsLong ? `${shownSoul.replace(/[，。、；：,\s]+$/, "")}…` : shownSoul,
                  ).selectable()
                : this.hint("还没写人设。", t),
            ),
        ),
      );
  }

  renderMemory(t) {
    const facts = parseMemoryFacts(this.persona.memory || "");
    const kindColor = {
      Rule: t.blocked,
      Prefers: t.accent,
      Decided: t.done,
      Lesson: t.working,
      Fact: t.muted,
    };
    return v_flex()
      .w_full()
      .gap(6)
      .child(
        this.heading(
          "记忆",
          t,
          facts.length > 1
            ? this.link("memory-tidy", this.busy === "tidy" ? "整理中…" : "整理去重", t, (cx) => this.tidyMemory(cx))
            : null,
        ),
      )
      .child(
        h_flex()
          .w_full()
          .gap(8)
          .items_center()
          .child(div().flex_1().min_w(0).child(this.line("fact", this.factInput, t)))
          .child(this.button("fact-add", "记住", t, (cx) => this.addFact(cx), { off: this.busy === "memory" })),
      )
      .when(!facts.length, (el) =>
        el.child(this.sectionCard(t, this.hint("还没有长期记忆。它在对话里学到的偏好和教训也会出现在这里。", t))),
      )
      .when(facts.length > 0, (el) =>
        el.child(
          v_flex()
            .w_full()
            .rounded(10)
            .bg(t.surface)
            .border_1()
            .border_color(t.border)
            .overflow_hidden()
            .children(
              facts.map((fact, i) => {
                const key = `fact-${i}`;
                const meta = parseMemoryFactMeta(fact);
                const kc = meta.kind ? kindColor[meta.kind] || t.muted : null;
                return this.hover(
                  h_flex().id(key).w_full().px(10).py(8).gap(8).items_start(),
                  key,
                )
                  .when(i > 0, (e2) => e2.border_t(1).border_color(t.border))
                  .child(
                    v_flex()
                      .flex_1()
                      .min_w(0)
                      .gap(3)
                      .when(Boolean(meta.kind || meta.date), (e2) =>
                        e2.child(
                          h_flex()
                            .gap(6)
                            .items_center()
                            .when(Boolean(meta.kind), (e3) =>
                              e3.child(this.badge(meta.kind, t, { color: kc, bg: hexWithAlpha(kc, "16") })),
                            )
                            .when(Boolean(meta.date), (e3) =>
                              e3.child(div().text_size(10.5).text_color(t.dim).child(meta.date)),
                            ),
                        ),
                      )
                      .child(div().w_full().text_size(12.5).text_color(t.foreground).child(meta.text)),
                  )
                  .child(this.xButton(`${key}-x`, "忘记这条", key, t, (cx) => this.saveMemory(removeMemoryFactByIndex(this.persona.memory, i), cx)));
              }),
            ),
        ),
      );
  }

  renderSettings(t, bot) {
    const iconKeys = Object.keys(AVATAR_ICONS);
    const agentRows = [];
    for (let i = 0; i < BOT_AGENT_CATALOG.length; i += 3) {
      agentRows.push(
        h_flex()
          .w_full()
          .gap(6)
          .children(
            BOT_AGENT_CATALOG.slice(i, i + 3).map((a) =>
              this.chip(`agent-${a.id}`, bot.agent === a.id, t, (cx) => this.switchAgent(a.id, cx))
                .flex_1()
                .min_w(0)
                .justify_center()
                .child(a.tint ? svg(a.icon).size(12.5).text_color(bot.agent === a.id ? t.foreground : t.muted) : image(a.icon).w(12.5).h(12.5))
                .child(div().truncate().text_size(11.5).child(a.name)),
            ),
          ),
      );
    }
    return v_flex()
      .w_full()
      .gap(14)
      .when(this.needsRestart, (el) => el.child(this.restartRow(t, bot)))
      .child(
        v_flex()
          .w_full()
          .gap(5)
          .child(this.heading("名称与标识色", t))
          .child(
            this.sectionCard(
              t,
              h_flex()
                .w_full()
                .gap(8)
                .items_center()
                .child(div().flex_1().min_w(0).child(this.line("name", this.nameInput, t)))
                .child(this.button("name-save", "保存", t, (cx) => this.saveName(cx), { off: this.busy === "update" })),
              h_flex()
                .w_full()
                .gap(6)
                .items_center()
                .children(
                  BOT_PALETTE.map((col, idx) =>
                    div()
                      .id(`set-col-${idx}`)
                      .size(22)
                      .flex()
                      .flex_none()
                      .items_center()
                      .justify_center()
                      .rounded(99)
                      .cursor_pointer()
                      .border(1.5)
                      .border_color(bot.color === col ? t.foreground : "#00000000")
                      .on_click((_e, cx) => bot.color !== col && this.update(["--color", col], cx))
                      .child(div().size(14).rounded(99).bg(col)),
                  ),
                ),
            ),
          ),
      )
      .child(
        v_flex()
          .w_full()
          .gap(5)
          .child(
            this.heading(
              "头像",
              t,
              this.link(
                "avatars-toggle",
                this.avatarsExpanded ? "收起形象" : `展开 ${MASCOT_CODES.length} 个形象`,
                t,
                () => {
                  this.avatarsExpanded = !this.avatarsExpanded;
                },
              ),
            ),
          )
          .child(
            this.sectionCard(
              t,
              h_flex()
                .w_full()
                .gap(5)
                .items_center()
                .children(
                  iconKeys.map((key) =>
                    div()
                      .id(`avatar-icon-${key}`)
                      .p(2)
                      .rounded(8)
                      .border(1.5)
                      .border_color(bot.avatar === key ? t.accent : "#00000000")
                      .cursor_pointer()
                      .hover((s) => s.bg(t.hover))
                      .on_click((_e, cx) => this.update(["--avatar", key], cx))
                      .child(avatarOf({ avatar: key, color: bot.color }, 28, t, 6)),
                  ),
                )
                .when(!this.avatarsExpanded && Boolean(mascotPath(bot.avatar)), (el) =>
                  el
                    .child(div().w(1).h(18).mx(2).flex_none().bg(t.border))
                    .child(
                      h_flex()
                        .gap(6)
                        .items_center()
                        .child(
                          div()
                            .p(1.5)
                            .rounded(8)
                            .border(1.5)
                            .border_color(t.accent)
                            .child(avatarOf({ avatar: bot.avatar, color: bot.color }, 28, t, 6)),
                        )
                        .child(div().text_size(11).text_color(t.dim).child("当前形象")),
                    ),
                ),
              this.avatarsExpanded
                ? v_flex()
                    .w_full()
                    .pt(2)
                    .gap(5)
                    .child(div().text_size(11).text_color(t.dim).child("形象"))
                    .child(
                      h_flex()
                        .w_full()
                        .flex_wrap()
                        .gap(4)
                        .children(
                          MASCOT_CODES.map((code) => {
                            const avatar = `mascot:${code}`;
                            return div()
                              .id(`mascot-${code}`)
                              .p(1.5)
                              .rounded(8)
                              .border(1.5)
                              .border_color(bot.avatar === avatar ? t.accent : "#00000000")
                              .cursor_pointer()
                              .hover((s) => s.bg(t.hover))
                              .on_click((_e, cx) => this.update(["--avatar", avatar], cx))
                              .child(avatarOf({ avatar, color: bot.color }, 28, t, 6));
                          }),
                        ),
                    )
                : null,
            ),
          ),
      )
      .child(
        v_flex()
          .w_full()
          .gap(5)
          .child(this.heading("用哪个 Agent", t))
          .child(v_flex().w_full().gap(6).children(agentRows))
          .child(div().w_full().text_size(11).text_color(t.dim).child("切换后重启生效并开启新对话，人设和记忆不变。")),
      )
      .child(
        v_flex()
          .w_full()
          .gap(5)
          .child(this.heading("模型", t))
          .child(
            h_flex()
              .w_full()
              .gap(8)
              .items_center()
              .child(
                div().flex_1().min_w(0).child(this.line("model", this.modelInput, t)),
              )
              .child(this.button("model-save", "保存", t, (cx) => this.saveModel(cx), { off: this.busy === "update" })),
          )
          .child(div().w_full().text_size(11).text_color(t.dim).child("留空使用默认模型；它派出的支线也用这个模型。")),
      )
      .child(
        v_flex()
          .w_full()
          .gap(5)
          .child(this.heading("文件", t))
          .child(
            this.sectionCard(
              t,
              div()
                .w_full()
                .truncate()
                .font_family(settings().font_family ?? "JetBrains Mono")
                .text_size(11.5)
                .text_color(t.muted)
                .child(String(this.persona.home || "").replace(home(), "~")),
              h_flex().child(this.button("open-home", "在访达中打开", t, () => exec("open", [this.persona.home]))),
            ),
          ),
      )
      .child(
        v_flex()
          .w_full()
          .gap(5)
          .child(this.heading("危险操作", t))
          .child(
            h_flex()
              .w_full()
              .p(12)
              .gap(10)
              .items_center()
              .rounded(10)
              .bg(hexWithAlpha(t.blocked, "0D"))
              .border_1()
              .border_color(hexWithAlpha(t.blocked, "33"))
              .child(div().flex_1().min_w(0).text_size(12).text_color(t.muted).child(this.confirmDelete ? "它和它的支线都会停掉" : "删除后，人设和记忆可从回收目录找回"))
              .child(this.button("delete-bot", this.confirmDelete ? "再点一次删除" : "删除", t, (cx) => this.remove(cx), { danger: true })),
          ),
      );
  }

  render() {
    const t = theme();
    if (!this.isDrawer) {
      const req = shared("bots.inspector.tab");
      if (req?.at > (this._seenTabAt || 0) && ["now", "tools", "self", "settings"].includes(req.tab)) {
        this._seenTabAt = req.at;
        this.tab = req.tab;
        this.editing = false;
      }
      const curBotId = this.shownBot();
      if (curBotId && this.bot?.id !== curBotId && this._cache?.[curBotId]) {
        const cached = this._cache[curBotId];
        if (Array.isArray(cached.bots)) this.bots = cached.bots;
        this.bot = this.bots.find((b) => b.id === curBotId) || cached.bot;
        this.persona = cached.persona || { soul: "", memory: "" };
        this.skills = cached.skills || [];
        this.log = cached.log || [];
        this.mcp = cached.mcp || [];
        this.inherited = cached.mcpInherited || [];
        this.schedule = cached.schedule || [];
      }
    }
    const closeDrawer = () => {
      const ov = props()?.overlay;
      if (ov) closeOverlay(ov);
    };
    const frame = this.isDrawer
      ? v_flex()
          .id("bot-settings-drawer")
          .relative()
          .size_full()
          .min_h(0)
          .rounded(13)
          .bg(t.popover)
          .border_1()
          .border_color(t.border)
          .shadow_lg()
          .overflow_hidden()
          .top(this.shown ? 0 : 7)
          .opacity(this.shown ? 1 : 0)
          .transition("opacity", { duration: 150, easing: "ease-out" })
          .spring("top", { response: 170, damping: 0.9 })
          .track_focus(this.handle)
          .on_key_down((e, cx) => {
            if (e.key === "escape" && !this.focusedInput) {
              cx.stop_propagation();
              closeDrawer();
            }
          })
      : v_flex().id("bot-settings").size_full().min_h(0).bg(t.background).overflow_hidden();
    const bot = this.bot;
    if (!bot) {
      return frame
        .when(this.isDrawer, (el) =>
          el.child(
            h_flex()
              .w_full()
              .h(44)
              .px(16)
              .flex_none()
              .items_center()
              .justify_between()
              .border_b(1)
              .border_color(t.border)
              .child(div().text_size(13).font_semibold().text_color(t.foreground).child("Bot 详情"))
              .child(this.smallIconButton("drawer-empty-close", "x", "关闭 (Esc)", t, closeDrawer)),
          ),
        )
        .child(
          v_flex()
            .flex_1()
            .w_full()
            .items_center()
            .justify_center()
            .p(24)
            .child(
              div()
                .text_size(12.5)
                .text_color(this.error ? t.blocked : t.muted)
                .child(this.error ? `没能读取这个 Bot：${this.error}` : this.shownBot() ? "正在读取" : "在左栏点一个 Bot，这里显示它的现状"),
            ),
        );
    }
    const view = botView(bot, { terminals: terminals(), agents: agents(), bots: this.bots });
    const statusDot =
      view.tone === "needs"
        ? t.blocked
        : view.tone === "working"
          ? t.working
          : view.tone === "done"
            ? t.done
            : view.tone === "waiting"
              ? t.accent
              : t.dim;
    const toneText = view.tone === "needs" ? t.blocked : view.tone === "done" ? t.done : view.tone === "working" ? t.working : t.muted;
    const shortStatus =
      view.tone === "idle"
        ? "空闲"
        : view.tone === "off"
          ? bot.machine
            ? `远端 · ${bot.machine}`
            : "未启动"
          : view.text;
    const agentLabel = BOT_AGENT_CATALOG.find((a) => a.id === bot.agent)?.name || bot.agent;
    const needsCount = view.tasks.filter((k) => k.state === "needs").length + (view.term?.status === "blocked" ? 1 : 0);
    const runningCount = view.tasks.filter((k) => k.state === "working").length;
    const toolsCount = this.mcp.length + this.skills.length;
    const factCount = parseMemoryFacts(this.persona.memory || "").length;
    const tabCount = (key) => (key === "now" ? runningCount : key === "tools" ? toolsCount : key === "self" ? factCount : 0);
    const page =
      this.tab === "tools"
        ? this.renderTools(t, bot)
        : this.tab === "self"
          ? this.renderSelf(t)
          : this.tab === "settings"
            ? this.renderSettings(t, bot)
            : this.renderNow(t, bot, view);

    return frame
      .child(
        h_flex()
          .w_full()
          .flex_none()
          .when(!this.isDrawer, (el) => el.bg(t.chrome))
          .px(16)
          .pt(14)
          .pb(12)
          .gap(11)
          .items_center()
          .child(avatarOf(bot, 36, t, 10))
          .child(
            v_flex()
              .flex_1()
              .min_w(0)
              .gap(2)
              .child(
                h_flex()
                  .w_full()
                  .gap(6)
                  .items_center()
                  .child(div().min_w(0).truncate().text_size(14.5).font_semibold().text_color(t.foreground).child(bot.name))
                  .child(
                    this.badge(
                      bot.model ? `${agentLabel} · ${bot.model}` : agentLabel,
                      t,
                      { color: t.muted },
                    ),
                  ),
              )
              .child(
                h_flex()
                  .w_full()
                  .gap(5)
                  .items_center()
                  .child(div().size(6).flex_none().rounded(3).bg(statusDot))
                  .child(div().flex_1().min_w(0).truncate().text_size(11.5).text_color(toneText).child(shortStatus)),
              ),
          )
          .child(
            h_flex()
              .flex_none()
              .gap(5)
              .items_center()
              .when(Boolean(view.term), (el) =>
                el
                  .child(this.smallIconButton("hdr-term", "terminal", "聚焦 Bot 终端", t, () => {
                    if (this.isDrawer) closeDrawer();
                    run("agent.focus", { terminal: view.term.address });
                  }))
                  .child(this.smallIconButton("hdr-restart", "refresh", "重启 Bot（保留对话）", t, (cx) => this.restart(cx), { off: this.busy === "restart" || view.term?.status === "working" })),
              )
              .when(this.isDrawer, (el) =>
                el.child(this.smallIconButton("hdr-close", "x", "关闭 (Esc)", t, closeDrawer)),
              )
              .when(!this.isDrawer, (el) =>
                el.child(this.smallIconButton("hdr-hide-panel", "x", "收起侧栏", t, () => run("layout.hide", { id: "panel" }))),
              ),
          ),
      )
      .child(
        h_flex()
          .w_full()
          .flex_none()
          .when(!this.isDrawer, (el) => el.bg(t.chrome))
          .px(16)
          .gap(16)
          .border_b(1)
          .border_color(t.border)
          .children(
            TABS.map(([key, label]) => {
              const count = tabCount(key);
              const alertNow = key === "now" && needsCount > 0;
              return h_flex()
                .id(`page-${key}`)
                .h(34)
                .gap(5)
                .flex_none()
                .items_center()
                .cursor_pointer()
                .text_size(12.5)
                .border_b(2)
                .border_color(this.tab === key ? t.foreground : "#00000000")
                .when(this.tab === key, (el) => el.font_medium().text_color(t.foreground))
                .when(this.tab !== key, (el) => el.text_color(t.muted).hover((s) => s.text_color(t.foreground)))
                .on_click((_e, cx) => {
                  this.tab = key;
                  cx.notify();
                })
                .child(label)
                .when(alertNow, (el) => el.child(div().size(6).flex_none().rounded(3).bg(t.blocked)))
                .when(!alertNow && count > 0, (el) => el.child(div().text_size(11).text_color(t.dim).child(String(count))));
            }),
          ),
      )
      .child(
        div()
          .id(`bot-page-${bot.id}-${this.tab}`)
          .flex_1()
          .min_h(0)
          .w_full()
          .overflow_y_scrollbar()
          .mode("always")
          .child(div().w_full().px(16).pt(12).pb(32).child(page)),
      );
  }
}
