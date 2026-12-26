// The tabs over a project's right panel. A bot's panel brings its own.

import { View, div } from "gpui-kit";
import { h_flex } from "gpui-base";
import { layout, run, shared, spaces, theme } from "herdr";

const TABS = [
  ["files", "文件"],
  ["history", "历史"],
  ["images", "图片"],
  ["web", "网页"],
  ["actions", "动作"],
  ["routing", "路由"],
];

function find(node, id) {
  if (node?.id === id) return node;
  for (const child of node?.children ?? []) {
    const hit = find(child, id);
    if (hit) return hit;
  }
  return null;
}

export default class PanelTabs extends View {
  render() {
    const t = theme();
    const root = layout();
    const active = find(root, "panel-body")?.active;
    const changes = shared("files-scm.summary")?.count ?? 0;
    // A bot's inspector rides the same stack; keep the tab visible across its space.
    const activeSpace = spaces().find((x) => x.active);
    const botSpaces = shared("bots.spaces") || {};
    const inBotSpace = Boolean(activeSpace && Object.values(botSpaces).includes(activeSpace.id));
    const botTab = inBotSpace || active === "bot-inspector" ? [["bot-inspector", activeSpace?.name || "Bot"]] : [];
    return h_flex()
      .size_full()
      .px(12)
      .gap(14)
      .bg(t.chrome)
      .border_b(1)
      .border_color(t.border)
      .overflow_hidden()
      .children(
        // Routing is a setting: it shows only while it is open.
        botTab.concat(TABS.filter(([id]) => find(root, id) && (id !== "routing" || active === id))).map(([id, label]) =>
          h_flex()
            .id(`panel-tab-${id}`)
            .h_full()
            .gap(4)
            .flex_none()
            .items_center()
            .cursor_pointer()
            .text_size(12.5)
            .border_b(2)
            .border_color(active === id ? t.foreground : "#00000000")
            .when(active === id, (el) => el.font_medium().text_color(t.foreground))
            .when(active !== id, (el) => el.text_color(t.muted).hover((s) => s.text_color(t.foreground)))
            .on_click(() => run("layout.select", { stack: "panel-body", child: id }))
            .child(label)
            .when(id === "files" && changes > 0, (el) =>
              el.child(
                div()
                  .px(4)
                  .rounded(4)
                  .bg(t.raised)
                  .text_size(10.5)
                  .text_color(t.muted)
                  .child(String(changes)),
              ),
            ),
        ),
      );
  }
}
