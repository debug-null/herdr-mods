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
    const items = [
      ["在编辑器中打开", "", () => openOverlay({ mod: "open-in-editor", kind: "dialog", width: 320, height: 380, frame: "none" })],
      ["指令库", "⌘⇧Y", () => run("status-pro.prompts")],
      ["模型路由", "", () => {
        run("layout.select", { stack: "panel-body", child: "routing" });
        run("layout.show", { id: "panel" });
      }],
      null,
      ["专注计时", "", () => run("status-pro.timer")],
      ["外观主题", "", () => run("status-pro.theme")],
      ["快捷键", "⌘⇧/", () => run("status-pro.keybinds")],
      ["命令面板", "⌘⇧P", () => run("app.palette")],
      ["添加电脑", "", () => run("mod.open", { name: "machine-add" })],
    ];
    return v_flex()
      .id("more-menu")
      .size_full()
      .p(5)
      .bg(t.popover)
      .text_color(t.foreground)
      .track_focus(this.handle)
      .on_key_down((e, cx) => {
        if (e.key !== "escape") return;
        cx.stop_propagation();
        closeOverlay(props().overlay);
      })
      .children(
        items.map((it, i) =>
          it
            ? h_flex()
                .id(`more-${i}`)
                .h(29)
                .px(10)
                .flex_none()
                .items_center()
                .rounded(6)
                .text_size(12.5)
                .cursor_pointer()
                .hover((s) => s.bg(t.hover))
                .on_click(() => {
                  closeOverlay(props().overlay);
                  it[2]();
                })
                .child(div().flex_1().child(it[0]))
                .child(div().text_size(11.5).text_color(t.dim).child(it[1]))
            : div().h(1).my(4).mx(6).flex_none().bg(t.border),
        ),
      );
  }

  render() {
    const t = theme();
    if (this.moreMenu) return this.renderMoreMenu(t);

    const space = spaces().find((p) => p.active);
    // Bot topics are REAL tabs in the Bot's own space: show them like any other.
    const shown = space?.tabs ?? [];
    const cwd = activeCwd(space);
    const loc = activeLocation(space);
    const stop = (_e, cx) => cx.stop_propagation();

    // Pinned quick actions relevant to the active space
    const rawActions = Array.isArray(shared(ACTIONS_STORE)) ? shared(ACTIONS_STORE) : [];
    const pinnedActions = rawActions
      .filter((it) => it?.pinned && (!it.cwd || sameDirOrChild(cwd, it.cwd)))
      .sort((a, b) => (b.at || 0) - (a.at || 0));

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
    const enabled = [...new Set([...basePanels, "files", "routing", "history", "web", "actions", "images", "bot-inspector"])];
    if (!checking()) this.syncPanel(space, panel, body, enabled);

    // The project panels' own tabs make no sense over a bot's panel.
    const tabsNode = find(root, "panel-tabs");
    if (!checking() && tabsNode && Boolean(tabsNode.hidden) !== (body?.active === "bot-inspector")) {
      run(body?.active === "bot-inspector" ? "layout.hide" : "layout.show", { id: "panel-tabs" });
    }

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
      .when(pinnedActions.length > 0, (el) =>
        el.child(
          button("run-pinned", svg("mods/actions/icons/play.svg").size(12), () =>
            pinnedActions.length === 1
              ? runQuickAction(pinnedActions[0], cwd)
              : openOverlay({ mod: "actions", kind: "popup", width: 280, height: 320, props: { quickMenu: true } }),
          ).tooltip(pinnedActions.length === 1 ? `运行 ${pinnedActions[0].title}` : "运行快捷动作"),
        ),
      )
      .child(
        button("more", svg("mods/files-md/ellipsis.svg").size(14), () =>
          openOverlay({ mod: "tabs-history", kind: "popup", width: 220, height: 8 * 30 + 22, props: { moreMenu: true } }),
        ).tooltip("更多"),
      )
      .child(
        h_flex()
          .id("panel-toggle")
          .h(26)
          .px(6)
          .gap(5)
          .flex_none()
          .items_center()
          .rounded(6)
          .cursor_pointer()
          .tooltip(activePanelId ? "收起右侧面板" : "打开右侧面板")
          .when(Boolean(activePanelId), (el) => el.bg(t.selected).text_color(t.foreground))
          .when(!activePanelId, (el) => el.text_color(t.dim).hover((s) => s.bg(t.hover).text_color(t.foreground)))
          .on_mouse_down("left", stop)
          .on_click(() => {
            if (activePanelId) return run("layout.hide", { id: "panel" });
            const isBot = Object.values(shared("bots.spaces") ?? {}).includes(space?.id);
            const last = body?.active === "bot-inspector" ? "files" : body?.active ?? "files";
            run("layout.select", { stack: "panel-body", child: isBot ? "bot-inspector" : last });
            run("layout.show", { id: "panel" });
          })
          .child(svg("mods/bots/icons/panel-right.svg").size(14))
          .when(!activePanelId && changeCount > 0, (el) => el.child(div().text_size(11).text_color(t.muted).child(String(changeCount)))),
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
