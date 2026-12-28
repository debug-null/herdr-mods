// Compact 44px top command ribbon shown above a Bot's terminal (Scheme A).
// Keeps high-frequency task triage, side-task chips, and quick drawer triggers
// next to the terminal while leaving the right panel 100% pure for project tools.

import { div, svg, image } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import {
  agents,
  appHome,
  checking,
  exec,
  home,
  notify,
  readTextFile,
  run,
  setShared,
  shared,
  spaces,
  terminals,
  theme,
  window,
} from "herdr";
import {
  BOTS_SPACES_KEY,
  BOTS_VERSION_KEY,
  BOT_AGENT_CATALOG,
  RIBBON,
  RIBBON_NODE_ID,
  avatarIconPath,
  botView,
  formatElapsed,
  hexWithAlpha,
  mascotPath,
  ribbonHeight,
} from "./helpers.js";
import { parseMemoryFacts } from "./memory.js";

const shQuote = (v) => `'${String(v ?? "").replace(/'/g, `'\\''`)}'`;

async function botCli(args) {
  const r = await exec("python3", [`${appHome()}/bots/bot`, ...args], { timeout: 20000 });
  if (r.code !== 0) {
    throw new Error((r.stderr || r.stdout || "").trim().replace(/^herdr-bot:\s*/, "") || `exit ${r.code}`);
  }
  const out = String(r.stdout || "").trim();
  return out ? JSON.parse(out) : {};
}

function avatarOf(bot, size, t, radius = 7) {
  const mascot = mascotPath(bot.avatar);
  const accent = bot.color || t.accent;
  const box = div()
    .size(size)
    .flex_none()
    .flex()
    .items_center()
    .justify_center()
    .rounded(radius)
    .overflow_hidden()
    .border_1();
  if (mascot) {
    return box
      .bg(t.raised)
      .border_color(hexWithAlpha(accent, "78"))
      .child(image(mascot).w(size - 5).h(size - 5).rounded(Math.max(2, radius - 2)));
  }
  return box
    .bg(hexWithAlpha(accent, "22"))
    .border_color(hexWithAlpha(accent, "52"))
    .child(svg(avatarIconPath(bot.avatar)).size(Math.round(size * 0.52)).text_color(accent));
}

/** The `ribbon` mode of the bots mod; main.js forwards init and render. */
export class BotRibbon {
  init(cx) {
    this._cache = {};
    this._loadSeq = 0;
    this._loadedBotId = null;
    this.error = null;
    this.bots = [];
    this.bot = null;
    this.persona = { memory: "" };
    this.skills = [];
    this.log = [];
    this.mcp = [];
    this.schedule = [];
    this.busy = null;
    this._key = null;
    this._appliedPx = null;
    this._lastJobsRaw = undefined;
    this._checkingJobs = false;
    if (checking()) return;

    const initialBotId = this.shownBot();
    if (initialBotId) {
      this._key = `${initialBotId}|${shared(BOTS_VERSION_KEY) || 0}`;
      this.load(initialBotId, cx);
    }

    cx.timer.every(100, (cx) => {
      if (window()?.visible === false) return;
      const botId = this.shownBot();
      const key = `${botId}|${shared(BOTS_VERSION_KEY) || 0}`;
      if (key !== this._key) {
        this._key = key;
        this.load(botId, cx);
      }
      this.syncHeightFromState();
    });
    cx.timer.every(2500, (cx) => {
      if (window()?.visible === false) return;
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
    cx.timer.every(30000, (cx) => {
      if (window()?.visible === false) return;
      cx.notify();
    });
  }

  shownBot() {
    const active = spaces().find((x) => x.active)?.id;
    const map = shared(BOTS_SPACES_KEY) || {};
    return Object.keys(map).find((id) => map[id] === active) || null;
  }

  load(botId, cx) {
    const seq = ++this._loadSeq;
    if (!botId) {
      this._loadedBotId = null;
      this.bot = null;
      this.error = null;
      this.syncHeight(false);
      cx.notify();
      return;
    }
    const switched = this._loadedBotId !== botId;
    this._loadedBotId = botId;
    if (switched) {
      const cached = this._cache?.[botId];
      if (cached) {
        if (Array.isArray(cached.bots)) this.bots = cached.bots;
        this.bot = this.bots.find((b) => b.id === botId) || cached.bot;
        this.persona = cached.persona || { memory: "" };
        this.skills = cached.skills || [];
        this.log = cached.log || [];
        this.mcp = cached.mcp || [];
        this.schedule = cached.schedule || [];
        this.error = null;
      } else {
        this.bot = null;
        this.log = [];
        this.mcp = [];
        this.skills = [];
        this.schedule = [];
        this.persona = { memory: "" };
        this.error = null;
      }
      this.syncHeightFromState();
      cx.notify();
    }
    cx.spawn(async (cx) => {
      try {
        const detail = await botCli(["show", botId, "--json"]);
        if (!this._cache) this._cache = {};
        this._cache[botId] = detail;
        if (seq !== this._loadSeq || this.shownBot() !== botId) return;
        if (Array.isArray(detail.bots)) this.bots = detail.bots;
        this.bot = this.bots.find((b) => b.id === botId) || detail.bot;
        this.persona = detail.persona || { memory: "" };
        this.skills = detail.skills || [];
        this.log = detail.log || [];
        this.mcp = detail.mcp || [];
        this.schedule = detail.schedule || [];
        this.error = null;
        this.syncHeightFromState();
      } catch (e) {
        if (seq !== this._loadSeq) return;
        this.error = String(e?.message || e);
      }
      cx.notify();
    });
  }

  syncHeightFromState() {
    if (!this.bot) return this.syncHeight(false);
    const view = botView(this.bot, { terminals: terminals(), agents: agents(), bots: this.bots });
    const needs = view.tasks.filter((k) => k.state === "needs");
    const hasNeeds = needs.length > 0 || view.term?.status === "blocked";
    this.syncHeight(hasNeeds);
  }

  syncHeight(hasNeeds) {
    if (checking()) return;
    const want = ribbonHeight(hasNeeds);
    if (this._appliedPx === want) return;
    this._appliedPx = want;
    run("layout.resize", { id: RIBBON_NODE_ID, px: want });
  }

  openDrawer(botId, tab = "now") {
    run(`bots.drawer-${botId}-${tab}`);
  }

  answer(entry, text, cx) {
    if (!entry || this.busy) return;
    this.busy = `answer-${entry.id}`;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        await botCli(["answer", String(entry.id), text]);
        this.log = this.log.map((e) => (e.id === entry.id ? { ...e, state: "working" } : e));
        setShared(BOTS_VERSION_KEY, Date.now());
      } catch (e) {
        notify({ title: "没能答复", body: String(e?.message || e), level: "error", timeout: 6000 });
      }
      this.busy = null;
      cx.notify();
    });
  }

  chip(id, t, child, onClick, { border = null, bg = null, tip = null, shrink = false } = {}) {
    const el = h_flex()
      .id(id)
      .h(26)
      .px(8)
      .gap(5)
      .when(shrink, (e2) => e2.min_w(0).overflow_hidden())
      .when(!shrink, (e2) => e2.flex_none())
      .items_center()
      .rounded(7)
      .border_1()
      .border_color(border || t.border)
      .bg(bg || t.surface)
      .text_size(11.5)
      .text_color(t.foreground)
      .cursor_pointer()
      .hover((s) => s.bg(t.hover))
      .on_click(onClick)
      .child(child);
    return tip ? el.tooltip(tip) : el;
  }

  actionBtn(id, label, t, onClick, { accent = false, icon = null, tip = null } = {}) {
    const el = h_flex()
      .id(id)
      .h(26)
      .px(icon && !label ? 6 : 9)
      .gap(4)
      .flex_none()
      .items_center()
      .justify_center()
      .rounded(7)
      .border_1()
      .cursor_pointer()
      .text_size(11.5)
      .when(accent, (e2) =>
        e2
          .bg(hexWithAlpha(t.accent, "1E"))
          .border_color(hexWithAlpha(t.accent, "66"))
          .text_color(t.accent)
          .font_medium()
          .hover((s) => s.bg(hexWithAlpha(t.accent, "2D"))),
      )
      .when(!accent, (e2) =>
        e2
          .border_color("#00000000")
          .text_color(t.muted)
          .hover((s) => s.bg(t.hover).text_color(t.foreground)),
      )
      .on_click(onClick);
    if (icon) el.child(svg(`mods/bots/icons/${icon}.svg`).size(12.5));
    if (label) el.child(label);
    return tip ? el.tooltip(tip) : el;
  }

  stripBtn(id, label, t, onClick, { primary = false, off = false } = {}) {
    return h_flex()
      .id(id)
      .h(24)
      .px(9)
      .flex_none()
      .items_center()
      .rounded(6)
      .text_size(11.5)
      .font_medium()
      .when(primary && !off, (el) =>
        el.bg(t.solid).text_color(t.solid_foreground).hover((s) => s.opacity(0.9)),
      )
      .when(!primary, (el) =>
        el
          .bg(t.surface)
          .border_1()
          .border_color(t.border)
          .text_color(t.foreground)
          .hover((s) => s.bg(t.hover)),
      )
      .when(!off, (el) => el.cursor_pointer().on_click(onClick))
      .when(off, (el) => el.opacity(0.5))
      .child(label);
  }

  render() {
    const t = theme();
    const bot = this.bot;
    if (!bot) {
      return h_flex()
        .id("bot-ribbon-empty")
        .w_full()
        .h(RIBBON.base)
        .px(12)
        .items_center()
        .bg(t.chrome)
        .border_b(1)
        .border_color(t.border)
        .child(
          div()
            .text_size(11.5)
            .text_color(this.error ? t.blocked : t.dim)
            .child(this.error ? `读取失败：${this.error}` : this.shownBot() ? "正在读取 Bot 状态…" : "未选择 Bot"),
        );
    }

    const view = botView(bot, { terminals: terminals(), agents: agents(), bots: this.bots });
    const needs = view.tasks.filter((k) => k.state === "needs");
    const running = view.tasks.filter((k) => k.state === "working");
    const doneLog = this.log.filter((e) => e.state === "done");
    const botBlocked = view.term?.status === "blocked";
    const needsTotal = needs.length + (botBlocked ? 1 : 0);
    const hasNeeds = needsTotal > 0;

    const agentLabel = BOT_AGENT_CATALOG.find((a) => a.id === bot.agent)?.name || bot.agent;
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
    const statusText = hasNeeds
      ? `${needsTotal} 项待拍板`
      : running.length > 0
        ? `${running.length} 支线执行中`
        : view.tone === "working"
          ? "正在处理"
          : view.tone === "done"
            ? "有新结果"
            : view.tone === "off"
              ? bot.machine
                ? `远端 · ${bot.machine}`
                : "未启动"
              : "空闲";
    const statusColor = hasNeeds
      ? t.blocked
      : running.length > 0 || view.tone === "working"
        ? t.working
        : view.tone === "done"
          ? t.done
          : t.dim;

    const factCount = parseMemoryFacts(this.persona.memory || "").length;
    const toolsCount = this.mcp.length + this.skills.length;

    const entryOf = (k) => this.log.find((e) => e.terminal === k.address && e.kind === "task");
    let decision = null;
    if (botBlocked && view.term) {
      decision = {
        id: "home",
        title: `${bot.name}在终端里等你确认`,
        body: "",
        options: [],
        targetAddr: view.term.address,
        actionLabel: "看终端",
      };
    } else if (needs.length > 0) {
      const top = needs[0];
      const e = entryOf(top);
      if (top.trust) {
        decision = {
          id: top.address,
          title: `「${top.title}」等你确认信任目录`,
          body: (top.cwd || "").replace(home(), "~"),
          options: [],
          targetAddr: top.address,
          actionLabel: "去确认",
        };
      } else {
        decision = {
          id: top.address,
          title: top.title,
          body: e?.state === "blocked" ? e.summary : "在终端里等你确认",
          entry: e?.state === "blocked" ? e : null,
          options: e?.state === "blocked" ? (e.options || []).slice(0, 3) : [],
          targetAddr: top.address,
          actionLabel: "看终端",
        };
      }
    }

    return v_flex()
      .id("bot-ribbon")
      .w_full()
      .bg(t.chrome)
      .overflow_hidden()
      .child(
        h_flex()
          .w_full()
          .h(RIBBON.base)
          .px(12)
          .gap(8)
          .flex_none()
          .items_center()
          .border_b(1)
          .border_color(t.border)
          .child(
            h_flex()
              .id("ribbon-bot-id")
              .gap(8)
              .flex_none()
              .items_center()
              .cursor_pointer()
              .rounded(7)
              .pr(4)
              .hover((s) => s.bg(t.hover))
              .tooltip(view.term ? `聚焦 ${bot.name} 主对话` : `${bot.name}`)
              .on_click(() => {
                if (view.term) run("agent.focus", { terminal: view.term.address });
                else this.openDrawer(bot.id, "now");
              })
              .child(avatarOf(bot, 24, t, 6))
              .child(
                h_flex()
                  .gap(6)
                  .items_center()
                  .child(div().text_size(12.5).font_semibold().text_color(t.foreground).child(bot.name))
                  .child(
                    div()
                      .px(5)
                      .py(0.5)
                      .rounded(4)
                      .bg(t.raised)
                      .text_size(10)
                      .text_color(t.muted)
                      .child(agentLabel),
                  )
                  .child(
                    h_flex()
                      .gap(4)
                      .items_center()
                      .child(div().size(5.5).flex_none().rounded(3).bg(statusDot))
                      .child(div().text_size(11).text_color(statusColor).child(statusText)),
                  ),
              ),
          )
          .child(div().w(1).h(20).flex_none().bg(t.border))
          .child(
            h_flex()
              .flex_1()
              .min_w(0)
              .gap(6)
              .items_center()
              .overflow_hidden()
              .children(
                running.slice(0, 3).map((k) =>
                  this.chip(
                    `ribbon-task-${k.address}`,
                    t,
                    h_flex()
                      .gap(5)
                      .items_center()
                      .min_w(0)
                      .child(svg("mods/workspace-chrome/spinner.svg").size(10.5).flex_none().text_color(t.working).spin(900))
                      .child(div().flex_1().min_w(0).max_w(140).truncate().child(k.title))
                      .child(div().flex_none().text_size(10.5).text_color(t.dim).child(formatElapsed(k.startedMs))),
                    () => run("agent.focus", { terminal: k.address }),
                    { border: hexWithAlpha(t.working, "55"), tip: `聚焦支线：${k.title}`, shrink: true },
                  ),
                ),
              )
              .when(running.length > 3, (el) =>
                el.child(
                  this.chip(
                    "ribbon-task-more",
                    t,
                    div().text_color(t.muted).child(`+${running.length - 3}`),
                    () => this.openDrawer(bot.id, "now"),
                    { tip: "查看全部支线" },
                  ),
                ),
              )
              .when(running.length === 0 && doneLog.length > 0, (el) =>
                el.child(
                  this.chip(
                    "ribbon-last-done",
                    t,
                    h_flex()
                      .gap(5)
                      .items_center()
                      .min_w(0)
                      .child(svg("mods/bots/icons/check.svg").size(11).flex_none().text_color(t.done))
                      .child(div().min_w(0).max_w(180).truncate().text_color(t.muted).child(`最近：${doneLog[0].title}`)),
                    () => this.openDrawer(bot.id, "now"),
                    { tip: `最近完成：${doneLog[0].title}`, shrink: true },
                  ),
                ),
              )
              .when(this.schedule.length > 0, (el) =>
                el.child(
                  this.chip(
                    "ribbon-sched",
                    t,
                    h_flex()
                      .gap(4)
                      .items_center()
                      .child(svg("mods/bots/icons/clock.svg").size(11).flex_none().text_color(t.dim))
                      .child(
                        div()
                          .text_color(t.muted)
                          .child(this.schedule.length === 1 ? this.schedule[0].when : `${this.schedule.length} 个定时`),
                      ),
                    () => this.openDrawer(bot.id, "now"),
                    { tip: "查看与管理定时任务" },
                  ),
                ),
              ),
          )
          .child(
            h_flex()
              .flex_none()
              .gap(5)
              .items_center()
              .when(!bot.machine, (el) =>
                el.child(
                  this.actionBtn("ribbon-spawn", "派支线", t, () => run(`bots.spawn-${bot.id}`), {
                    accent: true,
                    icon: "plus",
                    tip: "手动给这个 Bot 派出独立支线 Agent",
                  }),
                ),
              )
              .child(
                this.actionBtn(
                  "ribbon-self",
                  factCount > 0 ? `记忆 (${factCount})` : "记忆",
                  t,
                  () => this.openDrawer(bot.id, "self"),
                  { tip: "人设（SOUL.md）与长期记忆" },
                ),
              )
              .child(
                this.actionBtn(
                  "ribbon-tools",
                  toolsCount > 0 ? `工具 (${toolsCount})` : "工具",
                  t,
                  () => this.openDrawer(bot.id, "tools"),
                  { tip: "专属 MCP 与技能" },
                ),
              )
              .child(
                this.actionBtn("ribbon-now", "记录", t, () => this.openDrawer(bot.id, "now"), {
                  tip: "现状、已完成记录与定时任务",
                }),
              )
              .child(
                this.actionBtn("ribbon-settings", "", t, () => this.openDrawer(bot.id, "settings"), {
                  icon: "gear",
                  tip: "Bot 设置",
                }),
              ),
          ),
      )
      .when(Boolean(decision), (el) =>
        el.child(
          h_flex()
            .w_full()
            .h(RIBBON.withNeeds - RIBBON.base)
            .px(12)
            .gap(8)
            .flex_none()
            .items_center()
            .bg(hexWithAlpha(t.blocked, "14"))
            .border_b(1)
            .border_color(hexWithAlpha(t.blocked, "45"))
            .child(div().size(7).flex_none().rounded(4).bg(t.blocked))
            .child(div().flex_none().max_w(280).truncate().text_size(12).font_medium().text_color(t.foreground).child(decision.title))
            .when(Boolean(decision.body), (e2) =>
              e2.child(div().flex_1().min_w(0).truncate().text_size(11.5).text_color(t.muted).child(decision.body)),
            )
            .when(!decision.body, (e2) => e2.child(div().flex_1()))
            .when(needsTotal > 1, (e2) =>
              e2.child(
                this.chip(
                  "ribbon-needs-more",
                  t,
                  div().text_size(11).text_color(t.blocked).child(`+${needsTotal - 1}`),
                  () => this.openDrawer(bot.id, "now"),
                  {
                    border: hexWithAlpha(t.blocked, "55"),
                    bg: hexWithAlpha(t.blocked, "12"),
                    tip: "查看全部待处理项",
                  },
                ),
              ),
            )
            .children(
              decision.options.map((opt, i) =>
                this.stripBtn(
                  `ribbon-opt-${decision.id}-${i}`,
                  opt,
                  t,
                  (_e, cx) => this.answer(decision.entry, opt, cx),
                  { primary: i === 0, off: Boolean(this.busy) },
                ),
              ),
            )
            .child(
              this.stripBtn(
                `ribbon-focus-${decision.id}`,
                decision.actionLabel,
                t,
                () => run("agent.focus", { terminal: decision.targetAddr }),
                { primary: decision.options.length === 0 },
              ),
            ),
        ),
      );
  }
}
