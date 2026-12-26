// Shared Memory — Obsidian native panel for Herdr's Alma-style memory store (`herdr-mem`).
import { View, div } from "gpui-kit";
import { v_flex, h_flex, InputState, Input } from "gpui-base";
import { appHome, checking, exec, notify, panes, run, setShared, shared, spaces, theme, window } from "herdr";

const MEMORY_SUMMARY_KEY = "memory.summary";
const kids = (arr) => arr.filter((x) => x !== null && x !== undefined && x !== false);

function withAlpha(hex, alphaHex) {
  const s = String(hex || "").trim();
  return /^#[0-9a-fA-F]{6}$/.test(s) ? `${s}${alphaHex}` : s;
}

function activeCwd() {
  const sp = spaces().find((s) => s.active);
  if (!sp) return "";
  const tab = sp.tabs?.find((tb) => tb.active) ?? sp.tabs?.[0];
  const pane = tab
    ? panes().find((p) => p.tab === tab.id && p.focused) ?? panes().find((p) => p.tab === tab.id)
    : null;
  return pane?.cwd || sp.folder || "";
}

function shortDate(iso) {
  const s = String(iso || "");
  if (!s) return "";
  return s.slice(0, 16).replace("T", " ");
}

function scopeLabel(m) {
  if (m.scope === "project") return m.project_label ? `项目 · ${m.project_label}` : "项目";
  if (m.scope === "bot") return m.bot_id ? `Bot · ${m.bot_id}` : "Bot";
  return "全局";
}

function reasonLabel(r) {
  const map = {
    manual: "手动归档",
    exact_dup: "精确去重",
    expired: "临时过期",
  };
  return map[r] || r || "归档";
}

export default class MemoryPanel extends View {
  init(_props, cx) {
    this.data = null;
    this.loading = true;
    this.busy = false;
    this.catchupRunning = false;
    this.tab = "memories"; // memories | cards | files | archive
    this.addScope = "project"; // project | global
    this.addDurability = "permanent"; // permanent | temporary
    this.error = "";
    this.notice = "";
    this.lastCwd = activeCwd();

    this.memInput = InputState.new({ placeholder: "记一条长期共享记忆…" });
    this.noteInput = InputState.new({ placeholder: "给今日笔记追加一句…" });

    if (checking()) return;
    this.refresh(cx);
    // Alma-style wake/startup catch-up for 03:00 Memory Sleep
    cx.timer.after(5000, (cx) => {
      if (window()?.visible === false) return;
      this.maybeCatchupSleep(cx);
    });
    cx.timer.every(30 * 60 * 1000, (cx) => {
      if (window()?.visible === false) return;
      this.maybeCatchupSleep(cx);
    });
    cx.timer.every(8000, (cx) => {
      if (window()?.visible === false) return;
      const cwd = activeCwd();
      if (cwd !== this.lastCwd) {
        this.lastCwd = cwd;
        this.refresh(cx);
      }
    });
  }

  maybeCatchupSleep(cx) {
    if (this.catchupRunning) return;
    this.catchupRunning = true;
    cx.spawn(async (cx) => {
      try {
        const r = await exec(
          this.cliPath(),
          ["sleep", "--dream", "--trigger", "catchup", "--if-due", "--json"],
          { timeout: 180000 },
        );
        if (r.code !== 0) return;
        const parsed = JSON.parse(r.stdout || "{}");
        if (!parsed?.skipped) {
          const added = Number(parsed?.llm_added || 0);
          const merged = Number(parsed?.llm_merged || 0);
          const body = `提炼 +${added} / 合并 ${merged}`;
          notify({ title: "夜间记忆整理完成", body, level: "info" });
          await this.refreshNow();
          cx.notify();
        }
      } catch (_e) {
        // Silent background catch-up; errors are recorded in memory_sleep_runs
      } finally {
        this.catchupRunning = false;
      }
    });
  }

  cliPath() {
    return `${appHome()}/memory/herdr-mem`;
  }

  publishSummary(bundle) {
    const stats = bundle?.stats || {};
    const next = {
      total: Number(stats.memories?.total || 0),
      pendingProposals: Number(stats.projectCards?.pendingProposals || 0),
    };
    const prev = shared(MEMORY_SUMMARY_KEY);
    if (prev && prev.total === next.total && prev.pendingProposals === next.pendingProposals) return;
    setShared(MEMORY_SUMMARY_KEY, next);
  }

  refresh(cx) {
    const cwd = activeCwd();
    this.lastCwd = cwd;
    cx.spawn(async (cx) => {
      try {
        const args = ["bundle", "--json"];
        if (cwd) args.push("--cwd", cwd);
        const r = await exec(this.cliPath(), args, { timeout: 10000 });
        if (r.code !== 0) {
          throw new Error(String(r.stderr || r.stdout || `退出码 ${r.code}`).trim());
        }
        const parsed = JSON.parse(r.stdout || "{}");
        this.data = parsed;
        this.error = "";
        this.publishSummary(parsed);
      } catch (e) {
        this.error = String(e?.message ?? e);
      } finally {
        this.loading = false;
        cx.notify();
      }
    });
  }

  runCli(cx, args, successMsg, { clearMem = false, clearNote = false, timeout = 12000 } = {}) {
    if (this.busy) return;
    this.busy = true;
    this.notice = "";
    this.error = "";
    try {
      cx.notify();
      cx.spawn(async (cx) => {
        try {
          const r = await exec(this.cliPath(), [...args, "--json"], { timeout });
          if (r.code !== 0) {
            throw new Error(String(r.stderr || r.stdout || `退出码 ${r.code}`).trim());
          }
          if (clearMem) this.memInput.set_value("");
          if (clearNote) this.noteInput.set_value("");
          if (successMsg) {
            this.notice = successMsg;
            notify({ title: successMsg, body: "", level: "info" });
          }
          await this.refreshNow();
        } catch (e) {
          const msg = String(e?.message ?? e);
          this.error = msg;
          notify({ title: "记忆操作失败", body: msg.slice(0, 180), level: "error" });
        } finally {
          this.busy = false;
          cx.notify();
        }
      });
    } catch (e) {
      this.busy = false;
      throw e;
    }
  }

  async refreshNow() {
    const cwd = activeCwd();
    this.lastCwd = cwd;
    const args = ["bundle", "--json"];
    if (cwd) args.push("--cwd", cwd);
    const r = await exec(this.cliPath(), args, { timeout: 10000 });
    if (r.code !== 0) {
      throw new Error(String(r.stderr || r.stdout || `退出码 ${r.code}`).trim());
    }
    const parsed = JSON.parse(r.stdout || "{}");
    this.data = parsed;
    this.publishSummary(parsed);
  }

  openDir(cx) {
    const root = this.data?.stats?.root || `${appHome()}/memory`;
    cx.spawn(async () => {
      await exec("open", [root]).catch(() => {});
    });
  }

  openFullTab() {
    const pane = panes().find((p) => p.mod === "memory" && p.tab);
    const inActiveTab = pane && spaces().some((s) => (s.tabs || []).some((tb) => tb.id === pane.tab && tb.active));
    if (pane && !inActiveTab) {
      const owner = spaces().find((s) => (s.tabs || []).some((tb) => tb.id === pane.tab));
      if (owner && !owner.active) run("space.select", { id: owner.id });
      run("tab.select", { id: pane.tab });
    } else {
      run("tab.new", { name: "共享记忆", mod: "memory" });
    }
  }

  render() {
    const t = theme();
    const d = this.data;
    const stats = d?.stats || {};
    const totalMem = Number(stats.memories?.total || 0);
    const totalCards = Number(stats.projectCards?.total || 0);
    const pendingProposals = Number(stats.projectCards?.pendingProposals || 0);
    const archiveCount = Number(stats.archiveCount || 0);
    const lastSleep = stats.lastSleep || null;
    const sleepLine = lastSleep
      ? `上次整理：${shortDate(lastSleep.started_at)} · 去重 ${lastSleep.archived_exact || 0} / 过期 ${lastSleep.archived_expired || 0} / 提炼 +${lastSleep.llm_added || 0} / 合并 ${lastSleep.llm_merged || 0} · 每日 03:00 自动整理`
      : "每日 03:00 自动整理（错开会自动补跑）";
    const curProject = d?.project || "";

    const btn = (id, label, primary, onClick, disabled = false, danger = false) =>
      div()
        .id(id)
        .h(26)
        .px(9)
        .rounded(6)
        .border_1()
        .flex()
        .flex_none()
        .items_center()
        .justify_center()
        .text_size(11)
        .font_medium()
        .bg(
          primary
            ? disabled ? t.raised : t.accent
            : danger ? withAlpha(t.blocked, "14") : t.raised,
        )
        .border_color(
          primary
            ? disabled ? t.border : t.accent
            : danger ? withAlpha(t.blocked, "55") : t.border,
        )
        .text_color(
          primary
            ? disabled ? t.dim : t.accent_foreground
            : danger ? t.blocked : disabled ? t.dim : t.foreground,
        )
        .when(!disabled, (el) =>
          el.cursor_pointer().hover((s) => s.bg(primary ? t.solid : danger ? withAlpha(t.blocked, "26") : t.hover)),
        )
        .when(!disabled, (el) => el.on_click((_e, cx) => onClick(cx)))
        .child(label);

    const cardBox = (children, accentBorder = null) =>
      v_flex()
        .w_full()
        .p(10)
        .gap(6)
        .rounded(8)
        .bg(t.surface)
        .border_1()
        .border_color(accentBorder || t.border)
        .children(kids(children));

    const emptyBox = (text) =>
      div()
        .w_full()
        .px(12)
        .py(20)
        .rounded(8)
        .bg(t.surface)
        .border_1()
        .border_color(t.border)
        .text_size(11.5)
        .text_color(t.dim)
        .text_center()
        .child(text);

    const renderCardsTab = () => {
      const cards = d?.cards || [];
      if (!cards.length) {
        return emptyBox("暂无项目卡片。可由 Agent 用 herdr-mem card propose 提议，或你在终端用 herdr-mem card set 创建。");
      }
      return v_flex().w_full().gap(8).children(
        cards.map((c) => {
          const isCur = Boolean(curProject && c.project === curProject);
          const prop = c.proposal;
          const pins = c.pins || [];
          return cardBox(
            [
              h_flex().w_full().items_center().justify_between().gap(6).children(kids([
                h_flex().gap(6).items_center().min_w(0).children(kids([
                  div().text_size(12.5).font_semibold().text_color(t.foreground).truncate().child(c.label || c.project),
                  isCur
                    ? div()
                        .px(5)
                        .h(16)
                        .rounded(4)
                        .flex()
                        .items_center()
                        .bg(withAlpha(t.accent, "20"))
                        .text_size(9.5)
                        .text_color(t.accent)
                        .child("当前项目")
                    : null,
                ])),
                prop
                  ? div()
                      .px(6)
                      .h(17)
                      .rounded(4)
                      .flex()
                      .items_center()
                      .bg(withAlpha(t.working, "22"))
                      .text_size(9.5)
                      .font_medium()
                      .text_color(t.working)
                      .child("待确认提议")
                  : null,
              ])),
              c.brief ? div().text_size(11.5).text_color(t.muted).child(`定位：${c.brief}`) : null,
              c.focus ? div().text_size(11.5).text_color(t.foreground).child(`主线：${c.focus}`) : null,
              div().text_size(9.5).text_color(t.dim).child(c.project),
              pins.length > 0
                ? v_flex().gap(3).pt(2).children([
                    div().text_size(10).text_color(t.dim).child(`置顶引用（${pins.length}）`),
                    ...pins.map((p) =>
                      div().text_size(10.5).text_color(t.muted).child(`• ${p.label || p.uri} → ${p.uri}`),
                    ),
                  ])
                : null,
              prop
                ? v_flex()
                    .w_full()
                    .p(8)
                    .gap(5)
                    .rounded(6)
                    .bg(withAlpha(t.working, "12"))
                    .border_1()
                    .border_color(withAlpha(t.working, "44"))
                    .children(
                      kids([
                        div().text_size(10.5).font_medium().text_color(t.working).child(`Agent 提议更新（原因：${prop.reason || "无"}）`),
                        prop.brief ? div().text_size(11).text_color(t.foreground).child(`新定位：${prop.brief}`) : null,
                        prop.focus ? div().text_size(11).text_color(t.foreground).child(`新主线：${prop.focus}`) : null,
                        h_flex().gap(6).pt(2).children([
                          btn(
                            `card-ok-${c.label}`,
                            "确认采纳",
                            true,
                            (cx) => this.runCli(cx, ["card", "confirm", "--project", c.project], "已确认更新项目卡片"),
                            this.busy,
                          ),
                          btn(
                            `card-no-${c.label}`,
                            "驳回",
                            false,
                            (cx) => this.runCli(cx, ["card", "reject", "--project", c.project], "已驳回提议"),
                            this.busy,
                            true,
                          ),
                        ]),
                      ]),
                    )
                : null,
            ],
            prop ? withAlpha(t.working, "66") : isCur ? withAlpha(t.accent, "55") : null,
          );
        }),
      );
    };

    const renderFilesTab = () => {
      const user = d?.user || {};
      const gmem = d?.globalMemory || {};
      const today = d?.todayNote || {};
      const yday = d?.yesterdayNote || {};
      const people = d?.people || [];

      const fileBlock = (title, sub, content) =>
        cardBox([
          h_flex().w_full().items_center().justify_between().gap(6).children([
            div().text_size(11.5).font_semibold().text_color(t.foreground).child(title),
            div().text_size(9.5).text_color(t.dim).truncate().child(sub || ""),
          ]),
          div()
            .w_full()
            .p(8)
            .rounded(6)
            .bg(t.background)
            .border_1()
            .border_color(t.border)
            .text_size(11)
            .text_color(content?.trim() ? t.muted : t.dim)
            .child(content?.trim() || "（空）"),
        ]);

      return v_flex().w_full().gap(8).children(
        kids([
          cardBox([
            div()
              .w_full()
              .h(30)
              .px(8)
              .rounded(6)
              .bg(t.background)
              .border_1()
              .border_color(t.border)
              .flex()
              .items_center()
              .child(Input.new(this.noteInput).w_full().text_size(12).text_color(t.foreground)),
            h_flex().w_full().justify_between().items_center().children([
              div().text_size(10).text_color(t.dim).child(`追加到今日共享笔记（${today.date || ""}）`),
              btn(
                "note-append-btn",
                "追加",
                true,
                (cx) => {
                  const text = this.noteInput.value().trim();
                  if (!text) return;
                  this.runCli(cx, ["note", "--append", text], "已追加到今日笔记", { clearNote: true });
                },
                this.busy,
              ),
            ]),
          ]),
          fileBlock(`USER.md (${user.source === "workspace" ? "工作区覆盖" : "全局"})`, user.path, user.content),
          fileBlock("全局 MEMORY.md", gmem.path, gmem.content),
          fileBlock(`今日笔记 (${today.date || ""})`, today.path, today.content),
          yday.content?.trim() ? fileBlock(`昨日笔记 (${yday.date || ""})`, yday.path, yday.content) : null,
          people.length > 0
            ? cardBox([
                div().text_size(11.5).font_semibold().text_color(t.foreground).child(`人物档案 · ${people.length}`),
                ...people.map((p) =>
                  div().text_size(11).text_color(t.muted).child(`• ${p.name}：${(p.preview || "").replace(/\s+/g, " ").slice(0, 80)}`),
                ),
              ])
            : null,
        ]),
      );
    };

    const renderArchiveTab = () => {
      const arch = d?.archive || [];
      if (!arch.length) {
        return emptyBox("归档表为空。手动归档、去重或过期的记忆会暂时保留在这里，可随时恢复。");
      }
      return v_flex().w_full().gap(7).children(
        arch.map((a) =>
          cardBox([
            h_flex().w_full().items_center().justify_between().gap(6).children([
              h_flex().gap(6).items_center().children([
                div()
                  .px(6)
                  .h(17)
                  .rounded(4)
                  .flex()
                  .items_center()
                  .bg(t.raised)
                  .text_size(9.5)
                  .text_color(t.muted)
                  .child(reasonLabel(a.reason)),
                div().text_size(9.5).text_color(t.dim).child(shortDate(a.archived_at)),
              ]),
              btn(
                `res-${a.id}`,
                "恢复",
                false,
                (cx) => this.runCli(cx, ["restore", a.id], "已恢复记忆"),
                this.busy,
              ),
            ]),
            div().text_size(11.5).text_color(t.muted).child(a.content),
          ]),
        ),
      );
    };

    const navTab = (id, label, count = 0, warn = false) => {
      const active = this.tab === id;
      return h_flex()
        .id(`mtab-${id}`)
        .flex_1()
        .h(28)
        .rounded(6)
        .gap(4)
        .items_center()
        .justify_center()
        .text_size(11.5)
        .font_medium()
        .cursor_pointer()
        .when(active, (el) => el.bg(t.selected))
        .text_color(active ? t.foreground : t.muted)
        .when(!active, (el) => el.hover((s) => s.bg(t.hover).text_color(t.foreground)))
        .on_click((_e, cx) => {
          this.tab = id;
          cx.notify();
        })
        .children(
          kids([
            div().child(label),
            count > 0
              ? div()
                  .px(4)
                  .h(14)
                  .rounded(7)
                  .flex()
                  .items_center()
                  .bg(warn ? withAlpha(t.working, "26") : t.raised)
                  .text_size(9.5)
                  .text_color(warn ? t.working : t.dim)
                  .child(String(count))
              : null,
          ]),
        );
    };

    // Wire scope/durability chips with cx.notify cleanly via direct re-render override
    const renderTabBody = () => {
      if (this.loading && !d) return emptyBox("正在读取共享记忆库…");
      if (this.tab === "cards") return renderCardsTab();
      if (this.tab === "files") return renderFilesTab();
      if (this.tab === "archive") return renderArchiveTab();
      const memories = d?.memories || [];
      return v_flex().w_full().gap(10).children(
        kids([
          cardBox([
            div()
              .w_full()
              .h(30)
              .px(8)
              .rounded(6)
              .bg(t.background)
              .border_1()
              .border_color(t.border)
              .flex()
              .items_center()
              .child(Input.new(this.memInput).w_full().text_size(12).text_color(t.foreground)),
            h_flex().w_full().items_center().justify_between().gap(6).flex_wrap().children([
              h_flex().gap(5).items_center().flex_wrap().children([
                div()
                  .id("sc-proj-n")
                  .h(24)
                  .px(8)
                  .rounded(6)
                  .border_1()
                  .flex()
                  .items_center()
                  .text_size(10.5)
                  .cursor_pointer()
                  .bg(this.addScope === "project" ? withAlpha(t.accent, "20") : t.background)
                  .border_color(this.addScope === "project" ? t.accent : t.border)
                  .text_color(this.addScope === "project" ? t.accent : t.muted)
                  .on_click((_e, cx) => {
                    this.addScope = "project";
                    cx.notify();
                  })
                  .child(d?.projectLabel ? `本项目 (${d.projectLabel})` : "本项目"),
                div()
                  .id("sc-glob-n")
                  .h(24)
                  .px(8)
                  .rounded(6)
                  .border_1()
                  .flex()
                  .items_center()
                  .text_size(10.5)
                  .cursor_pointer()
                  .bg(this.addScope === "global" ? withAlpha(t.accent, "20") : t.background)
                  .border_color(this.addScope === "global" ? t.accent : t.border)
                  .text_color(this.addScope === "global" ? t.accent : t.muted)
                  .on_click((_e, cx) => {
                    this.addScope = "global";
                    cx.notify();
                  })
                  .child("全局"),
                div()
                  .id("dur-perm-n")
                  .h(24)
                  .px(8)
                  .rounded(6)
                  .border_1()
                  .flex()
                  .items_center()
                  .text_size(10.5)
                  .cursor_pointer()
                  .bg(this.addDurability === "permanent" ? withAlpha(t.accent, "20") : t.background)
                  .border_color(this.addDurability === "permanent" ? t.accent : t.border)
                  .text_color(this.addDurability === "permanent" ? t.accent : t.muted)
                  .on_click((_e, cx) => {
                    this.addDurability = "permanent";
                    cx.notify();
                  })
                  .child("永久"),
                div()
                  .id("dur-temp-n")
                  .h(24)
                  .px(8)
                  .rounded(6)
                  .border_1()
                  .flex()
                  .items_center()
                  .text_size(10.5)
                  .cursor_pointer()
                  .bg(this.addDurability === "temporary" ? withAlpha(t.accent, "20") : t.background)
                  .border_color(this.addDurability === "temporary" ? t.accent : t.border)
                  .text_color(this.addDurability === "temporary" ? t.accent : t.muted)
                  .on_click((_e, cx) => {
                    this.addDurability = "temporary";
                    cx.notify();
                  })
                  .child("临时"),
              ]),
              btn(
                "mem-add-btn-n",
                this.busy ? "写入中…" : "写入",
                true,
                (cx) => {
                  const text = this.memInput.value().trim();
                  if (!text) return;
                  const args = ["add", text];
                  if (this.addScope === "project" && d?.cwd) args.push("--cwd", d.cwd);
                  if (this.addScope === "global") args.push("--scope", "global");
                  if (this.addDurability === "temporary") args.push("--temporary");
                  else args.push("--permanent");
                  this.runCli(cx, args, "已写入共享记忆", { clearMem: true });
                },
                this.busy,
              ),
            ]),
          ]),
          memories.length
            ? v_flex().w_full().gap(7).children(
                memories.map((m) => {
                  const meta = m.metadata || {};
                  const isTemp = meta.durability === "temporary";
                  const isCurProj = Boolean(curProject && m.project === curProject);
                  return cardBox(
                    [
                      h_flex().w_full().items_center().justify_between().gap(6).children([
                        h_flex().gap(5).items_center().flex_wrap().min_w(0).children([
                          div()
                            .px(6)
                            .h(17)
                            .rounded(4)
                            .flex()
                            .items_center()
                            .bg(isCurProj ? withAlpha(t.accent, "20") : t.raised)
                            .text_size(9.5)
                            .font_medium()
                            .text_color(isCurProj ? t.accent : t.muted)
                            .child(scopeLabel(m)),
                          div()
                            .px(5)
                            .h(17)
                            .rounded(4)
                            .flex()
                            .items_center()
                            .bg(isTemp ? withAlpha(t.working, "1C") : withAlpha(t.done, "1A"))
                            .text_size(9.5)
                            .text_color(isTemp ? t.working : t.done)
                            .child(isTemp ? "临时" : "永久"),
                          div()
                            .text_size(9.5)
                            .text_color(t.dim)
                            .child(`★${meta.importance ?? 3} · 命中 ${meta.accessCount ?? 0}`),
                        ]),
                        btn(
                          `mem-rm-${m.id}`,
                          "归档",
                          false,
                          (cx) => this.runCli(cx, ["rm", m.id], "已移入归档"),
                          this.busy,
                          true,
                        ),
                      ]),
                      div().text_size(12).text_color(t.foreground).child(m.content),
                      div().text_size(9.5).text_color(t.dim).child(`${m.id} · ${shortDate(m.updated_at)}`),
                    ],
                    isCurProj ? withAlpha(t.accent, "55") : null,
                  );
                }),
              )
            : emptyBox("暂无结构化记忆，在上方输入一条试试。"),
        ]),
      );
    };

    return v_flex()
      .size_full()
      .bg(t.background)
      .children(
        kids([
          v_flex()
            .w_full()
            .p(12)
            .gap(8)
            .border_b(1)
            .border_color(t.border)
            .bg(t.chrome)
            .children(
              kids([
                h_flex().w_full().items_center().justify_between().gap(8).children([
                  h_flex().gap(8).items_center().min_w(0).children([
                    div().text_size(14).font_semibold().text_color(t.foreground).child("共享记忆"),
                    div()
                      .px(6)
                      .h(18)
                      .rounded(999)
                      .flex()
                      .items_center()
                      .bg(t.raised)
                      .text_size(10)
                      .text_color(t.muted)
                      .child(`记忆 ${totalMem} · 卡片 ${totalCards}`),
                  ]),
                  h_flex().gap(5).flex_none().children([
                    btn("mem-dream", this.busy ? "整理中…" : "做梦", false, (cx) => this.runCli(cx, ["sleep", "--dream"], "已完成夜间记忆整理", { timeout: 180000 }), this.busy),
                    btn("mem-sleep", "整理", false, (cx) => this.runCli(cx, ["sleep"], "已完成记忆整理"), this.busy),
                    btn("mem-refresh", "刷新", false, (cx) => this.refresh(cx), this.busy),
                    btn("mem-dir", "目录", false, (cx) => this.openDir(cx)),
                    btn("mem-full", "全屏", false, () => this.openFullTab()),
                  ]),
                ]),
                div().text_size(10).text_color(t.dim).truncate().child(sleepLine),
                h_flex()
                  .w_full()
                  .p(2)
                  .gap(2)
                  .rounded(8)
                  .bg(t.background)
                  .border_1()
                  .border_color(t.border)
                  .children([
                    navTab("memories", "记忆", totalMem),
                    navTab("cards", "卡片", pendingProposals > 0 ? pendingProposals : totalCards, pendingProposals > 0),
                    navTab("files", "文件"),
                    navTab("archive", "归档", archiveCount),
                  ]),
              ]),
            ),
          v_flex()
            .flex_1()
            .min_h(0)
            .overflow_y_scrollbar()
            .p(12)
            .gap(8)
            .children(
              kids([
                this.error
                  ? div()
                      .w_full()
                      .px(10)
                      .py(7)
                      .rounded(7)
                      .bg(withAlpha(t.blocked, "14"))
                      .border_1()
                      .border_color(withAlpha(t.blocked, "44"))
                      .text_size(11)
                      .text_color(t.blocked)
                      .child(`错误：${this.error}`)
                  : null,
                this.notice
                  ? div()
                      .w_full()
                      .px(10)
                      .py(6)
                      .rounded(7)
                      .bg(withAlpha(t.done, "14"))
                      .border_1()
                      .border_color(withAlpha(t.done, "40"))
                      .text_size(11)
                      .text_color(t.done)
                      .child(this.notice)
                  : null,
                renderTabBody(),
              ]),
            ),
        ]),
      );
  }
}
