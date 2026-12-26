// Permanent 44px far-right utility rail:
// - Top slot (aligned with 42px topbar): Global Notification Bell + badge
// - Main vertical icons: 1-click open/switch/collapse for files, history, images, web, actions, routing
// - Bottom slot: theme picker & command palette

import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { layout, panes, run, shared, spaces, theme } from "herdr";

const SUMMARY_SHARED_KEY = "files-scm.summary";
const NOTIF_SUMMARY_KEY = "notifications.summary";
const MEMORY_SUMMARY_KEY = "memory.summary";

const TOOLS = [
  ["files", "文件与更改"],
  ["memory", "共享记忆"],
  ["bot-inspector", "Bot 详情"],
  ["history", "历史会话"],
  ["images", "截图标注"],
  ["web", "网页预览"],
  ["actions", "快捷动作"],
  ["routing", "模型路由"],
];

function find(node, id) {
  if (node?.id === id) return node;
  for (const child of node?.children ?? []) {
    const hit = find(child, id);
    if (hit) return hit;
  }
  return null;
}

function activeLocation(space) {
  if (!space) return { cwd: null, on: null };
  const tab = space.tabs?.find((tb) => tb.active) ?? space.tabs?.[0];
  const pane = tab
    ? panes().find((p) => p.tab === tab.id && p.focused) ?? panes().find((p) => p.tab === tab.id)
    : null;
  return {
    cwd: pane?.cwd ?? space.folder ?? null,
    on: space.machine ?? null,
  };
}

function withAlpha(hex, alphaHex) {
  const s = String(hex || "").trim();
  return /^#[0-9a-fA-F]{6}$/.test(s) ? `${s}${alphaHex}` : s;
}

export default class RightRail extends View {
  render() {
    const t = theme();
    const root = layout();
    const panel = find(root, "panel");
    const body = find(root, "panel-body");
    const activeTool = panel && !panel.hidden ? body?.active ?? null : null;

    const space = spaces().find((s) => s.active);
    const loc = activeLocation(space);
    const summary = shared(SUMMARY_SHARED_KEY);
    const repoKey = JSON.stringify({ cwd: loc.cwd ?? null, on: loc.on ?? null });
    const changeCount = summary && summary.key === repoKey && summary.count > 0 ? summary.count : 0;

    const notif = shared(NOTIF_SUMMARY_KEY) || {};
    const notifUrgent = notif.badgeTone === "urgent";
    const notifActive = Boolean(notif.badgeText);
    const notifTip = notifUrgent
      ? `全局提醒 (⌘⇧N) · ${notif.urgentCount} 项待处理`
      : notifActive
        ? `全局提醒 (⌘⇧N) · ${notif.unreadCount} 条未读`
        : "全局提醒 (⌘⇧N) · 暂无未读";

    const toggleTool = (id) => {
      if (activeTool === id) {
        run("layout.hide", { id: "panel" });
      } else {
        run("layout.select", { stack: "panel-body", child: id });
        run("layout.show", { id: "panel" });
      }
    };

    const memSummary = shared(MEMORY_SUMMARY_KEY) || {};
    const pendingProposals = Number(memSummary.pendingProposals || 0);

    const toolBtn = (id, label) => {
      const active = activeTool === id;
      const badge =
        id === "files" && changeCount > 0 && !active
          ? changeCount > 99 ? "99" : String(changeCount)
          : id === "memory" && pendingProposals > 0 && !active
            ? pendingProposals > 99 ? "99" : String(pendingProposals)
            : "";
      const tip =
        id === "files" && changeCount > 0
          ? `${label}（${changeCount} 处更改）`
          : id === "memory" && pendingProposals > 0
            ? `${label}（${pendingProposals} 项卡片提议待确认）`
            : label;
      return h_flex()
        .id(`rail-${id}`)
        .relative()
        .w_full()
        .h(34)
        .items_center()
        .justify_center()
        .cursor_pointer()
        .tooltip(tip)
        .on_click(() => toggleTool(id))
        .when(active, (el) =>
          el.child(div().absolute().right(0).top(8).bottom(8).w(2.5).rounded(2).bg(t.accent)),
        )
        .child(
          div()
            .relative()
            .size(30)
            .flex()
            .items_center()
            .justify_center()
            .rounded(8)
            .when(active, (el) => el.bg(t.selected).text_color(t.foreground))
            .when(!active, (el) => el.text_color(t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground)))
            .child(svg(`mods/right-rail/icons/${id}.svg`).size(16))
            .when(Boolean(badge), (el) =>
              el.child(
                div()
                  .absolute()
                  .top(1)
                  .right(0)
                  .px(3)
                  .h(13)
                  .flex()
                  .items_center()
                  .justify_center()
                  .rounded(6)
                  .bg(t.raised)
                  .border_1()
                  .border_color(t.border)
                  .text_size(8.5)
                  .font_medium()
                  .text_color(id === "memory" ? t.working : t.accent)
                  .child(badge),
              ),
            ),
        );
    };

    const footBtn = (id, icon, tip, action) =>
      div()
        .id(`rail-${id}`)
        .size(30)
        .flex()
        .items_center()
        .justify_center()
        .rounded(8)
        .cursor_pointer()
        .tooltip(tip)
        .text_color(t.dim)
        .hover((s) => s.bg(t.hover).text_color(t.foreground))
        .on_click(action)
        .child(svg(icon).size(15));

    return v_flex()
      .id("right-rail")
      .size_full()
      .bg(t.chrome)
      .border_l(1)
      .border_color(t.border)
      .items_center()
      .child(
        h_flex()
          .w_full()
          .h(42)
          .flex_none()
          .items_center()
          .justify_center()
          .border_b(1)
          .border_color(t.border)
          .child(
            div()
              .id("rail-bell")
              .relative()
              .size(30)
              .flex()
              .items_center()
              .justify_center()
              .rounded(8)
              .cursor_pointer()
              .tooltip(notifTip)
              .when(notifUrgent, (el) =>
                el.bg(withAlpha(t.blocked, "1F")).text_color(t.blocked).hover((s) => s.bg(withAlpha(t.blocked, "30"))),
              )
              .when(!notifUrgent && notifActive, (el) =>
                el.bg(withAlpha(t.accent, "1A")).text_color(t.accent).hover((s) => s.bg(withAlpha(t.accent, "29"))),
              )
              .when(!notifActive, (el) =>
                el.text_color(t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground)),
              )
              .on_click(() => run("notifications.open"))
              .child(svg("mods/notifications/icons/bell.svg").size(15.5))
              .when(notifActive, (el) =>
                el.child(
                  div()
                    .absolute()
                    .top(2)
                    .right(2)
                    .size(7)
                    .rounded(4)
                    .bg(notifUrgent ? t.blocked : t.accent),
                ),
              ),
          ),
      )
      .child(
        v_flex()
          .w_full()
          .pt(12)
          .gap(4)
          .flex_none()
          .items_center()
          .children(TOOLS.filter(([id]) => find(root, id)).map(([id, label]) => toolBtn(id, label))),
      )
      .child(div().flex_1())
      .child(
        v_flex()
          .w_full()
          .pb(10)
          .gap(4)
          .flex_none()
          .items_center()
          .child(footBtn("theme", "mods/right-rail/icons/palette.svg", "切换外观主题", () => run("status-pro.theme")))
          .child(footBtn("palette", "mods/bots/icons/sparkles.svg", "命令面板 (⌘⇧P)", () => run("app.palette"))),
      );
  }
}
