// Herdr Mobile — native Obsidian desktop panel for Alma Relay pairing & device management.
import { View, div } from "gpui-kit";
import { v_flex, h_flex, InputState, Input } from "gpui-base";
import { appHome, checking, exec, notify, theme, window } from "herdr";

const ADMIN_BASE = "http://127.0.0.1:8379";
const SERVICE_LABEL = "com.herdr-mobile.service";
const shQuote = (v) => `'${String(v ?? "").replace(/'/g, `'\\''`)}'`;
const kids = (arr) => arr.filter((x) => x !== null && x !== undefined && x !== false);

function withAlpha(hex, alphaHex) {
  const s = String(hex || "").trim();
  return /^#[0-9a-fA-F]{6}$/.test(s) ? `${s}${alphaHex}` : s;
}

function relTime(ts) {
  if (!ts) return "从未";
  const diff = Math.max(0, Math.floor((Date.now() - Number(ts)) / 1000));
  if (diff < 60) return "刚刚";
  if (diff < 3600) return `${Math.floor(diff / 60)} 分钟前`;
  if (diff < 86400) return `${Math.floor(diff / 3600)} 小时前`;
  return `${Math.floor(diff / 86400)} 天前`;
}

function relayBadge(status, relayState, t) {
  if (!status) return { text: "○ 未运行", color: t.dim, bg: t.raised };
  const st = relayState?.status || "disabled";
  if (st === "connected") return { text: "● 中继在线", color: t.done, bg: withAlpha(t.done, "1C") };
  if (st === "reconnecting" || st === "connecting") return { text: "● 连接中…", color: t.working, bg: withAlpha(t.working, "1C") };
  if (st === "auth_error") return { text: "● 鉴权失败", color: t.blocked, bg: withAlpha(t.blocked, "1C") };
  if (st === "conflict") return { text: "● 连接冲突", color: t.blocked, bg: withAlpha(t.blocked, "1C") };
  if (status.lanEnabled) return { text: "● 仅局域网", color: t.accent, bg: withAlpha(t.accent, "1C") };
  return { text: "● 待配置中继", color: t.working, bg: withAlpha(t.working, "1C") };
}

function renderQrMatrix(qr, cell = 4) {
  if (!qr || !Array.isArray(qr.rows) || !qr.size) return null;
  const px = qr.size * cell;
  const rowEls = qr.rows.map((runs, r) => {
    if (!runs.length) return div().w(px).h(cell);
    return div()
      .relative()
      .w(px)
      .h(cell)
      .children(
        runs.map(([x, len]) =>
          div()
            .absolute()
            .left(x * cell)
            .top(0)
            .w(len * cell)
            .h(cell)
            .bg("#000000"),
        ),
      );
  });
  return div()
    .p(16)
    .rounded(10)
    .bg("#FFFFFF")
    .flex_none()
    .child(v_flex().w(px).h(px).children(rowEls));
}

export default class MobileRelay extends View {
  init(_props, cx) {
    this.status = null;
    this.loading = true;
    this.busy = false;
    this.probingPeer = "";
    this.error = "";
    this.notice = "";
    this.noticeTone = "info";
    this.pairMode = "relay"; // relay | lan
    this.pairModePinned = false;
    this.lanDraft = false;
    this.dirtyConfig = false;
    this.focusedInput = null;

    this.relayUrlInput = InputState.new({ placeholder: "https://relay.example.com" });
    this.relayKeyInput = InputState.new({ placeholder: "可选：与中继 RELAY_REGISTRATION_KEY 一致" });

    this.relayUrlInput.on("focus", (_e, cx) => {
      this.focusedInput = "url";
      cx.notify();
    });
    this.relayUrlInput.on("blur", (_e, cx) => {
      if (this.focusedInput === "url") this.focusedInput = null;
      cx.notify();
    });
    this.relayUrlInput.on("change", (_e, cx) => {
      this.dirtyConfig = true;
      cx.notify();
    });
    this.relayKeyInput.on("focus", (_e, cx) => {
      this.focusedInput = "key";
      cx.notify();
    });
    this.relayKeyInput.on("blur", (_e, cx) => {
      if (this.focusedInput === "key") this.focusedInput = null;
      cx.notify();
    });
    this.relayKeyInput.on("change", (_e, cx) => {
      this.dirtyConfig = true;
      cx.notify();
    });

    if (checking()) return;
    this.refresh(cx);
    cx.timer.every(4000, (cx) => {
      if (window()?.visible === false) return;
      this.refresh(cx);
    });
    cx.timer.every(1000, (cx) => {
      if (window()?.visible === false) return;
      if (this.status?.activeInvite?.expiresAt) cx.notify();
    });
  }

  refresh(cx) {
    cx.spawn(async (cx) => {
      try {
        const res = await fetch(`${ADMIN_BASE}/api/admin/status`);
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = await res.json();
        this.applyStatus(data);
        this.error = "";
      } catch (e) {
        this.status = null;
        this.error = String(e?.message ?? e);
      } finally {
        this.loading = false;
        cx.notify();
      }
    });
  }

  applyStatus(data) {
    const first = !this.status;
    this.status = data;
    if (first || (!this.dirtyConfig && !this.focusedInput)) {
      this.relayUrlInput.set_value(data.relayUrl || "");
      this.lanDraft = Boolean(data.lanEnabled);
    }
    const hasRelay = Boolean(data.activeInvite?.relayPairUrl);
    const hasLan = Boolean(data.activeInvite?.lanPairUrl);
    if (!this.pairModePinned && hasRelay) this.pairMode = "relay";
    if (this.pairMode === "relay" && !hasRelay && hasLan) this.pairMode = "lan";
    if (this.pairMode === "lan" && !hasLan && hasRelay) this.pairMode = "relay";
  }

  copyText(text, label = "已复制") {
    if (!text) return;
    exec("sh", ["-lc", `printf %s ${shQuote(text)} | pbcopy`]);
    notify({ title: label, body: String(text).slice(0, 90), level: "info" });
  }

  postAdmin(cx, subpath, body, successMsg) {
    if (this.busy) return;
    this.busy = true;
    this.notice = "";
    this.noticeTone = "info";
    try {
      cx.notify();
      cx.spawn(async (cx) => {
        try {
          const res = await fetch(`${ADMIN_BASE}${subpath}`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(body || {}),
          });
          const data = await res.json().catch(() => ({}));
          if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
          if (data.activeInvite && !data.relay) {
            if (this.status) {
              if (data.kind === "machine") {
                this.status = { ...this.status, activeMachineInvite: data.activeMachineInvite || data.activeInvite };
              } else {
                this.status = { ...this.status, activeInvite: data.activeInvite };
              }
            }
          } else {
            this.dirtyConfig = false;
            this.relayKeyInput.set_value("");
            this.applyStatus(data);
          }
          if (successMsg) {
            this.notice = successMsg;
            this.noticeTone = "info";
            notify({ title: successMsg, body: "", level: "info" });
          }
        } catch (e) {
          const msg = String(e?.message ?? e);
          this.notice = `操作失败：${msg}`;
          this.noticeTone = "error";
          notify({ title: "操作失败", body: msg, level: "error" });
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

  probePeer(cx, name) {
    if (!name || this.probingPeer) return;
    this.probingPeer = name;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const res = await fetch(`${ADMIN_BASE}/api/admin/peers/${encodeURIComponent(name)}/probe`, {
          method: "POST",
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
        if (data.status) this.applyStatus(data.status);
        const recMap = { lan: "局域网", tailscale: "Tailscale", relay: "公网中继" };
        const best = recMap[data.recommended] || "无可用通路";
        notify({ title: `${name} 测速完成`, body: `推荐通道：${best}`, level: "info" });
      } catch (e) {
        const msg = String(e?.message ?? e);
        this.notice = `测速失败：${msg}`;
        this.noticeTone = "error";
        notify({ title: "测速失败", body: msg, level: "error" });
      } finally {
        this.probingPeer = "";
        cx.notify();
      }
    });
  }

  serviceAction(cx, action) {
    if (this.busy) return;
    this.busy = true;
    this.notice = action === "stop" ? "正在停止服务…" : "正在启动服务…";
    this.noticeTone = "info";
    try {
      cx.notify();
      cx.spawn(async (cx) => {
        try {
          const cli = `${appHome()}/mobile/herdr-mobile`;
          const r = await exec(cli, ["service", action], { timeout: 20000 });
          if (r.code !== 0) {
            const msg = String(r.stderr || r.stdout || "").trim() || `退出码 ${r.code}`;
            this.notice = `服务操作失败：${msg.split("\n").slice(-3).join(" | ")}`;
            this.noticeTone = "error";
            notify({ title: "服务操作失败", body: msg.slice(0, 180), level: "error" });
            return;
          }
          await cx.sleep(800);
          this.notice = "";
          this.noticeTone = "info";
          this.refresh(cx);
        } catch (e) {
          const raw = String(e?.message ?? e);
          const hint = /no such file|enoent|not found/i.test(raw)
            ? "（请先在 herdr-mods 目录运行 ./install.sh 安装后台服务）"
            : "";
          const msg = `${raw}${hint}`;
          this.notice = `服务操作失败：${msg}`;
          this.noticeTone = "error";
          notify({ title: "服务操作失败", body: msg.slice(0, 180), level: "error" });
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

  render() {
    const t = theme();
    const s = this.status;
    const running = Boolean(s);
    const badge = relayBadge(s, s?.relay, t);
    const invite = s?.activeInvite || null;
    const activeUrl =
      this.pairMode === "relay" ? invite?.relayPairUrl || "" : invite?.lanPairUrl || "";
    const activeQr = this.pairMode === "relay" ? invite?.qrRelay : invite?.qrLan;

    const remainingSec = invite?.expiresAt
      ? Math.max(0, Math.floor((invite.expiresAt - Date.now()) / 1000))
      : 0;
    const remText = `${Math.floor(remainingSec / 60)}分${String(remainingSec % 60).padStart(2, "0")}秒`;

    const btn = (id, label, primary, onClick, disabled = false, danger = false) =>
      div()
        .id(id)
        .h(30)
        .px(12)
        .rounded(7)
        .border_1()
        .flex()
        .items_center()
        .justify_center()
        .text_size(11.5)
        .font_medium()
        .bg(
          primary
            ? disabled
              ? t.raised
              : t.accent
            : danger
              ? withAlpha(t.blocked, "14")
              : t.raised,
        )
        .border_color(
          primary
            ? disabled
              ? t.border
              : t.accent
            : danger
              ? withAlpha(t.blocked, "55")
              : t.border,
        )
        .text_color(
          primary
            ? disabled
              ? t.dim
              : t.accent_foreground
            : danger
              ? t.blocked
              : disabled
                ? t.dim
                : t.foreground,
        )
        .when(!disabled, (d) =>
          d.cursor_pointer().hover((d2) => d2.bg(primary ? t.solid : danger ? withAlpha(t.blocked, "26") : t.hover)),
        )
        .when(!disabled, (d) => d.on_click((_e, cx) => onClick(cx)))
        .child(label);

    const card = (children) =>
      v_flex()
        .p(14)
        .gap(10)
        .rounded(10)
        .bg(t.surface)
        .border_1()
        .border_color(t.border)
        .children(kids(children));

    const inputField = (id, label, state) =>
      v_flex()
        .gap(5)
        .child(div().text_size(11).text_color(t.muted).child(label))
        .child(
          div()
            .h(30)
            .px(9)
            .rounded(7)
            .bg(t.background)
            .border_1()
            .border_color(this.focusedInput === id ? t.accent : t.border)
            .child(Input.new(state).w_full().h_full().text_size(12).text_color(t.foreground)),
        );

    const tabChip = (id, label, active, disabled, onClick) =>
      div()
        .id(id)
        .h(26)
        .px(10)
        .rounded(6)
        .border_1()
        .flex()
        .items_center()
        .text_size(11)
        .font_medium()
        .bg(active ? withAlpha(t.accent, "22") : t.background)
        .border_color(active ? t.accent : t.border)
        .text_color(active ? t.accent : disabled ? t.dim : t.muted)
        .when(!disabled, (d) => d.cursor_pointer().on_click((_e, cx) => onClick(cx)))
        .child(label);

    const devices = s?.devices || [];
    const qrEl = renderQrMatrix(activeQr, activeQr && activeQr.size > 41 ? 3 : 4);

    const leftColumn = card([
      h_flex()
        .w_full()
        .items_center()
        .justify_between()
        .children([
          div().text_size(13).font_semibold().text_color(t.foreground).child("扫码配对"),
          h_flex()
            .gap(6)
            .children([
              tabChip("mode-relay", "公网中继", this.pairMode === "relay", !invite?.relayPairUrl, (cx) => {
                this.pairMode = "relay";
                this.pairModePinned = true;
                cx.notify();
              }),
              tabChip("mode-lan", "局域网直连", this.pairMode === "lan", !invite?.lanPairUrl, (cx) => {
                this.pairMode = "lan";
                this.pairModePinned = true;
                cx.notify();
              }),
            ]),
        ]),
      running && qrEl
        ? v_flex()
            .w_full()
            .items_center()
            .gap(8)
            .py(6)
            .children([qrEl])
        : v_flex()
            .w_full()
            .p(16)
            .gap(8)
            .rounded(8)
            .bg(t.background)
            .border_1()
            .border_color(t.border)
            .children(
              kids([
                div()
                  .text_size(12)
                  .font_medium()
                  .text_color(t.foreground)
                  .child(running ? "尚未生成可用配对通道" : "Herdr Mobile 服务未运行"),
                div()
                  .text_size(11)
                  .text_color(t.muted)
                  .child(
                    running
                      ? "在右侧填入你的 Alma Relay 地址，或先开启局域网直连快速体验。"
                      : `点击右上角「启动服务」启动本地桥接守护进程（:8379）。`,
                  ),
                running
                  ? h_flex()
                      .gap(8)
                      .pt(4)
                      .children([
                        btn(
                          "enable-lan-quick",
                          "开启局域网直连测试",
                          true,
                          (cx) => this.postAdmin(cx, "/api/admin/config", { lanEnabled: true }, "已开启局域网直连"),
                          this.busy,
                        ),
                      ])
                  : null,
              ]),
            ),
      running && invite?.code
        ? v_flex()
            .w_full()
            .gap(5)
            .children([
              h_flex()
                .w_full()
                .items_center()
                .justify_between()
                .children([
                  div().text_size(10.5).text_color(t.muted).child("一次性配对码"),
                  div().text_size(10.5).text_color(t.dim).child(`有效剩余 ${remText}`),
                ]),
              h_flex()
                .id("copy-code-box")
                .w_full()
                .px(10)
                .py(7)
                .gap(8)
                .rounded(7)
                .bg(t.background)
                .border_1()
                .border_color(t.border)
                .items_center()
                .cursor_pointer()
                .hover((d) => d.bg(t.hover).border_color(t.accent))
                .on_click(() => this.copyText(invite.code, "已复制配对码"))
                .children([
                  div()
                    .flex_1()
                    .min_w(0)
                    .truncate()
                    .text_size(12)
                    .font_medium()
                    .text_color(t.foreground)
                    .child(invite.code),
                ]),
            ])
        : null,
      running && (invite?.code || activeUrl)
        ? h_flex()
            .w_full()
            .gap(8)
            .flex_wrap()
            .children(
              kids([
                invite?.code
                  ? btn("copy-code", "复制配对码", true, () => this.copyText(invite.code, "已复制配对码"), false)
                  : null,
                activeUrl
                  ? btn("copy-pair", "复制链接", false, () => this.copyText(activeUrl, "已复制配对链接"), false)
                  : null,
                btn(
                  "refresh-pair",
                  "刷新",
                  false,
                  (cx) => this.postAdmin(cx, "/api/admin/pair", { label: "mobile" }, "已刷新配对码"),
                  this.busy,
                ),
              ]),
            )
        : null,
    ]);

    const rightColumn = v_flex()
      .flex_1()
      .min_w(280)
      .gap(12)
      .children(
        kids([
        card([
          div().text_size(13).font_semibold().text_color(t.foreground).child("Alma Relay 中继配置"),
          inputField("url", "Relay 地址", this.relayUrlInput),
          inputField("key", s?.hasRelayKey ? "注册密钥（已设置，留空保持不变）" : "注册密钥（可选）", this.relayKeyInput),
          h_flex()
            .w_full()
            .items_center()
            .justify_between()
            .pt(2)
            .children([
              div().text_size(11.5).text_color(t.muted).child("允许局域网直连（:8379）"),
              tabChip(
                "toggle-lan",
                this.lanDraft ? "已开启" : "已关闭",
                this.lanDraft,
                !running,
                (cx) => {
                  this.lanDraft = !this.lanDraft;
                  this.dirtyConfig = true;
                  cx.notify();
                },
              ),
            ]),
          s?.relay?.lastError
            ? div()
                .p(8)
                .rounded(6)
                .bg(withAlpha(t.blocked, "18"))
                .text_size(10.5)
                .text_color(t.blocked)
                .child(`中继状态：${s.relay.lastError}`)
            : null,
          h_flex()
            .gap(8)
            .pt(2)
            .children([
              btn(
                "save-config",
                this.busy ? "保存中…" : "保存并应用",
                true,
                (cx) => {
                  const payload = {
                    relayUrl: this.relayUrlInput.value().trim(),
                    lanEnabled: this.lanDraft,
                  };
                  const k = this.relayKeyInput.value().trim();
                  if (k) payload.relayKey = k;
                  this.postAdmin(cx, "/api/admin/config", payload, "已保存中继配置");
                },
                !running || this.busy,
              ),
              btn("copy-cf-cmd", "复制 CF 部署命令", false, () =>
                this.copyText("git clone https://github.com/yetone/alma-relay && cd alma-relay && npm install && npx wrangler deploy", "已复制部署命令"),
              ),
            ]),
          div()
            .text_size(10.5)
            .text_color(t.dim)
            .child(
              [
                s?.lanIp ? `局域网：${s.lanIp}` : "",
                s?.tailscaleIp ? `Tailscale：${s.tailscaleIp}` : "",
                !s?.lanIp && !s?.tailscaleIp ? "免费部署指南：mobile/relay-deploy/README.md" : "",
              ]
                .filter(Boolean)
                .join("  ·  "),
            ),
        ]),
        (s?.peers || []).length > 0
          ? card([
              div().text_size(13).font_semibold().text_color(t.foreground).child(`已连远程电脑 · ${s.peers.length}`),
              div()
                .text_size(10.5)
                .text_color(t.dim)
                .child("自动模式会并发测速物理局域网与 Tailscale（省流量），不可达时回退公网中继。"),
              v_flex()
                .gap(8)
                .children(
                  (s.peers || []).map((peer) => {
                    const labelMap = { lan: "局域网", tailscale: "Tailscale", relay: "公网中继" };
                    const curMode = peer.mode || "auto";
                    const routeText = peer.lastTransport
                      ? `${labelMap[peer.lastTransport] || peer.lastTransport}${Number.isFinite(peer.lastRttMs) ? ` · ${peer.lastRttMs}ms` : ""}`
                      : "待连接";
                    const probeRows = peer.lastProbe?.results || [];
                    const rec = peer.lastProbe?.recommended || "";
                    const isProbing = this.probingPeer === peer.name;
                    return v_flex()
                      .w_full()
                      .p(10)
                      .gap(8)
                      .rounded(8)
                      .bg(t.background)
                      .border_1()
                      .border_color(t.border)
                      .children(
                        kids([
                          h_flex()
                            .w_full()
                            .items_center()
                            .justify_between()
                            .gap(8)
                            .children([
                              h_flex()
                                .gap(6)
                                .items_center()
                                .children([
                                  div().text_size(12).font_semibold().text_color(t.foreground).child(peer.name),
                                  div()
                                    .px(6)
                                    .h(18)
                                    .rounded(4)
                                    .flex()
                                    .items_center()
                                    .bg(
                                      peer.lastTransport === "lan" || peer.lastTransport === "tailscale"
                                        ? withAlpha(t.done, "1C")
                                        : t.raised,
                                    )
                                    .text_size(9.5)
                                    .font_medium()
                                    .text_color(
                                      peer.lastTransport === "lan" || peer.lastTransport === "tailscale"
                                        ? t.done
                                        : t.muted,
                                    )
                                    .child(routeText),
                                ]),
                              btn(
                                `probe-${peer.name}`,
                                isProbing ? "测速中…" : "测速检测",
                                false,
                                (cx) => this.probePeer(cx, peer.name),
                                isProbing,
                              ),
                            ]),
                          h_flex()
                            .gap(6)
                            .flex_wrap()
                            .children([
                              tabChip(`pm-${peer.name}-auto`, "自动测速", curMode === "auto", false, (cx) =>
                                this.postAdmin(cx, `/api/admin/peers/${encodeURIComponent(peer.name)}/mode`, { mode: "auto" }, `${peer.name} 已切为自动测速`),
                              ),
                              tabChip(`pm-${peer.name}-lan`, "局域网", curMode === "lan", !peer.lanUrl, (cx) =>
                                this.postAdmin(cx, `/api/admin/peers/${encodeURIComponent(peer.name)}/mode`, { mode: "lan" }, `${peer.name} 已切为局域网直连`),
                              ),
                              tabChip(`pm-${peer.name}-ts`, "Tailscale", curMode === "tailscale", !peer.tailscaleUrl, (cx) =>
                                this.postAdmin(cx, `/api/admin/peers/${encodeURIComponent(peer.name)}/mode`, { mode: "tailscale" }, `${peer.name} 已切为 Tailscale`),
                              ),
                              tabChip(`pm-${peer.name}-relay`, "公网中继", curMode === "relay", !(peer.relayUrl || peer.baseUrl), (cx) =>
                                this.postAdmin(cx, `/api/admin/peers/${encodeURIComponent(peer.name)}/mode`, { mode: "relay" }, `${peer.name} 已切为公网中继`),
                              ),
                            ]),
                          probeRows.length > 0
                            ? h_flex()
                                .gap(10)
                                .flex_wrap()
                                .children(
                                  probeRows.map((row) =>
                                    div()
                                      .text_size(10)
                                      .text_color(row.ok ? (row.transport === rec ? t.done : t.muted) : t.blocked)
                                      .child(
                                        `${labelMap[row.transport] || row.transport}: ${
                                          row.ok ? `${row.rttMs}ms${row.transport === rec ? " ★" : ""}` : row.error || "不可达"
                                        }`,
                                      ),
                                  ),
                                )
                            : null,
                          peer.lastError
                            ? div()
                                .w_full()
                                .px(8)
                                .py(5)
                                .rounded(6)
                                .bg(withAlpha(t.blocked, "14"))
                                .border_1()
                                .border_color(withAlpha(t.blocked, "44"))
                                .text_size(10)
                                .text_color(t.blocked)
                                .child(`最近异常（${relTime(peer.lastErrorAt)}）：${peer.lastError}`)
                            : null,
                        ]),
                      );
                  }),
                ),
            ])
          : null,
        card([
          h_flex()
            .w_full()
            .items_center()
            .justify_between()
            .children(
              kids([
                div().text_size(13).font_semibold().text_color(t.foreground).child("跨电脑 Herdr 互联"),
                tabChip(
                  "toggle-machine",
                  s?.allowMachine ? "已允许" : "已关闭",
                  Boolean(s?.allowMachine),
                  !running || this.busy,
                  (cx) =>
                    this.postAdmin(
                      cx,
                      "/api/admin/config",
                      { allowMachine: !s?.allowMachine },
                      s?.allowMachine ? "已关闭跨电脑接入" : "已开启跨电脑接入",
                    ),
                ),
              ]),
            ),
          div()
            .text_size(11)
            .text_color(t.muted)
            .child(
              s?.allowMachine
                ? `另一台电脑通过 relay.weilai.info 原生直连本机 herdr-core（当前隧道：${s.activeCoreTunnels || 0}）。`
                : "开启后可让其他电脑免 SSH / VPN 通过同一中继连接本机 Herdr。",
            ),
          s?.allowMachine && s?.activeMachineInvite?.joinCmd
            ? v_flex()
                .w_full()
                .gap(8)
                .children([
                  div()
                    .w_full()
                    .px(10)
                    .py(7)
                    .rounded(7)
                    .bg(t.background)
                    .border_1()
                    .border_color(t.border)
                    .text_size(10.5)
                    .text_color(t.foreground)
                    .child(s.activeMachineInvite.joinCmd),
                  h_flex()
                    .gap(8)
                    .flex_wrap()
                    .children([
                      btn(
                        "copy-join-cmd",
                        "复制电脑接入命令",
                        true,
                        () => this.copyText(s.activeMachineInvite.joinCmd, "已复制电脑接入命令"),
                        false,
                      ),
                      btn(
                        "refresh-machine-code",
                        "刷新电脑配对码",
                        false,
                        (cx) => this.postAdmin(cx, "/api/admin/pair", { kind: "machine", label: "machine" }, "已刷新电脑配对码"),
                        this.busy,
                      ),
                    ]),
                ])
            : null,
        ]),
        card([
          h_flex()
            .w_full()
            .items_center()
            .justify_between()
            .children(
              kids([
                div().text_size(13).font_semibold().text_color(t.foreground).child(`已配对设备 · ${devices.length}`),
                running
                  ? btn(
                      "rotate-code",
                      "重置连接码",
                      false,
                      (cx) => this.postAdmin(cx, "/api/admin/rotate", {}, "已重置连接码并断开所有设备"),
                      this.busy,
                      true,
                    )
                  : null,
              ]),
            ),
          devices.length
            ? v_flex()
                .gap(6)
                .children(
                  devices.map((d) =>
                    h_flex()
                      .w_full()
                      .px(10)
                      .py(7)
                      .rounded(7)
                      .bg(t.background)
                      .border_1()
                      .border_color(t.border)
                      .items_center()
                      .justify_between()
                      .children([
                        v_flex()
                          .gap(1)
                          .children([
                            h_flex()
                              .gap(6)
                              .items_center()
                              .children([
                                div().text_size(12).font_medium().text_color(t.foreground).child(d.name || (d.role === "machine" ? "电脑" : "手机")),
                                div()
                                  .px(6)
                                  .h(16)
                                  .rounded(4)
                                  .flex()
                                  .items_center()
                                  .bg(d.role === "machine" ? withAlpha(t.accent, "22") : t.raised)
                                  .text_size(9.5)
                                  .font_medium()
                                  .text_color(d.role === "machine" ? t.accent : t.dim)
                                  .child(d.role === "machine" ? "电脑" : "手机"),
                              ]),
                            div().text_size(10).text_color(t.dim).child(`最近活跃：${relTime(d.lastSeenAt)}`),
                          ]),
                        btn(
                          `revoke-${d.id}`,
                          "踢下线",
                          false,
                          (cx) => this.postAdmin(cx, `/api/admin/devices/${encodeURIComponent(d.id)}/revoke`, {}, "已移除设备"),
                          this.busy,
                          true,
                        ),
                      ]),
                  ),
                )
            : div().text_size(11).text_color(t.dim).child("暂无已配对手机。扫描左侧二维码即可一键绑定。"),
        ]),
        ]),
      );

    return v_flex()
      .size_full()
      .bg(t.background)
      .overflow_y_scrollbar()
      .child(
        v_flex()
          .w_full()
          .max_w(980)
          .p(20)
          .gap(14)
          .children(
            kids([
              h_flex()
                .w_full()
                .items_center()
                .justify_between()
                .gap(12)
                .children([
                  h_flex()
                    .items_center()
                    .gap(10)
                    .children([
                      div().text_size(16).font_semibold().text_color(t.foreground).child("手机连接 · Herdr Mobile"),
                      div()
                        .px(9)
                        .h(22)
                        .rounded(999)
                        .flex()
                        .items_center()
                        .bg(badge.bg)
                        .text_size(10.5)
                        .font_medium()
                        .text_color(badge.color)
                        .child(badge.text),
                    ]),
                  h_flex()
                    .gap(8)
                    .children(
                      kids([
                        !running ? btn("svc-start", "启动服务", true, (cx) => this.serviceAction(cx, "start"), this.busy) : null,
                        running ? btn("svc-restart", "重启", false, (cx) => this.serviceAction(cx, "restart"), this.busy) : null,
                        running ? btn("svc-stop", "停止", false, (cx) => this.serviceAction(cx, "stop"), this.busy, true) : null,
                      ]),
                    ),
                ]),
              div()
                .text_size(11.5)
                .text_color(t.muted)
                .child("基于 Alma Relay Protocol 3 反向隧道，无需 cloudflared 或 VPN。手机端支持 Bots、审批卡片、支线与实时终端。"),
              this.notice
                ? this.noticeTone === "error"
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
                      .child(this.notice)
                  : div().text_size(11).text_color(t.accent).child(this.notice)
                : null,
              !running && this.error
                ? div()
                    .w_full()
                    .px(10)
                    .py(7)
                    .rounded(7)
                    .bg(withAlpha(t.blocked, "12"))
                    .border_1()
                    .border_color(withAlpha(t.blocked, "40"))
                    .text_size(10.5)
                    .text_color(t.blocked)
                    .child(`本机桥接未响应（:8379）：${this.error}`)
                : null,
              h_flex()
                .w_full()
                .gap(14)
                .items_start()
                .flex_wrap()
                .children([
                  div().w(340).flex_none().child(leftColumn),
                  rightColumn,
                ]),
            ]),
          ),
      );
  }
}
