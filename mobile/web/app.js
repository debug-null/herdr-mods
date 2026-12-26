// Herdr Mobile PWA — Obsidian, Alma-inspired mobile remote UI.

const BASE = (location.pathname.match(/^\/c\/[^/]+/) || [""])[0];
const STORAGE_KEY = `herdr_mobile_auth:${location.origin}${BASE}`;

const state = {
  token: "",
  deviceId: "",
  hostName: "",
  lanUrl: "",
  pairing: false,
  pairError: "",
  wsStatus: "connecting", // connecting | ok | warn
  tab: "bots", // bots | terms | events
  eventFilter: "all", // all | urgent | sched
  snapshot: null,
  detail: null, // { type: 'bot'|'terminal', botId?, addr? }
  screen: null,
  autoScroll: true,
  composerText: "",
  sending: false,
  showKeypad: false,
  showSettings: false,
  showSpawn: false,
};

let ws = null;
let reconnectTimer = null;
let reconnectAttempt = 0;

function loadAuth() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return;
    const parsed = JSON.parse(raw);
    state.token = parsed.token || "";
    state.deviceId = parsed.deviceId || "";
    state.hostName = parsed.hostName || "";
  } catch {
    state.token = "";
  }
}

function saveAuth(auth) {
  state.token = auth.token;
  state.deviceId = auth.deviceId || "";
  state.hostName = auth.hostName || "";
  localStorage.setItem(STORAGE_KEY, JSON.stringify(auth));
}

function clearAuth() {
  state.token = "";
  state.deviceId = "";
  state.snapshot = null;
  state.detail = null;
  state.screen = null;
  localStorage.removeItem(STORAGE_KEY);
}

function toast(msg, kind = "") {
  const root = document.getElementById("toast-root");
  if (!root) return;
  const el = document.createElement("div");
  el.className = `toast ${kind}`;
  el.textContent = msg;
  root.appendChild(el);
  setTimeout(() => el.remove(), 2600);
}

function escapeHtml(s) {
  return String(s || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function ansiToHtml(raw) {
  const text = String(raw || "").replace(/\r\n/g, "\n").replace(/\r/g, "");
  // Strip OSC sequences cleanly first.
  const cleaned = text.replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "");
  const re = /\x1b\[([0-9;?]*)([@-~])/g;
  let out = "";
  let last = 0;
  let fg = "";
  let bold = false;
  let dim = false;
  let openSpan = false;

  const closeSpan = () => {
    if (openSpan) {
      out += "</span>";
      openSpan = false;
    }
  };
  const applySpan = () => {
    closeSpan();
    const cls = [];
    if (fg) cls.push(fg);
    if (bold) cls.push("ansi-b");
    if (dim) cls.push("ansi-d");
    if (cls.length) {
      out += `<span class="${cls.join(" ")}">`;
      openSpan = true;
    }
  };

  let m;
  while ((m = re.exec(cleaned)) !== null) {
    if (m.index > last) out += escapeHtml(cleaned.slice(last, m.index));
    last = re.index + m[0].length;
    if (m[2] !== "m") continue;
    const codes = (m[1] || "0").split(";").map((x) => Number(x || 0));
    for (let i = 0; i < codes.length; i++) {
      const c = codes[i];
      if (c === 0) {
        fg = "";
        bold = false;
        dim = false;
      } else if (c === 1) bold = true;
      else if (c === 2) dim = true;
      else if (c === 22) {
        bold = false;
        dim = false;
      } else if (c === 39) fg = "";
      else if ((c >= 30 && c <= 37) || (c >= 90 && c <= 97)) fg = `ansi-${c}`;
      else if (c === 38 && codes[i + 1] === 5) i += 2;
      else if (c === 38 && codes[i + 1] === 2) i += 4;
    }
    applySpan();
  }
  if (last < cleaned.length) out += escapeHtml(cleaned.slice(last));
  closeSpan();
  return out;
}

function statusLabel(s) {
  switch (s) {
    case "blocked": return "等你决定";
    case "working": return "工作中";
    case "done": return "已完成";
    case "idle": return "空闲";
    case "offline": return "离线";
    default: return s || "未知";
  }
}

function relTime(ts) {
  if (!ts) return "";
  const n = Number(ts);
  const ms = n > 1e12 ? n : n * 1000;
  const diff = Math.max(0, Math.floor((Date.now() - ms) / 1000));
  if (diff < 60) return "刚刚";
  if (diff < 3600) return `${Math.floor(diff / 60)} 分钟前`;
  if (diff < 86400) return `${Math.floor(diff / 3600)} 小时前`;
  return `${Math.floor(diff / 86400)} 天前`;
}

async function api(path, opts = {}) {
  const headers = { ...(opts.headers || {}) };
  if (state.token) headers.Authorization = `Bearer ${state.token}`;
  if (opts.body !== undefined) {
    headers["content-type"] = "application/json";
  }
  const res = await fetch(`${BASE}${path}`, {
    method: opts.method || "GET",
    headers,
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (res.status === 401 && state.token) {
    clearAuth();
    disconnectWs();
    render();
    throw new Error("设备授权已失效，请重新扫码配对");
  }
  if (!res.ok) throw new Error(data.error || `请求失败 (${res.status})`);
  return data;
}

function defaultDeviceName() {
  const ua = navigator.userAgent || "";
  if (/iPhone/i.test(ua)) return "iPhone";
  if (/iPad/i.test(ua)) return "iPad";
  if (/Android/i.test(ua)) return "Android";
  return "手机浏览器";
}

async function pairWithCode(code, deviceName) {
  const clean = String(code || "").trim();
  if (!clean) {
    state.pairError = "请输入配对码";
    render();
    return;
  }
  state.pairing = true;
  state.pairError = "";
  render();
  try {
    const res = await fetch(`${BASE}/api/pair`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code: clean, deviceName: deviceName || defaultDeviceName() }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `配对失败 (${res.status})`);
    saveAuth({ token: data.deviceToken, deviceId: data.deviceId, hostName: data.hostName });
    state.pairing = false;
    state.pairError = "";
    toast("已连接 Herdr", "ok");
    connectWs();
    render();
  } catch (err) {
    state.pairing = false;
    state.pairError = err.message;
    render();
  }
}

function wsUrl() {
  const proto = location.protocol === "https:" ? "wss:" : "ws:";
  return `${proto}//${location.host}${BASE}/ws`;
}

function disconnectWs() {
  clearTimeout(reconnectTimer);
  reconnectTimer = null;
  if (ws) {
    try {
      ws.close();
    } catch {}
    ws = null;
  }
}

function connectWs() {
  if (!state.token) return;
  disconnectWs();
  state.wsStatus = reconnectAttempt > 0 ? "warn" : "connecting";
  renderHeaderStatus();

  const sock = new WebSocket(wsUrl());
  ws = sock;

  sock.addEventListener("open", () => {
    if (ws !== sock) return;
    sock.send(JSON.stringify({ type: "auth", token: state.token }));
  });

  sock.addEventListener("message", (event) => {
    if (ws !== sock) return;
    let msg;
    try {
      msg = JSON.parse(event.data);
    } catch {
      return;
    }
    if (msg.type === "authed") {
      reconnectAttempt = 0;
      state.wsStatus = "ok";
      if (msg.hostName) state.hostName = msg.hostName;
      if (typeof msg.lanUrl === "string") state.lanUrl = msg.lanUrl;
      if (state.detail?.addr) {
        sock.send(JSON.stringify({ type: "watch", addr: state.detail.addr }));
      }
      renderHeaderStatus();
      return;
    }
    if (msg.type === "snapshot") {
      state.snapshot = msg.data;
      if (msg.data?.hostName) state.hostName = msg.data.hostName;
      // Keep detail address synced if a Bot just came online.
      if (state.detail?.type === "bot" && !state.detail.addr) {
        const bot = (msg.data?.bots || []).find((b) => b.id === state.detail.botId);
        if (bot?.address) {
          state.detail.addr = bot.address;
          sock.send(JSON.stringify({ type: "watch", addr: bot.address }));
        }
      }
      if (!state.showSpawn && !state.showSettings && !isTypingInlineReply()) {
        render();
      } else {
        renderHeaderStatus();
      }
      return;
    }
    if (msg.type === "screen") {
      if (state.detail?.addr && msg.addr === state.detail.addr) {
        state.screen = msg.data;
        updateTerminalDom();
      }
    }
  });

  sock.addEventListener("close", (ev) => {
    if (ws !== sock) return;
    ws = null;
    if (ev.code === 4401 || ev.code === 4403) {
      clearAuth();
      toast("连接已撤销，请重新配对", "err");
      render();
      return;
    }
    state.wsStatus = "warn";
    renderHeaderStatus();
    const delay = Math.min(8000, 1500 * 2 ** Math.min(reconnectAttempt, 3));
    reconnectAttempt++;
    reconnectTimer = setTimeout(connectWs, delay);
  });
}

function isTypingInlineReply() {
  const active = document.activeElement;
  return Boolean(active && active.tagName === "INPUT" && active.dataset.inlineReply === "1");
}

function renderHeaderStatus() {
  const pill = document.getElementById("conn-pill");
  if (!pill) return;
  const cls = state.wsStatus === "ok" ? "ok" : "warn";
  const label = state.wsStatus === "ok" ? (BASE ? "中继在线" : "已连接") : "重连中…";
  pill.className = `conn-pill ${cls}`;
  pill.innerHTML = `<span class="dot"></span>${escapeHtml(label)}`;
}

function updateTerminalDom() {
  const pre = document.getElementById("terminal-pre");
  if (!pre) {
    render();
    return;
  }
  const prevDist = pre.scrollHeight - pre.scrollTop - pre.clientHeight;
  pre.innerHTML = state.screen ? ansiToHtml(state.screen.raw || state.screen.clean) : "等待终端输出…";
  if (state.autoScroll || prevDist < 48) {
    pre.scrollTop = pre.scrollHeight;
    state.autoScroll = true;
  }
  const quick = document.getElementById("quickbar");
  if (quick) quick.innerHTML = renderQuickbarHtml();
  bindQuickbarEvents();
}

function openBotDetail(bot) {
  state.detail = { type: "bot", botId: bot.id, addr: bot.address || "" };
  state.screen = null;
  state.autoScroll = true;
  state.showKeypad = false;
  if (ws && ws.readyState === WebSocket.OPEN && state.detail.addr) {
    ws.send(JSON.stringify({ type: "watch", addr: state.detail.addr }));
  }
  render();
}

function openTerminalDetail(addr, botId = "") {
  state.detail = { type: botId ? "bot" : "terminal", botId, addr };
  state.screen = null;
  state.autoScroll = true;
  state.showKeypad = false;
  if (ws && ws.readyState === WebSocket.OPEN && addr) {
    ws.send(JSON.stringify({ type: "watch", addr }));
  }
  render();
}

function closeDetail() {
  state.detail = null;
  state.screen = null;
  state.showSpawn = false;
  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify({ type: "unwatch" }));
  }
  render();
}

function currentBot() {
  if (!state.detail?.botId || !state.snapshot) return null;
  return (state.snapshot.bots || []).find((b) => b.id === state.detail.botId) || null;
}

function currentTerminalMeta() {
  if (!state.detail?.addr || !state.snapshot) return null;
  const addr = state.detail.addr;
  for (const b of state.snapshot.bots || []) {
    if (b.address === addr) return { title: b.name, status: b.status, cwd: b.cwd };
    const t = (b.tasks || []).find((k) => k.address === addr);
    if (t) return { title: t.title, status: t.status, cwd: t.cwd };
  }
  const term = (state.snapshot.terminals || []).find((t) => t.address === addr);
  return term ? { title: term.title || term.name || addr, status: term.status, cwd: term.cwd } : null;
}

function renderNeedsYouHtml() {
  const items = state.snapshot?.needsYou || [];
  if (!items.length) return "";
  const cards = items
    .map((item) => {
      if (item.kind === "decision") {
        const opts = (item.options || [])
          .map(
            (opt, i) =>
              `<button class="chip ${i === 0 ? "primary" : ""}" data-decision-id="${escapeHtml(item.logId)}" data-answer="${escapeHtml(opt)}">${escapeHtml(opt)}</button>`,
          )
          .join("");
        return `
          <div class="need-card">
            <div class="need-top">
              <span class="need-badge">${escapeHtml(item.botName || "Bot")}</span>
              <div class="need-title">${escapeHtml(item.title)}</div>
            </div>
            ${item.summary ? `<pre class="need-preview">${escapeHtml(item.summary)}</pre>` : ""}
            ${opts ? `<div class="chip-row">${opts}</div>` : ""}
            <form class="inline-reply" data-decision-form="${escapeHtml(item.logId)}">
              <input data-inline-reply="1" name="reply" placeholder="输入回复…" autocomplete="off" />
              <button class="chip primary" type="submit">回复</button>
            </form>
          </div>`;
      }
      if (item.kind === "terminal_blocked") {
        const btns = (item.quickActions || [])
          .map(
            (a) =>
              `<button class="chip ${a.tone || ""}" data-term-addr="${escapeHtml(item.address)}" data-keys="${escapeHtml(JSON.stringify(a.keys))}">${escapeHtml(a.label)}</button>`,
          )
          .join("");
        return `
          <div class="need-card">
            <div class="need-top">
              <span class="need-badge">${escapeHtml(item.botName || "终端")}</span>
              <div class="need-title">${escapeHtml(item.title)}</div>
              <button class="chip muted" data-open-term="${escapeHtml(item.address)}" data-open-bot="${escapeHtml(item.botId || "")}">查看</button>
            </div>
            <pre class="need-preview">${escapeHtml(item.summary)}</pre>
            <div class="chip-row">${btns}</div>
          </div>`;
      }
      return `
        <div class="need-card">
          <div class="need-top">
            <span class="need-badge">定时异常</span>
            <div class="need-title">${escapeHtml(item.title)}</div>
          </div>
          <pre class="need-preview">${escapeHtml(item.summary)}</pre>
        </div>`;
    })
    .join("");
  return `
    <section class="needs-deck">
      <div class="section-head urgent">
        <span>需要你处理 · ${items.length}</span>
      </div>
      ${cards}
    </section>`;
}

function renderBotsTab() {
  const bots = state.snapshot?.bots || [];
  if (!bots.length) {
    return `<div class="empty-box">还没有检测到 Bot<br/><small>在 Herdr 桌面端创建 Bot 后会自动出现在这里</small></div>`;
  }
  const cards = bots
    .map((b) => {
      const initial = (b.name || "B").slice(0, 1).toUpperCase();
      const subTasks = b.taskCount ? `<span class="meta-tag">支线 ${b.taskCount}</span>` : "";
      const sched = b.scheduleCount ? `<span class="meta-tag">定时 ${b.scheduleCount}</span>` : "";
      const model = b.model ? `<span class="meta-tag">${escapeHtml(b.model)}</span>` : "";
      const agentTag = `<span class="meta-tag">${escapeHtml(b.agent)}</span>`;
      const desc = b.topic || b.statusMsg || b.preview || b.role || (b.online ? "在线" : "点开即启动");
      return `
        <button class="bot-card ${escapeHtml(b.status)}" data-open-bot-id="${escapeHtml(b.id)}">
          <div class="card-row">
            <div class="avatar-dot" style="background:${escapeHtml(b.color || "#60A5FA")}">${escapeHtml(initial)}</div>
            <div class="card-main">
              <div class="card-title">${escapeHtml(b.name)}</div>
              <div class="card-sub">${escapeHtml(desc)}</div>
            </div>
            <span class="status-pill ${escapeHtml(b.status)}">${statusLabel(b.status)}</span>
          </div>
          <div class="meta-row">${agentTag}${model}${subTasks}${sched}</div>
        </button>`;
    })
    .join("");
  return `
    <div class="section-head"><span>常驻 Bots · ${bots.length}</span></div>
    <div class="card-list">${cards}</div>`;
}

function renderTermsTab() {
  const groups = state.snapshot?.groups || [];
  if (!groups.length) {
    return `<div class="empty-box">当前没有运行中的项目终端</div>`;
  }
  return groups
    .map((g) => {
      const items = g.items
        .map(
          (t) => `
          <button class="term-card ${escapeHtml(t.status)}" data-open-term="${escapeHtml(t.address)}" data-open-bot="">
            <div class="card-row">
              <span class="status-dot ${escapeHtml(t.status)}"></span>
              <div class="card-main">
                <div class="card-title">${escapeHtml(t.title || t.name || t.address)}</div>
                <div class="card-sub">${escapeHtml(t.app || "terminal")} · ${escapeHtml(t.address)}${t.statusMsg ? ` · ${escapeHtml(t.statusMsg)}` : ""}</div>
              </div>
              <span class="status-pill ${escapeHtml(t.status)}">${statusLabel(t.status)}</span>
            </div>
          </button>`,
        )
        .join("");
      return `
        <div class="section-head"><span>${escapeHtml(g.name)} · ${g.items.length}</span></div>
        <div class="card-list" style="margin-bottom:14px">${items}</div>`;
    })
    .join("");
}

function renderEventsTab() {
  const events = state.snapshot?.events || [];
  const schedules = state.snapshot?.schedules || [];
  const filters = [
    ["all", "全部"],
    ["urgent", "待处理"],
    ["sched", "定时任务"],
  ]
    .map(
      ([id, label]) =>
        `<button class="filter-pill ${state.eventFilter === id ? "active" : ""}" data-ev-filter="${id}">${label}</button>`,
    )
    .join("");

  let listHtml = "";
  if (state.eventFilter === "sched") {
    listHtml = schedules.length
      ? schedules
          .map(
            (s) => `
          <div class="event-card">
            <div class="card-row">
              <div class="card-main">
                <div class="card-title">${escapeHtml(s.name)}</div>
                <div class="card-sub">${escapeHtml(s.cron)} · ${s.lastRunAt ? relTime(s.lastRunAt) : "尚未执行"}</div>
              </div>
              <span class="status-pill ${s.lastStatus === "failed" ? "blocked" : s.enabled ? "done" : ""}">
                ${s.lastStatus === "failed" ? "失败" : s.enabled ? "启用" : "停用"}
              </span>
            </div>
            ${s.lastError ? `<pre class="need-preview">${escapeHtml(s.lastError)}</pre>` : ""}
          </div>`,
          )
          .join("")
      : `<div class="empty-box">暂无定时任务</div>`;
  } else {
    const filtered = state.eventFilter === "urgent" ? events.filter((e) => e.state === "blocked") : events;
    listHtml = filtered.length
      ? filtered
          .map(
            (e) => `
          <div class="event-card">
            <div class="card-row">
              <div class="card-main">
                <div class="card-title">${escapeHtml(e.title || e.bot_name || e.bot_id || "动态")}</div>
                <div class="card-sub">${escapeHtml(e.bot_name || e.bot_id || "")} · ${relTime(e.created_at || e.at)}</div>
              </div>
              <span class="status-pill ${escapeHtml(e.state || "")}">${statusLabel(e.state || "done")}</span>
            </div>
            ${e.summary || e.message ? `<div class="event-summary clamped" data-toggle-clamp="1">${escapeHtml(e.summary || e.message)}</div>` : ""}
          </div>`,
          )
          .join("")
      : `<div class="empty-box">暂无动态记录</div>`;
  }

  return `<div class="filter-row">${filters}</div><div class="card-list">${listHtml}</div>`;
}

function renderQuickbarHtml() {
  const ctxActions = state.screen?.quickActions || [];
  const defaultKeys = state.showKeypad
    ? [
        { label: "Enter ↵", keys: ["enter"], tone: "primary" },
        { label: "y", keys: ["y", "enter"] },
        { label: "n", keys: ["n", "enter"] },
        { label: "Esc", keys: ["esc"] },
        { label: "Tab", keys: ["tab"] },
        { label: "↑", keys: ["up"] },
        { label: "↓", keys: ["down"] },
        { label: "Ctrl+C", keys: ["ctrl+c"], tone: "danger" },
      ]
    : [];
  const items = [...ctxActions, ...defaultKeys];
  const toggleBtn = `<button class="key-chip" id="toggle-keypad">${state.showKeypad ? "收起按键" : "⌨ 按键"}</button>`;
  const chips = items
    .map(
      (a) =>
        `<button class="key-chip ${a.tone || ""}" data-quick-keys="${escapeHtml(JSON.stringify(a.keys))}">${escapeHtml(a.label)}</button>`,
    )
    .join("");
  return `${toggleBtn}${chips}`;
}

function renderDetailView() {
  const bot = currentBot();
  const meta = currentTerminalMeta();
  const title = state.screen?.terminal?.title || meta?.title || bot?.name || state.detail.addr || "会话";
  const status = meta?.status || bot?.status || "offline";
  const cwd = meta?.cwd || bot?.cwd || "";

  let stripHtml = "";
  if (bot && (bot.tasks || []).length > 0) {
    const pills = [
      `<button class="subtask-pill ${state.detail.addr === bot.address ? "active" : ""}" data-switch-addr="${escapeHtml(bot.address || "")}">
        <span class="status-dot ${escapeHtml(bot.status)}"></span>主会话
      </button>`,
      ...bot.tasks.map(
        (k) => `
        <button class="subtask-pill ${state.detail.addr === k.address ? "active" : ""}" data-switch-addr="${escapeHtml(k.address)}">
          <span class="status-dot ${escapeHtml(k.status)}"></span>${escapeHtml(k.title)}
        </button>`,
      ),
    ];
    stripHtml = `<div class="subtask-strip">${pills.join("")}</div>`;
  }

  const termContent = !state.detail.addr
    ? "该 Bot 当前离线，直接发送消息将自动唤醒并恢复原会话。"
    : state.screen
      ? ansiToHtml(state.screen.raw || state.screen.clean)
      : "正在同步终端画面…";

  return `
    <header class="topbar">
      <button class="icon-btn" id="btn-back">←</button>
      <div class="topbar-title">
        <h1>${escapeHtml(title)}</h1>
        <div class="topbar-sub">${statusLabel(status)}${cwd ? ` · ${escapeHtml(cwd)}` : ""}</div>
      </div>
      ${bot ? `<button class="icon-btn" id="btn-spawn">支线</button>` : ""}
      ${state.detail.addr ? `<button class="icon-btn danger" id="btn-int">中断</button>` : ""}
    </header>
    ${stripHtml}
    <div class="terminal-wrap">
      <pre id="terminal-pre" class="terminal-pre">${termContent}</pre>
      ${!state.autoScroll ? `<button class="jump-bottom" id="btn-jump-bottom">↓ 回到底部</button>` : ""}
    </div>
    ${state.detail.addr ? `<div class="quickbar" id="quickbar">${renderQuickbarHtml()}</div>` : ""}
    <form class="composer" id="composer-form">
      <textarea id="composer-input" rows="1" placeholder="${bot && !state.detail.addr ? "发消息唤醒 Bot…" : "输入指令或消息…"}">${escapeHtml(state.composerText)}</textarea>
      <button class="send-btn" type="submit" ${state.sending ? "disabled" : ""}>发送</button>
    </form>`;
}

function renderSettingsSheet() {
  if (!state.showSettings) return "";
  return `
    <div class="sheet-backdrop" id="sheet-backdrop">
      <div class="sheet" onclick="event.stopPropagation()">
        <div class="sheet-title">
          <span>连接设置</span>
          <button class="icon-btn" id="close-sheet">关闭</button>
        </div>
        <div class="meta-tag" style="padding:10px 12px">主机：${escapeHtml(state.hostName || "Mac")}</div>
        <div class="meta-tag" style="padding:10px 12px">通路：${BASE ? "Alma Relay 反向隧道" : "局域网 / 本机直连"}</div>
        ${BASE && state.lanUrl ? `<button class="secondary-btn" id="btn-switch-lan">切换局域网直连（同 Wi-Fi 更快）</button>` : ""}
        <button class="secondary-btn" id="btn-refresh-now">立即刷新状态</button>
        <button class="secondary-btn" style="color:var(--blocked);border-color:rgba(248,113,113,0.4)" id="btn-unpair">退出配对</button>
      </div>
    </div>`;
}

function renderSpawnSheet() {
  const bot = currentBot();
  if (!state.showSpawn || !bot) return "";
  return `
    <div class="sheet-backdrop" id="sheet-backdrop">
      <form class="sheet" id="spawn-form" onclick="event.stopPropagation()">
        <div class="sheet-title">
          <span>派发支线 · ${escapeHtml(bot.name)}</span>
          <button class="icon-btn" type="button" id="close-sheet">取消</button>
        </div>
        <label class="field-label">支线标题<input name="title" required placeholder="例如：修复登录页样式" /></label>
        <label class="field-label">项目目录（可选）<input name="cwd" value="${escapeHtml(bot.cwd || "")}" placeholder="/Users/..." /></label>
        <label class="field-label">任务说明<textarea name="task" required placeholder="清晰描述要完成的事"></textarea></label>
        <button class="primary-btn" type="submit">启动支线</button>
      </form>
    </div>`;
}

function renderPairScreen() {
  return `
    <div class="pair-screen">
      <form class="pair-card" id="pair-form">
        <h2>连接 Herdr Mobile</h2>
        <p>请使用手机扫描 Herdr 桌面端「手机连接」面板中的二维码，或手动输入一次性配对码。</p>
        <label class="field-label">
          配对码
          <input name="code" placeholder="粘贴配对码" autocomplete="off" required />
        </label>
        <label class="field-label">
          设备名称
          <input name="deviceName" value="${escapeHtml(defaultDeviceName())}" />
        </label>
        ${state.pairError ? `<div class="error-text">${escapeHtml(state.pairError)}</div>` : ""}
        <button class="primary-btn" type="submit" ${state.pairing ? "disabled" : ""}>
          ${state.pairing ? "正在配对…" : "立即配对"}
        </button>
      </form>
    </div>`;
}

function render() {
  const app = document.getElementById("app");
  if (!app) return;

  if (!state.token) {
    app.innerHTML = renderPairScreen();
    const form = document.getElementById("pair-form");
    form?.addEventListener("submit", (e) => {
      e.preventDefault();
      const fd = new FormData(form);
      pairWithCode(fd.get("code"), fd.get("deviceName"));
    });
    return;
  }

  if (state.detail) {
    app.innerHTML = renderDetailView() + renderSpawnSheet() + renderSettingsSheet();
    bindDetailEvents();
    bindSheetEvents();
    return;
  }

  const urgentCount = (state.snapshot?.needsYou || []).length;
  const tabHtml =
    state.tab === "bots"
      ? renderBotsTab()
      : state.tab === "terms"
        ? renderTermsTab()
        : renderEventsTab();

  app.innerHTML = `
    <header class="topbar">
      <div class="topbar-title">
        <h1>${escapeHtml(state.hostName || "Herdr Mobile")}</h1>
        <div class="topbar-sub">Bots · 审批 · 终端</div>
      </div>
      <span id="conn-pill" class="conn-pill ${state.wsStatus === "ok" ? "ok" : "warn"}">
        <span class="dot"></span>${state.wsStatus === "ok" ? (BASE ? "中继在线" : "已连接") : "重连中…"}
      </span>
      <button class="icon-btn" id="btn-settings" aria-label="设置">⚙</button>
    </header>
    <main class="scroll-body">
      ${renderNeedsYouHtml()}
      ${tabHtml}
    </main>
    <nav class="bottom-nav">
      <button class="nav-item ${state.tab === "bots" ? "active" : ""}" data-tab="bots">
        <span class="nav-icon">◉</span>
        <span>Bots</span>
        ${urgentCount > 0 ? `<span class="nav-badge">${urgentCount}</span>` : ""}
      </button>
      <button class="nav-item ${state.tab === "terms" ? "active" : ""}" data-tab="terms">
        <span class="nav-icon">⌘</span>
        <span>终端</span>
      </button>
      <button class="nav-item ${state.tab === "events" ? "active" : ""}" data-tab="events">
        <span class="nav-icon">◷</span>
        <span>动态</span>
      </button>
    </nav>
    ${renderSettingsSheet()}`;

  bindHomeEvents();
  bindSheetEvents();
}

function bindHomeEvents() {
  document.getElementById("btn-settings")?.addEventListener("click", () => {
    state.showSettings = true;
    render();
  });
  document.querySelectorAll("[data-tab]").forEach((el) => {
    el.addEventListener("click", () => {
      state.tab = el.dataset.tab;
      render();
    });
  });
  document.querySelectorAll("[data-ev-filter]").forEach((el) => {
    el.addEventListener("click", () => {
      state.eventFilter = el.dataset.evFilter;
      render();
    });
  });
  document.querySelectorAll("[data-toggle-clamp]").forEach((el) => {
    el.addEventListener("click", () => {
      el.classList.toggle("clamped");
    });
  });
  document.querySelectorAll("[data-open-bot-id]").forEach((el) => {
    el.addEventListener("click", () => {
      const bot = (state.snapshot?.bots || []).find((b) => b.id === el.dataset.openBotId);
      if (bot) openBotDetail(bot);
    });
  });
  document.querySelectorAll("[data-open-term]").forEach((el) => {
    el.addEventListener("click", () => {
      openTerminalDetail(el.dataset.openTerm, el.dataset.openBot || "");
    });
  });
  document.querySelectorAll("[data-decision-id]").forEach((el) => {
    el.addEventListener("click", async () => {
      try {
        await api(`/api/mobile/decisions/${encodeURIComponent(el.dataset.decisionId)}/answer`, {
          method: "POST",
          body: { text: el.dataset.answer },
        });
        toast("已答复", "ok");
      } catch (err) {
        toast(err.message, "err");
      }
    });
  });
  document.querySelectorAll("[data-decision-form]").forEach((form) => {
    form.addEventListener("submit", async (e) => {
      e.preventDefault();
      const input = form.querySelector("input[name=reply]");
      const text = input?.value?.trim();
      if (!text) return;
      try {
        await api(`/api/mobile/decisions/${encodeURIComponent(form.dataset.decisionForm)}/answer`, {
          method: "POST",
          body: { text },
        });
        toast("已答复", "ok");
      } catch (err) {
        toast(err.message, "err");
      }
    });
  });
  document.querySelectorAll("[data-term-addr][data-keys]").forEach((el) => {
    el.addEventListener("click", async () => {
      try {
        const keys = JSON.parse(el.dataset.keys);
        await api(`/api/mobile/terminals/${encodeURIComponent(el.dataset.termAddr)}/keys`, {
          method: "POST",
          body: { keys },
        });
        toast("已发送按键", "ok");
      } catch (err) {
        toast(err.message, "err");
      }
    });
  });
}

function bindQuickbarEvents() {
  document.getElementById("toggle-keypad")?.addEventListener("click", () => {
    state.showKeypad = !state.showKeypad;
    const quick = document.getElementById("quickbar");
    if (quick) {
      quick.innerHTML = renderQuickbarHtml();
      bindQuickbarEvents();
    }
  });
  document.querySelectorAll("[data-quick-keys]").forEach((el) => {
    el.addEventListener("click", async () => {
      if (!state.detail?.addr) return;
      try {
        const keys = JSON.parse(el.dataset.quickKeys);
        await api(`/api/mobile/terminals/${encodeURIComponent(state.detail.addr)}/keys`, {
          method: "POST",
          body: { keys },
        });
      } catch (err) {
        toast(err.message, "err");
      }
    });
  });
}

function bindDetailEvents() {
  document.getElementById("btn-back")?.addEventListener("click", closeDetail);
  document.getElementById("btn-spawn")?.addEventListener("click", () => {
    state.showSpawn = true;
    render();
  });
  document.getElementById("btn-int")?.addEventListener("click", async () => {
    if (!state.detail?.addr) return;
    try {
      await api(`/api/mobile/terminals/${encodeURIComponent(state.detail.addr)}/interrupt`, { method: "POST" });
      toast("已发送中断信号", "ok");
    } catch (err) {
      toast(err.message, "err");
    }
  });
  document.querySelectorAll("[data-switch-addr]").forEach((el) => {
    el.addEventListener("click", () => {
      state.detail.addr = el.dataset.switchAddr || "";
      state.screen = null;
      state.autoScroll = true;
      if (ws && ws.readyState === WebSocket.OPEN && state.detail.addr) {
        ws.send(JSON.stringify({ type: "watch", addr: state.detail.addr }));
      }
      render();
    });
  });
  const pre = document.getElementById("terminal-pre");
  if (pre) {
    if (state.autoScroll) pre.scrollTop = pre.scrollHeight;
    pre.addEventListener("scroll", () => {
      const dist = pre.scrollHeight - pre.scrollTop - pre.clientHeight;
      const shouldAuto = dist < 48;
      if (shouldAuto !== state.autoScroll) {
        state.autoScroll = shouldAuto;
        const jump = document.getElementById("btn-jump-bottom");
        if (!shouldAuto && !jump) render();
        else if (shouldAuto && jump) jump.remove();
      }
    });
  }
  document.getElementById("btn-jump-bottom")?.addEventListener("click", () => {
    state.autoScroll = true;
    const p = document.getElementById("terminal-pre");
    if (p) p.scrollTop = p.scrollHeight;
    document.getElementById("btn-jump-bottom")?.remove();
  });

  bindQuickbarEvents();

  const input = document.getElementById("composer-input");
  input?.addEventListener("input", () => {
    state.composerText = input.value;
    input.style.height = "auto";
    input.style.height = `${Math.min(120, input.scrollHeight)}px`;
  });

  document.getElementById("composer-form")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    const text = state.composerText.trim();
    if (!text || state.sending) return;
    state.sending = true;
    try {
      if (state.detail.type === "bot" && state.detail.botId && (!state.detail.addr || state.detail.addr === currentBot()?.address)) {
        const res = await api(`/api/mobile/bots/${encodeURIComponent(state.detail.botId)}/send`, {
          method: "POST",
          body: { text },
        });
        if (res.address) {
          state.detail.addr = res.address;
          if (ws && ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({ type: "watch", addr: res.address }));
          }
        }
      } else if (state.detail.addr) {
        await api(`/api/mobile/terminals/${encodeURIComponent(state.detail.addr)}/send`, {
          method: "POST",
          body: { text },
        });
      }
      state.composerText = "";
      state.autoScroll = true;
      toast("已发送", "ok");
    } catch (err) {
      toast(err.message, "err");
    } finally {
      state.sending = false;
      render();
    }
  });
}

function bindSheetEvents() {
  document.getElementById("sheet-backdrop")?.addEventListener("click", () => {
    state.showSettings = false;
    state.showSpawn = false;
    render();
  });
  document.getElementById("close-sheet")?.addEventListener("click", () => {
    state.showSettings = false;
    state.showSpawn = false;
    render();
  });
  document.getElementById("btn-switch-lan")?.addEventListener("click", () => {
    if (state.lanUrl) location.href = state.lanUrl;
  });
  document.getElementById("btn-refresh-now")?.addEventListener("click", () => {
    if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: "refresh" }));
    else connectWs();
    state.showSettings = false;
    render();
  });
  document.getElementById("btn-unpair")?.addEventListener("click", () => {
    disconnectWs();
    clearAuth();
    state.showSettings = false;
    render();
  });
  const spawnForm = document.getElementById("spawn-form");
  spawnForm?.addEventListener("submit", async (e) => {
    e.preventDefault();
    const bot = currentBot();
    if (!bot) return;
    const fd = new FormData(spawnForm);
    try {
      await api(`/api/mobile/bots/${encodeURIComponent(bot.id)}/spawn`, {
        method: "POST",
        body: {
          title: fd.get("title"),
          cwd: fd.get("cwd"),
          task: fd.get("task"),
          notifyOwner: true,
        },
      });
      state.showSpawn = false;
      toast("支线已启动", "ok");
      render();
    } catch (err) {
      toast(err.message, "err");
    }
  });
}

// Bootstrap
loadAuth();

const hashMatch = location.hash.match(/[#&]p=([A-Za-z0-9_-]+)/);
if (hashMatch) {
  const code = hashMatch[1];
  history.replaceState(null, "", location.pathname + location.search);
  render();
  pairWithCode(code, defaultDeviceName());
} else {
  render();
  if (state.token) connectWs();
}

document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible" && state.token) {
    if (!ws || ws.readyState !== WebSocket.OPEN) connectWs();
    else ws.send(JSON.stringify({ type: "refresh" }));
  }
});

if ("serviceWorker" in navigator) {
  navigator.serviceWorker.register("./sw.js").catch(() => {});
}
