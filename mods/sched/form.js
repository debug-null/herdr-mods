// form.js — 新建 / 编辑定时任务，显示在面板右侧。
import { div, image, svg } from "gpui-kit";
import { h_flex, v_flex, InputState, TextareaState } from "gpui-base";
import { agents, knownAgents, panes, pickFolder, settings, spaces } from "herdr";
import { ICON, checkFolder, describeCron, fmtLocalAt, machineLabel, saveJob, tilde } from "./helpers.js";
import { addressFor, cronFromWeekly, cronRuns, weeklyFromCron } from "./logic.js";
import { machineOptions } from "./sources.js";
import { button, chip, field, iconButton, segmented, textArea, textInput, toggle } from "./ui.js";

const EVERY_PRESETS = [["5", "5 分钟"], ["15", "15 分钟"], ["30", "30 分钟"], ["60", "1 小时"], ["360", "6 小时"]];
const WEEKDAYS = [[1, "一"], [2, "二"], [3, "三"], [4, "四"], [5, "五"], [6, "六"], [0, "日"]];
const DAY_SETS = [["每天", [0, 1, 2, 3, 4, 5, 6]], ["工作日", [1, 2, 3, 4, 5]], ["周末", [0, 6]]];

const localAgents = {}; // machine -> 已安装 Agent（表单反复打开时先用上次的）

export function initForm(view, { edit = null, preset = null }, cx) {
  const src = edit || preset || {};
  const s = src.schedule || {};
  const a = src.action || {};
  const weekly = s.cron ? weeklyFromCron(s.cron) : null;
  const f = {
    edit,
    machine: edit?._machine ?? preset?._machine ?? null,
    when: s.at ? "at" : s.cron && !weekly ? "cron" : s.cron ? "weekly" : "every",
    days: weekly?.days || [1, 2, 3, 4, 5],
    kind: a.type || "exec",
    ifIdle: edit && a.type === "prompt" ? a.if === "idle" : true,
    focusTab: Boolean(a.focus),
    notify: src.notify || (edit ? "off" : "err"),
    errs: {},
    saving: false,
    focused: null,
    agents: [],
    agentsState: "loading",
    askLeave: null,
  };
  view.form = f;
  const input = (key, State, value, placeholder, rows) => {
    const state = State.new({ value: String(value ?? ""), placeholder, ...(rows ? { rows } : {}) });
    state.on("focus", (_e, cx) => { f.focused = key; cx.notify(); });
    state.on("blur", (_e, cx) => { if (f.focused === key) { f.focused = null; cx.notify(); } });
    state.on("change", (_e, cx) => { delete f.errs[key]; cx.notify(); });
    f[key] = state;
  };
  input("name", InputState, src.name, "例如：夜间代码审查");
  input("every", InputState, s.every_min ?? 30, "分钟数，至少 0.5");
  input("time", InputState, weekly?.time || "09:00", "09:00");
  input("cron", InputState, s.cron || "0 9 * * 1-5", "分 时 日 月 周");
  input("at", InputState, s.at ? s.at.replace("T", " ") : fmtLocalAt(new Date(Date.now() + 3600000)), "YYYY-MM-DD HH:MM");
  input("cmd", TextareaState, a.cmd, "pnpm test", 3);
  input("folder", InputState, a.cwd || a.folder, "留空则用主目录 ~");
  input("timeout", InputState, src.timeout_sec ?? 600, "600");
  input("terminal", InputState, a.terminal, "终端地址，例如 t15");
  input("text", TextareaState, a.text, "到点要发给它的话", 4);
  input("argv", InputState, (a.argv || []).join(" "), "claude");
  input("task", TextareaState, a.task, "新 Agent 启动后收到的第一条消息", 4);
  input("tab", InputState, a.name, "留空则用任务名称");
  f.initial = snapshot(f);
  loadAgents(view, cx);
  cx.timer.after(40, () => { if (view.form === f) f.name.focus(); });
}

const TEXT_KEYS = ["name", "every", "time", "cron", "at", "cmd", "folder", "timeout", "terminal", "text", "argv", "task", "tab"];

function snapshot(f) {
  return JSON.stringify([f.machine, f.when, f.days, f.kind, f.ifIdle, f.focusTab, f.notify, ...TEXT_KEYS.map((k) => f[k].value())]);
}

export function formDirty(view) {
  return Boolean(view.form) && !view.form.saving && snapshot(view.form) !== view.form.initial;
}

function loadAgents(view, cx) {
  const f = view.form;
  const machine = f.machine;
  f.agents = localAgents[machine || ""] || [];
  f.agentsState = f.agents.length ? "ready" : "loading";
  cx.spawn(async (cx) => {
    try {
      const list = (await knownAgents({ on: machine })).filter((x) => x.installed && x.run?.length);
      localAgents[machine || ""] = list;
      if (view.form !== f || f.machine !== machine) return;
      f.agents = list;
      f.agentsState = "ready";
      if (!f.argv.value().trim() && list[0]) {
        const clean = snapshot(f) === f.initial;
        f.argv.set_value(list[0].run.join(" "));
        if (clean) f.initial = snapshot(f);
      }
    } catch {
      if (view.form === f && f.machine === machine) f.agentsState = "error";
    }
    cx.notify();
  });
}

function pickMachine(view, name, cx) {
  const f = view.form;
  if (f.machine === name) return;
  f.machine = name;
  f.errs = {};
  // 终端、目录、Agent 都属于某一台电脑，换了就不能照搬。
  f.terminal.set_value("");
  f.folder.set_value("");
  loadAgents(view, cx);
  cx.notify();
}

function readSchedule(f, errs) {
  if (f.when === "every") {
    const m = Number(f.every.value().trim());
    if (!(m >= 0.5)) errs.every = "至少 0.5 分钟";
    return { every_min: m };
  }
  if (f.when === "weekly") {
    const cron = cronFromWeekly(f.time.value(), f.days);
    if (!f.days.length) errs.days = "至少选一天";
    else if (!cron) errs.time = "时间写成 09:00 这样的 24 小时制";
    return { cron };
  }
  if (f.when === "cron") {
    const cron = f.cron.value().trim();
    const info = describeCron(cron);
    if (!info.ok) errs.cron = info.text;
    return { cron };
  }
  const iso = f.at.value().trim().replace(" ", "T");
  const ts = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(iso) ? Date.parse(iso) : NaN;
  if (Number.isNaN(ts)) errs.at = "写成 2026-12-31 09:00 这样";
  else if (ts <= Date.now() && !(f.edit?.schedule?.at === iso)) errs.at = "这个时间已经过去了";
  return { at: iso };
}

function readAction(f, errs) {
  const folder = f.folder.value().trim();
  if (f.kind === "exec") {
    const cmd = f.cmd.value().trim();
    if (!cmd) errs.cmd = "填写要执行的命令";
    const sec = Number(f.timeout.value().trim() || 600);
    if (!(sec >= 5 && sec <= 86400)) errs.timeout = "5 到 86400 秒之间";
    return { type: "exec", cmd, ...(folder ? { cwd: folder } : {}) };
  }
  if (f.kind === "prompt") {
    const terminal = addressFor(f.machine, f.terminal.value());
    const text = f.text.value().trim();
    if (terminal === null) errs.terminal = `这个终端不在 ${f.machine} 上`;
    else if (!terminal) errs.terminal = "选择要发给谁";
    if (!text) errs.text = "填写要发送的内容";
    return { type: "prompt", terminal, text, ...(f.ifIdle ? { if: "idle" } : {}) };
  }
  const argv = f.argv.value().trim().split(/\s+/).filter(Boolean);
  if (!argv.length) errs.argv = "选择 Agent 或填写启动命令";
  const tab = f.tab.value().trim();
  return {
    type: "spawn",
    argv,
    task: f.task.value().trim(),
    focus: f.focusTab,
    ...(tab ? { name: tab } : {}),
    ...(folder ? { folder } : {}),
  };
}

function defaultName(action) {
  if (action.type === "exec") return action.cmd.split("\n")[0].slice(0, 40);
  if (action.type === "prompt") return action.text.split("\n")[0].slice(0, 24);
  return (action.task || action.argv.join(" ")).split("\n")[0].slice(0, 24);
}

export function submitForm(view, cx) {
  const f = view.form;
  if (!f || f.saving) return;
  const errs = {};
  const schedule = readSchedule(f, errs);
  const action = readAction(f, errs);
  f.errs = errs;
  if (Object.keys(errs).length) return cx.notify();

  const { _machine, ...before } = f.edit || {};
  const job = {
    ...before,
    id: f.edit?.id || `j${Date.now().toString(36)}`,
    name: f.name.value().trim() || defaultName(action),
    enabled: f.edit ? f.edit.enabled !== false || (Boolean(schedule.at) && schedule.at !== f.edit.schedule?.at) : true,
    schedule,
    action,
  };
  delete job.timeout_sec;
  delete job.notify;
  if (action.type === "exec" && Number(f.timeout.value().trim() || 600) !== 600) job.timeout_sec = Number(f.timeout.value().trim());
  if (f.notify !== "off") job.notify = f.notify;

  f.saving = true;
  cx.notify();
  cx.spawn(async (cx) => {
    try {
      const folder = action.cwd || action.folder;
      const bad = folder && action.type !== "prompt" ? await checkFolder(f.machine, folder) : null;
      if (bad) {
        f.errs = { folder: bad };
        return;
      }
      const res = await saveJob(job, { target: f.machine, source: _machine ?? null, isNew: !f.edit });
      if (res.error) {
        f.errs = { save: res.error };
        return;
      }
      view.form = null;
      view.afterSave(f.machine, res.id, cx);
    } finally {
      f.saving = false;
      cx.notify();
    }
  });
}

// ---- 渲染 ------------------------------------------------------------------

function agentGlyph(ag, t) {
  if (!ag.icon) return svg(ICON("sparkles")).size(13).flex_none();
  return ag.tint ? svg(ag.icon).size(13).flex_none().text_color(t.foreground) : image(ag.icon).w(13).h(13).flex_none();
}

function wrap(children) {
  return h_flex().w_full().gap(6).flex_wrap().children(children);
}

function machineField(view, t) {
  const f = view.form;
  const options = machineOptions();
  if (options.length < 2) return null;
  return field(
    "执行电脑",
    wrap(
      options.map((m) =>
        chip(`fm-${m.name || "local"}`, m.online ? m.label : `${m.label}（未连接）`, f.machine === m.name, (_e, cx) => pickMachine(view, m.name, cx), t, {
          dot: m.online ? t.done : t.dim,
          disabled: !m.online,
        })
      )
    ),
    t,
    { hint: f.machine ? `由 ${f.machine} 自己执行，这台电脑关机也照跑` : "这台电脑睡眠或关机时不会执行" }
  );
}

function preview(f) {
  const fmt = (d) => d.toLocaleString("zh-CN", { month: "numeric", day: "numeric", weekday: "short", hour: "2-digit", minute: "2-digit", hour12: false });
  const cron = f.when === "weekly" ? cronFromWeekly(f.time.value(), f.days) : f.when === "cron" ? f.cron.value() : null;
  if (!cron) return null;
  const runs = cronRuns(cron, new Date(), 3);
  return runs.length ? `接下来：${runs.map(fmt).join("，")}` : null;
}

function scheduleField(view, t) {
  const f = view.form;
  const input = (key) => textInput(f[key], f.focused === key, t, { invalid: Boolean(f.errs[key]) });
  const err = f.errs[f.when === "weekly" ? (f.errs.days ? "days" : "time") : f.when];
  const body =
    f.when === "every"
      ? [
          h_flex().gap(8).items_center().child(div().text_size(12.5).text_color(t.foreground).child("每")).child(div().w(80).child(input("every"))).child(div().text_size(12.5).text_color(t.foreground).child("分钟")),
          wrap(EVERY_PRESETS.map(([v, label]) => chip(`ev-${v}`, label, f.every.value().trim() === v, (_e, cx) => { f.every.set_value(v); cx.notify(); }, t))),
        ]
      : f.when === "weekly"
        ? [
            h_flex()
              .w_full()
              .gap(8)
              .items_center()
              .child(div().w(92).flex_none().child(input("time")))
              .child(
                h_flex().gap(4).children(
                  WEEKDAYS.map(([d, label]) => {
                    const on = f.days.includes(d);
                    return div()
                      .id(`wd-${d}`)
                      .size(28)
                      .flex()
                      .items_center()
                      .justify_center()
                      .rounded(7)
                      .cursor_pointer()
                      .border_1()
                      .text_size(12)
                      .bg(on ? t.selected : t.background)
                      .border_color(on ? t.accent : t.border)
                      .text_color(on ? t.foreground : t.muted)
                      .hover((s) => s.text_color(t.foreground))
                      .on_click((_e, cx) => {
                        f.days = on ? f.days.filter((x) => x !== d) : [...f.days, d].sort();
                        delete f.errs.days;
                        cx.notify();
                      })
                      .child(label);
                  })
                )
              ),
            wrap(DAY_SETS.map(([label, days]) => chip(`ds-${label}`, label, f.days.join() === days.join(), (_e, cx) => { f.days = days; delete f.errs.days; cx.notify(); }, t))),
          ]
        : f.when === "cron"
          ? [input("cron")]
          : [
              input("at"),
              wrap([
                ["10 分钟后", () => new Date(Date.now() + 600000)],
                ["1 小时后", () => new Date(Date.now() + 3600000)],
                ["明天 09:00", () => { const d = new Date(); return new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1, 9); }],
              ].map(([label, at]) => chip(`at-${label}`, label, false, (_e, cx) => { f.at.set_value(fmtLocalAt(at())); delete f.errs.at; cx.notify(); }, t))),
            ];
  return field(
    "什么时候",
    v_flex()
      .w_full()
      .gap(8)
      .child(
        segmented(
          "fw",
          [{ id: "every", label: "按间隔" }, { id: "weekly", label: "每天 / 每周" }, { id: "at", label: "只一次" }, { id: "cron", label: "Cron" }],
          f.when,
          (id, cx) => { f.when = id; f.errs = {}; cx.notify(); },
          t,
          { fill: true }
        )
      )
      .children(body),
    t,
    { error: err, hint: preview(f) }
  );
}

function folderField(view, t) {
  const f = view.form;
  const seen = new Set();
  const folders = [];
  const byTab = new Map(panes().filter((p) => p.cwd).map((p) => [p.tab, p.cwd]));
  for (const s of spaces()) {
    if ((s.machine || null) !== f.machine) continue;
    const path = tilde((s.tabs || []).map((tb) => byTab.get(tb.id)).find(Boolean) || s.folder || "");
    if (!path || path === "~" || path === "/" || seen.has(path)) continue;
    seen.add(path);
    folders.push(path);
  }
  const current = f.folder.value().trim();
  return field(
    "工作目录",
    v_flex()
      .w_full()
      .gap(8)
      .child(
        h_flex()
          .w_full()
          .gap(6)
          .child(div().flex_1().min_w(0).child(textInput(f.folder, f.focused === "folder", t, { invalid: Boolean(f.errs.folder) })))
          .when(!f.machine, (el) =>
            el.child(
              iconButton("ff-pick", "folder", "从访达选择", (_e, cx) =>
                cx.spawn(async (cx) => {
                  const picked = await pickFolder({ prompt: "选择" }).catch(() => null);
                  if (picked) { f.folder.set_value(tilde(picked)); cx.notify(); }
                }), t, { size: 32 })
            )
          )
      )
      .when(folders.length > 0, (el) =>
        el.child(
          wrap(
            folders.slice(0, 5).map((p) =>
              chip(`fd-${p}`, p.split("/").filter(Boolean).pop(), current === p, (_e, cx) => { f.folder.set_value(p); delete f.errs.folder; cx.notify(); }, t, { tip: p })
            )
          )
        )
      ),
    t,
    { error: f.errs.folder }
  );
}

function switchRow(id, on, label, onClick, t) {
  return h_flex().flex_none().gap(9).items_center().child(toggle(id, on, label, onClick, t)).child(div().text_size(12.5).text_color(t.foreground).child(label));
}

function actionFields(view, t) {
  const f = view.form;
  const mono = settings().font_family || "JetBrains Mono";
  const area = (key, h, opts = {}) => textArea(f[key], h, f.focused === key, t, { invalid: Boolean(f.errs[key]), ...opts });
  const input = (key) => textInput(f[key], f.focused === key, t, { invalid: Boolean(f.errs[key]) });
  if (f.kind === "exec") {
    return [
      field("命令", area("cmd", 76, { mono }), t, { error: f.errs.cmd }),
      folderField(view, t),
      field("最长运行（秒）", div().w(120).child(input("timeout")), t, { error: f.errs.timeout }),
    ];
  }
  if (f.kind === "prompt") {
    const live = agents().filter((a) => !f.machine || a.address.startsWith(`${f.machine}/`));
    const current = addressFor(f.machine, f.terminal.value());
    const names = live.map((a) => `${a.program?.name || "Agent"} · ${a.space_name || a.address}`);
    return [
      field(
        "发给谁",
        v_flex()
          .w_full()
          .gap(8)
          .when(live.length > 0, (el) =>
            el.child(
              wrap(
                live.slice(0, 12).map((a, i) => {
                  const addr = addressFor(f.machine, a.address);
                  const same = names.filter((n) => n === names[i]).length > 1;
                  return chip(`fa-${a.address}`, same ? `${names[i]} · ${addr}` : names[i], current === addr, (_e, cx) => { f.terminal.set_value(addr); delete f.errs.terminal; cx.notify(); }, t, {
                    dot: t[a.status] || t.dim,
                    tip: `${a.address}${a.tab_name ? ` · ${a.tab_name}` : ""}`,
                  });
                })
              )
            )
          )
          .child(input("terminal")),
        t,
        { error: f.errs.terminal, hint: live.length ? null : `${machineLabel(f.machine)}上没有运行中的 Agent，可以直接填终端地址` }
      ),
      field("内容", area("text", 96), t, { error: f.errs.text }),
      switchRow("f-idle", f.ifIdle, "只在它空闲时发送，忙的时候跳过这次", (_e, cx) => { f.ifIdle = !f.ifIdle; cx.notify(); }, t),
    ];
  }
  const argv = f.argv.value().trim();
  return [
    field(
      "用哪个 Agent",
      v_flex()
        .w_full()
        .gap(8)
        .when(f.agents.length > 0, (el) =>
          el.child(
            wrap(
              f.agents.slice(0, 9).map((ag) => {
                const cmd = ag.run.join(" ");
                return chip(`fk-${ag.key}`, h_flex().gap(6).items_center().child(agentGlyph(ag, t)).child(ag.name || ag.key), argv === cmd, (_e, cx) => { f.argv.set_value(cmd); delete f.errs.argv; cx.notify(); }, t);
              })
            )
          )
        )
        .child(input("argv")),
      t,
      {
        error: f.errs.argv,
        hint: f.agentsState === "loading" ? `正在查看${machineLabel(f.machine)}装了哪些 Agent` : f.agentsState === "error" ? `没能查到${machineLabel(f.machine)}装了哪些 Agent，可以直接填启动命令` : null,
      }
    ),
    field("任务", area("task", 96), t),
    folderField(view, t),
    field("标签页名称", input("tab"), t),
    switchRow("f-focus", f.focusTab, "启动后切到这个标签页", (_e, cx) => { f.focusTab = !f.focusTab; cx.notify(); }, t),
  ];
}

export function renderForm(view, t) {
  const f = view.form;
  const machine = machineField(view, t);
  if (typeof f.askLeave === "function") f.askLeave = { go: f.askLeave, label: "切换" }; // 热重载前的旧状态
  const status = f.askLeave ? `有未保存的修改，${f.askLeave.label}将放弃它们` : f.errs.save || (Object.keys(f.errs).length ? "有内容需要修改" : "");
  return v_flex()
    .id("sched-form")
    .size_full()
    .child(
      h_flex()
        .flex_none()
        .h(52)
        .px(20)
        .items_center()
        .justify_between()
        .border_b_1()
        .border_color(t.border)
        .child(div().text_size(15).font_semibold().text_color(t.foreground).child(f.edit ? "编辑任务" : "新建任务"))
        .child(iconButton("form-close", "x", "关闭（Esc）", (_e, cx) => view.leaveForm(cx), t))
    )
    .child(
      div()
        .id("form-scroll")
        .flex_1()
        .min_h(0)
        .w_full()
        .overflow_y_scrollbar()
        .child(
          v_flex()
            .w_full()
            .max_w(640)
            .px(20)
            .py(18)
            .gap(20)
            .child(field("名称", textInput(f.name, f.focused === "name", t), t))
            .children(machine ? [machine] : [])
            .child(
              field(
                "做什么",
                segmented(
                  "fk",
                  [{ id: "exec", label: "运行命令" }, { id: "prompt", label: "给 Agent 发消息" }, { id: "spawn", label: "启动新 Agent" }],
                  f.kind,
                  (id, cx) => { f.kind = id; f.errs = {}; cx.notify(); },
                  t,
                  { fill: true }
                ),
                t
              )
            )
            .children(actionFields(view, t))
            .child(scheduleField(view, t))
            .child(
              field(
                "跑完提醒我",
                segmented(
                  "fn",
                  [{ id: "err", label: "失败时" }, { id: "always", label: "每次" }, { id: "off", label: "不提醒" }],
                  f.notify,
                  (id, cx) => { f.notify = id; cx.notify(); },
                  t,
                  { fill: true }
                ),
                t
              )
            )
        )
    )
    .child(
      h_flex()
        .flex_none()
        .px(20)
        .py(12)
        .gap(10)
        .items_center()
        .border_t_1()
        .border_color(t.border)
        .child(div().flex_1().min_w(0).text_size(12).whitespace_normal().text_color(f.askLeave ? t.working : t.blocked).child(status))
        .children(
          f.askLeave
            ? [
                button("form-stay", "继续编辑", (_e, cx) => { f.askLeave = null; cx.notify(); }, t),
                button("form-drop", `放弃修改并${f.askLeave.label}`, (_e, cx) => { const { go } = f.askLeave; view.form = null; go(cx); cx.notify(); }, t, { kind: "danger" }),
              ]
            : [
                button("form-cancel", "取消", (_e, cx) => view.leaveForm(cx), t),
                button("form-save", f.saving ? "保存中" : f.edit ? "保存" : "创建", (_e, cx) => submitForm(view, cx), t, { kind: "primary", busy: f.saving, tip: "⌘↵" }),
              ]
        )
    );
}
