// Mobile Relay Entry — 侧栏入口：点击打开/聚焦 Mobile Relay 面板 tab。
// 与 sched-entry 范式一致：状态点 + 名称，紧凑侧栏自适应。
import { View, div, svg } from "gpui-kit";
import { h_flex } from "gpui-base";
import { checking, focused, layout, panes, run, spaces, theme,
  props,
} from "herdr";

function findNode(node, id) {
  if (node?.id === id) return node;
  for (const child of node?.children ?? []) {
    const hit = findNode(child, id);
    if (hit) return hit;
  }
  return null;
}

const narrow = () => (findNode(layout(), "sidebar")?.size?.px ?? Infinity) < 210;

export default class MobileRelayEntry extends View {
  init(_p, cx) {
    this.running = false;
    this.busy = false;
    if (checking()) return;
    this.probe(cx);
    cx.timer.every(5000, (cx) => this.probe(cx));
  }

  probe(cx) {
    if (this.busy) return;
    this.busy = true;
    cx.spawn(async (cx) => {
      let next = false;
      try {
        const r = await fetch("http://127.0.0.1:8377/healthz");
        next = Boolean(r.ok);
      } catch {
        next = false;
      } finally {
        this.busy = false;
      }
      if (next !== this.running) {
        this.running = next;
        cx.notify();
      }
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

    const tip = `Mobile Relay · ${this.running ? "运行中" : "已停止"}`;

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
          .tooltip(`手机连接：${this.running ? "在线" : "已停止"}`)
          .when(active, (el) => el.bg(t.selected).text_color(t.foreground))
          .when(!active, (el) => el.text_color(t.dim).hover((s) => s.bg(t.hover).text_color(t.foreground)))
          .on_click(() => this.open())
          .child(svg("mods/mobile-relay-entry/phone.svg").size(15))
          .when(Boolean((this.running ? t.ansi2 : null)), (el) => el.child(div().absolute().top(4).right(4).size(6).rounded(3).bg((this.running ? t.ansi2 : null)))),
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
          .tooltip(tip)
          .when(collapsed, (el) => el.px(0).justify_center())
          .when(!collapsed, (el) => el.px(7).gap(5))
          .when(active, (el) => el.bg(t.selected).border_color(t.accent).text_color(t.foreground).font_medium())
          .when(!active, (el) =>
            el
              .bg(t.surface)
              .border_color(t.border)
              .text_color(t.muted)
              .hover((s) => s.bg(t.hover).text_color(t.foreground))
          )
          .on_click(() => this.open())
          .child(div().size(6).flex_none().rounded_full().bg(dotColor))
          .when(!collapsed, (el) =>
            el.children([
              div().flex_1().min_w(0).truncate().child("Relay"),
              div()
                .flex_none()
                .text_size(10)
                .text_color(this.running ? t.done : t.dim)
                .child(this.running ? "在线" : "离线"),
            ])
          )
      );
  }
}
