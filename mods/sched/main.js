// Scheduler — 定时任务面板：左边按电脑分组的任务列表，右边详情 / 表单 / 引擎日志。
// 每台电脑各自跑 sched/engine.py（常驻 hc 终端 sched-engine），关掉窗口任务照跑。
import { View, div, svg } from "gpui-kit";
import { h_flex, v_flex, InputState, ScrollHandle, TextView } from "gpui-base";
import { checking, exec, nextCommand, notify, openOverlay, props, readTextFile, run, settings, theme, window } from "herdr";
import {
  ICON,
  LOGFILE,
  REFLECT_DIR,
  actionMeta,
  ago,
  cloneJobRecord,
  extractMdPath,
  fmtDur,
  fmtTime,
  machineLabel,
  readRunOutput,
  schedCli,
  schedRawTip,
  schedText,
  tilde,
  until,
} from "./helpers.js";
import { formDirty, initForm, renderForm, submitForm } from "./form.js";
import { initGuide, renderGuideDialog } from "./guide.js";
import { ensureEngine, readSources } from "./sources.js";
import { button, iconButton, segmented, textInput, toggle } from "./ui.js";

const WIDE = 820;
const SHOWN_CHARS = 20000;
const keyOf = (machine, id) => `${machine || "local"}__${id}`;

const TEMPLATES = [
  ["terminal", "定时跑一条命令", "测试、巡检、备份，失败了提醒你", { schedule: { every_min: 30 }, action: { type: "exec" }, notify: "err" }],
  ["message", "定时提醒某个 Agent", "到点把一句话发给正在运行的 Agent", { schedule: { cron: "0 18 * * 1-5" }, action: { type: "prompt", if: "idle" }, notify: "err" }],
  ["sparkles", "定时启动新 Agent", "比如每晚 22:00 审查当天的改动", { schedule: { cron: "0 22 * * *" }, action: { type: "spawn" }, notify: "always" }],
];

export default class Sched extends View {
  init(p, cx) {
    const myProps = p || props() || {};
    this.isGuide = Boolean(myProps.guide);
    if (this.isGuide) return initGuide(this);

    this.handle = cx.focus_handle();
    this.listScroll = ScrollHandle.new();
    this.sources = [];
    this.loaded = false;
    this.busy = false;
    this.epoch = 0;
    this.size = null;
    this.filter = "all";
    this.query = "";
    this.selected = null;
    this.pickedRun = {}; // key -> 选中那次执行的 ts，没有就看最新一次
    this.running = {}; // key -> { at, last }：点了「立即执行」、还没看到结果
    this.outputs = {}; // 完整输出缓存
    this.confirmDel = null;
    this.copied = null;
    this.form = null;
    this.log = null; // { machine, lines, loading, error }
    this.reflection = null;

    this.searchFocused = false;
    this.search = InputState.new({ placeholder: "搜索任务" });
    this.search.on("focus", (_e, cx) => { this.searchFocused = true; cx.notify(); });
    this.search.on("blur", (_e, cx) => { this.searchFocused = false; cx.notify(); });
    this.search.on("change", (_e, cx) => { this.query = this.search.value().trim().toLowerCase(); cx.notify(); });

    if (checking()) return;
    this.handle.focus();
    this.refresh(cx);
    this.scanReflections(cx);
    cx.timer.every(4000, (cx) => { if (window()?.visible !== false) this.refresh(cx); });
    cx.timer.every(60000, (cx) => { if (window()?.visible !== false) this.scanReflections(cx); });
    cx.spawn(async (cx) => {
      for (;;) {
        const c = await nextCommand();
        if (c === "new") this.openForm({}, cx);
        else if (c === "spawn" || c === "prompt") this.openForm({ preset: { action: { type: c } } }, cx);
        else if (c === "guide") this.openGuide();
        cx.notify();
      }
    });
  }

  // ---- 数据 ----------------------------------------------------------------

  refresh(cx) {
    if (this.busy) return;
    this.busy = true;
    const epoch = this.epoch;
    cx.spawn(async (cx) => {
      let again = false;
      try {
        const next = await readSources(this.sources);
        // 读的过程中有人改了任务：这份已经旧了，重读。
        again = epoch !== this.epoch;
        if (again) return;
        this.sources = next;
        this.loaded = true;
        const now = Date.now();
        for (const [key, r] of Object.entries(this.running)) {
          const js = this.find(key)?.js;
          if (now - r.at > 20000 || js?.running || Number(js?.last_run || 0) > r.last) delete this.running[key];
        }
        if (!this.find(this.selected)) this.selected = null;
        if (!this.selected && this.wide()) this.selected = this.visible()[0]?.key || null;
        this.loadOutput(cx);
        for (const s of next) {
          if (!s.online || s.error || s.alive) continue;
          const err = await ensureEngine(s.machine);
          if (err) notify({ title: `${machineLabel(s.machine)}的定时引擎没能启动`, body: err, level: "error" });
        }
      } finally {
        this.busy = false;
        cx.notify();
        if (again) this.refresh(cx);
      }
    });
  }

  all() {
    return this.sources.flatMap((src) =>
      src.jobs.map((job) => ({ key: keyOf(src.machine, job.id), src, job, js: src.st.jobs?.[job.id] || {} }))
    );
  }

  find(key) {
    return key ? this.all().find((x) => x.key === key) || null : null;
  }

  visible() {
    return this.all().filter(({ job, js, src }) => {
      if (this.filter === "err" && js.last_status !== "err") return false;
      if (this.filter === "paused" && job.enabled !== false) return false;
      if (!this.query) return true;
      return `${job.name || ""} ${job.id} ${machineLabel(src.machine)} ${schedText(job.schedule)} ${actionMeta(job.action).summary}`.toLowerCase().includes(this.query);
    });
  }

  wide() {
    return !this.size || this.size.width >= WIDE;
  }

  scanReflections(cx) {
    cx.spawn(async (cx) => {
      const r = await exec("/bin/ls", ["-1", REFLECT_DIR()]).catch(() => null);
      const top = (r?.code === 0 ? r.stdout : "").split("\n").filter((f) => /^\d{4}-\d{2}-\d{2}.*\.md$/.test(f)).sort().pop() || null;
      if (top !== this.reflection) { this.reflection = top; cx.notify(); }
    });
  }

  runOf(item) {
    const hist = item.js.history || [];
    return hist.find((h) => h.ts === this.pickedRun[item.key]) || hist[0] || null;
  }

  loadOutput(cx) {
    const item = this.find(this.selected);
    const entry = item && this.runOf(item);
    if (!entry?.output) return;
    const id = `${item.src.machine || ""}/${entry.output}`;
    if (this.outputs[id] !== undefined) return;
    this.outputs[id] = null;
    cx.spawn(async (cx) => {
      this.outputs[id] = (await readRunOutput(item.src.machine, entry.output)) ?? false;
      cx.notify();
    });
  }

  // ---- 操作 ----------------------------------------------------------------

  /** 先改界面再执行，失败了提示并读回真实状态。 */
  act(item, args, title, cx, done) {
    this.epoch++;
    cx.notify();
    cx.spawn(async (cx) => {
      const r = await schedCli(item.src.machine, args);
      this.epoch++;
      if (!r.ok) notify({ title, body: r.error, level: "error" });
      done?.(r, cx);
      this.refresh(cx);
    });
  }

  toggleJob(item, cx) {
    const on = item.job.enabled === false;
    item.job.enabled = on;
    this.act(item, [on ? "enable" : "disable", item.job.id], on ? "没能启用任务" : "没能暂停任务", cx);
  }

  runNow(item, cx) {
    if (item.js.running || this.running[item.key]) return;
    this.running[item.key] = { at: Date.now(), last: Number(item.js.last_run || 0) };
    delete this.pickedRun[item.key];
    this.act(item, ["run", item.job.id], "没能执行任务", cx, (r, cx) => {
      if (!r.ok) delete this.running[item.key];
      cx.timer.after(1500, (cx) => this.refresh(cx));
    });
  }

  duplicate(item, cx) {
    const copy = cloneJobRecord(item.job);
    this.act(item, ["upsert", "--new", "--json", JSON.stringify(copy)], "没能复制任务", cx, (r) => {
      if (r.ok) this.selected = keyOf(item.src.machine, r.out);
    });
  }

  remove(item, cx) {
    this.confirmDel = null;
    const keys = this.visible().map((x) => x.key);
    const at = keys.indexOf(item.key);
    item.src.jobs = item.src.jobs.filter((j) => j.id !== item.job.id);
    this.selected = this.wide() ? keys[at + 1] || keys[at - 1] || null : null;
    this.act(item, ["rm", item.job.id], "没能删除任务", cx);
  }

  copy(id, text, cx) {
    cx.write_to_clipboard(text);
    this.copied = id;
    cx.notify();
    cx.timer.after(1600, (cx) => { if (this.copied === id) { this.copied = null; cx.notify(); } });
  }

  /** 离开表单前确认没有丢东西，再做 go。 */
  /** 表单有未保存的修改时，先把要做的动作存进 askLeave 让用户确认。 */
  leaveForm(cx, go = () => {}, label = "关闭表单") {
    if (formDirty(this)) this.form.askLeave = { go, label };
    else { this.form = null; go(cx); }
    this.handle.focus();
    cx.notify();
  }

  openForm(opts, cx) {
    this.leaveForm(cx, (cx) => { this.log = null; initForm(this, opts, cx); }, opts.edit ? "编辑另一个任务" : "新建任务");
  }

  afterSave(machine, id, cx) {
    this.selected = keyOf(machine, id);
    this.filter = "all";
    this.search.set_value("");
    this.query = "";
    this.epoch++;
    this.handle.focus();
    this.refresh(cx);
  }

  select(key, cx) {
    const name = this.find(key)?.job?.name || "该任务";
    this.leaveForm(
      cx,
      (cx) => {
        this.log = null;
        this.confirmDel = null;
        this.selected = key;
        this.loadOutput(cx);
      },
      `查看「${name}」`
    );
  }

  openLog(machine, cx) {
    this.leaveForm(
      cx,
      (cx) => {
        this.log = { machine, lines: [], loading: true, error: null };
        this.loadLog(cx);
      },
      "查看引擎日志"
    );
  }

  loadLog(cx) {
    const log = this.log;
    log.loading = true;
    cx.spawn(async (cx) => {
      try {
        let raw;
        if (log.machine) {
          const r = await exec("sh", ["-c", 'tail -n 200 "$HOME/.config/herdr-app/sched/engine.log"'], { on: log.machine });
          if (r.code !== 0) throw new Error(r.stderr.trim());
          raw = r.stdout;
        } else raw = (await readTextFile(LOGFILE())) || "";
        // 一条记录可能有好几行，以时间开头的行才是新的一条。
        log.lines = raw.trim().split(/\n(?=\d\d:\d\d:\d\d )/).filter(Boolean).slice(-200);
        log.error = null;
      } catch (e) {
        log.error = String(e?.message || e).slice(0, 200);
      } finally {
        log.loading = false;
        cx.notify();
      }
    });
  }

  restartEngine(machine, cx) {
    if (this.restarting) return;
    this.restarting = true;
    cx.notify();
    cx.spawn(async (cx) => {
      const err = await ensureEngine(machine, { restart: true });
      this.restarting = false;
      notify(err
        ? { title: `${machineLabel(machine)}的引擎没能重启`, body: err, level: "error" }
        : { title: `${machineLabel(machine)}的引擎已重启`, level: "success", timeout: 2200 });
      this.epoch++;
      this.refresh(cx);
      if (this.log) this.loadLog(cx);
    });
  }

  openGuide() {
    openOverlay({ mod: "sched", props: { guide: true }, kind: "dialog", width: 640, height: 600 });
  }

  openReport(file, name) {
    run("tab.new", { name, mod: "md-preview", props: { file }, focus: true });
  }

  onKey(e, cx) {
    if (e.key === "escape") {
      if (this.form) this.leaveForm(cx);
      else if (this.confirmDel) this.confirmDel = null;
      else if (this.log) this.log = null;
      else if (this.searchFocused) { this.search.set_value(""); this.query = ""; this.handle.focus(); }
      else if (!this.wide()) this.selected = null;
      else return;
      cx.stop_propagation();
      return cx.notify();
    }
    if (this.form && (e.keystroke === "cmd-enter" || e.keystroke === "ctrl-enter")) {
      submitForm(this, cx);
      return cx.stop_propagation();
    }
    if (this.form || this.searchFocused || e.modifiers?.platform || e.modifiers?.control || e.modifiers?.alt) return;
    const item = this.find(this.selected);
    if (e.key === "up" || e.key === "down") {
      const list = this.visible();
      if (!list.length) return;
      const at = list.findIndex((x) => x.key === this.selected);
      const next = list[Math.max(0, Math.min(list.length - 1, at < 0 ? 0 : at + (e.key === "down" ? 1 : -1)))];
      this.select(next.key, cx);
      this.listScroll.scroll_to_item(this.rowIndex?.[next.key] ?? 0);
    } else if (e.key === "/") this.search.focus();
    else if (e.key === "n") this.openForm({}, cx);
    else if (item && e.key === "r") this.runNow(item, cx);
    else if (item && (e.key === "e" || e.key === "enter")) this.openForm({ edit: { ...item.job, _machine: item.src.machine } }, cx);
    else if (item && e.key === "space") this.toggleJob(item, cx);
    else return;
    cx.stop_propagation();
  }

  // ---- 列表 ----------------------------------------------------------------

  statusMark(item, t) {
    const { job, js } = item;
    if (js.running || this.running[item.key]) return svg(ICON("spinner")).size(14).flex_none().text_color(t.working).spin(900);
    if (job.enabled === false) return svg(ICON("pause")).size(14).flex_none().text_color(t.dim);
    if (js.last_status === "err") return svg(ICON("alert")).size(14).flex_none().text_color(t.blocked);
    if (js.last_status === "ok") return svg(ICON("check")).size(14).flex_none().text_color(t.done);
    return svg(ICON("clock")).size(14).flex_none().text_color(t.muted);
  }

  nextText({ key, job, js }) {
    if (js.running || this.running[key]) return "执行中";
    if (job.enabled === false) return js.done ? "已完成" : "已暂停";
    if (js.schedule_error) return "时间有误";
    return until(js.next_run);
  }

  row(item, t) {
    const { key, job, js } = item;
    const active = key === this.selected && !this.log && (!this.form || this.form.edit?.id === job.id);
    const off = job.enabled === false;
    return h_flex()
      .id(`row-${key}`)
      .flex_none()
      .mx(8)
      .px(10)
      .h(50)
      .gap(10)
      .items_center()
      .rounded(8)
      .cursor_pointer()
      .bg(active ? t.selected : t.chrome)
      .when(!active, (el) => el.hover((s) => s.bg(t.hover)))
      .on_click((_e, cx) => this.select(key, cx))
      .child(this.statusMark(item, t))
      .child(
        v_flex()
          .flex_1()
          .min_w(0)
          .gap(2)
          .child(div().truncate().text_size(13).font_medium().text_color(off ? t.muted : t.foreground).child(job.name || job.id))
          .child(div().truncate().text_size(11.5).text_color(t.muted).child(schedText(job.schedule)))
      )
      .child(
        v_flex()
          .flex_none()
          .items_end()
          .gap(2)
          .child(div().text_size(12).text_color(js.schedule_error ? t.blocked : off ? t.muted : t.foreground).child(this.nextText(item)))
          .child(
            div()
              .text_size(11.5)
              .text_color(js.last_status === "err" ? t.blocked : t.muted)
              .child(js.last_run ? `${ago(js.last_run)}${js.last_status === "err" ? "失败" : js.last_status === "skip" ? "跳过" : ""}` : "还没跑过")
          )
      );
  }

  groupHead(src, count, t) {
    const [color, text] = !src.online
      ? [t.dim, "未连接"]
      : src.error
        ? [t.blocked, "读取失败"]
        : src.alive
          ? [t.done, "引擎在线"]
          : [t.working, "引擎启动中"];
    return v_flex()
      .flex_none()
      .px(18)
      .pt(14)
      .pb(6)
      .gap(3)
      .child(
        h_flex()
          .items_center()
          .gap(7)
          .child(div().text_size(12).font_semibold().text_color(t.foreground).child(machineLabel(src.machine)))
          .child(div().text_size(12).text_color(t.muted).child(String(count)))
          .child(div().flex_1())
          .child(
            h_flex()
              .id(`engine-${src.machine || "local"}`)
              .gap(6)
              .px(6)
              .h(20)
              .items_center()
              .rounded(5)
              .cursor_pointer()
              .tooltip("查看引擎日志")
              .hover((s) => s.bg(t.hover))
              .on_click((_e, cx) => this.openLog(src.machine, cx))
              .child(div().size(6).rounded_full().bg(color))
              .child(div().text_size(11.5).text_color(t.muted).child(text))
          )
      )
      .when(Boolean(src.error), (el) =>
        el.child(
          div()
            .text_size(11.5)
            .text_color(t.blocked)
            .whitespace_normal()
            .child(`${src.error}${src.readAt ? `。下面是 ${ago(src.readAt / 1000)}的数据` : ""}`)
        )
      );
  }

  listPane(t) {
    const all = this.all();
    const visible = this.visible();
    const errs = all.filter((x) => x.js.last_status === "err").length;
    const paused = all.filter((x) => x.job.enabled === false).length;
    const rows = [];
    this.rowIndex = {};
    for (const src of this.sources) {
      const mine = visible.filter((x) => x.src === src);
      const filtering = this.query || this.filter !== "all";
      if (filtering && !mine.length) continue;
      if (this.sources.length > 1 || src.error) rows.push(this.groupHead(src, mine.length, t));
      for (const item of mine) {
        this.rowIndex[item.key] = rows.length;
        rows.push(this.row(item, t));
      }
    }
    if (!this.loaded) {
      rows.push(...[0, 1, 2, 3].map((i) => div().id(`sk-${i}`).flex_none().mx(16).mt(12).h(38).rounded(8).bg(t.raised).loop("opacity", { from: 0.35, to: 0.8, period: 1200 })));
    } else if (!visible.length && all.length) {
      rows.push(
        v_flex()
          .py(40)
          .gap(10)
          .items_center()
          .child(div().text_size(12.5).text_color(t.muted).child("没有符合的任务"))
          .child(button("clear-filter", "显示全部", (_e, cx) => { this.filter = "all"; this.query = ""; this.search.set_value(""); cx.notify(); }, t))
      );
    }
    return v_flex()
      .h_full()
      .min_h(0)
      .bg(t.chrome)
      .child(
        h_flex()
          .flex_none()
          .h(52)
          .pl(18)
          .pr(12)
          .gap(2)
          .items_center()
          .child(div().flex_1().min_w(0).truncate().text_size(15).font_semibold().text_color(t.foreground).child("定时任务"))
          .when(Boolean(this.reflection), (el) =>
            el.child(iconButton("reflection", "calendar", `最新会话反思 ${this.reflection.slice(0, 10)}`, () => this.openReport(`${REFLECT_DIR()}/${this.reflection}`, `反思 ${this.reflection.slice(0, 10)}`), t))
          )
          .child(iconButton("guide", "book", "命令行用法", () => this.openGuide(), t))
          .child(div().w(6))
          .child(button("new-job", "新建", (_e, cx) => this.openForm({}, cx), t, { icon: "plus", kind: "primary", tip: "新建任务（N）" }))
      )
      .child(
        v_flex()
          .flex_none()
          .px(12)
          .pb(10)
          .gap(8)
          .border_b_1()
          .border_color(t.border)
          .child(textInput(this.search, this.searchFocused, t, { icon: "search" }))
          .child(
            segmented(
              "filter",
              [
                { id: "all", label: "全部", count: all.length },
                { id: "err", label: "失败", count: errs, color: errs ? t.blocked : null },
                { id: "paused", label: "已暂停", count: paused },
              ],
              this.filter,
              (id, cx) => { this.filter = id; cx.notify(); },
              t,
              { fill: true }
            )
          )
      )
      .child(v_flex().id("sched-list").flex_1().min_h(0).pb(12).gap(1).overflow_y_scroll().track_scroll(this.listScroll).children(rows));
  }

  // ---- 右侧 ----------------------------------------------------------------

  facts(item, t) {
    const { job, js, src } = item;
    const a = job.action || {};
    const folder = a.cwd || a.folder;
    const rows = [
      ["时间", schedText(job.schedule), schedRawTip(job.schedule)],
      ["下次", js.schedule_error || (job.enabled === false ? this.nextText(item) : js.next_run ? `${until(js.next_run)}（${fmtTime(js.next_run).slice(0, 11)}）` : "—")],
      ["电脑", machineLabel(src.machine)],
      ...(folder ? [["目录", tilde(folder), folder]] : []),
      ...(a.type === "prompt" ? [["发给", `${a.terminal}${a.if === "idle" ? "，仅空闲时" : ""}`]] : []),
      ...(a.type === "exec" ? [["最长", fmtDur((job.timeout_sec || 600) * 1000)]] : []),
      ["提醒", job.notify === "always" ? "每次" : job.notify === "err" ? "失败时" : "不提醒"],
      ["累计", `${js.run_count || 0} 次`],
    ];
    return h_flex()
      .w_full()
      .flex_wrap()
      .gap(20)
      .children(
        rows.map(([label, value, tip], i) =>
          v_flex()
            .id(`fact-${i}`)
            .gap(2)
            .when(Boolean(tip), (el) => el.tooltip(tip))
            .child(div().text_size(11.5).text_color(t.muted).child(label))
            .child(div().text_size(12.5).text_color(t.foreground).child(value))
        )
      );
  }

  detailPane(item, t) {
    const { key, job, js, src } = item;
    const mono = settings().font_family || "JetBrains Mono";
    const a = job.action || {};
    const running = Boolean(js.running || this.running[key]);
    const what = a.type === "prompt" ? a.text : a.type === "spawn" ? `${(a.argv || []).join(" ")}${a.task ? `\n${a.task}` : ""}` : a.cmd;
    const hist = js.history || [];
    const entry = this.runOf(item);
    const full = entry?.output ? this.outputs[`${src.machine || ""}/${entry.output}`] : entry?.msg;
    const text = full || entry?.msg || "";
    const shown = text.length > SHOWN_CHARS ? text.slice(-SHOWN_CHARS) : text;
    const report = src.machine ? null : extractMdPath(text, REFLECT_DIR().split("/.config/")[0]);
    const fence = "`".repeat(Math.max(3, ...(shown.match(/`+/g) || []).map((s) => s.length + 1)));
    const note = entry?.output && full === null
      ? "正在读取完整输出"
      : entry?.output && full === false
        ? "完整输出读取失败，下面是末尾 2000 字符"
        : text.length > SHOWN_CHARS
          ? `共 ${text.length} 字符，这里显示末尾 ${SHOWN_CHARS} 字符，复制会得到全部`
          : null;
    // 空间够时输出框占满剩余高度、自己滚；太矮时整栏一起滚，只有一层滚动。
    const roomy = (this.size?.height || 900) >= 560;

    const head = h_flex()
      .flex_none()
      .min_h(52)
      .px(20)
      .py(10)
      .gap(10)
      .items_center()
      .border_b_1()
      .border_color(t.border)
      .when(!this.wide(), (el) => el.child(iconButton("back", "chevron-left", "返回列表（Esc）", (_e, cx) => { this.selected = null; cx.notify(); }, t)))
      .child(toggle(`on-${key}`, job.enabled !== false, job.enabled !== false ? "暂停（空格）" : "启用（空格）", (_e, cx) => this.toggleJob(item, cx), t))
      .child(div().flex_1().min_w(0).truncate().text_size(15).font_semibold().text_color(t.foreground).child(job.name || job.id))
      .children(
        this.confirmDel === key
          ? [
              div().text_size(12).text_color(t.muted).child("连同执行记录一起删除？"),
              button("del-no", "取消", (_e, cx) => { this.confirmDel = null; cx.notify(); }, t),
              button("del-yes", "删除", (_e, cx) => this.remove(item, cx), t, { kind: "danger" }),
            ]
          : [
              iconButton("dup", "copy", "复制成新任务", (_e, cx) => this.duplicate(item, cx), t),
              iconButton("del", "trash", "删除", (_e, cx) => { this.confirmDel = key; cx.notify(); }, t, { danger: true }),
              button("edit", "编辑", (_e, cx) => this.openForm({ edit: { ...job, _machine: src.machine } }, cx), t, { tip: "E" }),
              button("run", running ? "执行中" : "立即执行", (_e, cx) => this.runNow(item, cx), t, { icon: "play", busy: running, tip: "R" }),
            ]
      );

    const command = h_flex()
      .flex_none()
      .w_full()
      .items_start()
      .gap(6)
      .pl(12)
      .pr(6)
      .py(6)
      .rounded(8)
      .bg(t.background)
      .border_1()
      .border_color(t.border)
      .child(div().flex_1().min_w(0).py(5).whitespace_normal().max_h(118).overflow_hidden().text_size(12).text_color(t.foreground).when(a.type !== "prompt", (el) => el.font_family(mono)).child(what || "—"))
      .child(iconButton("copy-cmd", this.copied === `cmd:${key}` ? "check" : "copy", this.copied === `cmd:${key}` ? "已复制" : "复制", (_e, cx) => this.copy(`cmd:${key}`, what || "", cx), t));

    const runs = h_flex()
      .flex_none()
      .w_full()
      .flex_wrap()
      .gap(4)
      .children(
        hist.map((h) => {
          const on = h === entry;
          const color = h.status === "ok" ? t.done : h.status === "err" ? t.blocked : t.dim;
          return h_flex()
            .id(`run-${h.ts}`)
            .h(24)
            .px(8)
            .gap(6)
            .items_center()
            .rounded(6)
            .cursor_pointer()
            .text_size(11.5)
            .bg(on ? t.selected : t.canvas)
            .text_color(on ? t.foreground : t.muted)
            .tooltip(`${fmtTime(h.ts)}，${h.status === "ok" ? "成功" : h.status === "err" ? "失败" : "跳过"}，用时 ${fmtDur(h.duration_ms)}${h.forced ? "，手动执行" : ""}`)
            .hover((s) => s.bg(on ? t.selected : t.hover).text_color(t.foreground))
            .on_click((_e, cx) => { this.pickedRun[key] = h.ts; this.loadOutput(cx); cx.notify(); })
            .child(div().size(6).rounded_full().bg(color))
            .child(ago(h.ts));
        })
      );

    const output = entry
      ? v_flex()
          .w_full()
          .min_h(0)
          .gap(8)
          .when(roomy, (el) => el.flex_1())
          .child(
            h_flex()
              .flex_none()
              .gap(8)
              .items_center()
              .child(
                div()
                  .flex_1()
                  .min_w(0)
                  .truncate()
                  .text_size(12)
                  .text_color(entry.status === "err" ? t.blocked : t.muted)
                  .child(`${entry.status === "err" ? "失败" : entry.status === "skip" ? "跳过" : "成功"}，${fmtTime(entry.ts)}，用时 ${fmtDur(entry.duration_ms)}${entry.forced ? "，手动执行" : ""}`)
              )
              .when(Boolean(report), (el) => el.child(button("report", "打开报告", () => this.openReport(report, job.name || "报告"), t, { icon: "external" })))
              .when(Boolean(text), (el) =>
                el.child(button("copy-out", this.copied === `out:${key}` ? "已复制" : "复制输出", (_e, cx) => this.copy(`out:${key}`, text, cx), t, { icon: this.copied === `out:${key}` ? "check" : "copy" }))
              )
          )
          .when(Boolean(note), (el) => el.child(div().flex_none().text_size(11.5).text_color(t.muted).child(note)))
          .child(
            div()
              .id(`out-${key}-${entry.ts}`)
              .w_full()
              .when(roomy, (el) => el.flex_1().min_h(0).overflow_y_scrollbar())
              .child(
                div()
                  .w_full()
                  .text_size(12)
                  .text_color(t.foreground)
                  .font_family(mono)
                  .child(shown ? TextView.markdown(`txt-${key}-${entry.ts}-${shown.length}`, `${fence}\n${shown}\n${fence}`).selectable() : div().text_color(t.muted).child("这次没有输出"))
              )
          )
      : div().text_size(12.5).text_color(t.muted).child(running ? "正在执行，结果会显示在这里" : "还没跑过。点「立即执行」试一次，结果会显示在这里");

    const body = v_flex()
      .w_full()
      .px(20)
      .py(16)
      .gap(16)
      .child(this.facts(item, t))
      .child(command)
      .when(hist.length > 1, (el) => el.child(runs))
      .child(output);

    return v_flex()
      .size_full()
      .min_h(0)
      .child(head)
      .child(
        roomy
          ? body.flex_1().min_h(0)
          : div().id("detail-scroll").flex_1().min_h(0).w_full().overflow_y_scrollbar().child(body)
      );
  }

  logPane(t) {
    const { machine, lines, loading, error } = this.log;
    const mono = settings().font_family || "JetBrains Mono";
    return v_flex()
      .size_full()
      .min_h(0)
      .child(
        h_flex()
          .flex_none()
          .h(52)
          .px(20)
          .gap(8)
          .items_center()
          .border_b_1()
          .border_color(t.border)
          .child(div().flex_1().text_size(15).font_semibold().text_color(t.foreground).child(`${machineLabel(machine)}的引擎日志`))
          .child(iconButton("log-refresh", "refresh", "刷新", (_e, cx) => { this.loadLog(cx); cx.notify(); }, t, { spinning: loading }))
          .child(button("log-restart", this.restarting ? "重启中" : "重启引擎", (_e, cx) => this.restartEngine(machine, cx), t, { busy: Boolean(this.restarting) }))
          .child(iconButton("log-close", "x", "关闭（Esc）", (_e, cx) => { this.log = null; cx.notify(); }, t))
      )
      .child(
        div()
          .id("log-scroll")
          .flex_1()
          .min_h(0)
          .w_full()
          .overflow_y_scrollbar()
          .child(
            v_flex()
              .w_full()
              .px(20)
              .py(14)
              .gap(3)
              .font_family(mono)
              .text_size(12)
              .children(
                error
                  ? [div().text_color(t.blocked).whitespace_normal().child(`读取失败：${error}`)]
                  : lines.length
                    ? [...lines].reverse().map((line, i) => div().id(`log-${i}`).whitespace_normal().text_color(/-> err|failed/.test(line) ? t.blocked : t.muted).child(line))
                    : [div().text_color(t.muted).child(loading ? "读取中" : "还没有日志")]
              )
          )
      );
  }

  welcome(t) {
    return v_flex()
      .size_full()
      .items_center()
      .justify_center()
      .p(24)
      .child(
        v_flex()
          .w_full()
          .max_w(440)
          .gap(14)
          .child(div().text_size(15).font_semibold().text_color(t.foreground).child("到点自动做一件事"))
          .child(
            v_flex().w_full().rounded(10).border_1().border_color(t.border).overflow_hidden().children(
              TEMPLATES.map(([icon, title, desc, preset], i) =>
                h_flex()
                  .id(`tpl-${i}`)
                  .px(14)
                  .py(12)
                  .gap(12)
                  .items_center()
                  .cursor_pointer()
                  .bg(t.surface)
                  .when(i > 0, (el) => el.border_t_1().border_color(t.border))
                  .hover((s) => s.bg(t.hover))
                  .on_click((_e, cx) => this.openForm({ preset }, cx))
                  .child(svg(ICON(icon)).size(16).flex_none().text_color(t.muted))
                  .child(
                    v_flex()
                      .flex_1()
                      .min_w(0)
                      .gap(2)
                      .child(div().text_size(13).font_medium().text_color(t.foreground).child(title))
                      .child(div().text_size(12).text_color(t.muted).child(desc))
                  )
                  .child(svg(ICON("chevron-right")).size(13).flex_none().text_color(t.dim))
              )
            )
          )
      );
  }

  render() {
    const t = theme();
    if (this.isGuide) return renderGuideDialog(this, t);
    const wide = this.wide();
    const item = this.find(this.selected);
    const empty = this.loaded && !this.all().length;
    const right = this.form
      ? renderForm(this, t)
      : this.log
        ? this.logPane(t)
        : item
          ? this.detailPane(item, t)
          : wide
            ? empty
              ? this.welcome(t)
              : div()
            : null;
    return h_flex()
      .id("root")
      .size_full()
      .items_stretch()
      .bg(t.canvas)
      .track_focus(this.handle)
      .on_key_down((e, cx) => this.onKey(e, cx))
      .on_size_change((size, cx) => {
        const z = settings().zoom || 1;
        this.size = { width: size.width / z, height: size.height / z };
        cx.notify();
      })
      .when(wide || !right, (el) =>
        el.child(
          (wide
            ? this.listPane(t).w(Math.round(Math.max(320, Math.min(440, (this.size?.width || 1200) * 0.34)))).flex_none().border_r_1().border_color(t.border)
            : this.listPane(t).flex_1().min_w(0))
        )
      )
      .when(Boolean(right), (el) => el.child(div().flex_1().min_w(0).h_full().child(right)));
  }
}
