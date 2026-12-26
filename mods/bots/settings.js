// The right panel of the bot whose space is shown: what needs the owner, what
// is going on and what got done, then its tools, persona, memory and settings.
// The conversation itself is the bot's terminal.

import { div, svg, image } from "gpui-kit";
import { v_flex, h_flex, InputState, Input, TextareaState, Textarea, TextView } from "gpui-base";
import {
  agents,
  appHome,
  checking,
  exec,
  hc,
  home,
  notify,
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
  MASCOT_CODES,
  avatarIconPath,
  clockText,
  lastOutput,
  botView,
  formatElapsed,
  hexWithAlpha,
  mascotPath,
} from "./helpers.js";
import { appendMemoryFact, parseMemoryFacts, removeMemoryFactByIndex } from "./memory.js";

const TABS = [
  ["now", "现状"],
  ["tools", "工具"],
  ["self", "人设和记忆"],
  ["settings", "设置"],
];

const shQuote = (v) => `'${String(v ?? "").replace(/'/g, `'\\''`)}'`;

async function botCli(args, stdin = null) {
  const line = ["python3", `${appHome()}/bots/bot`, ...args].map(shQuote).join(" ");
  const r = await exec("sh", ["-lc", stdin === null ? line : `printf %s ${shQuote(stdin)} | ${line}`], { timeout: 60000 });
  if (r.code !== 0) throw new Error((r.stderr || r.stdout || "").trim().replace(/^herdr-bot: /, "") || `exit ${r.code}`);
  const out = String(r.stdout || "").trim();
  return out ? JSON.parse(out) : {};
}

function avatarOf(bot, size, t, radius = 8) {
  const mascot = mascotPath(bot.avatar);
  const accent = bot.color || t.accent;
  const box = div().size(size).flex_none().rounded(radius).overflow_hidden().border_1();
  if (mascot) return box.bg(t.surface).border_color(t.border).child(image(mascot).w(size - 2).h(size - 2).rounded(radius - 1));
  return box
    .flex()
    .items_center()
    .justify_center()
    .bg(hexWithAlpha(accent, "22"))
    .border_color(hexWithAlpha(accent, "52"))
    .child(svg(avatarIconPath(bot.avatar)).size(Math.round(size * 0.5)).text_color(accent));
}

/** The `settings` mode of the bots mod; main.js forwards init and render. */
export class BotSettings {
  init(cx) {
    this.bots = [];
    this.bot = null;
    this.persona = { soul: "", memory: "" };
    this.skills = [];
    this.tab = "now";
    this.log = [];
    this.mcp = [];
    this.inherited = [];
    this.schedule = [];
    this.live = {};
    this.hot = null;
    this.focusedInput = null;

    this.mcpInput = this.input("mcp", "网址，或启动命令", (cx) => this.addMcp(cx));
    this.timeInput = this.input("time", "09:00", (cx) => this.addSchedule(cx));
    this.planInput = this.input("plan", "要做什么", (cx) => this.addSchedule(cx));
    this.soulInput = this.textarea("soul", 22, "它是谁、怎么工作、不能做什么");
    this.soulInput.on("change", (_e, cx) => {
      this.soulDirty = this.soulInput.value() !== this.persona.soul;
      cx.notify();
    });
    this.factInput = this.input("fact", "记一条长期有效的事实或偏好", (cx) => this.addFact(cx));
    this.modelInput = this.input("model", "留空则用该 Agent 的默认模型", (cx) => this.saveModel(cx));
    if (checking()) return;

    cx.timer.every(300, (cx) => {
      const botId = this.shownBot();
      const key = `${botId}|${shared(BOTS_VERSION_KEY) || 0}`;
      if (key === this._key) return;
      this._key = key;
      this.load(botId, cx);
    });
    cx.timer.every(4000, (cx) => this.readLive(cx));
    cx.timer.every(30000, (cx) => cx.notify());
  }

  /** The panel follows the space on screen. */
  shownBot() {
    const active = spaces().find((x) => x.active)?.id;
    const map = shared(BOTS_SPACES_KEY) || {};
    return Object.keys(map).find((id) => map[id] === active) || null;
  }

  /** The newest line each working side task printed. */
  readLive(cx) {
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
      return cx.notify();
    }
    const switched = this.bot?.id !== botId;
    if (switched) {
      this.bot = null;
      this.error = null;
      this.editing = false;
      this.soulDirty = false;
      this.confirmDelete = false;
      this.tab = "now";
      this.live = {};
      this.needsRestart = false;
      cx.notify();
    }
    cx.spawn(async (cx) => {
      try {
        const [detail, bundle] = await Promise.all([botCli(["show", botId, "--json"]), botCli(["bundle", "--json"])]);
        if (this.shownBot() !== botId) return;
        this.bots = bundle.bots || [];
        this.bot = this.bots.find((b) => b.id === botId) || detail.bot;
        this.persona = detail.persona || { soul: "", memory: "" };
        this.skills = detail.skills || [];
        this.log = detail.log || [];
        this.mcp = detail.mcp || [];
        this.inherited = detail.mcpInherited || [];
        this.schedule = detail.schedule || [];
        if (this.focusedInput !== "model") this.modelInput.set_value(this.bot.model || "");
        if (!this.soulDirty) this.soulInput.set_value(this.persona.soul || "");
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

  saveModel(cx) {
    this.needsRestart = true;
    this.update(["--model", this.modelInput.value().trim()], cx);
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
      run("layout.hide", { id: "panel" });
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
  entry(id, t, { icon = null, title, details = [], side = null, onClick = null }) {
    return h_flex()
      .id(id)
      .w_full()
      .py(6)
      .gap(10)
      .items_start()
      .rounded(8)
      .when(Boolean(onClick), (el) => el.cursor_pointer().hover((x) => x.bg(t.hover)).on_click((_e, cx) => onClick(cx)))
      .when(Boolean(icon), (el) => el.child(h_flex().w(12).h(19).flex_none().items_center().justify_center().child(icon)))
      .child(
        v_flex()
          .flex_1()
          .min_w(0)
          .child(div().w_full().text_size(12.5).text_color(t.foreground).child(title))
          .children(details.filter(Boolean)),
      )
      .when(Boolean(side), (el) => el.child(typeof side === "string" ? div().flex_none().pt(1).text_size(11.5).text_color(t.dim).child(side) : side));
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
      div().w_full().truncate().font_family(settings().font_family ?? "JetBrains Mono").text_size(11.5).text_color(t.dim).child(text);
    const spinner = svg("mods/workspace-chrome/spinner.svg").size(11).text_color(t.working).spin(900);

    return v_flex()
      .w_full()
      .gap(20)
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
          .gap(2)
          .child(this.heading("进行中", t))
          .children(
            running.map((k) =>
              this.entry(`now-${k.address}`, t, {
                icon: spinner,
                title: k.title,
                details: [small(k.cwd.split("/").pop() || ""), this.live[k.address] && mono(this.live[k.address])],
                side: formatElapsed(k.startedMs),
                onClick: () => run("agent.focus", { terminal: k.address }),
              }),
            ),
          )
          .when(!running.length, (el) => el.child(small(view.tone === "working" ? view.text : "没有在做的事，直接在终端里交代就行。"))),
      )
      .when(done.length > 0, (el) =>
        el.child(
          v_flex()
            .w_full()
            .gap(2)
            .child(
              this.heading("最近完成", t, doneCount > 5 ? this.link("all-done", this.allDone ? "收起" : `全部 ${doneCount}`, t, () => (this.allDone = !this.allDone)) : null),
            )
            .children(
              done.map((e) => {
                const open = this.openEntry === e.id;
                return this.entry(`done-${e.id}`, t, {
                  icon: svg("mods/bots/icons/check.svg").size(12).text_color(t.done),
                  title: e.title,
                  details: [open ? small(e.summary) : small(e.summary.split("\n")[0]).truncate()],
                  side: clockText(e.updated_at),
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
          .gap(4)
          .child(
            this.heading("接下来", t, this.link("plan-add", this.planning ? "取消" : "添加定时", t, (cx) => {
              this.planning = !this.planning;
              if (this.planning) cx.timer.after(40, () => this.planInput.focus());
            })),
          )
          .when(Boolean(this.planning), (el) =>
            el.child(
              h_flex()
                .w_full()
                .gap(6)
                .items_center()
                .child(div().w(62).flex_none().child(this.line("time", this.timeInput, t)))
                .child(div().flex_1().min_w(0).child(this.line("plan", this.planInput, t)))
                .child(this.button("plan-save", "每天", t, (cx) => this.addSchedule(cx), { primary: true, off: this.busy === "schedule" })),
            ),
          )
          .children(
            this.schedule.map((j) => {
              const key = `job-${j.id}`;
              return this.hover(this.entry(key, t, {
                title: j.text,
                details: [small(j.when)],
                side: this.xButton(`${key}-x`, "删除这个定时", key, t, (cx) => this.removeSchedule(j, cx)),
              }), key);
            }),
          )
          .when(!this.schedule.length && !this.planning, (el) => el.child(small("没有定时任务。"))),
      );
  }

  askCard(id, t, title, body, picks) {
    return v_flex()
      .w_full()
      .p(12)
      .gap(4)
      .rounded(10)
      .bg(hexWithAlpha(t.blocked, "18"))
      .child(div().w_full().text_size(12.5).font_medium().text_color(t.foreground).child(title))
      .when(Boolean(body), (el) => el.child(div().w_full().text_size(12).text_color(t.muted).child(body)))
      .child(
        h_flex()
          .w_full()
          .pt(6)
          .gap(6)
          .flex_wrap()
          .children(picks.map(([label, go], i) => this.button(`ask-${id}-${i}`, label, t, go, { primary: i === 0, off: String(this.busy || "").startsWith("answer") }))),
      );
  }

  renderTools(t, bot) {
    const sub = (text) =>
      div().w_full().truncate().font_family(settings().font_family ?? "JetBrains Mono").text_size(11.5).text_color(t.dim).child(text);
    const none = (text) => this.hint(text, t);
    return v_flex()
      .w_full()
      .gap(20)
      .when(this.needsRestart, (el) => el.child(this.restartRow(t, bot)))
      .child(
        v_flex()
          .w_full()
          .gap(4)
          .child(this.heading(`${bot.name}自己的 MCP`, t))
          .children(
            this.mcp.map((m) => {
              const key = `mcp-${m.name}`;
              return this.hover(this.entry(key, t, {
                title: m.name,
                details: [sub(m.url || [m.command, ...(m.args || [])].join(" "))],
                side: h_flex()
                  .gap(6)
                  .items_center()
                  .child(this.xButton(`${key}-x`, "移除", key, t, (cx) => this.mcpAct(["rm", m.name], cx)))
                  .child(this.toggle(`${key}-on`, m.enabled, t, (cx) => this.mcpAct([m.enabled ? "off" : "on", m.name], cx))),
              }), key);
            }),
          )
          .when(!this.mcp.length, (el) => el.child(none("还没有。加上后只有它能用。")))
          .child(
            h_flex()
              .w_full()
              .pt(4)
              .gap(8)
              .items_center()
              .child(div().flex_1().min_w(0).child(this.line("mcp", this.mcpInput, t)))
              .child(this.button("mcp-add", "添加", t, (cx) => this.addMcp(cx), { off: this.busy === "mcp" })),
          ),
      )
      .child(
        v_flex()
          .w_full()
          .gap(4)
          .child(this.heading(`${bot.name}自己的技能`, t, this.link("skills-open", "打开目录", t, () => exec("sh", ["-c", 'mkdir -p "$1" && open "$1"', "sh", `${this.persona.home}/skills`]))))
          .children(
            this.skills.map((sk) =>
              this.entry(`skill-${sk.name}`, t, {
                title: sk.name,
                details: [div().w_full().truncate().text_size(12).text_color(t.muted).child(sk.description || "")],
              }),
            ),
          )
          .when(!this.skills.length, (el) => el.child(none("还没有。把技能文件夹放进目录就能用，它派出的 Agent 也能用。"))),
      )
      .when(this.inherited.length > 0, (el) =>
        el.child(
          v_flex()
            .w_full()
            .gap(4)
            .child(this.heading("Agent 全局自带的 MCP", t))
            .child(div().w_full().text_size(12.5).text_color(t.muted).child(this.inherited.join("、"))),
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
      .gap(10)
      .items_center()
      .child(div().flex_1().min_w(0).text_size(12).text_color(t.muted).child(`重启${bot.name}后生效，对话会接着原来的。`))
      .child(this.button("bot-restart", busy ? "正在重启" : "现在重启", t, (cx) => this.restart(cx), { primary: true, off: busy }));
  }

  renderSelf(t) {
    if (this.editing) return this.renderSoul(t);
    return v_flex().w_full().gap(24).child(this.renderSoul(t)).child(this.renderMemory(t));
  }

  renderSoul(t) {
    if (this.editing) {
      return v_flex()
        .w_full()
        .gap(10)
        .child(
          this.field(
            "soul",
            t,
            Textarea.new(this.soulInput)
              .w_full()
              .h(440)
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
            .child(div().flex_1().min_w(0).text_size(12).text_color(t.muted).child("正在运行的 Bot 会马上收到更新"))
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
    return v_flex()
      .w_full()
      .gap(6)
      .child(
        this.heading("人设", t, this.link("soul-edit", "编辑", t, (cx) => {
          this.editing = true;
          cx.timer.after(40, () => this.soulInput.focus());
        })),
      )
      .child(
        div()
          .w_full()
          .text_size(12.5)
          .text_color(t.foreground)
          .child(
            this.persona.soul?.trim()
              ? TextView.markdown(`soul-${this.bot.id}`, this.persona.soul.replace(/^\s*# .*\n+/, "")).selectable()
              : this.hint("还没写人设。", t),
          ),
      );
  }

  renderMemory(t) {
    const facts = parseMemoryFacts(this.persona.memory || "");
    return v_flex()
      .w_full()
      .gap(6)
      .child(this.heading("记忆", t))
      .child(
        h_flex()
          .w_full()
          .gap(8)
          .items_center()
          .child(div().flex_1().min_w(0).child(this.line("fact", this.factInput, t)))
          .child(this.button("fact-add", "记住", t, (cx) => this.addFact(cx), { off: this.busy === "memory" })),
      )
      .when(!facts.length, (el) => el.child(this.hint("还没有长期记忆。它在对话里学到的偏好和教训也会出现在这里。", t)))
      .children(
        facts.map((fact, i) => {
          const key = `fact-${i}`;
          return this.hover(h_flex().id(key).w_full().py(8).gap(8).items_start(), key)
            .when(i > 0, (el) => el.border_t(1).border_color(t.border))
            .child(div().flex_1().min_w(0).text_size(12.5).text_color(t.foreground).child(fact))
            .child(this.xButton(`${key}-x`, "忘记这条", key, t, (cx) => this.saveMemory(removeMemoryFactByIndex(this.persona.memory, i), cx)));
        }),
      );
  }

  renderSettings(t, bot) {
    return v_flex()
      .w_full()
      .gap(24)
      .when(this.needsRestart, (el) => el.child(this.restartRow(t, bot)))
      .child(
        v_flex()
          .w_full()
          .gap(8)
          .child(this.heading("头像", t))
          .child(
            h_flex()
              .w_full()
              .flex_wrap()
              .gap(6)
              .children(
                MASCOT_CODES.map((code) => {
                  const avatar = `mascot:${code}`;
                  return div()
                    .id(`mascot-${code}`)
                    .p(2)
                    .rounded(10)
                    .border(1.5)
                    .border_color(bot.avatar === avatar ? t.accent : "#00000000")
                    .cursor_pointer()
                    .hover((s) => s.bg(t.hover))
                    .on_click((_e, cx) => this.update(["--avatar", avatar], cx))
                    .child(avatarOf({ avatar }, 34, t, 8));
                }),
              ),
          ),
      )
      .child(
        v_flex()
          .w_full()
          .gap(8)
          .child(this.heading("用哪个 Agent", t))
          .child(
            h_flex()
              .w_full()
              .flex_wrap()
              .gap(6)
              .children(
                BOT_AGENT_CATALOG.map((a) =>
                  this.chip(`agent-${a.id}`, bot.agent === a.id, t, (cx) => bot.agent !== a.id && this.update(["--agent", a.id, "--model", ""], cx)).child(a.name),
                ),
              ),
          )
          .child(this.hint("切换后，下次启动生效，并从新对话开始。人设和记忆不变。", t)),
      )
      .child(
        v_flex()
          .w_full()
          .gap(8)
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
          .child(this.hint("它派出的支线也用这个模型。", t)),
      )
      .child(
        v_flex()
          .w_full()
          .gap(8)
          .child(this.heading("文件", t))
          .child(
            div()
              .w_full()
              .font_family(settings().font_family ?? "JetBrains Mono")
              .text_size(11.5)
              .text_color(t.muted)
              .child(String(this.persona.home || "").replace(home(), "~")),
          )
          .child(h_flex().child(this.button("open-home", "在访达中打开", t, () => exec("open", [this.persona.home])))),
      )
      .child(
        h_flex()
          .w_full()
          .pt(16)
          .gap(10)
          .items_center()
          .border_t(1)
          .border_color(t.border)
          .child(div().flex_1().min_w(0).text_size(12).text_color(t.muted).child(this.confirmDelete ? "它和它的支线都会停掉" : "删除后，人设和记忆可从回收目录找回"))
          .child(this.button("delete-bot", this.confirmDelete ? "再点一次删除" : "删除", t, (cx) => this.remove(cx), { danger: true })),
      );
  }

  render() {
    const t = theme();
    const frame = v_flex().id("bot-settings").size_full().min_h(0).bg(t.chrome).overflow_hidden();
    const bot = this.bot;
    if (!bot) {
      return frame
        .items_center()
        .justify_center()
        .p(24)
        .child(
          div()
            .text_size(12.5)
            .text_color(this.error ? t.blocked : t.muted)
            .child(this.error ? `没能读取这个 Bot：${this.error}` : this.shownBot() ? "正在读取" : "在左栏点一个 Bot，这里显示它的现状"),
        );
    }
    const view = botView(bot, { terminals: terminals(), agents: agents(), bots: this.bots });
    const tone = view.tone === "needs" ? t.blocked : view.tone === "done" ? t.done : t.muted;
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
          .px(16)
          .pt(14)
          .pb(12)
          .gap(12)
          .items_center()
          .child(avatarOf(bot, 38, t, 10))
          .child(
            v_flex()
              .flex_1()
              .min_w(0)
              .gap(1)
              .child(div().w_full().truncate().text_size(15).font_semibold().text_color(t.foreground).child(bot.name))
              .child(div().w_full().truncate().text_size(12).text_color(tone).child(view.text)),
          ),
      )
      .child(
        h_flex()
          .w_full()
          .flex_none()
          .px(16)
          .gap(18)
          .border_b(1)
          .border_color(t.border)
          .children(
            TABS.map(([key, label]) =>
              div()
                .id(`page-${key}`)
                .h(32)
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
                .child(div().pt(6).child(label)),
            ),
          ),
      )
      .child(
        div()
          .id(`bot-page-${bot.id}-${this.tab}`)
          .flex_1()
          .min_h(0)
          .w_full()
          .overflow_y_scrollbar()
          .child(div().w_full().px(16).pt(14).pb(24).child(page)),
      );
  }
}
