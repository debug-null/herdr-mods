// Global Notification Center:
// - default (ctrl) mode: invisible 0x0 floating collector persisting alerts across
//   scheduled jobs, Bot tasks/decisions, and Agent status transitions, syncing the
//   topbar Bell summary and macOS Dock badge.
// - panel mode: rounded dialog inbox with live triage + persistent history.

import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import {
  agents,
  appHome,
  checking,
  closeOverlay,
  exec,
  focused,
  nextCommand,
  openOverlay,
  props,
  readTextFile,
  run,
  setBadge,
  setShared,
  shared,
  terminals,
  theme,
  window,
  writeTextFile,
} from "herdr";
import {
  MAX_FEED_ITEMS,
  NOTIF_ACTION_KEY,
  NOTIF_PUSH_KEY,
  NOTIF_SUMMARY_KEY,
  cleanPreviewText,
  deriveLiveItems,
  filterFeedItems,
  formatRelativeTime,
  mergeFeedItems,
  summarizeNotifications,
} from "./helpers.js";

const STORE_FILE = () => `${appHome()}/data/notifications.json`;
const SCHED_JOBS_FILE = () => `${appHome()}/sched/jobs.json`;
const SCHED_STATE_FILE = () => `${appHome()}/sched/state.json`;
const BOT_CLI = () => `${appHome()}/bots/bot`;
const shQuote = (v) => `'${String(v ?? "").replace(/'/g, `'\\''`)}'`;

const FILTERS = [
  ["all", "全部"],
  ["urgent", "待处理"],
  ["sched", "定时任务"],
  ["agent", "Bot / Agent"],
];

function hexWithAlpha(hex, alphaHex) {
  const s = String(hex || "").trim();
  return /^#[0-9a-fA-F]{6}$/.test(s) ? `${s}${alphaHex}` : s;
}

function sourceLabel(source) {
  if (source === "sched") return "定时";
  if (source === "bot") return "Bot";
  return "Agent";
}

function levelColor(level, t) {
  if (level === "urgent") return t.blocked;
  if (level === "done") return t.done;
  return t.accent;
}

function isLookingAt(agent) {
  if (!window()?.active) return false;
  return focused()?.tab === agent.tab;
}

export default class NotificationsMod extends View {
  init(_p, cx) {
    const p = props() ?? {};
    this.mode = p.mode || "ctrl";

    if (this.mode === "panel") {
      this.handle = cx.focus_handle();
      this.filter = "all";
      this.shown = false;
      this.hot = null;
      if (checking()) return;
      this.handle.focus();
      cx.timer.after(16, (cx) => {
        this.shown = true;
        cx.notify();
      });
      cx.timer.every(30000, (cx) => cx.notify());
      return;
    }

    // ctrl mode: persistent collector & badge publisher
    this.items = [];
    this.seenAgents = new Map(agents().map((a) => [a.address, a.status]));
    this.seenSchedRuns = new Map();
    this._schedSeeded = false;
    this._botVersion = shared("bots.version") || 0;
    this._lastPushSeq = 0;
    this._lastActionSeq = 0;
    this._overlayId = null;
    this._persisting = false;
    this._persistDirty = false;
    this._storeLoaded = false;
    this._checkingSched = false;
    this._checkingBots = false;
    this._lastBadge = null;
    this._lastSummaryJson = "";
    this._startedAt = Date.now();
    if (checking()) return;

    cx.spawn(async (cx) => {
      await this.loadStore();
      await this.checkSched(true);
      await this.syncBotEvents(this._hadStoreFile ? false : true);
      this.publishSummary();
      cx.notify();
    });

    cx.timer.every(1000, () => this.tick());
    cx.timer.every(5000, () => this.checkSched(false));
    cx.spawn(async () => {
      for (;;) this.handleCommand(await nextCommand());
    });
  }

  async loadStore() {
    const raw = await readTextFile(STORE_FILE()).catch(() => null);
    this._hadStoreFile = Boolean(raw && raw.trim());
    if (raw) {
      try {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed?.items)) {
          this.items = parsed.items.slice(0, MAX_FEED_ITEMS);
        }
      } catch {}
    }
    this._storeLoaded = true;
  }

  schedulePersist() {
    if (checking()) return;
    if (this._persisting) {
      this._persistDirty = true;
      return;
    }
    this._persisting = true;
    const snapshot = JSON.stringify({ version: 1, items: this.items.slice(0, MAX_FEED_ITEMS) }, null, 2) + "\n";
    readTextFile(STORE_FILE())
      .catch(() => null)
      .then((prev) => writeTextFile(STORE_FILE(), snapshot, prev))
      .catch(() => {})
      .finally(() => {
        this._persisting = false;
        if (this._persistDirty) {
          this._persistDirty = false;
          this.schedulePersist();
        }
      });
  }

  addItems(incoming) {
    if (!incoming?.length) return;
    this.items = mergeFeedItems(this.items, incoming, MAX_FEED_ITEMS);
    this.schedulePersist();
    this.publishSummary();
  }

  handleCommand(raw) {
    const cmd = String(raw || "").trim();
    if (cmd === "open") {
      if (this._overlayId) {
        closeOverlay(this._overlayId);
        this._overlayId = null;
      }
      this._overlayId = openOverlay({
        mod: "notifications",
        kind: "dialog",
        frame: "none",
        width: 520,
        height: 600,
        props: { mode: "panel" },
      });
    } else if (cmd === "mark-all-read") {
      this.applyAction({ op: "mark-all-read" });
    } else if (cmd === "clear-read") {
      this.applyAction({ op: "clear-read" });
    }
  }

  applyAction(act) {
    if (!act?.op) return;
    let changed = false;
    if (act.op === "mark-read" && act.id) {
      this.items = this.items.map((it) => (it.id === act.id && !it.read ? ((changed = true), { ...it, read: true }) : it));
    } else if (act.op === "mark-all-read") {
      this.items = this.items.map((it) => (!it.read ? ((changed = true), { ...it, read: true }) : it));
    } else if (act.op === "dismiss" && act.id) {
      const next = this.items.filter((it) => it.id !== act.id);
      if (next.length !== this.items.length) {
        this.items = next;
        changed = true;
      }
    } else if (act.op === "clear-read") {
      const next = this.items.filter((it) => !it.read);
      if (next.length !== this.items.length) {
        this.items = next;
        changed = true;
      }
    }
    if (changed) {
      this.schedulePersist();
      this.publishSummary();
    }
  }

  tick() {
    if (!this._storeLoaded) return;

    // 1) Process UI mutation commands sent from panel overlay
    const act = shared(NOTIF_ACTION_KEY);
    if (act?.seq && act.seq > this._lastActionSeq) {
      this._lastActionSeq = act.seq;
      this.applyAction(act);
    }

    // 2) Ingest pushed alerts from sched-entry
    const pushed = shared(NOTIF_PUSH_KEY);
    if (Array.isArray(pushed) && pushed.length > 0) {
      const fresh = pushed.filter((p) => Number(p?.seq || p?.ts || 0) > this._lastPushSeq);
      if (fresh.length > 0) {
        this._lastPushSeq = Math.max(...fresh.map((p) => Number(p?.seq || p?.ts || 0)));
        const mapped = fresh.map((p) => this.schedAlertToItem(p));
        this.addItems(mapped);
      }
    }

    // 3) Detect live Agent/Bot status transitions
    const live = new Set();
    const byAddr = new Map(terminals().filter((t) => t?.address).map((t) => [t.address, t]));
    const incoming = [];
    for (const a of agents()) {
      live.add(a.address);
      const before = this.seenAgents.get(a.address);
      this.seenAgents.set(a.address, a.status);
      if (!before || before === a.status) continue;
      const t = byAddr.get(a.address);
      const labels = t?.labels || {};
      const isSide = Boolean(labels["herdr.bot_owner"]);
      const isBot = Boolean(labels["herdr.bot"]);
      const title = isSide
        ? `支线「${labels["herdr.bot_title"] || a.tab_name || "支线"}」`
        : isBot
          ? a.space_name || labels["herdr.bot"]
          : (typeof a.program === "string" ? a.program : a.program?.name) || a.app || a.tab_name || a.address;
      const where = [a.space_name, a.tab_name].filter(Boolean).join(" / ");
      const ts = Date.now();

      if (a.status === "blocked" || a.status === "error") {
        incoming.push({
          id: `agent-${a.address}-${ts}`,
          dedupeKey: `agent-state:${a.address}:${a.status}`,
          terminal: a.address,
          source: isSide || isBot ? "bot" : "agent",
          level: "urgent",
          title,
          body: a.status === "error" ? `${where ? `${where} · ` : ""}运行出错` : `${where ? `${where} · ` : ""}等你确认`,
          ts,
          read: false,
          action: { type: "terminal", terminal: a.address },
        });
      } else if (a.status === "done" && (before === "working" || before === "blocked") && !isLookingAt(a)) {
        incoming.push({
          id: `agent-${a.address}-${ts}`,
          dedupeKey: `agent-state:${a.address}:done`,
          terminal: a.address,
          source: isSide || isBot ? "bot" : "agent",
          level: "done",
          title,
          body: `${where ? `${where} · ` : ""}已完成`,
          ts,
          read: false,
          action: { type: "terminal", terminal: a.address },
        });
      }
    }
    for (const addr of this.seenAgents.keys()) {
      if (!live.has(addr)) this.seenAgents.delete(addr);
    }
    if (incoming.length) this.addItems(incoming);

    // 4) Sync Bot work log whenever bots.version changes
    const bv = shared("bots.version") || 0;
    if (bv !== this._botVersion) {
      this._botVersion = bv;
      this.syncBotEvents(false);
    }

    this.publishSummary();
  }

  schedAlertToItem(p) {
    const isErr = p.status === "err";
    const tsMs = p.ts ? (p.ts < 1e12 ? Math.round(p.ts * 1000) : Math.round(p.ts)) : Date.now();
    const rawName = String(p.job || p.id || "定时任务");
    const botMatch = /^bot:([^:]+):(.+)$/.exec(rawName);
    return {
      id: `sched-${p.id || rawName}-${tsMs}`,
      dedupeKey: `sched:${p.id || rawName}:${Math.floor(tsMs / 1000)}`,
      source: "sched",
      level: isErr ? "urgent" : "done",
      title: botMatch ? `定时 · ${botMatch[2]}` : `定时 · ${rawName}`,
      body: String(p.msg || (isErr ? "执行失败" : "执行完成")).slice(0, 140),
      ts: tsMs,
      read: false,
      action: botMatch ? { type: "bot", botId: botMatch[1], openDrawer: true } : { type: "sched" },
    };
  }

  async checkSched(seedOnly = false) {
    if (this._checkingSched) return;
    this._checkingSched = true;
    try {
      const [jobsRaw, stateRaw] = await Promise.all([
        readTextFile(SCHED_JOBS_FILE()).catch(() => null),
        readTextFile(SCHED_STATE_FILE()).catch(() => null),
      ]);
      const jobs = JSON.parse(jobsRaw || "{}").jobs || [];
      const stJobs = JSON.parse(stateRaw || "{}").jobs || {};
      const byId = new Map(jobs.map((j) => [j.id, j]));
      const incoming = [];
      for (const [id, info] of Object.entries(stJobs)) {
        const lastRun = Number(info?.last_run || 0);
        if (!lastRun) continue;
        const prev = this.seenSchedRuns.get(id) || 0;
        this.seenSchedRuns.set(id, lastRun);
        if (seedOnly || !this._schedSeeded || lastRun <= prev) continue;
        const job = byId.get(id);
        const status = info?.last_status || "ok";
        if (status === "skip") continue;
        incoming.push(
          this.schedAlertToItem({
            id,
            job: job?.name || id,
            status,
            msg: info?.last_msg || (status === "err" ? "执行失败" : "执行完成"),
            ts: lastRun,
          }),
        );
      }
      this._schedSeeded = true;
      if (incoming.length) this.addItems(incoming);
    } catch {} finally {
      this._checkingSched = false;
    }
  }

  async syncBotEvents(markOldRead = false) {
    if (this._checkingBots) return;
    this._checkingBots = true;
    try {
      const line = ["python3", BOT_CLI(), "events", "--limit", "25"].map(shQuote).join(" ");
      const r = await exec("sh", ["-lc", line], { timeout: 10000 }).catch(() => null);
      if (!r || r.code !== 0) return;
      const rows = JSON.parse(String(r.stdout || "[]"));
      if (!Array.isArray(rows)) return;
      const incoming = rows
        .filter((e) => e && (e.state === "done" || e.state === "blocked"))
        .map((e) => {
          const ts = Number(e.updated_at || e.created_at || Date.now());
          const isBlocked = e.state === "blocked";
          const botLabel = e.bot_name || e.bot_id || "Bot";
          return {
            id: `botlog-${e.id}`,
            dedupeKey: `botlog:${e.id}`,
            terminal: e.terminal || null,
            source: "bot",
            level: isBlocked ? "urgent" : "done",
            title: `${botLabel} · ${e.title || "任务"}`,
            body: String(e.summary || (isBlocked ? "等你决定" : "已完成")).split("\n")[0].slice(0, 120),
            ts,
            read: markOldRead && ts < this._startedAt ? true : false,
            action: {
              type: "bot",
              botId: e.bot_id,
              terminal: e.terminal || null,
              openDrawer: true,
            },
          };
        });
      if (incoming.length) this.addItems(incoming);
    } catch {} finally {
      this._checkingBots = false;
    }
  }

  publishSummary() {
    const liveItems = deriveLiveItems({ agents: agents(), terminals: terminals() });
    const summary = summarizeNotifications({ liveItems, feedItems: this.items });
    const payload = {
      ...summary,
      items: this.items,
      updatedAt: Date.now(),
    };
    const sig = JSON.stringify({
      u: summary.unreadCount,
      g: summary.urgentCount,
      t: summary.badgeText,
      c: this.items.length,
      f: this.items.slice(0, 8).map((x) => `${x.id}:${x.ts}:${x.read ? 1 : 0}`),
    });
    if (sig !== this._lastSummaryJson) {
      this._lastSummaryJson = sig;
      setShared(NOTIF_SUMMARY_KEY, payload);
    }
    const badgeVal = summary.badgeText || null;
    if (badgeVal !== this._lastBadge) {
      this._lastBadge = badgeVal;
      setBadge(badgeVal);
    }
  }

  // ---------- Panel UI ----------

  mutate(op, id = null) {
    setShared(NOTIF_ACTION_KEY, { op, id, seq: Date.now() + Math.random() });
  }

  openItem(item) {
    if (!item) return;
    if (item.id && !String(item.id).startsWith("live-")) {
      this.mutate("mark-read", item.id);
    }
    const ov = props()?.overlay;
    if (ov) closeOverlay(ov);
    const act = item.action || {};
    if (act.type === "sched") {
      run("sched-entry.open");
    } else if (act.type === "terminal" && act.terminal) {
      run("agent.focus", { terminal: act.terminal });
    } else if (act.type === "bot") {
      const liveAddr = act.terminal && terminals().some((t) => t?.state === "live" && t.address === act.terminal) ? act.terminal : null;
      if (liveAddr) {
        run("agent.focus", { terminal: liveAddr });
      } else if (act.botId) {
        run(`bots.chat-${act.botId}`);
        if (act.openDrawer) run(`bots.drawer-${act.botId}-now`);
      }
    }
  }

  renderRow(item, t, { isLive = false } = {}) {
    const color = levelColor(item.level, t);
    const unread = isLive || !item.read;
    const isHot = this.hot === item.id;
    return h_flex()
      .id(`notif-${item.id}`)
      .w_full()
      .px(11)
      .py(9)
      .gap(9)
      .items_start()
      .rounded(9)
      .border_1()
      .cursor_pointer()
      .when(item.level === "urgent" && unread, (el) =>
        el.bg(hexWithAlpha(t.blocked, "12")).border_color(hexWithAlpha(t.blocked, "45")),
      )
      .when(!(item.level === "urgent" && unread), (el) =>
        el.bg(unread ? t.surface : t.background).border_color(t.border),
      )
      .hover((s) => s.bg(t.hover))
      .on_hover((on, cx) => {
        if (on) this.hot = item.id;
        else if (this.hot === item.id) this.hot = null;
        cx.notify();
      })
      .on_click(() => this.openItem(item))
      .child(
        div()
          .size(7)
          .mt(5)
          .flex_none()
          .rounded(4)
          .bg(unread ? color : t.border),
      )
      .child(
        v_flex()
          .flex_1()
          .min_w(0)
          .gap(2)
          .child(
            h_flex()
              .w_full()
              .gap(6)
              .items_center()
              .child(
                div()
                  .flex_1()
                  .min_w(0)
                  .truncate()
                  .text_size(12.5)
                  .when(unread, (el) => el.font_medium().text_color(t.foreground))
                  .when(!unread, (el) => el.text_color(t.muted))
                  .child(item.title),
              )
              .child(
                div()
                  .flex_none()
                  .px(5)
                  .py(0.5)
                  .rounded(4)
                  .bg(hexWithAlpha(item.source === "sched" ? t.working : item.source === "bot" ? t.accent : t.muted, "18"))
                  .text_size(9.5)
                  .font_medium()
                  .text_color(item.source === "sched" ? t.working : item.source === "bot" ? t.accent : t.muted)
                  .child(sourceLabel(item.source)),
              )
              .when(!isLive && isHot, (el) =>
                el.child(
                  div()
                    .id(`notif-rm-${item.id}`)
                    .size(18)
                    .flex_none()
                    .flex()
                    .items_center()
                    .justify_center()
                    .rounded(4)
                    .text_color(t.dim)
                    .hover((s) => s.bg(t.raised).text_color(t.blocked))
                    .tooltip("移除这条提醒")
                    .on_click((_e, cx) => {
                      cx.stop_propagation();
                      this.mutate("dismiss", item.id);
                    })
                    .child(svg("mods/bots/icons/x.svg").size(10.5)),
                ),
              )
              .when(!(!isLive && isHot) && Boolean(item.ts), (el) =>
                el.child(
                  div()
                    .flex_none()
                    .text_size(10.5)
                    .text_color(t.dim)
                    .child(formatRelativeTime(item.ts)),
                ),
              ),
          )
          .when(Boolean(item.body), (el) =>
            el.child(
              div()
                .w_full()
                .text_size(11.5)
                .text_color(unread ? t.muted : t.dim)
                .child(cleanPreviewText(item.body, 110)),
            ),
          ),
      );
  }

  renderPanel() {
    const t = theme();
    const liveItems = deriveLiveItems({ agents: agents(), terminals: terminals() });
    const summary = shared(NOTIF_SUMMARY_KEY) || {};
    const allFeed = Array.isArray(summary.items) ? summary.items : [];
    const feed = filterFeedItems(allFeed, this.filter);
    const showLive = this.filter === "all" || this.filter === "urgent" || this.filter === "agent";
    const filteredLive =
      this.filter === "urgent" ? liveItems.filter((x) => x.level === "urgent") : showLive ? liveItems : [];
    const feedUnread = allFeed.filter((x) => !x.read).length;
    const hasRead = allFeed.some((x) => x.read);
    const stats = summarizeNotifications({ liveItems, feedItems: allFeed });
    const close = () => {
      const ov = props()?.overlay;
      if (ov) closeOverlay(ov);
    };

    return v_flex()
      .id("notifications-panel")
      .relative()
      .size_full()
      .min_h(0)
      .rounded(13)
      .bg(t.popover)
      .border_1()
      .border_color(t.border)
      .shadow_lg()
      .overflow_hidden()
      .text_color(t.foreground)
      .top(this.shown ? 0 : 7)
      .opacity(this.shown ? 1 : 0)
      .transition("opacity", { duration: 150, easing: "ease-out" })
      .spring("top", { response: 170, damping: 0.9 })
      .track_focus(this.handle)
      .on_key_down((e, cx) => {
        if (e.key === "escape") {
          cx.stop_propagation();
          close();
        }
      })
      .child(
        h_flex()
          .w_full()
          .h(48)
          .px(16)
          .gap(8)
          .flex_none()
          .items_center()
          .border_b(1)
          .border_color(t.border)
          .child(svg("mods/notifications/icons/bell.svg").size(14.5).text_color(stats.urgentCount > 0 ? t.blocked : t.foreground))
          .child(div().text_size(14).font_semibold().child("全局提醒"))
          .when(stats.unreadCount > 0, (el) =>
            el.child(
              div()
                .px(6)
                .py(1)
                .rounded(8)
                .bg(hexWithAlpha(stats.urgentCount > 0 ? t.blocked : t.accent, "22"))
                .text_size(11)
                .font_medium()
                .text_color(stats.urgentCount > 0 ? t.blocked : t.accent)
                .child(String(stats.unreadCount)),
            ),
          )
          .child(div().flex_1())
          .when(feedUnread > 0, (el) =>
            el.child(
              div()
                .id("notif-mark-all")
                .px(7)
                .py(3)
                .rounded(6)
                .text_size(11.5)
                .text_color(t.accent)
                .cursor_pointer()
                .hover((s) => s.bg(t.hover))
                .on_click(() => this.mutate("mark-all-read"))
                .child("全部已读"),
            ),
          )
          .when(hasRead, (el) =>
            el
              .child(
                div()
                  .id("notif-clear-read")
                  .px(7)
                  .py(3)
                  .rounded(6)
                  .text_size(11.5)
                  .text_color(t.muted)
                  .cursor_pointer()
                  .hover((s) => s.bg(t.hover).text_color(t.foreground))
                  .on_click(() => this.mutate("clear-read"))
                  .child("清空已读"),
              )
              .child(div().w(1).h(16).flex_none().bg(t.border)),
          )
          .child(
            div()
              .id("notif-close")
              .size(26)
              .flex()
              .items_center()
              .justify_center()
              .rounded(6)
              .cursor_pointer()
              .text_color(t.dim)
              .hover((s) => s.bg(t.hover).text_color(t.foreground))
              .on_click(close)
              .child(svg("mods/bots/icons/x.svg").size(12.5)),
          ),
      )
      .child(
        h_flex()
          .w_full()
          .h(38)
          .px(16)
          .gap(6)
          .flex_none()
          .items_center()
          .border_b(1)
          .border_color(t.border)
          .children(
            FILTERS.map(([key, label]) => {
              const on = this.filter === key;
              const count =
                key === "all"
                  ? allFeed.length + liveItems.length
                  : key === "urgent"
                    ? allFeed.filter((x) => x.level === "urgent").length + liveItems.filter((x) => x.level === "urgent").length
                    : key === "sched"
                      ? allFeed.filter((x) => x.source === "sched").length
                      : allFeed.filter((x) => x.source === "bot" || x.source === "agent").length + liveItems.length;
              return h_flex()
                .id(`notif-filter-${key}`)
                .h(24)
                .px(9)
                .gap(5)
                .items_center()
                .rounded(6)
                .cursor_pointer()
                .text_size(11.5)
                .border_1()
                .when(on, (el) =>
                  el
                    .bg(t.selected)
                    .border_color(hexWithAlpha(t.accent, "66"))
                    .text_color(t.foreground)
                    .font_medium(),
                )
                .when(!on, (el) =>
                  el
                    .bg(t.surface)
                    .border_color(t.border)
                    .text_color(t.muted)
                    .hover((s) => s.bg(t.hover).text_color(t.foreground)),
                )
                .on_click((_e, cx) => {
                  this.filter = key;
                  cx.notify();
                })
                .child(label)
                .when(count > 0, (el) =>
                  el.child(div().text_size(10.5).text_color(key === "urgent" && count > 0 ? t.blocked : t.dim).child(String(count))),
                );
            }),
          ),
      )
      .child(
        div()
          .id("notif-scroll")
          .flex_1()
          .min_h(0)
          .w_full()
          .overflow_y_scrollbar()
          .mode("always")
          .child(
            v_flex()
              .w_full()
              .p(14)
              .pb(20)
              .gap(14)
              .when(filteredLive.length > 0, (el) =>
                el.child(
                  v_flex()
                    .w_full()
                    .gap(6)
                    .child(
                      h_flex()
                        .w_full()
                        .items_center()
                        .justify_between()
                        .child(div().text_size(11.5).font_medium().text_color(t.dim).child(`此刻需要你（${filteredLive.length}）`)),
                    )
                    .children(filteredLive.map((it) => this.renderRow(it, t, { isLive: true }))),
                ),
              )
              .child(
                v_flex()
                  .w_full()
                  .gap(6)
                  .child(
                    div().text_size(11.5).font_medium().text_color(t.dim).child(feed.length ? `提醒动态（${feed.length}）` : "提醒动态"),
                  )
                  .when(feed.length > 0, (el) => el.children(feed.map((it) => this.renderRow(it, t, { isLive: false }))))
                  .when(feed.length === 0 && filteredLive.length === 0, (el) =>
                    el.child(
                      v_flex()
                        .w_full()
                        .py(36)
                        .gap(6)
                        .items_center()
                        .child(svg("mods/notifications/icons/bell.svg").size(20).text_color(t.dim))
                        .child(div().text_size(12.5).text_color(t.muted).child("暂时没有提醒"))
                        .child(div().text_size(11.5).text_color(t.dim).child("定时任务完成、支线卡住或 Agent 待确认都会汇总到这里")),
                    ),
                  )
                  .when(feed.length === 0 && filteredLive.length > 0, (el) =>
                    el.child(div().py(10).text_size(12).text_color(t.dim).child("暂无历史动态。")),
                  ),
              ),
          ),
      );
  }

  render() {
    if (this.mode === "panel") return this.renderPanel();
    return div();
  }
}
