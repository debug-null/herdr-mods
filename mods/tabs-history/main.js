// Tabs & Top Toolbar — 标签栏 + 置顶快捷动作 + 精简右侧面板入口（文件含变更角标 / 历史 / Routing / ⋯更多菜单）。
import { View, div, svg, image } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import {
  appHome,
  checking,
  closeOverlay,
  focused,
  hc,
  layout,
  notify,
  openOverlay,
  panes,
  props,
  readTextFile,
  run,
  setShared,
  settings,
  shared,
  spaces,
  terminals,
  theme,
  window,
} from "herdr";

const ACTIONS_STORE = "actions.items";
const SUMMARY_SHARED_KEY = "files-scm.summary";
const TARGET_SUBTAB_KEY = "files-scm.targetSubtab";

const MORE_PANELS = [
  { id: "web", label: "网页", desc: "网页预览与 Agent 联动", icon: "mods/web/globe.svg" },
  { id: "actions", label: "动作", desc: "管理项目快捷命令", icon: "mods/workspace-chrome/terminal.svg" },
  { id: "images", label: "图片批注", desc: "截图插针批注发给 Agent", icon: "mods/image-annotate/icons/image.svg" },
];

function find(node, id) {
  if (node?.id === id) return node;
  for (const child of node?.children ?? []) {
    const found = find(child, id);
    if (found) return found;
  }
  return null;
}

function sameDirOrChild(cwd, bound) {
  if (!cwd || !bound) return false;
  const a = cwd.replace(/\/+$/, "");
  const b = bound.replace(/\/+$/, "");
  return a === b || a.startsWith(b + "/");
}

function activeLocation(space) {
  const f = focused();
  const pane = f?.pane ? panes().find((p) => p.pane === f.pane) : null;
  const on =
    f?.pane === null
      ? f.terminal?.includes("/")
        ? f.terminal.split("/")[0]
        : null
      : space?.machine ?? null;
  const cwd = pane?.cwd || f?.cwd || space?.folder || null;
  return { cwd, on };
}

function activeCwd(space) {
  if (!space) return null;
  const tabs = new Set((space.tabs ?? []).map((t) => t.id));
  const f = focused();
  const mine = panes().filter((p) => tabs.has(p.tab));
  const fp = mine.find((p) => p.focused) || mine.find((p) => p.cwd);
  return (
    fp?.cwd ||
    (f?.pane && mine.some((p) => p.pane === f.pane) ? f.cwd : null) ||
    space.folder ||
    null
  );
}

function runQuickAction(item, cwd) {
  const cmd = (item?.command || "").trim();
  if (!cmd) return;
  const mode = item.mode || "tab";
  const folder = item.cwd || cwd;
  if (mode === "send") {
    const term = focused()?.terminal;
    if (term) {
      hc(["send", term, cmd]).catch((e) =>
        notify({ title: "动作", body: String(e), level: "error", timeout: 3000 })
      );
      return;
    }
    notify({ title: "动作", body: "无聚焦终端，已改用新标签执行", level: "info", timeout: 2000 });
  } else if (mode === "split" && focused()?.pane) {
    run("pane.split", { direction: "right", argv: ["sh", "-lc", cmd] });
    return;
  }
  run("tab.new", {
    name: item.title || "动作",
    ...(folder ? { folder } : {}),
    argv: ["sh", "-lc", cmd],
  });
}

export default class Tabs extends View {
  init(p, cx) {
    const myProps = p || props() || {};
    this.moreMenu = Boolean(myProps.moreMenu);
    if (this.moreMenu) {
      this.activePanel = myProps.activePanel ?? null;
      this.availableIds = Array.isArray(myProps.availableIds) ? myProps.availableIds : MORE_PANELS.map((x) => x.id);
      this.handle = cx.focus_handle();
      this.handle.focus();
      return;
    }

    this.pressed = null;
    this.barWidth = 1200;
    try {
      this.panels = JSON.parse(localStorage.getItem("panels") ?? "{}") || {};
    } catch {
      this.panels = {};
    }
    if (checking()) return;
    // Sync actions.json into shared state on init/reload so top-bar quick buttons stay fresh
    cx.spawn(async (cx) => {
      const raw = await readTextFile(`${appHome()}/actions.json`).catch(() => null);
      if (!raw) return;
      try {
        const data = JSON.parse(raw);
        const items = Array.isArray(data?.items) ? data.items : Array.isArray(data) ? data : [];
        setShared(ACTIONS_STORE, items);
        cx.notify();
      } catch {}
    });
  }

  // Remember the active side panel per space and migrate legacy "changes" -> "files" (changes subtab)
  syncPanel(space, panel, body, enabled) {
    if (shared("bots.ui")?.active) return;
    if (!space || !panel) return;
    const now = panel.hidden ? null : body?.active ?? null;
    if (space.id !== this.space) {
      const first = this.space === undefined;
      this.space = space.id;
      this.pending = null;
      if (!(first && !(space.id in this.panels))) {
        let stored = this.panels[space.id] ?? null;
        if (stored === "changes") {
          stored = "files";
          this.panels[space.id] = "files";
          try {
            localStorage.setItem("panels", JSON.stringify(this.panels));
          } catch {}
          setShared(TARGET_SUBTAB_KEY, { spaceId: space.id, tab: "changes", seq: Date.now() });
        }
        const want = enabled.includes(stored) ? stored : null;
        if (want !== now) {
          this.pending = { want, until: Date.now() + 1000 };
          if (want) {
            run("layout.select", { stack: "panel-body", child: want });
            run("layout.show", { id: "panel" });
          } else {
            run("layout.hide", { id: "panel" });
          }
          return;
        }
      }
    }
    if (this.pending) {
      if (this.pending.want !== now && Date.now() < this.pending.until) return;
      this.pending = null;
    }
    if (this.panels[space.id] === now) return;
    this.panels[space.id] = now;
    try {
      localStorage.setItem("panels", JSON.stringify(this.panels));
    } catch {}
  }

  renderMoreMenu(t) {
    const items = MORE_PANELS.filter((m) => this.availableIds.includes(m.id));
    return v_flex()
      .id("more-panels-popup")
      .size_full()
      .p(8)
      .gap(4)
      .rounded(10)
      .bg(t.popover)
      .border_1()
      .border_color(t.border)
      .text_color(t.foreground)
      .track_focus(this.handle)
      .on_key_down((e, cx) => {
        if (e.key === "escape") {
          cx.stop_propagation();
          closeOverlay(props().overlay);
        }
      })
      .child(
        div()
          .px(8)
          .pt(2)
          .pb(4)
          .text_size(11)
          .font_semibold()
          .text_color(t.dim)
          .child("更多面板")
      )
      .children(
        items.map((m) => {
          const active = this.activePanel === m.id;
          return h_flex()
            .id(`more-item-${m.id}`)
            .h(40)
            .px(8)
            .gap(9)
            .items_center()
            .rounded(7)
            .cursor_pointer()
            .when(active, (e) => e.bg(t.selected).border_1().border_color(t.border))
            .when(!active, (e) => e.hover((s) => s.bg(t.hover)))
            .on_click(() => {
              if (active) {
                run("layout.hide", { id: "panel" });
              } else {
                run("layout.select", { stack: "panel-body", child: m.id });
                run("layout.show", { id: "panel" });
              }
              closeOverlay(props().overlay);
            })
            .children([
              div()
                .size(26)
                .flex_none()
                .flex()
                .items_center()
                .justify_center()
                .rounded(6)
                .bg(active ? t.surface : t.raised)
                .border_1()
                .border_color(t.border)
                .child(svg(m.icon).size(13.5).text_color(active ? t.accent : t.muted)),
              v_flex()
                .flex_1()
                .min_w(0)
                .gap(1)
                .children([
                  div().text_size(12.5).font_medium().text_color(t.foreground).truncate().child(m.label),
                  div().text_size(10.5).text_color(t.dim).truncate().child(m.desc),
                ]),
              ...(active ? [svg("mods/workspace-chrome/check.svg").size(13).flex_none().text_color(t.accent)] : []),
            ]);
        })
      );
  }

  render() {
    const t = theme();
    if (this.moreMenu) return this.renderMoreMenu(t);

    const space = spaces().find((p) => p.active);
    const botTabs = new Set(
      terminals()
        .filter((x) => x.labels?.["herdr.bot"] && x.labels?.["herdr.tab"])
        .flatMap((x) => {
          const tb = x.labels["herdr.tab"];
          const m = x.address?.includes("/") ? x.address.split("/")[0] : null;
          return m ? [tb, `${m}/${tb}`] : [tb];
        }),
    );
    const shown = (space?.tabs ?? []).filter((tab) => !botTabs.has(tab.id));
    const cwd = activeCwd(space);
    const loc = activeLocation(space);
    const stop = (_e, cx) => cx.stop_propagation();

    // Pinned quick actions relevant to the active space
    const rawActions = Array.isArray(shared(ACTIONS_STORE)) ? shared(ACTIONS_STORE) : [];
    const pinnedActions = rawActions
      .filter((it) => it?.pinned && (!it.cwd || sameDirOrChild(cwd, it.cwd)))
      .sort((a, b) => (b.at || 0) - (a.at || 0));
    const maxInline = this.barWidth >= 1220 ? 3 : this.barWidth >= 980 ? 2 : this.barWidth >= 820 ? 1 : 0;
    const inlineActions = pinnedActions.slice(0, maxInline);
    const overflowCount = Math.max(0, pinnedActions.length - inlineActions.length);

    // Git change badge for the merged Files button (strictly matched by cwd + machine)
    const summary = shared(SUMMARY_SHARED_KEY);
    const repoKey = JSON.stringify({ cwd: loc.cwd ?? null, on: loc.on ?? null });
    const changeCount = summary && summary.key === repoKey && summary.count > 0 ? summary.count : 0;

    const button = (id, label, action) =>
      div()
        .id(id)
        .size(26)
        .flex_none()
        .flex()
        .items_center()
        .justify_center()
        .rounded(6)
        .text_color(t.dim)
        .cursor_pointer()
        .hover((s) => s.bg(t.hover).text_color(t.foreground))
        .on_mouse_down("left", stop)
        .on_click(action)
        .child(label);

    const item = (c, i) => {
      const program =
        panes().find((p) => p.tab === c.id && p.program?.agent)?.program ??
        panes().find((p) => p.tab === c.id)?.program;
      const name = /^tb\d+$/.test(c.name) ? program?.name ?? "终端" : c.name;
      return h_flex()
        .id(`tab-${c.id}`)
        .h(29)
        .px(10)
        .gap(7)
        .rounded(7)
        .items_center()
        .flex_none()
        .text_size(12.8)
        .border(1)
        .border_color(c.active ? t.border : t.chrome)
        .bg(c.active ? t.raised : t.chrome)
        .text_color(c.active ? t.foreground : t.muted)
        .cursor_pointer()
        .hover((s) => s.bg(t.hover))
        .on_mouse_down("left", (e, cx) => {
          cx.stop_propagation();
          this.pressed = i;
          if (e.click_count === 2) run("tab.rename", { id: c.id });
        })
        .on_mouse_up("left", () => {
          const from = this.pressed;
          this.pressed = null;
          if (from !== null && from !== i && shown[from]) {
            run("tab.move", { id: shown[from].id, index: space.tabs.findIndex((x) => x.id === c.id) + 1 });
          } else {
            run("tab.select", { id: c.id });
          }
        })
        .on_mouse_down("right", (_e, cx) => {
          cx.stop_propagation();
          openOverlay({ mod: "menu-actions", kind: "popup", width: 230, height: 190, props: { tab: "tab", target: { id: c.id, space: space.id } } });
        })
        .when(Boolean(program?.icon), (el) =>
          el.child(program.tint ? svg(program.icon).size(14).text_color(t.muted) : image(program.icon).size(14))
        )
        .child(div().max_w(170).truncate().child(c.zoomed ? `${name} Z` : name))
        .when(c.status === "working", (el) =>
          el.child(svg("mods/workspace-chrome/spinner.svg").size(12).flex_none().text_color(t.working).spin(900))
        )
        .when(c.status === "blocked" || c.status === "done", (el) => el.child(div().size(6).rounded(3).bg(t[c.status])))
        .when(c.active, (el) =>
          el.child(
            div()
              .id(`close-${c.id}`)
              .text_color(t.dim)
              .cursor_pointer()
              .rounded(4)
              .hover((s) => s.bg(t.hover).text_color(t.foreground))
              .on_mouse_down("left", stop)
              .on_click((_e, cx) => {
                cx.stop_propagation();
                run(`archive.smart-close-tab-${c.id}`);
              })
              .child(svg("mods/pane/close.svg").size(12))
          )
        );
    };

    const root = layout();
    const sidebar = find(root, "sidebar");
    const w = window();
    const lightsPadding =
      w?.platform === "macos" && w.titlebar === "none" && !w.fullscreen && root?.traffic_lights
        ? Math.max(10, (root.traffic_lights[0] + 64) / settings().zoom - (sidebar?.hidden ? 0 : sidebar?.size?.px ?? 0))
        : 10;
    const panel = find(root, "panel");
    const body = find(root, "panel-body");
    const activePanelId = panel && !panel.hidden ? body?.active ?? null : null;

    const basePanels = (shared("workspace.panels") ?? ["files"]).filter((p) => p !== "changes" && p !== "skills");
    const enabled = [...new Set([...basePanels, "files", "routing", "history", "web", "actions", "images"])];
    if (!checking()) this.syncPanel(space, panel, body, enabled);

    const availableMore = MORE_PANELS.filter((m) => enabled.includes(m.id) && Boolean(find(root, m.id)));
    const activeMore = availableMore.find((m) => m.id === activePanelId) ?? null;

    const panelButton = (id, label, icon, badge = 0) => {
      const on = activePanelId === id;
      return h_flex()
        .id(`panel-${id}`)
        .h(26)
        .px(8)
        .gap(5)
        .flex_none()
        .items_center()
        .rounded(6)
        .border_1()
        .border_color(on ? t.border : t.chrome)
        .text_size(12)
        .bg(on ? t.selected : t.chrome)
        .text_color(on ? t.foreground : t.muted)
        .cursor_pointer()
        .hover((s) => s.bg(t.hover).text_color(t.foreground))
        .on_mouse_down("left", stop)
        .on_click(() => {
          if (on) run("layout.hide", { id: "panel" });
          else {
            run("layout.select", { stack: "panel-body", child: id });
            run("layout.show", { id: "panel" });
          }
        })
        .child(svg(icon).size(13.5))
        .child(label)
        .when(badge > 0, (el) =>
          el.child(
            div()
              .px(5)
              .h(15)
              .flex()
              .items_center()
              .rounded(8)
              .bg(on ? t.surface : t.raised)
              .border_1()
              .border_color(t.border)
              .text_size(10)
              .font_semibold()
              .text_color(t.blocked)
              .child(badge > 99 ? "99+" : String(badge))
          )
        );
    };

    return h_flex()
      .id("tabs-root")
      .size_full()
      .min_w(0)
      .px(10)
      .pl(lightsPadding)
      .gap(3)
      .items_center()
      .bg(t.chrome)
      .border_b_1()
      .border_color(t.border)
      .on_size_change((sz, cx) => {
        if (Math.abs((this.barWidth || 0) - sz.width) > 20) {
          this.barWidth = sz.width;
          cx.notify();
        }
      })
      .on_mouse_up("left", () => {
        this.pressed = null;
      })
      .on_scroll_wheel((e) => {
        if (Math.abs(e.delta.y) >= 1) run(e.delta.y > 0 ? "tab.prev" : "tab.next");
      })
      .child(
        h_flex()
          .id("tab-scroll")
          .flex_1()
          .min_w(0)
          .h_full()
          .items_center()
          .gap(3)
          .overflow_x_scrollbar()
          .children(shown.map(item))
      )
      .child(button("tab-new", "+", () => openOverlay({ mod: "new-menu", kind: "popup", width: 250, height: 512 })))
      // Pinned quick actions
      .when(inlineActions.length > 0 || overflowCount > 0, (el) =>
        el.child(
          h_flex()
            .flex_none()
            .pl(4)
            .pr(2)
            .gap(4)
            .items_center()
            .children([
              div().w(1).h(14).bg(t.border).mr(2),
              ...inlineActions.map((act) =>
                h_flex()
                  .id(`qact-${act.id}`)
                  .h(25)
                  .px(8)
                  .gap(4)
                  .flex_none()
                  .items_center()
                  .rounded(6)
                  .bg(t.surface)
                  .border_1()
                  .border_color(t.border)
                  .text_size(11.5)
                  .font_medium()
                  .text_color(t.foreground)
                  .cursor_pointer()
                  .tooltip(`一键运行：${act.command}`)
                  .hover((s) => s.bg(t.hover).border_color(t.accent))
                  .on_mouse_down("left", stop)
                  .on_click((_e, cx) => {
                    cx.stop_propagation();
                    runQuickAction(act, cwd);
                  })
                  .children([
                    svg("mods/actions/icons/play.svg").size(10.5).flex_none().text_color(t.accent),
                    div().max_w(88).truncate().child(act.title),
                  ])
              ),
              ...(overflowCount > 0
                ? [
                    h_flex()
                      .id("qact-more")
                      .h(25)
                      .px(7)
                      .gap(3)
                      .flex_none()
                      .items_center()
                      .rounded(6)
                      .bg(t.surface)
                      .border_1()
                      .border_color(t.border)
                      .text_size(11)
                      .text_color(t.muted)
                      .cursor_pointer()
                      .tooltip("展开更多快捷动作")
                      .hover((s) => s.bg(t.hover).text_color(t.foreground))
                      .on_mouse_down("left", stop)
                      .on_click(() =>
                        openOverlay({
                          mod: "actions",
                          kind: "popup",
                          width: 280,
                          height: 320,
                          props: { quickMenu: true },
                        })
                      )
                      .children([
                        svg("mods/actions/icons/play.svg").size(10).flex_none().text_color(t.accent),
                        inlineActions.length === 0 ? `快捷 (${overflowCount})` : `+${overflowCount}`,
                      ]),
                  ]
                : []),
            ])
        )
      )
      .child(div().w(1).h(14).bg(t.border).mx(3))
      .child(
        h_flex()
          .id("open-in-editor")
          .h(26)
          .px(8)
          .gap(5)
          .flex_none()
          .items_center()
          .rounded(6)
          .text_size(12)
          .bg(t.chrome)
          .text_color(t.muted)
          .cursor_pointer()
          .hover((s) => s.bg(t.hover).text_color(t.foreground))
          .on_mouse_down("left", stop)
          .on_click(() =>
            openOverlay({
              mod: "open-in-editor",
              kind: "popup",
              width: 320,
              height: 380,
              frame: "none",
            }),
          )
          .child(svg("icons/command-code.svg").size(13.5))
          .child("编辑器")
      )
      .when(enabled.includes("files") && Boolean(find(root, "files")), (el) =>
        el.child(panelButton("files", "文件", "mods/files-md/file.svg", changeCount))
      )
      .when(enabled.includes("history") && Boolean(find(root, "history")), (el) =>
        el.child(panelButton("history", "历史", "mods/history/history.svg"))
      )
      .when(enabled.includes("routing") && Boolean(find(root, "routing")), (el) =>
        el.child(panelButton("routing", "Routing", "mods/routing/icons/routing.svg"))
      )
      .when(availableMore.length > 0, (el) =>
        el.child(
          h_flex()
            .id("panel-more")
            .h(26)
            .px(activeMore ? 8 : 7)
            .gap(4)
            .flex_none()
            .items_center()
            .rounded(6)
            .border_1()
            .border_color(activeMore ? t.border : t.chrome)
            .bg(activeMore ? t.selected : t.chrome)
            .text_color(activeMore ? t.foreground : t.muted)
            .text_size(12)
            .cursor_pointer()
            .tooltip(activeMore ? `当前面板：${activeMore.label} · 点击切换更多面板` : "更多面板（网页 / 动作 / 图片批注）")
            .hover((s) => s.bg(t.hover).text_color(t.foreground))
            .on_mouse_down("left", stop)
            .on_click(() =>
              openOverlay({
                mod: "tabs-history",
                kind: "popup",
                width: 228,
                height: 48 + availableMore.length * 46,
                props: {
                  moreMenu: true,
                  activePanel: activePanelId,
                  availableIds: availableMore.map((m) => m.id),
                },
              })
            )
            .when(Boolean(activeMore), (e) =>
              e
                .child(svg(activeMore.icon).size(13))
                .child(activeMore.label)
                .child(svg("mods/workspace-chrome/chevron-down.svg").size(11).text_color(t.dim))
            )
            .when(!activeMore, (e) => e.child(svg("mods/files-md/ellipsis.svg").size(14)))
        )
      )
      .when(w?.buttons, (el) =>
        el
          .child(
            button(
              "minimize",
              w.platform === "windows" ? svg("mods/tabs-history/win-min.svg").size(16) : "−",
              () => run("window.minimize")
            )
          )
          .child(
            button(
              "maximize",
              w.platform === "windows"
                ? svg(`mods/tabs-history/${w.maximized ? "win-restore" : "win-max"}.svg`).size(16)
                : "□",
              () => run("window.maximize")
            )
          )
          .child(
            button(
              "close-window",
              w.platform === "windows"
                ? svg("mods/tabs-history/win-close.svg").size(16)
                : svg("mods/pane/close.svg").size(13),
              () => run("window.close")
            )
          )
      );
  }
}
