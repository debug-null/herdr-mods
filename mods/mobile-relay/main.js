// Mobile Relay — 启动器。
//
// 设置界面已经搬到浏览器控制台（http://127.0.0.1:8377/#admin）：
// 配对、换远程方式、启停服务、看设备都在那边做，桌面面板只保留三件事：
//   1. 一眼看到中继现在能不能用；
//   2. 一键打开控制台；
//   3. 中继没在运行时，一键把它拉起来。
//
// 数据来自 relay 的 /api/admin/status（本机回环直连，不需要配对凭据）；
// 中继启动不起来时退回 /healthz 判断进程活没活。
import { View, div } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { exec, notify, theme, checking, window } from "herdr";

const CONSOLE_URL = "http://127.0.0.1:8377/#admin";
const ADMIN_STATUS = "http://127.0.0.1:8377/api/admin/status";
const HEALTH = "http://127.0.0.1:8377/healthz";
const RELAY_PORT = 8377;
const SERVICE_LABEL = "com.herdr-mobile-relay-hc.service";

// gpui-kit 的 child()/children() 不接受 null，条件子元素统一过滤掉。
const kids = (arr) => arr.filter((x) => x !== null && x !== undefined && x !== false);

export default class MobileRelay extends View {
  init(_props, cx) {
    this.state = { loading: true, status: null, alive: false, error: "" };
    this.busy = false; // 启动中：运行期状态，不进 this.state
    this.result = "";
    if (checking()) return;
    this.refresh(cx, true);
    cx.timer.every(5000, (cx2) => {
      if (window()?.visible === false) return;
      this.refresh(cx2);
    });
  }

  async refresh(cx) {
    let status = null;
    let alive = false;
    let error = "";
    try {
      const res = await fetch(ADMIN_STATUS);
      if (res.ok) {
        status = await res.json();
        alive = true;
      } else if (res.status >= 500) {
        error = `中继返回 ${res.status}`;
      }
    } catch (e) {
      error = String(e?.message ?? e);
    }
    if (!alive) {
      // 新版本没起来（或者正在重启）时，用 healthz 判断进程是否还活着。
      try {
        const res = await fetch(HEALTH);
        if (res.ok) {
          const health = await res.json();
          alive = health?.status === "ok";
        }
      } catch {
        /* 端口没人监听 —— 就是没在运行。 */
      }
    }
    this.state = { loading: false, status, alive, error };
    cx.notify();
  }

  openConsole() {
    exec("open", [CONSOLE_URL]);
  }

  copyConsole() {
    exec("bash", ["-lc", `printf %s '${CONSOLE_URL}' | pbcopy`]);
    notify({ title: "已复制", body: CONSOLE_URL, level: "info" });
  }

  async startRelay(cx) {
    if (this.busy) return;
    this.busy = true;
    this.result = "";
    cx.notify();
    try {
      const { stdout } = await exec("bash", [
        "-lc",
        `launchctl kickstart -k gui/$(id -u)/${SERVICE_LABEL} 2>&1 || true`,
      ]);
      this.result = `已发出启动命令${stdout?.trim() ? `：${stdout.trim().split("\n").slice(-1)[0]}` : ""}`;
      setTimeout(() => this.refresh(cx), 2500);
    } catch (e) {
      this.result = `启动失败：${String(e?.message ?? e)}`;
    } finally {
      this.busy = false;
      cx.notify();
    }
  }

  render(cx) {
    const t = theme();
    const s = this.state;
    const status = s.status ?? null;
    const running = s.alive && !this.busy;
    const publicUrl = status?.public_url || status?.tunnel?.public_url || "";
    const devices = status?.devices_paired ?? null;
    const version = status?.version || "";

    const conclusion = this.busy
      ? "正在启动中继…"
      : running
        ? "中继在运行，设置和手机配对都在控制台里。"
        : "中继没有运行。先启动它，再打开控制台。";

    const statusText = this.busy ? "● 启动中" : running ? "● 运行中" : "○ 未运行";
    const statusColor = this.busy ? t.working : running ? t.done : t.dim;

    const button = (label, primary, onClick, disabled) =>
      div()
        .px(12).py(6).rounded(6).border_1()
        .bg(primary ? (disabled ? t.surface : t.accent) : t.surface)
        .border_color(primary ? (disabled ? t.border : t.accent) : t.border)
        .text_size(11)
        .text_color(primary ? (disabled ? t.dim : t.accent_foreground) : t.foreground)
        .when(!disabled, (d) => d.hover((d2) => d2.bg(primary ? t.solid : t.hover)))
        .when(!disabled, (d) => d.cursor_pointer())
        .on_click(() => onClick())
        .child(label);

    const field = (label, value) =>
      h_flex().w_full().gap(8).children([
        div().w(56).flex_none().text_size(10).text_color(t.dim).child(label),
        div().text_size(11).text_color(t.muted).child(value),
      ]);

    return v_flex()
      .p(16).gap(12).size_full()
      .child(
        h_flex().w_full().gap(8).items_center().children([
          div().font_semibold().text_size(13).text_color(t.foreground).child("Mobile Relay"),
          div().text_size(10).text_color(statusColor).child(statusText),
        ]),
      )
      .child(div().text_size(11).text_color(running ? t.muted : t.working).child(conclusion))
      .child(
        h_flex().w_full().gap(8).flex_wrap().children([
          button("打开控制台", true, () => this.openConsole(), !running),
          button("复制控制台地址", false, () => this.copyConsole(), false),
          button(this.busy ? "启动中…" : "启动中继", false, () => this.startRelay(cx), running || this.busy),
        ]),
      )
      .child(
        v_flex()
          .w_full().max_w(720).p(10).gap(5).rounded(6).bg(t.surface)
          .border_1().border_color(t.border)
          .child(field("控制台", CONSOLE_URL))
          .when(!!publicUrl, (d) =>
            d.child(field("公网地址", publicUrl.replace(/^https?:\/\//, ""))),
          )
          .when(devices !== null, (d) =>
            d.child(field("已配对", `${devices} 台设备`)),
          )
          .when(!!version, (d) => d.child(field("版本", version))),
      )
      .child(
        div().text_size(10).text_color(t.dim).child(
          running
            ? "配对链接、远程方式、设备管理都在控制台里。"
            : `中继需要先在 :${RELAY_PORT} 上运行，控制台才能打开。`,
        ),
      )
      .children(
        kids([
          this.result ? div().text_size(10).text_color(t.muted).child(this.result) : null,
          s.error && !s.alive
            ? div().text_size(10).text_color(t.dim).child(`连接不上中继：${s.error}`)
            : null,
        ]),
      );
  }
}
