// Popup: open the current project in an editor on the space's machine.
// Cache lives in shared() (survives overlay close). Last-used editor sorts first.
// Floating copy with props.warm prefetches so the first click is instant.
import { View, div, svg, image } from "gpui-kit";
import { h_flex, v_flex, InputState, Input, ScrollHandle } from "gpui-base";
import {
  checking,
  closeOverlay,
  exec,
  notify,
  props,
  spaces,
  theme,
} from "herdr";
import {
  cacheFresh,
  filterEditors,
  machineKey,
  probeEditors,
  quickFolder,
  resolveFolder,
  saveStore,
  sortEditors,
  store,
  warmActiveSpace,
} from "./cache.js";

const SPINNER = "mods/workspace-chrome/spinner.svg";
const SEARCH_ICON = "mods/workspace-chrome/search.svg";

export default class OpenInEditor extends View {
  init(_props, cx) {
    this.editors = [];
    this.folder = null;
    this.machine = null;
    this.where = "This Mac";
    this.error = null;
    this.last = "";
    this.query = "";
    this.selectedIdx = 0;
    this.searchFocused = false;
    this.loading = false;
    this.refreshing = false;
    this.opened = false;
    this.shown = false;
    this.scroll = null;
    this.searchInput = null;
    this.warm = Boolean(_props?.warm ?? props()?.warm);
    this.handle = cx.focus_handle();
    if (this.warm) {
      if (checking()) return;
      this.prefetch(cx);
      cx.timer.every(60_000, (cx) => this.prefetch(cx));
      return;
    }

    this.searchInput = InputState.new({ placeholder: "筛选编辑器…" });
    this.searchInput.on("focus", (_e, cx) => {
      this.searchFocused = true;
      cx.notify();
    });
    this.searchInput.on("blur", (_e, cx) => {
      this.searchFocused = false;
      cx.notify();
    });
    this.searchInput.on("change", (_e, cx) => {
      this.query = this.searchInput.value();
      this.selectedIdx = 0;
      this.scroll?.scroll_to_item(0);
      cx.notify();
    });
    // A focused Input turns Enter into `submit`; keep the root key handler as
    // well for when focus sits on the card itself. `openEditor` is idempotent.
    this.searchInput.on("submit", (_e, cx) => {
      const list = this.filtered();
      const editor = list[Math.min(this.selectedIdx, Math.max(0, list.length - 1))];
      if (editor) {
        cx.stop_propagation();
        this.openEditor(editor);
      }
    });
    this.scroll = ScrollHandle.new();
    this.handle.focus();
    if (checking()) return;

    // Fade/slide in through GPUI's own transition/spring, not a timer loop.
    cx.timer.after(16, (cx) => {
      this.shown = true;
      cx.notify();
    });
    cx.timer.after(40, () => this.searchInput?.focus());

    const space = spaces().find((s) => s.active);
    // Show cached editors at once, then refresh in the background so newly
    // installed editors appear without waiting for the cache TTL.
    this.hydrate(space);
    this.loading = true;

    cx.spawn(async (cx) => {
      try {
        await this.refresh(space);
      } catch (error) {
        if (this.editors.length === 0) this.error = String(error);
      }
      cx.notify();
    });
  }

  prefetch(cx) {
    const space = spaces().find((s) => s.active);
    if (cacheFresh(space?.machine || null)) return;
    cx.spawn(async () => {
      try {
        await warmActiveSpace();
      } catch {}
    });
  }

  hydrate(space) {
    const data = store();
    this.machine = space?.machine || null;
    this.where = this.machine || "This Mac";
    const mk = machineKey(this.machine);
    this.last = data.last?.[mk] || "";

    const cachedEditors = data.editors?.[mk];
    const cachedFolder = space ? data.folders?.[space.id] : null;
    this.folder = cachedFolder?.folder || quickFolder(space);

    if (cachedEditors?.list?.length) {
      this.editors = sortEditors(cachedEditors.list, this.last);
      this.error = null;
      if (cacheFresh(this.machine)) return Boolean(this.folder);
    }
    return false;
  }

  on(opts = {}) {
    return this.machine ? { ...opts, on: this.machine } : opts;
  }

  filtered() {
    return filterEditors(this.editors, this.query);
  }

  async refresh(space) {
    if (this.refreshing) return;
    this.refreshing = true;
    this.loading = true;

    const machine = space?.machine || null;
    this.machine = machine;
    this.where = machine || "This Mac";
    const mk = machineKey(machine);

    try {
      const [folder, found] = await Promise.all([
        resolveFolder(space, machine).catch(() => null),
        probeEditors(machine),
      ]);
      this.folder = folder || this.folder;
      if (!folder && !this.folder) {
        this.error = "还没有可打开的项目目录";
        return;
      }

      this.editors = sortEditors(found, this.last);
      this.error =
        found.length === 0
          ? `没有在 ${this.where} 上找到支持的编辑器，试试安装 VS Code、Cursor、JetBrains 或 Xcode。`
          : null;
      const visible = filterEditors(this.editors, this.query);
      this.selectedIdx = Math.min(this.selectedIdx, Math.max(0, visible.length - 1));

      const next = store();
      next.last = { ...(next.last || {}), [mk]: this.last };
      next.editors = {
        ...(next.editors || {}),
        [mk]: { at: Date.now(), list: found },
      };
      if (space) {
        next.folders = {
          ...(next.folders || {}),
          [space.id]: { folder: this.folder, at: Date.now() },
        };
      }
      saveStore(next);
    } catch (error) {
      // Keep any cached list on transient probe failures; only surface an error
      // when there is nothing to show.
      if (this.editors.length === 0) {
        const message = String(error?.message || error).trim();
        this.error = `检测编辑器失败：${message}`.slice(0, 180);
      }
    } finally {
      this.loading = false;
      this.refreshing = false;
    }
  }

  async openEditor(editor) {
    if (this.opened) return;
    const folder = this.folder;
    if (!folder) return;
    this.opened = true;
    closeOverlay(props().overlay);

    const mk = machineKey(this.machine);
    const next = store();
    next.last = { ...(next.last || {}), [mk]: editor.id };
    if (next.editors?.[mk]?.list?.length) {
      next.editors = {
        ...next.editors,
        [mk]: {
          ...next.editors[mk],
          list: sortEditors(next.editors[mk].list, editor.id),
        },
      };
    }
    saveStore(next);

    try {
      let result = null;
      let lastError = "";
      if (editor.bin) {
        try {
          result = await exec(editor.bin, [folder], this.on());
        } catch (error) {
          lastError = String(error?.message || error);
          result = { code: 1, stdout: "", stderr: lastError };
        }
      }
      if ((!result || result.code) && editor.app) {
        try {
          result = await exec("open", ["-a", editor.app, folder], this.on());
        } catch (error) {
          lastError = String(error?.message || error);
          result = { code: 1, stdout: "", stderr: lastError };
        }
      }
      if (result?.code && result.code !== 0) {
        notify({
          title: "Open in editor",
          body: (result.stderr || result.stdout || lastError || `Failed on ${this.where}`)
            .trim()
            .slice(0, 180),
          level: "error",
        });
        return;
      }
      notify({
        title: editor.name,
        body: `${this.where}: ${folder}`,
        level: "success",
      });
    } catch (error) {
      notify({ title: "Open in editor", body: String(error), level: "error" });
    }
  }

  onKey(e, cx, filtered, selected) {
    if (e.key === "escape") {
      cx.stop_propagation();
      closeOverlay(props().overlay);
      return;
    }
    if (e.key === "down" || e.key === "up") {
      if (!filtered.length) return;
      const delta = e.key === "down" ? 1 : -1;
      this.selectedIdx = (selected + delta + filtered.length) % filtered.length;
      this.scroll?.scroll_to_item(this.selectedIdx);
      cx.stop_propagation();
      cx.notify();
      return;
    }
    if (e.key === "enter" || e.keystroke === "cmd-enter" || e.keystroke === "ctrl-enter") {
      const editor = filtered[selected];
      if (editor) {
        cx.stop_propagation();
        this.openEditor(editor);
      }
    }
  }

  row(editor, selected, t) {
    const recent = editor.id === this.last;
    const icon = editor.tint
      ? svg(editor.icon).size(15).flex_none().text_color(t.foreground)
      : image(editor.icon).size(15).flex_none();
    return h_flex()
      .id(`editor-${editor.id}`)
      .flex_none()
      .h(33)
      .px(8)
      .gap(9)
      .rounded(7)
      .items_center()
      .cursor_pointer()
      .text_color(t.foreground)
      .when(selected, (el) => el.bg(t.selected))
      .when(!selected, (el) => el.hover((s) => s.bg(t.hover)))
      .on_click(() => this.openEditor(editor))
      .child(icon)
      .child(div().flex_1().min_w(0).truncate().text_size(12.3).font_medium().child(editor.name))
      .when(recent, (el) =>
        el.child(
          div()
            .flex_none()
            .px(5)
            .py(1)
            .rounded(4)
            .bg(t.raised)
            .text_size(10)
            .text_color(t.dim)
            .child("最近"),
        ),
      );
  }

  stateBox(t, text, spinning = false) {
    return v_flex()
      .flex_none()
      .w_full()
      .px(14)
      .py(26)
      .gap(8)
      .items_center()
      .justify_center()
      .when(spinning, (el) =>
        el.child(svg(SPINNER).size(16).flex_none().text_color(t.muted).spin(900)),
      )
      .child(div().text_size(11.5).text_color(t.dim).text_center().child(text));
  }

  render() {
    if (this.warm) return div();
    const t = theme();
    const folder = this.folder || "";
    const project = folder ? folder.replace(/\/+$/, "").split("/").pop() || "/" : "正在查找项目…";
    const filtered = this.filtered();
    const selected = Math.min(this.selectedIdx, Math.max(0, filtered.length - 1));
    const hasEditors = this.editors.length > 0;
    const loading = this.loading;

    const header = v_flex()
      .flex_none()
      .px(12)
      .pt(11)
      .pb(8)
      .gap(2)
      .child(
        h_flex()
          .items_center()
          .gap(6)
          .child(
            div()
              .flex_1()
              .min_w(0)
              .truncate()
              .text_size(13)
              .font_semibold()
              .text_color(t.foreground)
              .child(project),
          )
          .child(
            div()
              .flex_none()
              .px(6)
              .py(1)
              .rounded(5)
              .bg(t.raised)
              .text_size(10)
              .text_color(t.muted)
              .child(this.where),
          )
          .when(loading, (el) =>
            el.child(svg(SPINNER).size(11).flex_none().text_color(t.muted).spin(900)),
          ),
      )
      .child(
        div()
          .truncate()
          .text_size(11)
          .text_color(t.dim)
          .tooltip(folder || this.where)
          .child(folder || `正在 ${this.where} 上查找项目目录…`),
      );

    const search = h_flex()
      .id("editor-search")
      .flex_none()
      .mx(10)
      .mb(6)
      .h(32)
      .px(9)
      .gap(7)
      .items_center()
      .rounded(8)
      .bg(t.background)
      .border_1()
      .border_color(this.searchFocused ? t.accent : t.input)
      .on_click(() => this.searchInput?.focus())
      .child(
        svg(SEARCH_ICON)
          .size(13)
          .flex_none()
          .text_color(this.searchFocused ? t.accent : t.dim),
      )
      .child(
        Input.new(this.searchInput)
          .flex_1()
          .min_w(0)
          .h_full()
          .text_size(12.3)
          .text_color(t.foreground),
      )
      .when(Boolean(this.query), (el) =>
        el.child(
          div()
            .id("editor-search-clear")
            .size(18)
            .flex()
            .flex_none()
            .items_center()
            .justify_center()
            .rounded(4)
            .cursor_pointer()
            .text_size(12)
            .text_color(t.dim)
            .hover((s) => s.bg(t.hover).text_color(t.foreground))
            .on_click((_e, cx) => {
              cx.stop_propagation();
              this.searchInput.set_value("");
              this.query = "";
              this.selectedIdx = 0;
              this.searchInput.focus();
              cx.notify();
            })
            .child("×"),
        ),
      );

    let rows;
    if (!hasEditors) {
      rows = loading
        ? [this.stateBox(t, `正在 ${this.where} 上检测已安装的编辑器…`, true)]
        : [this.stateBox(t, this.error || "这台机器上还没有找到支持的编辑器")];
    } else if (!filtered.length) {
      rows = [this.stateBox(t, `没有匹配「${this.query.trim()}」的编辑器`)];
    } else {
      rows = filtered.map((editor, index) => this.row(editor, index === selected, t));
    }

    const list = v_flex()
      .id("editor-list")
      .flex_1()
      .min_h(0)
      .w_full()
      .px(6)
      .pb(4)
      .gap(1)
      .overflow_y_scrollbar()
      .track_scroll(this.scroll)
      .children(rows);

    const footer = h_flex()
      .flex_none()
      .h(27)
      .px(11)
      .gap(8)
      .items_center()
      .border_t_1()
      .border_color(t.border)
      .child(div().text_size(10).text_color(t.dim).child("↑↓ 选择 · Enter 打开 · Esc 关闭"))
      .child(div().flex_1())
      .when(hasEditors, (el) =>
        el.child(
          div()
            .text_size(10)
            .text_color(t.dim)
            .child(this.query ? `${filtered.length}/${this.editors.length}` : `${this.editors.length} 个`),
        ),
      );

    const card = v_flex()
      .id("open-in-editor-card")
      .relative()
      .flex_1()
      .min_h(0)
      .w_full()
      .rounded(12)
      .bg(t.popover)
      .border_1()
      .border_color(t.border)
      .overflow_hidden()
      .shadow_lg()
      .text_color(t.foreground)
      .text_size(12.8)
      .top(this.shown ? 0 : 6)
      .opacity(this.shown ? 1 : 0)
      .transition("opacity", { duration: 160, easing: "ease-out" })
      .spring("top", { response: 170, damping: 0.9 })
      .child(header)
      .child(search)
      .child(list)
      .child(footer);

    return v_flex()
      .id("open-in-editor")
      .size_full()
      .p(8)
      .track_focus(this.handle)
      .on_key_down((e, cx) => this.onKey(e, cx, filtered, selected))
      .child(card);
  }
}
