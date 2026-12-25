// Menu Actions — 终端右键菜单（基于 Herdr 原生 menu 克隆），底部无缝集成「快捷动作」。
// 严格遵循 target.terminal / target.pane 指向被右键点击的终端，绝不误操作到其他窗格。
import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import {
  appHome,
  checking,
  closeOverlay,
  exec,
  hc,
  keys,
  notify,
  openOverlay,
  panes,
  props,
  readTextFile,
  run,
  setShared,
  shared,
  spaces,
  terminals,
  theme,
} from "herdr";

const ACTIONS_STORE = "actions.items";

function sameDirOrChild(cwd, bound) {
  if (!cwd || !bound) return false;
  const a = cwd.replace(/\/+$/, "");
  const b = bound.replace(/\/+$/, "");
  return a === b || a.startsWith(b + "/");
}

function targetCwd(tg) {
  const pane = panes().find((p) => p.pane === tg?.pane);
  if (pane?.cwd) return pane.cwd;
  const sp = spaces().find((s) => s.active);
  return sp?.folder || null;
}

function paneItems(p, actionsList) {
  p = p ?? {};
  const tg = p.target ?? {};
  if (p.tab === "tab") {
    return [
      { label: "重命名标签页", cmd: "tab.rename", args: { id: tg.id }, icon: "square-pen" },
      { label: "新建标签页", cmd: "tab.new", args: { space: tg.space }, icon: "plus" },
      {
        label: "立即归档至左侧栏",
        cmd: `archive.archive-tab-${tg.id}`,
        args: {},
        icon: "archive",
        sep: true,
        hint: shortcut("archive.archive-tab"),
      },
      {
        label: "关闭标签页（有会话自动归档）",
        cmd: `archive.smart-close-tab-${tg.id}`,
        args: {},
        icon: "x",
        hint: shortcut("archive.smart-close-tab"),
      },
    ];
  }
  const all = terminals();
  const term = all.find((t) => t.address === tg.terminal);
  const parent = term?.parent && all.find((t) => t.address === term.parent);
  const toProgram = term?.labels?.["herdr.right-click"] === "program";
  const targetPane = panes().find((pane) => pane.pane === tg.pane);
  const inTab = Boolean(targetPane);
  const cwd = targetCwd(tg);

  const base = [
    ...(inTab
      ? [
          { label: "重命名窗格", cmd: "pane.rename", args: { pane: tg.pane }, icon: "square-pen" },
          { label: "向右分屏", cmd: "pane.split", args: { direction: "right", pane: tg.pane }, icon: "panel-right" },
          { label: "向下分屏", cmd: "pane.split", args: { direction: "down", pane: tg.pane }, icon: "panel-bottom" },
          { label: "最大化 / 还原", cmd: "pane.zoom", args: { pane: tg.pane }, icon: "square" },
        ]
      : []),
    ...(term
      ? [
          toProgram
            ? { label: "恢复 Herdr 右键菜单", cmd: "terminal.right_click", args: { terminal: term.address, to: "menu" }, icon: "terminal" }
            : { label: "将右键交给终端程序", cmd: "terminal.right_click", args: { terminal: term.address, to: "program" }, icon: "terminal" },
        ]
      : []),
    ...(parent
      ? [{ label: `收回到 ${parent.name || parent.address}`, cmd: "terminal.park", args: { terminal: term.address }, icon: "terminal" }]
      : []),
    ...(inTab
      ? [
          {
            label: "归档此窗格至左侧栏",
            cmd: `archive.archive-pane-${tg.pane}`,
            args: {},
            icon: "archive",
            sep: true,
          },
          {
            label: "归档此标签页至左侧栏",
            cmd: `archive.archive-tab-${targetPane.tab}`,
            args: {},
            icon: "archive",
            hint: shortcut("archive.archive-tab"),
          },
          {
            label: "关闭窗格（有会话自动归档）",
            cmd: `archive.smart-close-pane-${tg.pane}`,
            args: {},
            icon: "x",
            sep: true,
            hint: shortcut("archive.smart-close-pane"),
          },
        ]
      : []),
  ];

  // Append relevant saved actions for one-click right-click execution
  const relevant = (actionsList || [])
    .filter((it) => it && (!it.cwd || sameDirOrChild(cwd, it.cwd)))
    .sort((a, b) => {
      if (Boolean(a.pinned) !== Boolean(b.pinned)) return a.pinned ? -1 : 1;
      return (b.at || 0) - (a.at || 0);
    });

  const actItems = relevant.slice(0, 6).map((act, idx) => ({
    label: act.title,
    cmd: "__action__",
    args: { action: act, target: tg, cwd, inTab },
    hint: act.mode === "send" ? "当前终端" : act.mode === "split" ? "分屏" : "新标签",
    isAction: true,
    sep: idx === 0,
    sectionTitle: idx === 0 ? "快捷动作" : null,
  }));

  if (relevant.length > 6) {
    actItems.push({
      label: `更多快捷动作 (${relevant.length - 6})…`,
      cmd: "__more_actions__",
      args: {},
      isAction: true,
    });
  }

  return [...base, ...actItems];
}

function shortcut(name, args) {
  if (!name || name.startsWith("__")) return "";
  const value = args && Object.values(args)[0];
  const k = keys().find((b) => b.section === "global" && (b.action === name || b.action === `${name}:${value}`));
  return k ? k.keys : "";
}

export default class MenuActions extends View {
  init(_props, cx) {
    this.at = 0;
    this.actions = Array.isArray(shared(ACTIONS_STORE)) ? shared(ACTIONS_STORE) : [];
    this.handle = cx.focus_handle();
    if (checking()) return;
    this.handle.focus();
    if (!this.actions.length) {
      cx.spawn(async (cx) => {
        const raw = await readTextFile(`${appHome()}/actions.json`).catch(() => null);
        if (!raw) return;
        try {
          const data = JSON.parse(raw);
          const list = Array.isArray(data?.items) ? data.items : Array.isArray(data) ? data : [];
          this.actions = list;
          setShared(ACTIONS_STORE, list);
          cx.notify();
        } catch {}
      });
    }
  }

  runActionItem({ action, target, cwd, inTab }) {
    const cmd = (action?.command || "").trim();
    if (!cmd) return;
    const mode = action.mode || "tab";
    const folder = action.cwd || cwd;

    if (mode === "send" && target?.terminal) {
      hc(["send", target.terminal, cmd]).catch((e) =>
        notify({ title: "动作", body: String(e), level: "error", timeout: 3000 })
      );
      return;
    }
    if (mode === "split" && inTab && target?.pane) {
      run("pane.split", { direction: "right", pane: target.pane, argv: ["sh", "-lc", cmd] });
      return;
    }
    run("tab.new", {
      name: action.title || "动作",
      ...(folder ? { folder } : {}),
      argv: ["sh", "-lc", cmd],
    });
  }

  choose(i) {
    const list = paneItems(props(), this.actions);
    const it = list[i];
    if (!it) return;
    closeOverlay(props()?.overlay);
    if (it.cmd === "__action__") {
      this.runActionItem(it.args);
    } else if (it.cmd === "__more_actions__") {
      openOverlay({ mod: "actions", kind: "popup", width: 280, height: 320, props: { quickMenu: true } });
    } else {
      run(it.cmd, it.args);
    }
  }

  render() {
    const t = theme();
    const list = paneItems(props(), this.actions);
    return v_flex()
      .id("menu-actions")
      .track_focus(this.handle)
      .size_full()
      .bg(t.popover)
      .text_size(12.5)
      .on_key_down((e, cx) => {
        if (e.key === "down") this.at = (this.at + 1) % Math.max(1, list.length);
        else if (e.key === "up") this.at = (this.at - 1 + list.length) % Math.max(1, list.length);
        else if (e.key === "enter") this.choose(this.at);
        else if (e.key === "escape") closeOverlay(props()?.overlay);
        else return;
        cx.notify();
      })
      .child(
        div()
          .id("ma-scroll")
          .flex_1()
          .min_h(0)
          .w_full()
          .overflow_y_scrollbar()
          .child(
            v_flex()
              .w_full()
              .p(5)
              .children(
                list.map((it, i) =>
                  v_flex()
                    .when(i > 0 && Boolean(it.sep), (el) => el.child(div().mx(7).my(4).h(1).bg(t.border)))
                    .when(Boolean(it.sectionTitle), (el) =>
                      el.child(div().px(8).pt(2).pb(3).text_size(10.5).font_medium().text_color(t.dim).child(it.sectionTitle))
                    )
                    .child(
                      h_flex()
                        .id(`ma-i-${i}`)
                        .h(30)
                        .px(8)
                        .gap(8)
                        .rounded(7)
                        .items_center()
                        .justify_between()
                        .cursor_pointer()
                        .text_color(t.foreground)
                        .when(i === this.at, (el) => el.bg(t.selected))
                        .hover((s) => s.bg(t.hover))
                        .on_click(() => this.choose(i))
                        .child(
                          it.isAction
                            ? svg("mods/actions/icons/play.svg").size(12).flex_none().text_color(t.accent)
                            : svg(`mods/workspace-chrome/${it.icon || "terminal"}.svg`).size(13.5).flex_none().text_color(t.muted)
                        )
                        .child(div().flex_1().min_w(0).truncate().child(it.label))
                        .child(
                          div()
                            .flex_none()
                            .text_size(10.5)
                            .text_color(t.dim)
                            .child(it.hint || shortcut(it.cmd, it.args))
                        )
                    )
                )
              )
          )
      );
  }
}
