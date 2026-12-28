// Scheduler Entry — 侧栏底部入口 + 全局后台守护（告警 toast 消费、引擎自拉起）。
// 与 workspace-chrome footer 视觉对齐，并适配侧栏紧凑模式（< 160px）。
import { View, div, svg } from "gpui-kit";
import { h_flex } from "gpui-base";
import {
  checking,
  layout,
  nextCommand,
  notify,
  panes,
  playSound,
  props,
  run,
  setShared,
  shared,
  spaces,
  theme,
  window,
} from "herdr";
import { newAlerts } from "./logic.js";
import { ensureEngine, readSources } from "./sources.js";

const SEEN_KEY = "sched.seen";
const ICON = (name) => `mods/sched-entry/icons/${name}.svg`;

function findNode(node, id) {
  if (node?.id === id) return node;
  for (const child of node?.children ?? []) {
    const hit = findNode(child, id);
    if (hit) return hit;
  }
  return null;
}

const sidebarWidth = () => findNode(layout(), "sidebar")?.size?.px ?? Infinity;
const narrow = () => sidebarWidth() < 210;

function schedTarget() {
  const pane = panes().find((p) => p.mod === "sched");
  if (!pane) return null;
  const owner = spaces().find((s) => (s.tabs || []).some((t) => t.id === pane.tab));
  const tab = owner?.tabs?.find((t) => t.id === pane.tab);
  return { pane, owner, shown: Boolean(owner?.active && tab?.active) };
}

export default class SchedEntry extends View {
  init(_p, cx) {
    this.sources = [];
    this.alive = false;
    this.enabledCount = 0;
    this.totalCount = 0;
    this.runningCount = 0;
    this.errorCount = 0;
    this.busy = false;
    this.polledAt = 0;
    if (checking()) return;
    try {
      this.seen = JSON.parse(localStorage.getItem(SEEN_KEY) || "{}");
    } catch {
      this.seen = {};
    }
    this.poll(cx);
    cx.timer.every(5000, (cx) => {
      // 窗口看不见时放慢：只为了告警和保活。
      const gap = window()?.visible === false ? 30000 : 10000;
      if (Date.now() - this.polledAt >= gap - 500) this.poll(cx);
    });
    cx.spawn(async () => {
      for (;;) {
        const cmd = await nextCommand();
        if (cmd === "open") this.open();
      }
    });
  }

  poll(cx) {
    if (this.busy) return;
    this.busy = true;
    this.polledAt = Date.now();
    cx.spawn(async (cx) => {
      try {
        this.sources = await readSources(this.sources);
        const { alerts, seen } = newAlerts(this.sources, this.seen);
        const seenRaw = JSON.stringify(seen);
        if (seenRaw !== JSON.stringify(this.seen)) {
          this.seen = seen;
          localStorage.setItem(SEEN_KEY, seenRaw);
        }
        this.announce(alerts);
        for (const s of this.sources) if (s.online && !s.error && !s.alive) ensureEngine(s.machine);

        const next = { alive: Boolean(this.sources[0]?.alive), enabledCount: 0, totalCount: 0, runningCount: 0, errorCount: 0 };
        for (const s of this.sources) {
          next.totalCount += s.jobs.length;
          next.runningCount += s.st.engine?.running?.length || 0;
          for (const j of s.jobs) {
            if (j.enabled === false) continue;
            next.enabledCount++;
            if (s.st.jobs?.[j.id]?.last_status === "err") next.errorCount++;
          }
        }
        if (Object.keys(next).some((k) => next[k] !== this[k])) {
          Object.assign(this, next);
          cx.notify();
        }
      } finally {
        this.busy = false;
      }
    });
  }

  announce(alerts) {
    if (!alerts.length) return;
    const pushed = alerts.map((a, i) => {
      const isErr = a.status === "err";
      const where = a.machine ? `（${a.machine}）` : "";
      const msg = a.msg || (isErr ? "执行失败" : "执行完成");
      notify({
        title: `定时任务 · ${a.job}${where}`,
        body: msg.slice(-300),
        level: isErr ? "error" : "success",
        action: { name: "sched-entry.open" },
      });
      return {
        id: a.machine ? `${a.machine}/${a.id}` : a.id,
        job: `${a.job}${where}`,
        status: a.status,
        msg,
        ts: a.ts,
        seq: Date.now() + i,
      };
    });
    playSound(alerts.some((a) => a.status === "err") ? "blocked" : "done");
    const prev = Array.isArray(shared("notifications.push")) ? shared("notifications.push") : [];
    setShared("notifications.push", [...prev, ...pushed].slice(-30));
  }

  open() {
    const target = schedTarget();
    if (target) {
      if (target.owner && !target.owner.active) run("space.select", { id: target.owner.id });
      run("tab.select", { id: target.pane.tab });
    } else {
      run("tab.new", { name: "Scheduler", mod: "sched" });
    }
  }

  toggle() {
    const target = schedTarget();
    if (target?.shown) run("pane.close", { pane: target.pane.pane });
    else this.open();
  }

  render() {
    const t = theme();
    const collapsed = narrow();
    const active = Boolean(schedTarget()?.shown);
    const dotColor = !this.alive
      ? t.dim
      : this.runningCount > 0
      ? t.working
      : this.errorCount > 0
      ? t.blocked
      : t.done;
    const tip = !this.alive
      ? "Scheduler (⌘⇧J) · 引擎未运行"
      : this.runningCount > 0
      ? `Scheduler (⌘⇧J) · ${this.runningCount} 个任务运行中`
      : this.errorCount > 0
      ? `Scheduler (⌘⇧J) · ${this.errorCount} 个任务异常`
      : `Scheduler (⌘⇧J) · ${this.enabledCount}/${this.totalCount} 个任务启用`;

    const leadIcon =
      this.runningCount > 0
        ? svg(ICON("spinner")).size(12.5).flex_none().text_color(t.working).spin(900)
        : svg(ICON("clock")).size(12.5).flex_none().text_color(collapsed ? dotColor : active ? t.foreground : t.muted);

    if (props()?.compact) {
      return h_flex().size_full().items_center().justify_center().bg(t.chrome).child(
        div()
          .id("sched-icon")
          .relative()
          .size(28)
          .flex()
          .items_center()
          .justify_center()
          .rounded(7)
          .cursor_pointer()
          .tooltip(!this.alive ? "定时任务：引擎没在运行" : this.runningCount > 0 ? `定时任务：${this.runningCount} 个在跑` : this.errorCount > 0 ? `定时任务：${this.errorCount} 个出错` : `定时任务：${this.enabledCount} 个  ⌘⇧J`)
          .when(active, (el) => el.bg(t.selected).text_color(t.foreground))
          .when(!active, (el) => el.text_color(t.dim).hover((s) => s.bg(t.hover).text_color(t.foreground)))
          .on_click(() => this.toggle())
          .child(svg(ICON("clock")).size(15))
          .when(Boolean((!this.alive || this.errorCount > 0 ? t.blocked : this.runningCount > 0 ? t.working : null)), (el) => el.child(div().absolute().top(4).right(4).size(6).rounded(3).bg((!this.alive || this.errorCount > 0 ? t.blocked : this.runningCount > 0 ? t.working : null)))),
      );
    }

    return h_flex()
      .size_full()
      .bg(t.chrome)
      .pl(collapsed ? 2 : 8)
      .pr(collapsed ? 1 : 3)
      .pt(2)
      .pb(6)
      .items_center()
      .justify_center()
      .text_size(12)
      .child(
        h_flex()
          .id("sched-entry")
          .h(26)
          .flex_1()
          .min_w(0)
          .rounded(7)
          .border_1()
          .items_center()
          .cursor_pointer()
          .when(collapsed, (el) => el.px(0).justify_center().tooltip(tip))
          .when(!collapsed, (el) => el.px(7).gap(5).tooltip(tip))
          .when(active, (el) => el.bg(t.selected).border_color(t.accent).text_color(t.foreground).font_medium())
          .when(!active, (el) =>
            el
              .bg(t.surface)
              .border_color(t.border)
              .text_color(t.muted)
              .hover((s) => s.bg(t.hover).text_color(t.foreground))
          )
          .on_click(() => this.toggle())
          .child(leadIcon)
          .when(!collapsed, (el) =>
            el.children([
              div().flex_1().min_w(0).truncate().child("定时"),
              ...(this.totalCount > 0
                ? [
                    div()
                      .px(4)
                      .h(15)
                      .rounded(7)
                      .flex()
                      .flex_none()
                      .items_center()
                      .justify_center()
                      .bg(this.errorCount > 0 ? t.raised : t.hover)
                      .text_size(10)
                      .font_medium()
                      .text_color(this.errorCount > 0 ? t.blocked : t.muted)
                      .child(`${this.enabledCount}`),
                  ]
                : []),
              div().size(6).flex_none().rounded_full().bg(dotColor),
            ])
          )
      );
  }
}
