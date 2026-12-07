// Mobile Relay Entry — 侧栏入口：点击打开/聚焦 Mobile Relay 面板 tab。
// 与 sched-entry 范式一致：状态点 + 名称，紧凑侧栏自适应。
import { View, div } from "gpui-kit";
import { h_flex } from "gpui-base";
import { checking, focused, layout, panes, run, spaces, theme } from "herdr";

function findNode(node, id) {
  if (node?.id === id) return node;
  for (const child of node?.children ?? []) {
    const hit = findNode(child, id);
    if (hit) return hit;
  }
  return null;
}

const narrow = () => (findNode(layout(), "sidebar")?.size?.px ?? Infinity) < 160;

export default class MobileRelayEntry extends View {
  init(_p, cx) {
    this.running = false;
    if (checking()) return;
    this.probe(cx);
    cx.timer.every(5000, (cx) => this.probe(cx));
  }

  probe(cx) {
    cx.spawn(async (cx) => {
      try {
        const r = await fetch("http://127.0.0.1:8377/healthz");
        this.running = r.ok;
      } catch {
        this.running = false;
      }
      cx.notify();
    });
  }

  open() {
    const pane = panes().find((p) => p.mod === "mobile-relay");
    if (pane) {
      const owner = spaces().find((s) => (s.tabs || []).some((t) => t.id === pane.tab));
      if (owner && !owner.active) run("space.select", { id: owner.id });
      run("tab.select", { id: pane.tab });
    } else {
      run("tab.new", { name: "Mobile Relay", mod: "mobile-relay" });
    }
  }

  render() {
    const t = theme();
    const collapsed = narrow();
    const activeTabId = focused()?.tab;
    const active = panes().some((p) => p.mod === "mobile-relay" && p.tab === activeTabId);
    const dotColor = this.running ? t.done : t.dim;

    if (collapsed) {
      return h_flex()
        .id("entry")
        .size_full()
        .items_center()
        .justify_center()
        .hover((s) => s.bg(t.hover))
        .on_click(() => this.open())
        .child(div().size(8).rounded_full().bg(dotColor));
    }

    return h_flex()
      .id("entry")
      .size_full()
      .items_center()
      .gap(8)
      .px(12)
      .when(active, (el) => el.bg(t.raised))
      .hover((s) => s.bg(t.hover))
      .on_click(() => this.open())
      .child(div().size(8).rounded_full().bg(dotColor))
      .child(
        div()
          .flex_1()
          .truncate()
          .text_size(13)
          .text_color(active ? t.foreground : t.muted)
          .child("Mobile Relay")
      )
      .child(
        div()
          .text_size(10)
          .text_color(t.dim)
          .child(this.running ? "运行中" : "已停止")
      );
  }
}
