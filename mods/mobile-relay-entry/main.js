// Mobile Relay Entry — 侧栏入口：点击打开/聚焦 Herdr Mobile 面板 tab。
import { View, div, svg } from "gpui-kit";
import { h_flex } from "gpui-base";
import { checking, layout, panes, props, run, spaces, theme } from "herdr";

function findNode(node, id) {
  if (node?.id === id) return node;
  for (const child of node?.children ?? []) {
    const hit = findNode(child, id);
    if (hit) return hit;
  }
  return null;
}

const narrow = () => (findNode(layout(), "sidebar")?.size?.px ?? Infinity) < 210;

function relayTarget() {
  const pane = panes().find((p) => p.mod === "mobile-relay");
  if (!pane) return null;
  const owner = spaces().find((s) => (s.tabs || []).some((t) => t.id === pane.tab));
  const tab = owner?.tabs?.find((t) => t.id === pane.tab);
  return { pane, owner, shown: Boolean(owner?.active && tab?.active) };
}

export default class MobileRelayEntry extends View {
  init(_p, cx) {
    this.running = false;
    this.relayStatus = "offline";
    this.busy = false;
    if (checking()) return;
    this.probe(cx);
    cx.timer.every(5000, (cx) => this.probe(cx));
  }

  probe(cx) {
    if (this.busy) return;
    this.busy = true;
    cx.spawn(async (cx) => {
      let nextRunning = false;
      let nextRelay = "offline";
      try {
        const r = await fetch("http://127.0.0.1:8379/healthz");
        if (r.ok) {
          const data = await r.json().catch(() => ({}));
          nextRunning = true;
          nextRelay = data.relay || "disabled";
        }
      } catch {
        nextRunning = false;
        nextRelay = "offline";
      } finally {
        this.busy = false;
      }
      if (nextRunning !== this.running || nextRelay !== this.relayStatus) {
        this.running = nextRunning;
        this.relayStatus = nextRelay;
        cx.notify();
      }
    });
  }

  open() {
    const target = relayTarget();
    if (target) {
      if (target.owner && !target.owner.active) run("space.select", { id: target.owner.id });
      run("tab.select", { id: target.pane.tab });
    } else {
      run("tab.new", { name: "手机连接", mod: "mobile-relay" });
    }
  }

  toggle() {
    const target = relayTarget();
    if (target?.shown) run("pane.close", { pane: target.pane.pane });
    else this.open();
  }

  render() {
    const t = theme();
    const collapsed = narrow();
    const active = Boolean(relayTarget()?.shown);

    const statusInfo = !this.running
      ? { color: t.dim, label: "离线", tip: "手机连接 · 未运行" }
      : this.relayStatus === "connected"
        ? { color: t.done, label: "在线", tip: "手机连接 · 中继在线" }
        : this.relayStatus === "auth_error" || this.relayStatus === "conflict"
          ? { color: t.blocked, label: "异常", tip: "手机连接 · 中继鉴权异常或冲突" }
          : { color: t.accent, label: "就绪", tip: "手机连接 · 本地/局域网就绪" };

    if (props()?.compact) {
      return h_flex().size_full().items_center().justify_center().bg(t.chrome).child(
        div()
          .id("relay-icon")
          .relative()
          .size(28)
          .flex()
          .items_center()
          .justify_center()
          .rounded(7)
          .cursor_pointer()
          .tooltip(statusInfo.tip)
          .when(active, (el) => el.bg(t.selected).text_color(t.foreground))
          .when(!active, (el) => el.text_color(t.dim).hover((s) => s.bg(t.hover).text_color(t.foreground)))
          .on_click(() => this.toggle())
          .child(svg("mods/mobile-relay-entry/phone.svg").size(15))
          .when(this.running, (el) =>
            el.child(div().absolute().top(4).right(4).size(6).rounded(3).bg(statusInfo.color)),
          ),
      );
    }

    return h_flex()
      .size_full()
      .bg(t.chrome)
      .pl(collapsed ? 1 : 3)
      .pr(collapsed ? 2 : 8)
      .pt(2)
      .pb(6)
      .items_center()
      .justify_center()
      .text_size(12)
      .child(
        h_flex()
          .id("entry")
          .h(26)
          .flex_1()
          .min_w(0)
          .rounded(7)
          .border_1()
          .items_center()
          .cursor_pointer()
          .tooltip(statusInfo.tip)
          .when(collapsed, (el) => el.px(0).justify_center())
          .when(!collapsed, (el) => el.px(7).gap(5))
          .when(active, (el) => el.bg(t.selected).border_color(t.accent).text_color(t.foreground).font_medium())
          .when(!active, (el) =>
            el
              .bg(t.surface)
              .border_color(t.border)
              .text_color(t.muted)
              .hover((s) => s.bg(t.hover).text_color(t.foreground)),
          )
          .on_click(() => this.toggle())
          .child(div().size(6).flex_none().rounded_full().bg(statusInfo.color))
          .when(!collapsed, (el) =>
            el.children([
              div().flex_1().min_w(0).truncate().child("手机连接"),
              div().flex_none().text_size(10).text_color(statusInfo.color).child(statusInfo.label),
            ]),
          ),
      );
  }
}
