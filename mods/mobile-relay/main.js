import { View, div } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { exec, readTextFile, notify, theme, checking, home, window, agents, run } from "herdr";

const RELAY_HTTP = "http://127.0.0.1:8377";
const STATE_DIRS = [".config/herdr-mobile-relay-hc", ".config/herdr-mobile-relay"];
const RELEASE_RELAY = () => `${home()}/.local/share/herdr-mobile-relay/current/relay`;

function blank() {
  return {
    loading: true, health: null, support: null, env: {},
    svcInstalled: false, procs: [], deviceCount: null,
    tunnelUrl: "", pairingBusy: false, pairingMsg: "",
    updatedAt: 0,
  };
}

export default class MobileRelay extends View {
  init(_props, cx) {
    this.state = blank();
    this.pairingBusy = false;
    if (!checking()) {
      cx.timer.every(5000, (cx) => {
        if (window()?.visible !== false) this.refresh(cx);
      });
      this.refresh(cx);
    }
  }

  async refresh(cx) {
    const prev = this.state;
    const s = {
      ...blank(), loading: false, pairingMsg: prev.pairingMsg,
      // refresh() rebuilds state every 5s; the switch UI must survive that.
      switchBusy: prev.switchBusy, switchMsg: prev.switchMsg,
      pending: prev.pending, pendingAt: prev.pendingAt,
    };
    if (s.pending && Date.now() - (s.pendingAt || 0) > 6000) s.pending = "";
    const h = home();
    const jobs = [];

    jobs.push(
      fetch(`${RELAY_HTTP}/healthz`)
        .then((r) => (r.ok ? r.json() : null))
        .then((j) => { s.health = j; })
        .catch(() => {})
    );

    let stateDir = "";
    for (const d of STATE_DIRS) {
      const envText = await readTextFile(`${h}/${d}/relay.env`).catch(() => null);
      if (envText) {
        stateDir = `${h}/${d}`;
        this.stateDir = stateDir;
        for (const line of envText.split("\n")) {
          const m = line.match(/^([A-Z_]+)=(.*)$/);
          if (m && ["HERDR_RELAY_BACKEND", "HERDR_RELAY_PORT", "HERDR_TAILSCALE_PORT", "HERDR_GATEWAY_URL", "CLOUDFLARED_CONFIG"].includes(m[1])) {
            // relay.env writes values shell-quoted; strip the quotes for display.
            s.env[m[1]] = m[2].trim().replace(/^(['"])(.*)\1$/, "$2");
          }
        }
        break;
      }
    }

    if (stateDir) {
      jobs.push(
        readTextFile(`${stateDir}/support-state.json`)
          .then((t) => { if (t) s.support = JSON.parse(t); })
          .catch(() => {})
      );
      jobs.push(
        readTextFile(`${stateDir}/device-auth/devices.json`)
          .then((t) => {
            if (t) s.deviceCount = (JSON.parse(t).credentials || []).length;
          })
          .catch(() => {})
      );
    }

    jobs.push(
      exec("bash", [
        "-lc",
        [
          `echo "==SVC=="; ls "$HOME/Library/LaunchAgents/" 2>/dev/null | grep -i herdr-mobile || true`,
          `echo "==PROC=="; pgrep -x cloudflared >/dev/null && echo cloudflared; pgrep -x tailscale >/dev/null && echo tailscale; pgrep -f "herdr-mobile-relay serve" >/dev/null && echo relay-serve; true`,
          `echo "==URL=="; CFG="$HOME/.config/herdr-mobile-relay-hc/cloudflared/config.yml"; H=""; [ -f "$CFG" ] && H=$(sed -nE 's/^  - hostname: (.*)/\\1/p' "$CFG" | head -1); if [ -n "$H" ]; then echo "https://$H"; else LOG=$(ls -t "\${TMPDIR:-/tmp}"/herdr-cloudflared.* 2>/dev/null | head -1); [ -n "$LOG" ] && sed -nE 's|.*(https://[^ ]*\\.trycloudflare\\.com).*|\\1|p' "$LOG" 2>/dev/null | head -1; fi; true`,
        ].join("; "),
      ])
        .then((r) => {
          const out = r.stdout || "";
          s.svcInstalled = !!(out.split("==SVC==")[1]?.split("==PROC==")[0] || "").trim();
          const proc = (out.split("==PROC==")[1]?.split("==URL==")[0] || "").trim();
          s.procs = proc ? proc.split("\n").map((x) => x.trim()).filter(Boolean) : [];
          s.tunnelUrl = (out.split("==URL==")[1] || "").trim();
        })
        .catch(() => {})
    );

    await Promise.all(jobs);
    s.updatedAt = Date.now();
    this.state = s;
    cx.notify();
  }

  // ---------- 操作 ----------

  copyText(text, msg) {
    exec("bash", ["-lc", `printf '%s' '${text.replace(/'/g, "'\\''")}' | pbcopy`])
      .then(() => notify({ title: "Mobile Relay", body: msg, level: "info", timeout: 2000 }))
      .catch(() => {});
  }

  genPairing(cx) {
    if (this.pairingBusy) return;
    const host = (this.state.tunnelUrl || "").replace(/^https:\/\//, "").replace(/\/$/, "");
    if (!host) {
      this.state.pairingMsg = "未检测到隧道地址";
      cx.notify();
      return;
    }
    this.pairingBusy = true;
    this.state.pairingMsg = "正在生成配对链接…";
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const env = `${this.stateDir || home() + "/.config/herdr-mobile-relay-hc"}/relay.env`;
        const r = await exec("bash", [
          "-lc",
          `HERDR_RELAY_ENV='${env}' '${RELEASE_RELAY()}/setup-link.sh' '${host}' 2>/dev/null`,
        ], { timeout: 20000 });
        const link = (r.stdout.match(/https:\/\/[^\s]+trycloudflare[^\s]*#[^\s]+/) || [])[0]
          || (r.stdout.match(/https:\/\/[^\s]+#[^\s]+/) || [])[0];
        if (link) {
          await exec("bash", ["-lc", `printf '%s' '${link}' | pbcopy`]).catch(() => {});
          this.state.pairingMsg = "配对链接已复制（10 分钟内有效）";
          notify({ title: "Mobile Relay", body: "配对链接已复制，10 分钟内有效", level: "info", timeout: 3000 });
        } else {
          this.state.pairingMsg = "生成失败：未在输出中找到链接";
        }
      } catch {
        this.state.pairingMsg = "生成失败";
      }
      this.pairingBusy = false;
      cx.notify();
    });
  }

  // Two-step confirm: the first click arms, the second runs the switch here.
  armTransport(kind, cx) {
    const s = this.state;
    if (s.switchBusy) return;
    if (s.pending === kind) {
      this.applyTransport(kind, cx);
      return;
    }
    s.pending = kind;
    s.pendingAt = Date.now();
    s.switchMsg = "";
    cx.notify();
  }

  applyTransport(kind, cx) {
    const s = this.state;
    const spec = {
      temporary: { script: "plugin-choose-transport.sh temporary" },
      stable: { script: s.env.CLOUDFLARED_CONFIG ? "install-service.sh" : "plugin-install-service.sh" },
      community: { script: "plugin-choose-transport.sh community" },
      // Tailscale's setup insists on a TTY for its confirmation; a pty answers it.
      "tailscale-on": { script: "tailscale-setup.sh", pty: true },
      "tailscale-off": { script: "tailscale-off.sh" },
    }[kind];
    if (!spec || s.switchBusy) return;
    const script = spec.script;
    const label = {
      temporary: "Cloudflare 临时隧道", stable: "Cloudflare 固定隧道",
      community: "WebRTC 社区网关", "tailscale-on": "Tailscale", "tailscale-off": "关闭 Tailscale",
    }[kind];

    s.pending = "";
    s.switchBusy = true;
    s.switchMsg = `正在切换到${label}…`;
    cx.notify();
    cx.spawn(async (cx2) => {
      try {
        const cmd = spec.pty
          ? `printf 'y\\n' | script -q /dev/null bash -c 'bash ${script}; echo "EXITCODE:$?"'`
          : `bash ${script} 2>&1`;
        const r = await exec("bash", [
          "-lc",
          `cd '${RELEASE_RELAY()}' && ${cmd}`,
        ], { timeout: 120000 });
        const lines = (r.stdout || "").split("\n").map((x) => x.replace(/\r/g, "").trim()).filter(Boolean);
        const codeLine = lines.find((l) => l.startsWith("EXITCODE:"));
        const code = codeLine ? Number(codeLine.slice("EXITCODE:".length)) : r.code;
        const last = lines.filter((l) => !l.startsWith("EXITCODE:") && !l.startsWith("^D") && l !== "y").pop() || "已执行";
        const ok = code === 0;
        s.switchMsg = `${label}${ok ? "：" : " 失败："}${last}`;
        notify({
          title: "Mobile Relay",
          body: ok ? `${label} 切换完成` : `${label} 切换失败`,
          level: ok ? "info" : "warning",
          timeout: 3000,
        });
      } catch (e) {
        s.switchMsg = `${label} 切换失败：${String(e).slice(0, 90)}`;
      }
      s.switchBusy = false;
      cx2.notify();
      this.refresh(cx2);
    });
  }

  // ---------- 渲染 ----------

  row(label, value, color) {
    const t = theme();
    return h_flex()
      .gap(8)
      .child(div().w(72).text_color(t.dim).child(label))
      .child(div().flex_1().text_color(color || t.foreground).truncate().child(value));
  }

  section(title) {
    const t = theme();
    return div().text_color(t.muted).text_size(11).mt(8).mb(2).child(title);
  }

  dot(ok, warn) {
    const t = theme();
    return div().size(8).rounded_full().bg(ok ? t.done : warn ? t.working : t.blocked).mt(4);
  }

  btn(id, label, fn, disabled) {
    const t = theme();
    return h_flex()
      .id(id)
      .px(10).py(4).rounded(6)
      .bg(disabled ? t.surface : t.raised)
      .when(!disabled, (el) => el.hover((s) => s.bg(t.hover)).on_click((_e, cx) => fn(cx)))
      .text_color(disabled ? t.dim : t.foreground).text_size(12)
      .child(label);
  }

  render(cx) {
    const t = theme();
    const s = this.state;
    const h = s.health;
    const running = !!(h && h.status === "ok");
    const ready = h?.readiness === "ready";
    const backend = s.env.HERDR_RELAY_BACKEND || "";
    const port = s.env.HERDR_RELAY_PORT || "8377";
    const relayProc = s.procs.includes("relay-serve");
    const hasCf = s.procs.includes("cloudflared");
    const hasTs = s.procs.includes("tailscale");

    const comp = s.support?.components || {};
    const compKeys = [["http", "HTTP"], ["poller", "轮询"], ["push", "推送"], ["udp", "UDP"], ["persistence", "持久化"]];

    let needAttention = 0;
    try {
      for (const a of agents()) if (a.status === "blocked" || a.status === "done") needAttention++;
    } catch {}

    const tsOn = !!s.env.HERDR_TAILSCALE_PORT;
    const gatewayUrl = (s.env.HERDR_GATEWAY_URL || "").trim();
    const isQuick = s.tunnelUrl.includes("trycloudflare.com");
    const cfSelected = !tsOn && !gatewayUrl && (!!s.env.CLOUDFLARED_CONFIG || hasCf || !!s.tunnelUrl);
    const transportLabel = tsOn
      ? `Tailscale（HTTPS ${s.env.HERDR_TAILSCALE_PORT}）`
      : gatewayUrl ? "WebRTC 网关"
        : cfSelected ? (isQuick ? "Cloudflare 临时隧道" : "Cloudflare 固定隧道")
          : "仅本地";
    // Every chooser script refuses while Tailscale is selected; turn it off first.
    const switchBlocked = tsOn;
    const cfLabel = s.tunnelUrl && !isQuick ? "Cloudflare 固定隧道" : "Cloudflare 临时隧道";
    const tunnels = [hasCf && cfLabel, hasTs && "Tailscale"].filter(Boolean);
    const svcText = s.svcInstalled
      ? relayProc ? "launchd 服务运行中" : "已安装·未运行"
      : relayProc ? "运行中（手动）" : "未安装";
    const tunnelHost = s.tunnelUrl.replace(/^https:\/\//, "");
    const updated = s.updatedAt ? new Date(s.updatedAt).toTimeString().slice(0, 8) : "—";

    return v_flex()
      .id("root")
      .size_full()
      .bg(t.surface)
      .p(14).gap(2)
      .text_size(12)
      .overflow_y_scrollbar()
      .children([
        h_flex().items_center().gap(8)
          .child(div().size(9).rounded_full().bg(running ? t.done : t.blocked))
          .child(div().font_semibold().text_size(15).text_color(t.foreground).child("Mobile Relay"))
          .child(div().text_color(running ? t.done : t.blocked).text_size(11).child(running ? "运行中" : "未运行"))
          .child(div().flex_1())
          .child(div().text_color(t.dim).text_size(10).child(`更新于 ${updated}`)),

        this.section("状态"),
        h_flex().gap(24).children([
          v_flex().flex_1().gap(2).children([
            this.row("版本", h?.version || s.support?.version || "—"),
            this.row("后端", backend === "hc" ? "herdr-app (core)" : backend || "—"),
            this.row("监听", `127.0.0.1:${port}`),
          ]),
          v_flex().flex_1().gap(2).children([
            this.row("就绪", ready ? "ready" : h ? h.readiness || "—" : "—", ready ? t.done : t.working),
            this.row("网关", h?.gateway?.enabled ? (h.gateway.registered ? "已注册" : "已启用") : "未启用", h?.gateway?.enabled ? t.working : t.dim),
            this.row("设备", s.deviceCount === null ? "—" : `${s.deviceCount} 台已配对`),
          ]),
        ]),

        h_flex().gap(10).mt(2).children(
          compKeys.map(([k, label]) =>
            h_flex().gap(4).items_center()
              .child(this.dot(comp[k] === "running", comp[k] && comp[k] !== "running"))
              .child(div().text_color(comp[k] === "running" ? t.foreground : t.dim).text_size(11).child(label)))
        ),

        this.section("隧道"),
        this.row("服务", svcText, relayProc ? t.done : t.dim),
        this.row("传输", tunnels.length ? tunnels.join("、") : "仅本地", tunnels.length ? t.foreground : t.dim),
        h_flex().gap(8).items_center()
          .child(div().w(72).text_color(t.dim).child("公网地址"))
          .child(
            h_flex().id("tunnel-url").flex_1()
              .when(!!s.tunnelUrl, (el) => el.hover((x) => x.text_color(t.accent)))
              .on_click((_e, cx2) => { if (s.tunnelUrl) this.copyText(s.tunnelUrl, "公网地址已复制"); })
              .child(div().text_color(s.tunnelUrl ? t.accent : t.dim).truncate()
                .child(s.tunnelUrl ? tunnelHost : hasCf ? "地址提取中…" : "无（隧道未运行）"))
          ),

        this.section("传输方式"),
        this.row("当前", transportLabel, tsOn || gatewayUrl || cfSelected ? t.foreground : t.dim),
        h_flex().gap(6).children([
          this.btn("temporary",
            s.pending === "temporary" ? "确认切换到临时隧道？" : cfSelected && isQuick ? "临时隧道（当前）" : "Cloudflare 临时隧道",
            (cx2) => this.armTransport("temporary", cx2), s.switchBusy || switchBlocked || (cfSelected && isQuick)),
          this.btn("stable",
            s.pending === "stable" ? "确认切换到固定隧道？" : cfSelected && !isQuick ? "固定隧道（当前）" : "Cloudflare 固定隧道",
            (cx2) => this.armTransport("stable", cx2), s.switchBusy || switchBlocked),
          this.btn("community",
            s.pending === "community" ? "确认切换到社区网关？" : gatewayUrl ? "社区网关（当前）" : "WebRTC 社区网关",
            (cx2) => this.armTransport("community", cx2), s.switchBusy || switchBlocked || !!gatewayUrl),
        ]),
        h_flex().gap(6).children([
          this.btn("tailscale-on",
            s.pending === "tailscale-on" ? "确认开启 Tailscale？" : tsOn ? "Tailscale（当前）" : "开启 Tailscale",
            (cx2) => this.armTransport("tailscale-on", cx2), s.switchBusy || tsOn),
          this.btn("tailscale-off",
            s.pending === "tailscale-off" ? "确认关闭 Tailscale？" : "关闭 Tailscale",
            (cx2) => this.armTransport("tailscale-off", cx2), s.switchBusy || !tsOn),
        ]),
        div().text_color(s.switchBusy ? t.working : t.dim).text_size(10).mt(2)
          .child(s.switchBusy ? `${s.switchMsg}（处理中，请稍候）`
            : s.pending ? "再次点击高亮按钮确认；5 秒内有效"
              : s.switchMsg || (switchBlocked
                ? "切换前需先关闭 Tailscale；切换会重启中继，手机需重新扫码配对。"
                : "切换会重启中继，手机需重新扫码配对。")),

        this.section("配对"),
        h_flex().gap(8).items_center()
          .child(this.btn("gen-pair", this.pairingBusy ? "生成中…" : "生成配对链接", (cx2) => this.genPairing(cx2), this.pairingBusy))
          .child(div().text_color(t.dim).text_size(11).child(s.pairingMsg || "链接含一次性令牌，10 分钟内有效")),

        this.section("Agent"),
        this.row("需要处理", `${needAttention} 个`, needAttention ? t.working : t.dim),

        h_flex().gap(6).mt(10)
          .child(this.btn("open-web", "打开 Web 端", () => exec("open", [`${RELAY_HTTP}/`]).catch(() => {})))
          .child(this.btn("copy-addr", "复制本地地址", () => this.copyText(`${RELAY_HTTP}/`, "本地地址已复制")))
          .child(this.btn("open-dir", "配置目录", () => exec("open", [this.stateDir || `${home()}/.config/herdr-mobile-relay-hc`]).catch(() => {}))),
      ]);
  }
}
