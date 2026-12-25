// Headless archive controller + destructive-process confirmation dialog.
// Mounted in `layouts/scm.json` floating as `{ id: "archive-ctrl", content: { mod: "archive" } }`.

import { View, div } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import {
  appHome,
  checking,
  closeOverlay,
  exec,
  focused,
  hc,
  machines,
  nextCommand,
  notify,
  openOverlay,
  panes,
  props,
  run,
  setShared,
  shared,
  spaces,
  terminals,
  theme,
} from "herdr";
import {
  SCRIPT_SYNC_KEY,
  VERSION_KEY,
  createController,
  shQuote,
} from "./controller.js";

const CLI_PATH = () => `${appHome()}/archive/archive`;
const RESOLVE_PATH = () => `${appHome()}/archive/resolve.py`;
const REMOTE_RESOLVE_EXPR = '"$HOME/.config/herdr-app/archive/resolve.py"';

async function ensureRemoteResolveScript(machine) {
  if (!machine) return;
  const localPath = RESOLVE_PATH();
  const hashRes = await exec("sh", [
    "-lc",
    `shasum -a 256 ${shQuote(localPath)} | awk '{print $1}'`,
  ]).catch(() => null);
  const hash = String(hashRes?.stdout || "").trim();
  if (!hash) return;
  const synced = shared(SCRIPT_SYNC_KEY) || {};
  if (synced[machine] === hash) return;

  const remote = await exec(
    "sh",
    [
      "-lc",
      `f=${REMOTE_RESOLVE_EXPR}; test -f "$f" && shasum -a 256 "$f" | awk '{print $1}' || true`,
    ],
    { on: machine },
  ).catch(() => null);
  if (String(remote?.stdout || "").trim() === hash) {
    setShared(SCRIPT_SYNC_KEY, { ...synced, [machine]: hash });
    return;
  }

  const b64 = await exec("base64", ["-i", localPath]).catch(() => null);
  const payload = String(b64?.stdout || "").replace(/\s+/g, "");
  if (!payload) return;
  const write = await exec(
    "sh",
    [
      "-lc",
      `mkdir -p "$(dirname ${REMOTE_RESOLVE_EXPR})" && printf %s ${shQuote(payload)} | base64 -D > ${REMOTE_RESOLVE_EXPR}.tmp && mv ${REMOTE_RESOLVE_EXPR}.tmp ${REMOTE_RESOLVE_EXPR}`,
    ],
    { on: machine, timeout: 60000 },
  ).catch(() => null);
  if (write?.code === 0) {
    setShared(SCRIPT_SYNC_KEY, { ...(shared(SCRIPT_SYNC_KEY) || {}), [machine]: hash });
  }
}

async function runResolveOn(machine, infos) {
  const jsonInput = JSON.stringify(infos);
  if (!machine) {
    const cmd = `printf %s ${shQuote(jsonInput)} | python3 ${shQuote(RESOLVE_PATH())}`;
    const r = await exec("sh", ["-lc", cmd], { timeout: 30000 });
    if (r.code !== 0) throw new Error((r.stderr || r.stdout || "").trim() || `exit ${r.code}`);
    return JSON.parse(r.stdout);
  }
  await ensureRemoteResolveScript(machine);
  const cmd = `printf %s ${shQuote(jsonInput)} | python3 ${REMOTE_RESOLVE_EXPR}`;
  const r = await exec("sh", ["-lc", cmd], { on: machine, timeout: 45000 });
  if (r.code !== 0) throw new Error((r.stderr || r.stdout || "").trim() || `exit ${r.code}`);
  return JSON.parse(r.stdout);
}

async function runArchiveCli(subargs, stdinObj = null) {
  const argvPart = [CLI_PATH(), ...subargs].map(shQuote).join(" ");
  const cmd =
    stdinObj !== null
      ? `printf %s ${shQuote(JSON.stringify(stdinObj))} | python3 ${argvPart}`
      : `python3 ${argvPart}`;
  const r = await exec("sh", ["-lc", cmd], { timeout: 30000 });
  if (r.code !== 0) {
    throw new Error((r.stderr || r.stdout || "").trim() || `herdr-archive exited ${r.code}`);
  }
  const out = String(r.stdout || "").trim();
  return out ? JSON.parse(out) : {};
}

export default class ArchiveView extends View {
  init(_props, cx) {
    const p = props() ?? {};
    this.isConfirm = p.mode === "confirm";
    if (this.isConfirm) {
      this.handle = cx.focus_handle();
      if (!checking()) this.handle.focus();
      return;
    }

    if (checking()) return;

    this.ctrl = createController({
      now: () => Date.now(),
      sleep: (ms) => cx.sleep(ms),
      appHome,
      machines,
      spaces,
      panes,
      terminals,
      shared,
      setShared,
      notify,
      run,
      hc,
      resolveTerminals: runResolveOn,
      cli: runArchiveCli,
    });

    this._syncingLive = false;
    const triggerLiveSync = () => {
      if (this._syncingLive) return;
      this._syncingLive = true;
      cx.spawn(async () => {
        try {
          await this.ctrl.syncLiveCache();
        } catch {}
        this._syncingLive = false;
      });
    };

    triggerLiveSync();
    cx.timer.every(4000, () => triggerLiveSync());

    cx.spawn(async () => {
      for (;;) {
        const cmd = await nextCommand();
        this.dispatchCommand(cmd, cx);
      }
    });
  }

  openConfirmDialog(plan) {
    const forceCmd = `archive.archive-force-${plan.kind}-${plan.targetId}`;
    openOverlay({
      mod: "archive",
      kind: "dialog",
      width: 440,
      height: 280,
      props: {
        mode: "confirm",
        title: `归档「${plan.archive.title}」？`,
        warnings: plan.warnings,
        terminalCount: plan.terminals.length,
        confirmCommand: forceCmd,
      },
    });
  }

  dispatchCommand(raw, cx) {
    const cmd = String(raw || "").trim();
    if (!cmd) return;
    if (cmd === "bump") {
      setShared(VERSION_KEY, Date.now());
      return;
    }

    const f = focused();
    let kind = null;
    let targetId = null;
    let force = false;

    if (cmd === "archive-tab" || cmd === "archive-force-tab") {
      kind = "tab";
      targetId = f?.tab || spaces().find((s) => s.active)?.tabs?.find((t) => t.active)?.id || null;
      force = cmd === "archive-force-tab";
    } else if (cmd === "archive-space" || cmd === "archive-force-space") {
      kind = "space";
      targetId = f?.space || spaces().find((s) => s.active)?.id || null;
      force = cmd === "archive-force-space";
    } else if (cmd === "archive-pane" || cmd === "archive-force-pane") {
      kind = "pane";
      targetId = f?.pane || null;
      force = cmd === "archive-force-pane";
    } else if (cmd.startsWith("archive-force-space-")) {
      kind = "space";
      targetId = cmd.slice("archive-force-space-".length);
      force = true;
    } else if (cmd.startsWith("archive-force-tab-")) {
      kind = "tab";
      targetId = cmd.slice("archive-force-tab-".length);
      force = true;
    } else if (cmd.startsWith("archive-force-pane-")) {
      kind = "pane";
      targetId = cmd.slice("archive-force-pane-".length);
      force = true;
    } else if (cmd.startsWith("archive-space-")) {
      kind = "space";
      targetId = cmd.slice("archive-space-".length);
    } else if (cmd.startsWith("archive-tab-")) {
      kind = "tab";
      targetId = cmd.slice("archive-tab-".length);
    } else if (cmd.startsWith("archive-pane-")) {
      kind = "pane";
      targetId = cmd.slice("archive-pane-".length);
    } else if (cmd.startsWith("restore-")) {
      const archiveId = cmd.slice("restore-".length);
      cx.spawn(async () => {
        try {
          const res = await this.ctrl.restoreArchive(archiveId);
          if (res?.summary) {
            notify({ title: "已恢复归档", body: res.summary, level: "success", timeout: 4500 });
          }
          await this.ctrl.syncLiveCache();
        } catch (e) {
          notify({
            title: "恢复归档失败",
            body: String(e?.message || e),
            level: "error",
            timeout: 6000,
          });
        }
      });
      return;
    }

    if (!kind || !targetId) return;

    cx.spawn(async () => {
      try {
        const res = await this.ctrl.archiveTarget(kind, targetId, {
          force,
          onConfirmNeeded: (plan) => this.openConfirmDialog(plan),
        });
        if (!res?.needsConfirm && res?.summary) {
          notify({ title: "已归档", body: res.summary, level: "success", timeout: 4500 });
        }
        await this.ctrl.syncLiveCache();
      } catch (e) {
        notify({
          title: "归档失败",
          body: String(e?.message || e),
          level: "error",
          timeout: 6000,
        });
      }
    });
  }

  confirmYes() {
    const p = props() ?? {};
    if (p.overlay) closeOverlay(p.overlay);
    if (p.confirmCommand) run(p.confirmCommand);
  }

  confirmCancel() {
    const p = props() ?? {};
    if (p.overlay) closeOverlay(p.overlay);
  }

  renderConfirm() {
    const t = theme();
    const p = props() ?? {};
    const warnings = Array.isArray(p.warnings) ? p.warnings : [];

    const btn = (id, label, bg, fg, borderCol, onClick) =>
      h_flex()
        .id(id)
        .h(30)
        .px(14)
        .items_center()
        .rounded(7)
        .border_1()
        .border_color(borderCol)
        .bg(bg)
        .text_color(fg)
        .text_size(12)
        .font_medium()
        .cursor_pointer()
        .hover((s) => s.opacity(0.9))
        .on_click(onClick)
        .child(label);

    return v_flex()
      .id("archive-confirm")
      .track_focus(this.handle)
      .size_full()
      .min_h(0)
      .p(18)
      .gap(12)
      .rounded(10)
      .bg(t.popover)
      .text_color(t.foreground)
      .text_size(12.5)
      .on_key_down((e, cx) => {
        if (e.key === "enter") this.confirmYes();
        else if (e.key === "escape") this.confirmCancel();
        else return;
        cx.stop_propagation();
      })
      .child(
        h_flex()
          .items_center()
          .justify_between()
          .child(
            div()
              .text_size(14.5)
              .font_semibold()
              .truncate()
              .child(p.title || "确认归档并终止活跃终端？"),
          )
          .child(div().text_size(11).text_color(t.dim).child("Esc")),
      )
      .child(
        div()
          .text_size(12)
          .text_color(t.muted)
          .child("归档会保存会话 ID 与恢复参数，并立即结束底层终端以释放内存。以下活跃任务将被中断："),
      )
      .child(
        div()
          .id("archive-confirm-list")
          .flex_1()
          .min_h(0)
          .w_full()
          .overflow_y_scrollbar()
          .rounded(8)
          .border_1()
          .border_color(t.border)
          .bg(t.surface)
          .p(8)
          .child(
            v_flex()
              .gap(6)
              .children(
                warnings.map((w, idx) =>
                  v_flex()
                    .id(`warn-${idx}`)
                    .gap(2)
                    .child(
                      h_flex()
                        .gap(6)
                        .items_center()
                        .child(
                          div()
                            .px(5)
                            .py(1)
                            .rounded(4)
                            .bg(t.raised)
                            .text_size(10.5)
                            .text_color(t.accent)
                            .child(w.address || "终端"),
                        )
                        .child(div().flex_1().min_w(0).truncate().font_medium().child(w.reason || "活跃进程")),
                    )
                    .when(Boolean(w.title), (el) =>
                      el.child(div().text_size(11).text_color(t.dim).truncate().child(w.title)),
                    ),
                ),
              ),
          ),
      )
      .child(
        h_flex()
          .justify_end()
          .gap(8)
          .child(btn("archive-cancel", "取消", t.raised, t.foreground, t.border, () => this.confirmCancel()))
          .child(
            btn("archive-yes", "确认归档", t.solid, t.solid_foreground, t.solid, () =>
              this.confirmYes(),
            ),
          ),
      );
  }

  render() {
    if ((props() ?? {}).mode === "confirm") {
      return this.renderConfirm();
    }
    return div().size(0);
  }
}
