// ui.js — 定时任务界面的公共控件。
import { div, svg } from "gpui-kit";
import { h_flex, v_flex, Input, Textarea } from "gpui-base";
import { ICON } from "./helpers.js";

export function iconButton(id, icon, tip, onClick, t, { danger = false, spinning = false, size = 28 } = {}) {
  return h_flex()
    .id(id)
    .size(size)
    .flex_none()
    .rounded(7)
    .items_center()
    .justify_center()
    .cursor_pointer()
    .tooltip(tip)
    .text_color(t.muted)
    .hover((s) => s.bg(t.hover).text_color(danger ? t.blocked : t.foreground))
    .on_click(onClick)
    .child(svg(ICON(icon)).size(14).flex_none().when(spinning, (el) => el.spin(900)));
}

/** kind: primary | plain | danger */
export function button(id, label, onClick, t, { icon = null, kind = "plain", busy = false, tip = null } = {}) {
  return h_flex()
    .id(id)
    .h(28)
    .px(11)
    .gap(6)
    .flex_none()
    .items_center()
    .justify_center()
    .rounded(7)
    .border_1()
    .text_size(12)
    .font_medium()
    .when(Boolean(tip), (el) => el.tooltip(tip))
    .when(kind === "primary", (el) => el.bg(t.solid).border_color(t.solid).text_color(t.solid_foreground))
    .when(kind === "danger", (el) => el.bg(t.background).border_color(t.blocked).text_color(t.blocked))
    .when(kind === "plain", (el) => el.bg(t.surface).border_color(t.border).text_color(t.foreground))
    .when(busy, (el) => el.opacity(0.6))
    .when(!busy, (el) =>
      el
        .cursor_pointer()
        .hover((s) => (kind === "primary" ? s.opacity(0.88) : s.bg(t.hover)))
        .on_click(onClick)
    )
    .when(busy || Boolean(icon), (el) =>
      el.child(svg(ICON(busy ? "spinner" : icon)).size(13).flex_none().when(busy, (e) => e.spin(900)))
    )
    .child(label);
}

export function toggle(id, on, tip, onClick, t) {
  return h_flex()
    .id(id)
    .w(30)
    .h(18)
    .p(2)
    .flex_none()
    .items_center()
    .rounded_full()
    .cursor_pointer()
    .tooltip(tip)
    .bg(on ? t.accent : t.input)
    .on_click(onClick)
    .child(
      div()
        .relative()
        .left(on ? 12 : 0)
        .size(14)
        .rounded_full()
        .bg(on ? t.accent_foreground : t.muted)
        .transition("left", { duration: 160, easing: "ease-out" })
    );
}

/** items: [{ id, label, count? }] */
export function segmented(idPrefix, items, current, onPick, t, { fill = false } = {}) {
  return h_flex()
    .flex_none()
    .p(2)
    .gap(2)
    .rounded(8)
    .bg(t.raised)
    .when(fill, (el) => el.w_full())
    .children(
      items.map((it) => {
        const active = it.id === current;
        return h_flex()
          .id(`${idPrefix}-${it.id}`)
          .h(24)
          .px(9)
          .gap(5)
          .items_center()
          .justify_center()
          .rounded(6)
          .cursor_pointer()
          .text_size(12)
          .when(fill, (el) => el.flex_1())
          .when(active, (el) => el.bg(t.selected).text_color(t.foreground).font_medium())
          .when(!active, (el) => el.text_color(t.muted).hover((s) => s.text_color(t.foreground)))
          .on_click((_e, cx) => onPick(it.id, cx))
          .child(it.label)
          .when(it.count != null, (el) => el.child(div().text_size(11).text_color(it.color || t.muted).child(String(it.count))));
      })
    );
}

export function chip(id, label, active, onClick, t, { tip = null, dot = null, disabled = false } = {}) {
  return h_flex()
    .id(id)
    .h(26)
    .px(9)
    .gap(6)
    .flex_none()
    .items_center()
    .rounded(7)
    .border_1()
    .text_size(12)
    .bg(active ? t.selected : t.background)
    .border_color(active ? t.accent : t.border)
    .text_color(active ? t.foreground : t.muted)
    .when(Boolean(tip), (el) => el.tooltip(tip))
    .when(disabled, (el) => el.opacity(0.5))
    .when(!disabled, (el) =>
      el.cursor_pointer().hover((s) => s.bg(active ? t.selected : t.hover).text_color(t.foreground)).on_click(onClick)
    )
    .when(Boolean(dot), (el) => el.child(div().size(6).flex_none().rounded_full().bg(dot)))
    .child(label);
}

export function field(label, control, t, { hint = null, error = null } = {}) {
  return v_flex()
    .flex_none()
    .w_full()
    .gap(6)
    .child(div().text_size(12).font_medium().text_color(t.foreground).child(label))
    .child(control)
    .when(Boolean(error || hint), (el) =>
      el.child(div().text_size(11.5).text_color(error ? t.blocked : t.muted).whitespace_normal().child(error || hint))
    );
}

export function textInput(state, focused, t, { invalid = false, icon = null } = {}) {
  return h_flex()
    .h(32)
    .w_full()
    .px(10)
    .gap(7)
    .items_center()
    .rounded(7)
    .border_1()
    .border_color(invalid ? t.blocked : focused ? t.accent : t.input)
    .bg(t.background)
    .when(Boolean(icon), (el) => el.child(svg(ICON(icon)).size(13).flex_none().text_color(t.muted)))
    .child(Input.new(state).flex_1().min_w(0).h_full().text_color(t.foreground).text_size(12.5));
}

export function textArea(state, height, focused, t, { invalid = false, mono = null } = {}) {
  return Textarea.new(state)
    .h(height)
    .w_full()
    .px(10)
    .py(8)
    .rounded(7)
    .border_1()
    .border_color(invalid ? t.blocked : focused ? t.accent : t.input)
    .bg(t.background)
    .text_color(t.foreground)
    .text_size(12.5)
    .when(Boolean(mono), (el) => el.font_family(mono));
}
