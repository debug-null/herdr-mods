// Herdr Remote Command Center — Tailwind CSS v4 adaptive workspace (Desktop multi-pane + Mobile PWA).

const BASE = (location.pathname.match(/^\/c\/[^/]+/) || [""])[0];
const STORAGE_KEY = `herdr_mobile_auth:${location.origin}${BASE}`;
const INSPECTOR_KEY = "herdr_mobile_inspector";

const state = {
  token: "",
  deviceId: "",
  hostName: "",
  lanUrl: "",
  tailscaleUrl: "",
  pairing: false,
  pairError: "",
  wsStatus: "connecting", // connecting | ok | warn
  wsError: "",
  wsReconnectAttempt: 0,
  nav: "workspace", // desktop: workspace | inbox | activity
  mobileTab: "inbox", // mobile: inbox | bots | terms | activity
  eventFilter: "all", // all | urgent | sched
  searchQuery: "",
  snapshot: null,
  detail: null, // { type: 'bot'|'terminal', botId?, addr? }
  screen: null,
  autoScroll: true,
  composerText: "",
  sending: false,
  showKeypad: false,
  showSettings: false,
  showSpawn: false,
  showInspector: loadInspectorPref(),
  pendingRender: false,
  autoSelectedOnce: false,
};

let ws = null;
let reconnectTimer = null;
let reconnectAttempt = 0;

// Complete static Tailwind class lookup tables (required for Tailwind v4 scanner).
const STATUS_DOT = {
  blocked: "bg-red-400 shadow-[0_0_0_3px_rgba(248,113,113,0.18)]",
  working: "bg-amber-400 shadow-[0_0_0_3px_rgba(251,191,36,0.16)]",
  done: "bg-emerald-400",
  idle: "bg-sky-400",
  offline: "bg-slate-600",
};

const STATUS_PILL = {
  blocked: "bg-red-500/15 text-red-300 border border-red-400/25",
  working: "bg-amber-500/15 text-amber-300 border border-amber-400/25",
  done: "bg-emerald-500/15 text-emerald-300 border border-emerald-400/25",
  idle: "bg-sky-500/15 text-sky-300 border border-sky-400/25",
  offline: "bg-white/[0.05] text-slate-400 border border-white/[0.08]",
};

const ACTION_BTN = {
  primary: "bg-[#58A6FF] text-[#06111F] border border-[#58A6FF] hover:bg-[#74B5FF]",
  danger: "bg-red-500/15 text-red-300 border border-red-400/30 hover:bg-red-500/25",
  muted: "bg-white/[0.03] text-slate-400 border border-white/[0.09] hover:bg-white/[0.07] hover:text-slate-200",
  default: "bg-[#191D28] text-slate-200 border border-white/[0.1] hover:bg-[#222736]",
};

const ICONS = {
  logo: `<svg viewBox="0 0 24 24" class="w-5 h-5" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M5 7l5 5-5 5" class="text-[#58A6FF]"/><path d="M13 17h6" class="text-emerald-400"/></svg>`,
  workspace: `<svg viewBox="0 0 24 24" class="w-[18px] h-[18px]" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="16" rx="2.5"/><path d="M9 4v16"/><path d="M13 10l2.5 2-2.5 2"/></svg>`,
  inbox: `<svg viewBox="0 0 24 24" class="w-[18px] h-[18px]" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="M22 12h-6l-2 3h-4l-2-3H2"/><path d="M5.45 5.11L2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11z"/></svg>`,
  bots: `<svg viewBox="0 0 24 24" class="w-[18px] h-[18px]" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><rect x="4" y="8" width="16" height="12" rx="3"/><path d="M12 4v4"/><circle cx="9.5" cy="14" r="1" fill="currentColor" stroke="none"/><circle cx="14.5" cy="14" r="1" fill="currentColor" stroke="none"/></svg>`,
  terminal: `<svg viewBox="0 0 24 24" class="w-[18px] h-[18px]" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="M4 17l6-5-6-5"/><path d="M12 19h8"/></svg>`,
  activity: `<svg viewBox="0 0 24 24" class="w-[18px] h-[18px]" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/></svg>`,
  settings: `<svg viewBox="0 0 24 24" class="w-[18px] h-[18px]" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09a1.65 1.65 0 0 0 1.51-1 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33h0a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51h0a1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82v0a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/></svg>`,
  search: `<svg viewBox="0 0 24 24" class="w-4 h-4" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="11" cy="11" r="7"/><path d="M20 20l-3.5-3.5"/></svg>`,
  back: `<svg viewBox="0 0 24 24" class="w-4 h-4" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M15 18l-6-6 6-6"/></svg>`,
  plus: `<svg viewBox="0 0 24 24" class="w-4 h-4" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M12 5v14M5 12h14"/></svg>`,
  refresh: `<svg viewBox="0 0 24 24" class="w-4 h-4" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12a9 9 0 1 1-2.64-6.36L21 8"/><path d="M21 3v5h-5"/></svg>`,
  close: `<svg viewBox="0 0 24 24" class="w-4 h-4" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M18 6L6 18M6 6l12 12"/></svg>`,
  send: `<svg viewBox="0 0 24 24" class="w-4 h-4" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M22 2L11 13"/><path d="M22 2l-7 20-4-9-9-4 20-7z"/></svg>`,
  panelRight: `<svg viewBox="0 0 24 24" class="w-4 h-4" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="16" rx="2"/><path d="M15 4v16"/></svg>`,
  keypad: `<svg viewBox="0 0 24 24" class="w-3.5 h-3.5" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="5" width="20" height="14" rx="2"/><path d="M6 10h.01M10 10h.01M14 10h.01M18 10h.01M8 14h8"/></svg>`,
  stop: `<svg viewBox="0 0 24 24" class="w-3.5 h-3.5" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="6" y="6" width="12" height="12" rx="2"/></svg>`,
  down: `<svg viewBox="0 0 24 24" class="w-3.5 h-3.5" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 5v14M19 12l-7 7-7-7"/></svg>`,
  alert: `<svg viewBox="0 0 24 24" class="w-4 h-4" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M12 9v4M12 17h.01"/><path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z"/></svg>`,
  folder: `<svg viewBox="0 0 24 24" class="w-3.5 h-3.5" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7z"/></svg>`,
  clock: `<svg viewBox="0 0 24 24" class="w-3.5 h-3.5" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/></svg>`,
  wifi: `<svg viewBox="0 0 24 24" class="w-4 h-4" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12.55a11 11 0 0 1 14.08 0"/><path d="M1.42 9a16 16 0 0 1 21.16 0"/><path d="M8.53 16.11a6 6 0 0 1 6.95 0"/><circle cx="12" cy="20" r="1" fill="currentColor" stroke="none"/></svg>`,
};

function loadInspectorPref() {
  try {
    const v = localStorage.getItem(INSPECTOR_KEY);
    return v === null ? true : v === "1";
  } catch {
    return true;
  }
}

function saveInspectorPref(val) {
  try {
    localStorage.setItem(INSPECTOR_KEY, val ? "1" : "0");
  } catch {
    // Ignore storage errors.
  }
}

function isDesktop() {
  return window.matchMedia("(min-width: 768px)").matches;
}

function isCoarsePointer() {
  return window.matchMedia("(pointer: coarse)").matches;
}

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
  state.autoSelectedOnce = false;
  localStorage.removeItem(STORAGE_KEY);
}

function toast(msg, kind = "") {
  const root = document.getElementById("toast-root");
  if (!root) return;
  const el = document.createElement("div");
  const tone =
    kind === "err"
      ? "border-red-400/35 bg-[#1B1316]/95 text-red-200"
      : kind === "ok"
        ? "border-emerald-400/30 bg-[#101C18]/95 text-emerald-200"
        : "border-white/[0.12] bg-[#161923]/95 text-slate-100";
  el.className = `px-3.5 py-2 rounded-full border backdrop-blur-md text-[13px] font-medium shadow-xl transition-opacity duration-150 ${tone}`;
  el.textContent = msg;
  root.appendChild(el);
  setTimeout(() => {
    el.classList.add("opacity-0");
    setTimeout(() => el.remove(), 180);
  }, 2400);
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
    case "blocked": return "待处理";
    case "working": return "运行中";
    case "done": return "已完成";
    case "idle": return "空闲";
    case "offline": return "离线";
    default: return s || "未知";
  }
}

function statusDotCls(s) {
  return STATUS_DOT[s] || STATUS_DOT.offline;
}

function statusPillCls(s) {
  return STATUS_PILL[s] || STATUS_PILL.offline;
}

function actionBtnCls(tone) {
  return ACTION_BTN[tone] || ACTION_BTN.default;
}

function relTime(ts) {
  if (!ts) return "";
  const n = Number(ts);
  const ms = n > 1e12 ? n : n * 1000;
  const diff = Math.max(0, Math.floor((Date.now() - ms) / 1000));
  if (diff < 60) return "刚刚";
  if (diff < 3600) return `${Math.floor(diff / 60)}m 前`;
  if (diff < 86400) return `${Math.floor(diff / 3600)}h 前`;
  return `${Math.floor(diff / 86400)}d 前`;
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
  if (/Macintosh/i.test(ua)) return "Mac 浏览器";
  return "浏览器";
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
    } catch {
      // Ignore close errors.
    }
    ws = null;
  }
}

function isUserTyping() {
  const active = document.activeElement;
  if (!active) return false;
  if (active.id === "composer-input" || active.id === "sidebar-search" || active.id === "mobile-term-search") return true;
  if (active.tagName === "INPUT" && active.dataset.inlineReply === "1") return true;
  return false;
}

function flushPendingRender() {
  if (state.pendingRender && !isUserTyping() && !state.showSpawn && !state.showSettings) {
    state.pendingRender = false;
    render();
  }
}

function maybeAutoSelectDesktop() {
  if (!isDesktop() || state.autoSelectedOnce || state.detail || !state.snapshot) return;
  const needs = state.snapshot.needsYou || [];
  const bots = state.snapshot.bots || [];
  const terms = state.snapshot.terminals || [];
  const urgentTerm = needs.find((n) => n.kind === "terminal_blocked" && n.address);
  if (urgentTerm) {
    state.autoSelectedOnce = true;
    state.detail = { type: urgentTerm.botId ? "bot" : "terminal", botId: urgentTerm.botId || "", addr: urgentTerm.address };
    return;
  }
  const urgentDecision = needs.find((n) => n.kind === "decision" && n.botId);
  if (urgentDecision) {
    const bot = bots.find((b) => b.id === urgentDecision.botId);
    if (bot) {
      state.autoSelectedOnce = true;
      state.detail = { type: "bot", botId: bot.id, addr: bot.address || "" };
      return;
    }
  }
  const onlineBot = bots.find((b) => b.online && b.address) || bots[0];
  if (onlineBot) {
    state.autoSelectedOnce = true;
    state.detail = { type: "bot", botId: onlineBot.id, addr: onlineBot.address || "" };
    return;
  }
  if (terms[0]) {
    state.autoSelectedOnce = true;
    state.detail = { type: "terminal", botId: "", addr: terms[0].address };
  }
}

function sendWatch(addr) {
  if (!ws || ws.readyState !== WebSocket.OPEN) return;
  if (addr) ws.send(JSON.stringify({ type: "watch", addr }));
  else ws.send(JSON.stringify({ type: "unwatch" }));
}

function describeWsClose(code, reason) {
  const cleanReason = String(reason || "").trim();
  const baseMap = {
    1006: "网络连接中断",
    1011: "主机内部错误",
    1012: "主机服务离线或正在重启",
    4401: "设备授权已失效",
    4403: "设备已被移除",
  };
  const label = baseMap[code] || `连接关闭 (${code || 1006})`;
  return cleanReason ? `${label}：${cleanReason}` : label;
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
      state.wsReconnectAttempt = 0;
      state.wsError = "";
      state.wsStatus = "ok";
      if (msg.hostName) state.hostName = msg.hostName;
      if (typeof msg.lanUrl === "string") state.lanUrl = msg.lanUrl;
      if (typeof msg.tailscaleUrl === "string") state.tailscaleUrl = msg.tailscaleUrl;
      if (state.detail?.addr) sendWatch(state.detail.addr);
      renderHeaderStatus();
      return;
    }
    if (msg.type === "snapshot") {
      state.snapshot = msg.data;
      if (msg.data?.hostName) state.hostName = msg.data.hostName;
      const hadDetail = Boolean(state.detail);
      maybeAutoSelectDesktop();
      if (!hadDetail && state.detail?.addr) sendWatch(state.detail.addr);
      if (state.detail?.type === "bot" && !state.detail.addr) {
        const bot = (msg.data?.bots || []).find((b) => b.id === state.detail.botId);
        if (bot?.address) {
          state.detail.addr = bot.address;
          sendWatch(bot.address);
        }
      }
      if (state.showSpawn || state.showSettings || isUserTyping()) {
        state.pendingRender = true;
        renderHeaderStatus();
      } else {
        render();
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
    state.wsError = describeWsClose(ev.code, ev.reason);
    state.wsReconnectAttempt = reconnectAttempt + 1;
    renderHeaderStatus();
    const delay = Math.min(8000, 1500 * 2 ** Math.min(reconnectAttempt, 3));
    reconnectAttempt++;
    reconnectTimer = setTimeout(connectWs, delay);
  });
}

function connLabel() {
  if (state.wsStatus === "ok") return BASE ? "中继在线" : "直连在线";
  if (state.wsStatus === "connecting") return "连接中…";
  return "重连中…";
}

function connDotCls() {
  if (state.wsStatus === "ok") return "bg-emerald-400";
  if (state.wsStatus === "connecting") return "bg-sky-400";
  return "bg-amber-400";
}

function connPillCls() {
  if (state.wsStatus === "ok") return "border-emerald-400/25 bg-emerald-500/10 text-emerald-300";
  if (state.wsStatus === "connecting") return "border-sky-400/25 bg-sky-500/10 text-sky-300";
  return "border-amber-400/25 bg-amber-500/10 text-amber-300";
}

function renderConnBannerHtml() {
  if (state.wsStatus !== "warn" || !state.wsError) return "";
  return `<div class="shrink-0 flex items-center justify-between gap-3 px-3.5 py-2 bg-red-500/12 border-b border-red-400/25 text-[12px] text-red-200">
    <div class="min-w-0 truncate">连接已中断：${escapeHtml(state.wsError)}${state.wsReconnectAttempt ? `（第 ${state.wsReconnectAttempt} 次重连中…）` : ""}</div>
    <button data-reconnect-now="1" class="shrink-0 h-6 px-2.5 rounded-md bg-red-500/20 hover:bg-red-500/30 border border-red-400/35 text-[11px] font-medium text-red-100 cursor-pointer transition-colors duration-150">立即重连</button>
  </div>`;
}

function renderHeaderStatus() {
  document.querySelectorAll("[data-conn-pill]").forEach((pill) => {
    pill.className = `inline-flex items-center gap-1.5 h-6 px-2.5 rounded-full border text-[11px] font-medium shrink-0 transition-colors duration-150 ${connPillCls()}`;
    pill.innerHTML = `<span class="w-1.5 h-1.5 rounded-full ${connDotCls()}"></span>${escapeHtml(connLabel())}`;
  });
  document.querySelectorAll("[data-conn-dot]").forEach((dot) => {
    dot.className = `w-2 h-2 rounded-full ${connDotCls()}`;
    dot.title = state.wsError ? `${connLabel()}：${state.wsError}` : connLabel();
  });
  document.querySelectorAll("[data-conn-banner]").forEach((el) => {
    el.innerHTML = renderConnBannerHtml();
    el.querySelectorAll("[data-reconnect-now]").forEach((btn) => {
      btn.addEventListener("click", () => {
        reconnectAttempt = 0;
        connectWs();
      });
    });
  });
}

function updateTerminalDom() {
  const pre = document.getElementById("terminal-pre");
  if (!pre) return;
  const prevDist = pre.scrollHeight - pre.scrollTop - pre.clientHeight;
  pre.innerHTML = state.screen ? ansiToHtml(state.screen.raw || state.screen.clean) : `<span class="text-slate-500">正在同步终端画面…</span>`;
  if (state.autoScroll || prevDist < 48) {
    pre.scrollTop = pre.scrollHeight;
    state.autoScroll = true;
  }
  const quick = document.getElementById("quickbar");
  if (quick) {
    quick.innerHTML = renderQuickbarHtml();
    bindQuickbarEvents();
  }
}

function currentBot() {
  if (!state.detail?.botId || !state.snapshot) return null;
  return (state.snapshot.bots || []).find((b) => b.id === state.detail.botId) || null;
}

function currentTerminalMeta() {
  if (!state.detail?.addr || !state.snapshot) return null;
  const addr = state.detail.addr;
  for (const b of state.snapshot.bots || []) {
    if (b.address === addr) return { title: b.name, status: b.status, cwd: b.cwd, app: b.agent };
    const t = (b.tasks || []).find((k) => k.address === addr);
    if (t) return { title: t.title, status: t.status, cwd: t.cwd, app: t.agent || b.agent };
  }
  const term = (state.snapshot.terminals || []).find((t) => t.address === addr);
  return term ? { title: term.title || term.name || addr, status: term.status, cwd: term.cwd, app: term.app || "terminal" } : null;
}

function openBotDetail(bot) {
  state.detail = { type: "bot", botId: bot.id, addr: bot.address || "" };
  state.nav = "workspace";
  state.screen = null;
  state.autoScroll = true;
  state.showKeypad = false;
  sendWatch(state.detail.addr);
  render();
}

function openTerminalDetail(addr, botId = "") {
  state.detail = { type: botId ? "bot" : "terminal", botId, addr };
  state.nav = "workspace";
  state.screen = null;
  state.autoScroll = true;
  state.showKeypad = false;
  sendWatch(addr);
  render();
}

function closeDetail() {
  state.detail = null;
  state.screen = null;
  state.showSpawn = false;
  sendWatch("");
  render();
}

function filteredBots() {
  const bots = state.snapshot?.bots || [];
  const q = state.searchQuery.trim().toLowerCase();
  if (!q) return bots;
  return bots.filter((b) =>
    [b.name, b.agent, b.model, b.topic, b.role, b.statusMsg, b.cwd]
      .filter(Boolean)
      .some((x) => String(x).toLowerCase().includes(q)),
  );
}

function filteredGroups() {
  const groups = state.snapshot?.groups || [];
  const q = state.searchQuery.trim().toLowerCase();
  if (!q) return groups;
  return groups
    .map((g) => ({
      name: g.name,
      items: g.items.filter((t) =>
        [t.title, t.name, t.address, t.app, t.statusMsg, t.cwd, g.name]
          .filter(Boolean)
          .some((x) => String(x).toLowerCase().includes(q)),
      ),
    }))
    .filter((g) => g.items.length > 0);
}

function renderStatsRowHtml() {
  const ready = Boolean(state.snapshot);
  const bots = state.snapshot?.bots || [];
  const onlineBots = bots.filter((b) => b.online).length;
  const terms = state.snapshot?.terminals || [];
  const needs = state.snapshot?.needsYou || [];
  const schedules = state.snapshot?.schedules || [];
  const enabledSched = schedules.filter((s) => s.enabled).length;
  return `
    <div class="grid grid-cols-2 sm:grid-cols-4 gap-3">
      <div class="rounded-xl bg-[#0D0F15] border border-white/[0.07] px-4 py-3">
        <div class="text-[12px] text-slate-400">待处理</div>
        <div class="mt-1 text-2xl font-semibold tabular-nums ${needs.length ? "text-red-400" : "text-slate-100"}">${ready ? needs.length : "—"}</div>
      </div>
      <div class="rounded-xl bg-[#0D0F15] border border-white/[0.07] px-4 py-3">
        <div class="text-[12px] text-slate-400">在线 Bots</div>
        <div class="mt-1 text-2xl font-semibold tabular-nums text-slate-100">${ready ? `${onlineBots}<span class="text-sm font-normal text-slate-500"> / ${bots.length}</span>` : "—"}</div>
      </div>
      <div class="rounded-xl bg-[#0D0F15] border border-white/[0.07] px-4 py-3">
        <div class="text-[12px] text-slate-400">项目终端</div>
        <div class="mt-1 text-2xl font-semibold tabular-nums text-slate-100">${ready ? terms.length : "—"}</div>
      </div>
      <div class="rounded-xl bg-[#0D0F15] border border-white/[0.07] px-4 py-3">
        <div class="text-[12px] text-slate-400">启用定时</div>
        <div class="mt-1 text-2xl font-semibold tabular-nums text-slate-100">${ready ? enabledSched : "—"}</div>
      </div>
    </div>`;
}

function renderSidebarTreeHtml() {
  const needs = state.snapshot?.needsYou || [];
  const bots = filteredBots();
  const groups = filteredGroups();
  const activeBotId = state.detail?.type === "bot" ? state.detail.botId : "";
  const activeAddr = state.detail?.addr || "";

  let html = "";

  if (needs.length > 0 && !state.searchQuery.trim()) {
    const items = needs
      .slice(0, 4)
      .map((item) => {
        const isTerm = item.kind === "terminal_blocked" && item.address;
        const attrs = isTerm
          ? `data-open-term="${escapeHtml(item.address)}" data-open-bot="${escapeHtml(item.botId || "")}"`
          : `data-go-inbox="1"`;
        return `
          <button ${attrs} class="w-full text-left flex items-center gap-2.5 px-2.5 py-2 rounded-lg bg-red-500/[0.08] hover:bg-red-500/[0.14] border border-red-400/20 transition-colors duration-150 cursor-pointer">
            <span class="w-2 h-2 rounded-full bg-red-400 shrink-0"></span>
            <span class="flex-1 min-w-0">
              <span class="block text-[13px] font-medium text-red-100 truncate">${escapeHtml(item.title)}</span>
              <span class="block text-[11px] text-red-300/75 truncate">${escapeHtml(item.botName || (item.kind === "sched_failed" ? "定时任务异常" : "等待确认"))}</span>
            </span>
          </button>`;
      })
      .join("");
    html += `
      <div class="mb-4">
        <div class="flex items-center justify-between px-2 mb-1.5">
          <span class="text-[11px] font-medium text-red-300/90">需要处理 · ${needs.length}</span>
          ${needs.length > 4 ? `<button data-go-inbox="1" class="text-[11px] text-slate-400 hover:text-slate-200 cursor-pointer">全部</button>` : ""}
        </div>
        <div class="space-y-1">${items}</div>
      </div>`;
  }

  // Bots tree section
  html += `<div class="mb-4">
    <div class="flex items-center justify-between px-2 mb-1.5">
      <span class="text-[11px] font-medium text-slate-500">常驻 Bots · ${bots.length}</span>
    </div>`;
  if (bots.length === 0) {
    html += `<div class="px-2.5 py-3 text-[12px] text-slate-500">${state.searchQuery.trim() ? "无匹配 Bot" : "暂无 Bot"}</div>`;
  } else {
    html += `<div class="space-y-0.5">${bots
      .map((b) => {
        const selected = activeBotId === b.id && (!activeAddr || activeAddr === b.address || (b.tasks || []).some((k) => k.address === activeAddr));
        const initial = (b.name || "B").slice(0, 1).toUpperCase();
        const sub = b.topic || b.statusMsg || b.preview || b.agent;
        return `
          <button data-open-bot-id="${escapeHtml(b.id)}" class="w-full text-left flex items-center gap-2.5 px-2.5 py-2 rounded-lg transition-colors duration-150 cursor-pointer ${
            selected
              ? "bg-[#58A6FF]/[0.12] text-white ring-1 ring-inset ring-[#58A6FF]/35"
              : "text-slate-200 hover:bg-white/[0.05]"
          }">
            <div class="relative shrink-0">
              <div class="w-7 h-7 rounded-lg flex items-center justify-center text-[12px] font-semibold text-white" style="background:${escapeHtml(b.color || "#3B82F6")}">${escapeHtml(initial)}</div>
              <span class="absolute -bottom-0.5 -right-0.5 w-2.5 h-2.5 rounded-full border-2 border-[#0D0F15] ${statusDotCls(b.status)}"></span>
            </div>
            <div class="flex-1 min-w-0">
              <div class="flex items-center gap-1.5">
                <span class="text-[13px] font-medium truncate">${escapeHtml(b.name)}</span>
                ${b.taskCount ? `<span class="ml-auto text-[10px] font-medium tabular-nums px-1.5 py-0.5 rounded bg-white/[0.07] text-slate-300 shrink-0">${b.taskCount}</span>` : ""}
              </div>
              <div class="text-[11px] text-slate-400 truncate">${escapeHtml(sub)}</div>
            </div>
          </button>`;
      })
      .join("")}</div>`;
  }
  html += `</div>`;

  // Grouped project terminals
  html += `<div>
    <div class="flex items-center justify-between px-2 mb-1.5">
      <span class="text-[11px] font-medium text-slate-500">项目终端</span>
    </div>`;
  if (groups.length === 0) {
    html += `<div class="px-2.5 py-3 text-[12px] text-slate-500">${state.searchQuery.trim() ? "无匹配终端" : "暂无运行中终端"}</div>`;
  } else {
    html += groups
      .map(
        (g) => `
        <div class="mb-3">
          <div class="flex items-center gap-1.5 px-2 mb-1 text-[11px] text-slate-500">
            ${ICONS.folder}
            <span class="truncate font-medium">${escapeHtml(g.name)}</span>
            <span class="ml-auto tabular-nums text-slate-600">${g.items.length}</span>
          </div>
          <div class="space-y-0.5">
            ${g.items
              .map((t) => {
                const selected = activeAddr === t.address && state.detail?.type === "terminal";
                return `
                  <button data-open-term="${escapeHtml(t.address)}" data-open-bot="" class="w-full text-left flex items-center gap-2.5 px-2.5 py-1.5 rounded-lg transition-colors duration-150 cursor-pointer ${
                    selected
                      ? "bg-[#58A6FF]/[0.12] text-white ring-1 ring-inset ring-[#58A6FF]/35"
                      : "text-slate-300 hover:bg-white/[0.05] hover:text-white"
                  }">
                    <span class="w-2 h-2 rounded-full shrink-0 ${statusDotCls(t.status)}"></span>
                    <div class="flex-1 min-w-0">
                      <div class="text-[13px] truncate leading-snug">${escapeHtml(t.title || t.name || t.address)}</div>
                      <div class="text-[11px] text-slate-500 truncate">${escapeHtml(t.app || "terminal")} · ${escapeHtml(t.address)}</div>
                    </div>
                  </button>`;
              })
              .join("")}
          </div>
        </div>`,
      )
      .join("");
  }
  html += `</div>`;
  return html;
}

function renderNeedsYouCardsHtml() {
  const items = state.snapshot?.needsYou || [];
  if (!items.length) return "";
  return items
    .map((item) => {
      if (item.kind === "decision") {
        const opts = (item.options || [])
          .map(
            (opt, i) =>
              `<button data-decision-id="${escapeHtml(item.logId)}" data-answer="${escapeHtml(opt)}" class="h-9 px-3.5 rounded-lg text-[13px] font-medium transition-colors duration-150 cursor-pointer ${actionBtnCls(i === 0 ? "primary" : "default")}">${escapeHtml(opt)}</button>`,
          )
          .join("");
        return `
          <article class="rounded-xl bg-[#11131B] border border-red-400/25 p-4 flex flex-col gap-3">
            <div class="flex items-start justify-between gap-3">
              <div class="min-w-0">
                <div class="text-[12px] font-medium text-red-300">${escapeHtml(item.botName || "Bot")} · 等待决策</div>
                <h3 class="mt-0.5 text-[15px] font-semibold text-white truncate">${escapeHtml(item.title)}</h3>
              </div>
              <span class="text-[11px] text-slate-500 shrink-0 tabular-nums">${relTime(item.at)}</span>
            </div>
            ${item.summary ? `<pre class="m-0 rounded-lg bg-[#07080C] border border-white/[0.07] p-3 font-term text-[12px] leading-relaxed text-slate-300 whitespace-pre-wrap break-words max-h-36 overflow-y-auto thin-scroll">${escapeHtml(item.summary)}</pre>` : ""}
            ${opts ? `<div class="flex flex-wrap gap-2">${opts}</div>` : ""}
            <form class="flex gap-2" data-decision-form="${escapeHtml(item.logId)}">
              <input data-inline-reply="1" name="reply" placeholder="输入自定义回复…" autocomplete="off" class="flex-1 min-w-0 h-9 px-3 rounded-lg bg-[#090A0E] border border-white/[0.1] text-[13px] text-slate-100 placeholder:text-slate-500 focus:outline-none focus:border-[#58A6FF]/60" />
              <button type="submit" class="h-9 px-3.5 rounded-lg text-[13px] font-medium cursor-pointer transition-colors duration-150 ${actionBtnCls("primary")}">回复</button>
            </form>
          </article>`;
      }
      if (item.kind === "terminal_blocked") {
        const btns = (item.quickActions || [])
          .map(
            (a) =>
              `<button data-term-addr="${escapeHtml(item.address)}" data-keys="${escapeHtml(JSON.stringify(a.keys))}" class="h-9 px-3.5 rounded-lg text-[13px] font-medium cursor-pointer transition-colors duration-150 ${actionBtnCls(a.tone)}">${escapeHtml(a.label)}</button>`,
          )
          .join("");
        return `
          <article class="rounded-xl bg-[#11131B] border border-red-400/25 p-4 flex flex-col gap-3">
            <div class="flex items-start justify-between gap-3">
              <div class="min-w-0">
                <div class="text-[12px] font-medium text-red-300">${escapeHtml(item.botName || "项目终端")} · 等待确认</div>
                <h3 class="mt-0.5 text-[15px] font-semibold text-white truncate">${escapeHtml(item.title)}</h3>
              </div>
              <button data-open-term="${escapeHtml(item.address)}" data-open-bot="${escapeHtml(item.botId || "")}" class="h-8 px-3 rounded-lg text-[12px] font-medium shrink-0 cursor-pointer transition-colors duration-150 ${actionBtnCls("muted")}">打开终端</button>
            </div>
            <pre class="m-0 rounded-lg bg-[#07080C] border border-white/[0.07] p-3 font-term text-[12px] leading-relaxed text-slate-300 whitespace-pre-wrap break-words max-h-36 overflow-y-auto thin-scroll">${escapeHtml(item.summary)}</pre>
            <div class="flex flex-wrap gap-2">${btns}</div>
          </article>`;
      }
      return `
        <article class="rounded-xl bg-[#11131B] border border-red-400/25 p-4 flex flex-col gap-2.5">
          <div class="flex items-start justify-between gap-3">
            <div class="min-w-0">
              <div class="text-[12px] font-medium text-red-300">定时任务异常</div>
              <h3 class="mt-0.5 text-[15px] font-semibold text-white truncate">${escapeHtml(item.title)}</h3>
            </div>
            <span class="text-[11px] text-slate-500 shrink-0 tabular-nums">${relTime(item.at)}</span>
          </div>
          <pre class="m-0 rounded-lg bg-[#07080C] border border-white/[0.07] p-3 font-term text-[12px] leading-relaxed text-red-200/90 whitespace-pre-wrap break-words">${escapeHtml(item.summary)}</pre>
        </article>`;
    })
    .join("");
}

function renderInboxViewHtml({ compact = false } = {}) {
  const ready = Boolean(state.snapshot);
  const needs = state.snapshot?.needsYou || [];
  const bots = state.snapshot?.bots || [];
  return `
    <div class="${compact ? "p-3.5 pb-6 space-y-5" : "max-w-5xl mx-auto w-full p-6 space-y-6"}">
      <div class="flex items-baseline justify-between gap-3">
        <div>
          <h2 class="${compact ? "text-[18px]" : "text-[22px]"} font-semibold tracking-tight text-white">待办总览</h2>
          <p class="mt-0.5 text-[13px] text-slate-400">集中处理决策请求、阻塞终端与运行概况</p>
        </div>
      </div>
      ${renderStatsRowHtml()}
      <section class="space-y-3">
        <div class="flex items-center justify-between">
          <h3 class="text-[13px] font-medium ${needs.length ? "text-red-300" : "text-slate-400"}">需要你处理${ready ? ` · ${needs.length}` : ""}</h3>
        </div>
        ${
          !ready
            ? `<div class="rounded-xl bg-[#0D0F15] border border-white/[0.07] px-5 py-8 text-center text-[13px] text-slate-500">正在同步工作台数据…</div>`
            : needs.length
              ? `<div class="grid grid-cols-1 ${compact ? "" : "xl:grid-cols-2"} gap-3">${renderNeedsYouCardsHtml()}</div>`
              : `<div class="rounded-xl bg-[#0D0F15] border border-dashed border-white/[0.1] px-5 py-8 text-center text-[13px] text-slate-400">当前没有需要你立刻处理的阻塞或决策项</div>`
        }
      </section>
      <section class="space-y-3">
        <div class="flex items-center justify-between">
          <h3 class="text-[13px] font-medium text-slate-400">常驻 Bots${ready ? ` · ${bots.length}` : ""}</h3>
        </div>
        ${
          !ready
            ? `<div class="rounded-xl bg-[#0D0F15] border border-white/[0.07] px-5 py-8 text-center text-[13px] text-slate-500">正在加载 Bots…</div>`
            : bots.length
              ? `<div class="grid grid-cols-1 sm:grid-cols-2 ${compact ? "" : "lg:grid-cols-3"} gap-2.5">${bots
                .map((b) => {
                  const initial = (b.name || "B").slice(0, 1).toUpperCase();
                  return `
                    <button data-open-bot-id="${escapeHtml(b.id)}" class="text-left rounded-xl bg-[#0D0F15] hover:bg-[#141824] border border-white/[0.07] hover:border-white/[0.14] p-3.5 transition-colors duration-150 cursor-pointer flex flex-col gap-2.5">
                      <div class="flex items-center gap-2.5">
                        <div class="w-8 h-8 rounded-lg flex items-center justify-center text-[13px] font-semibold text-white shrink-0" style="background:${escapeHtml(b.color || "#3B82F6")}">${escapeHtml(initial)}</div>
                        <div class="flex-1 min-w-0">
                          <div class="text-[14px] font-medium text-white truncate">${escapeHtml(b.name)}</div>
                          <div class="text-[12px] text-slate-400 truncate">${escapeHtml(b.agent)}${b.model ? ` · ${escapeHtml(b.model)}` : ""}</div>
                        </div>
                        <span class="px-2 py-0.5 rounded-full text-[11px] font-medium shrink-0 ${statusPillCls(b.status)}">${statusLabel(b.status)}</span>
                      </div>
                      <div class="text-[12px] text-slate-400 truncate">${escapeHtml(b.topic || b.statusMsg || b.preview || b.role || (b.online ? "在线就绪" : "点开后可发送消息唤醒"))}</div>
                    </button>`;
                })
                .join("")}</div>`
            : `<div class="rounded-xl bg-[#0D0F15] border border-dashed border-white/[0.1] px-5 py-8 text-center text-[13px] text-slate-500">在 Herdr 桌面端创建 Bot 后会自动出现在这里</div>`
        }
      </section>
    </div>`;
}

function renderActivityViewHtml({ compact = false } = {}) {
  const events = state.snapshot?.events || [];
  const schedules = state.snapshot?.schedules || [];
  const tabs = [
    ["all", "全部动态"],
    ["urgent", "待处理"],
    ["sched", "定时任务"],
  ];

  let listHtml = "";
  if (state.eventFilter === "sched") {
    listHtml = schedules.length
      ? schedules
          .map(
            (s) => `
          <article class="rounded-xl bg-[#0D0F15] border border-white/[0.07] p-4 space-y-2">
            <div class="flex items-start justify-between gap-3">
              <div class="min-w-0">
                <div class="text-[14px] font-medium text-white truncate">${escapeHtml(s.name)}</div>
                <div class="mt-0.5 text-[12px] text-slate-400 font-term truncate">${escapeHtml(s.cron)} · ${s.lastRunAt ? relTime(s.lastRunAt) : "尚未执行"}</div>
              </div>
              <span class="px-2 py-0.5 rounded-full text-[11px] font-medium shrink-0 ${
                s.lastStatus === "failed" ? statusPillCls("blocked") : s.enabled ? statusPillCls("done") : statusPillCls("offline")
              }">${s.lastStatus === "failed" ? "失败" : s.enabled ? "启用" : "停用"}</span>
            </div>
            ${s.lastError ? `<pre class="m-0 rounded-lg bg-[#07080C] border border-red-400/20 p-2.5 font-term text-[12px] text-red-200 whitespace-pre-wrap break-words">${escapeHtml(s.lastError)}</pre>` : ""}
          </article>`,
          )
          .join("")
      : `<div class="rounded-xl bg-[#0D0F15] border border-dashed border-white/[0.1] px-5 py-10 text-center text-[13px] text-slate-500">暂无定时任务</div>`;
  } else {
    const filtered = state.eventFilter === "urgent" ? events.filter((e) => e.state === "blocked") : events;
    listHtml = filtered.length
      ? filtered
          .map(
            (e) => `
          <article class="rounded-xl bg-[#0D0F15] border border-white/[0.07] p-4 space-y-2">
            <div class="flex items-start justify-between gap-3">
              <div class="min-w-0">
                <div class="text-[14px] font-medium text-white truncate">${escapeHtml(e.title || e.bot_name || e.bot_id || "动态")}</div>
                <div class="mt-0.5 text-[12px] text-slate-400 truncate">${escapeHtml(e.bot_name || e.bot_id || "系统")} · ${relTime(e.created_at || e.at)}</div>
              </div>
              <span class="px-2 py-0.5 rounded-full text-[11px] font-medium shrink-0 ${statusPillCls(e.state || "done")}">${statusLabel(e.state || "done")}</span>
            </div>
            ${e.summary || e.message ? `<div data-toggle-clamp="1" class="event-clamp text-[13px] leading-relaxed text-slate-300 whitespace-pre-wrap break-words cursor-pointer hover:text-slate-100">${escapeHtml(e.summary || e.message)}</div>` : ""}
          </article>`,
          )
          .join("")
      : `<div class="rounded-xl bg-[#0D0F15] border border-dashed border-white/[0.1] px-5 py-10 text-center text-[13px] text-slate-500">暂无动态记录</div>`;
  }

  return `
    <div class="${compact ? "p-3.5 pb-6 space-y-4" : "max-w-4xl mx-auto w-full p-6 space-y-5"}">
      <div class="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 class="${compact ? "text-[18px]" : "text-[22px]"} font-semibold tracking-tight text-white">动态与定时</h2>
          <p class="mt-0.5 text-[13px] text-slate-400">查看 Bot 执行记录、待办提醒与定时调度状态</p>
        </div>
        <div class="inline-flex p-1 rounded-xl bg-[#0D0F15] border border-white/[0.08]">
          ${tabs
            .map(
              ([id, label]) => `
            <button data-ev-filter="${id}" class="h-8 px-3 rounded-lg text-[13px] font-medium transition-colors duration-150 cursor-pointer whitespace-nowrap ${
              state.eventFilter === id ? "bg-[#1B2130] text-white" : "text-slate-400 hover:text-slate-200"
            }">${label}</button>`,
            )
            .join("")}
        </div>
      </div>
      <div class="space-y-2.5">${listHtml}</div>
    </div>`;
}

function renderMobileBotsTab() {
  const bots = state.snapshot?.bots || [];
  if (!bots.length) {
    return `<div class="p-4"><div class="rounded-xl bg-[#0D0F15] border border-dashed border-white/[0.1] px-5 py-10 text-center text-[13px] text-slate-500">还没有检测到 Bot<br/><span class="text-[12px] text-slate-600">在 Herdr 桌面端创建后会自动同步</span></div></div>`;
  }
  return `
    <div class="p-3.5 pb-6 space-y-2.5">
      <div class="px-1 text-[12px] font-medium text-slate-400">常驻 Bots · ${bots.length}</div>
      ${bots
        .map((b) => {
          const initial = (b.name || "B").slice(0, 1).toUpperCase();
          return `
            <button data-open-bot-id="${escapeHtml(b.id)}" class="w-full text-left rounded-xl bg-[#0D0F15] active:bg-[#161B27] border border-white/[0.08] p-3.5 transition-colors duration-150 flex flex-col gap-2.5">
              <div class="flex items-center gap-3">
                <div class="relative shrink-0">
                  <div class="w-9 h-9 rounded-xl flex items-center justify-center text-[14px] font-semibold text-white" style="background:${escapeHtml(b.color || "#3B82F6")}">${escapeHtml(initial)}</div>
                  <span class="absolute -bottom-0.5 -right-0.5 w-3 h-3 rounded-full border-2 border-[#0D0F15] ${statusDotCls(b.status)}"></span>
                </div>
                <div class="flex-1 min-w-0">
                  <div class="text-[15px] font-semibold text-white truncate">${escapeHtml(b.name)}</div>
                  <div class="text-[12px] text-slate-400 truncate">${escapeHtml(b.topic || b.statusMsg || b.preview || b.role || (b.online ? "在线" : "点开即唤醒"))}</div>
                </div>
                <span class="px-2 py-0.5 rounded-full text-[11px] font-medium shrink-0 ${statusPillCls(b.status)}">${statusLabel(b.status)}</span>
              </div>
              <div class="flex flex-wrap gap-1.5 text-[11px] text-slate-400">
                <span class="px-2 py-0.5 rounded bg-white/[0.05]">${escapeHtml(b.agent)}</span>
                ${b.model ? `<span class="px-2 py-0.5 rounded bg-white/[0.05]">${escapeHtml(b.model)}</span>` : ""}
                ${b.taskCount ? `<span class="px-2 py-0.5 rounded bg-white/[0.05]">支线 ${b.taskCount}</span>` : ""}
                ${b.scheduleCount ? `<span class="px-2 py-0.5 rounded bg-white/[0.05]">定时 ${b.scheduleCount}</span>` : ""}
              </div>
            </button>`;
        })
        .join("")}
    </div>`;
}

function renderMobileTermsListHtml() {
  const groups = filteredGroups();
  if (!groups.length) {
    return `<div class="rounded-xl bg-[#0D0F15] border border-dashed border-white/[0.1] px-5 py-10 text-center text-[13px] text-slate-500">${state.searchQuery.trim() ? "没有匹配的终端" : "当前没有运行中的项目终端"}</div>`;
  }
  return groups
    .map(
      (g) => `
      <div class="space-y-1.5">
        <div class="flex items-center gap-1.5 px-1 text-[12px] font-medium text-slate-400">
          ${ICONS.folder}
          <span class="truncate">${escapeHtml(g.name)}</span>
          <span class="ml-auto tabular-nums text-slate-500">${g.items.length}</span>
        </div>
        <div class="space-y-1.5">
          ${g.items
            .map(
              (t) => `
            <button data-open-term="${escapeHtml(t.address)}" data-open-bot="" class="w-full text-left rounded-xl bg-[#0D0F15] active:bg-[#161B27] border border-white/[0.08] px-3.5 py-3 flex items-center gap-3 transition-colors duration-150">
              <span class="w-2.5 h-2.5 rounded-full shrink-0 ${statusDotCls(t.status)}"></span>
              <div class="flex-1 min-w-0">
                <div class="text-[14px] font-medium text-white truncate">${escapeHtml(t.title || t.name || t.address)}</div>
                <div class="text-[12px] text-slate-400 truncate">${escapeHtml(t.app || "terminal")} · ${escapeHtml(t.address)}${t.statusMsg ? ` · ${escapeHtml(t.statusMsg)}` : ""}</div>
              </div>
              <span class="px-2 py-0.5 rounded-full text-[11px] font-medium shrink-0 ${statusPillCls(t.status)}">${statusLabel(t.status)}</span>
            </button>`,
            )
            .join("")}
        </div>
      </div>`,
    )
    .join("");
}

function renderMobileTermsTab() {
  return `
    <div class="p-3.5 pb-6 space-y-4">
      <div class="relative">
        <span class="absolute left-3 top-1/2 -translate-y-1/2 text-slate-500 pointer-events-none">${ICONS.search}</span>
        <input id="mobile-term-search" type="search" value="${escapeHtml(state.searchQuery)}" placeholder="搜索项目或终端…" autocomplete="off" class="w-full h-10 pl-9 pr-9 rounded-xl bg-[#0D0F15] border border-white/[0.09] text-[14px] text-slate-100 placeholder:text-slate-500 focus:outline-none focus:border-[#58A6FF]/60" />
        ${state.searchQuery ? `<button data-clear-search="1" class="absolute right-2.5 top-1/2 -translate-y-1/2 text-slate-400 p-1">${ICONS.close}</button>` : ""}
      </div>
      <div id="mobile-terms-list" class="space-y-4">${renderMobileTermsListHtml()}</div>
    </div>`;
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
  const toggleBtn = `<button id="toggle-keypad" class="inline-flex items-center gap-1.5 h-8 px-2.5 rounded-lg border text-[12px] font-medium shrink-0 cursor-pointer transition-colors duration-150 ${
    state.showKeypad
      ? "bg-[#58A6FF]/15 text-[#8AC4FF] border-[#58A6FF]/35"
      : "bg-white/[0.04] text-slate-300 border-white/[0.08] hover:bg-white/[0.08]"
  }">${ICONS.keypad}<span>${state.showKeypad ? "收起按键" : "快捷按键"}</span></button>`;
  const chips = items
    .map(
      (a) =>
        `<button data-quick-keys="${escapeHtml(JSON.stringify(a.keys))}" class="h-8 px-2.5 rounded-lg text-[12px] font-medium shrink-0 cursor-pointer transition-colors duration-150 ${actionBtnCls(a.tone)}">${escapeHtml(a.label)}</button>`,
    )
    .join("");
  return `${toggleBtn}${chips}`;
}

function renderStageHtml() {
  if (!state.detail) {
    return `
      <div class="flex-1 flex flex-col items-center justify-center p-8 text-center">
        <div class="w-12 h-12 rounded-2xl bg-[#12151E] border border-white/[0.08] flex items-center justify-center mb-4">${ICONS.logo}</div>
        <h2 class="text-[16px] font-semibold text-white">选择一个会话开始操作</h2>
        <p class="mt-1.5 text-[13px] text-slate-400 max-w-xs">从左侧选择 Bot 或项目终端，实时查看终端画面、审批指令或派发支线任务。</p>
        <button data-go-inbox="1" class="mt-5 h-9 px-4 rounded-lg text-[13px] font-medium cursor-pointer transition-colors duration-150 ${actionBtnCls("primary")}">查看待办总览</button>
      </div>`;
  }

  const bot = currentBot();
  const meta = currentTerminalMeta();
  const title = state.screen?.terminal?.title || meta?.title || bot?.name || state.detail.addr || "会话";
  const status = meta?.status || bot?.status || "offline";
  const cwd = meta?.cwd || bot?.cwd || "";
  const initial = (bot?.name || title || "T").slice(0, 1).toUpperCase();

  let stripHtml = "";
  if (bot && (bot.tasks || []).length > 0) {
    const tabs = [
      { addr: bot.address || "", label: "主会话", status: bot.status },
      ...bot.tasks.map((k) => ({ addr: k.address, label: k.title, status: k.status })),
    ];
    stripHtml = `
      <div class="shrink-0 flex items-center gap-1 px-3 lg:px-4 bg-[#0C0E14] border-b border-white/[0.07] overflow-x-auto no-scrollbar">
        ${tabs
          .map((t) => {
            const active = state.detail.addr === t.addr;
            return `
              <button data-switch-addr="${escapeHtml(t.addr)}" class="relative inline-flex items-center gap-2 h-9 px-3 text-[12px] font-medium whitespace-nowrap shrink-0 cursor-pointer transition-colors duration-150 ${
                active ? "text-white" : "text-slate-400 hover:text-slate-200"
              }">
                <span class="w-1.5 h-1.5 rounded-full ${statusDotCls(t.status)}"></span>
                <span class="max-w-[160px] truncate">${escapeHtml(t.label)}</span>
                ${active ? `<span class="absolute left-2 right-2 bottom-0 h-[2px] rounded-full bg-[#58A6FF]"></span>` : ""}
              </button>`;
          })
          .join("")}
      </div>`;
  }

  const bodyHtml = !state.detail.addr
    ? `
      <div class="flex-1 flex flex-col items-center justify-center p-6 text-center bg-[#06070A]">
        <div class="w-12 h-12 rounded-2xl flex items-center justify-center text-[18px] font-semibold text-white mb-4" style="background:${escapeHtml(bot?.color || "#3B82F6")}">${escapeHtml(initial)}</div>
        <h3 class="text-[16px] font-semibold text-white">${escapeHtml(bot?.name || "Bot")} 当前离线</h3>
        <p class="mt-1.5 text-[13px] text-slate-400 max-w-sm">直接在下方发送消息即可自动唤醒并恢复原会话上下文。</p>
      </div>`
    : `
      <div class="relative flex-1 min-h-0 flex flex-col bg-[#06070A]">
        <pre id="terminal-pre" class="flex-1 min-h-0 m-0 px-3.5 py-3 lg:px-5 lg:py-4 overflow-y-auto thin-scroll font-term text-[12px] lg:text-[13px] leading-[1.55] text-[#E4E8F2] whitespace-pre-wrap break-words">${
          state.screen ? ansiToHtml(state.screen.raw || state.screen.clean) : `<span class="text-slate-500">正在同步终端画面…</span>`
        }</pre>
        ${
          !state.autoScroll
            ? `<button id="btn-jump-bottom" class="absolute right-4 bottom-3 inline-flex items-center gap-1 h-8 px-3 rounded-full bg-[#151A26]/95 border border-[#58A6FF]/45 text-[#8AC4FF] text-[12px] font-medium shadow-lg cursor-pointer hover:bg-[#1C2333] transition-colors duration-150">${ICONS.down}<span>回到底部</span></button>`
            : ""
        }
      </div>`;

  return `
    <header class="shrink-0 flex items-center gap-2.5 h-14 px-3 md:px-4 pt-safe box-content bg-[#0C0E14]/90 backdrop-blur-md border-b border-white/[0.07]">
      <button id="btn-back" class="md:hidden inline-flex items-center justify-center w-9 h-9 rounded-lg bg-white/[0.05] text-slate-200 active:bg-white/[0.1] shrink-0" aria-label="返回">${ICONS.back}</button>
      ${
        bot
          ? `<div class="w-8 h-8 rounded-lg flex items-center justify-center text-[13px] font-semibold text-white shrink-0" style="background:${escapeHtml(bot.color || "#3B82F6")}">${escapeHtml(initial)}</div>`
          : `<div class="w-8 h-8 rounded-lg bg-[#161923] border border-white/[0.08] flex items-center justify-center text-slate-300 shrink-0">${ICONS.terminal}</div>`
      }
      <div class="flex-1 min-w-0">
        <div class="flex items-center gap-2 min-w-0">
          <h1 class="text-[14px] lg:text-[15px] font-semibold text-white truncate">${escapeHtml(title)}</h1>
          <span class="hidden sm:inline-flex items-center px-2 py-0.5 rounded-full text-[11px] font-medium shrink-0 ${statusPillCls(status)}">${statusLabel(status)}</span>
        </div>
        <div class="text-[11px] text-slate-500 font-term truncate">${cwd ? escapeHtml(cwd) : statusLabel(status)}</div>
      </div>
      ${
        bot
          ? `<button id="btn-spawn" class="inline-flex items-center gap-1 h-8 px-2.5 rounded-lg bg-white/[0.05] hover:bg-white/[0.1] border border-white/[0.09] text-[12px] font-medium text-slate-200 shrink-0 cursor-pointer transition-colors duration-150">${ICONS.plus}<span class="hidden sm:inline">支线</span></button>`
          : ""
      }
      ${
        state.detail.addr
          ? `<button id="btn-int" class="inline-flex items-center gap-1 h-8 px-2.5 rounded-lg bg-red-500/12 hover:bg-red-500/20 border border-red-400/25 text-[12px] font-medium text-red-300 shrink-0 cursor-pointer transition-colors duration-150">${ICONS.stop}<span class="hidden sm:inline">中断</span></button>`
          : ""
      }
      <button id="btn-toggle-inspector" title="${state.showInspector ? "收起详情栏" : "展开详情栏"}" class="hidden xl:inline-flex items-center justify-center w-8 h-8 rounded-lg border shrink-0 cursor-pointer transition-colors duration-150 ${
        state.showInspector
          ? "bg-[#58A6FF]/15 border-[#58A6FF]/35 text-[#8AC4FF]"
          : "bg-white/[0.04] border-white/[0.08] text-slate-400 hover:text-white hover:bg-white/[0.08]"
      }">${ICONS.panelRight}</button>
    </header>
    ${stripHtml}
    ${bodyHtml}
    <div class="shrink-0 bg-[#0C0E14] border-t border-white/[0.07] px-3 lg:px-4 pt-2 pb-[calc(10px+env(safe-area-inset-bottom,0px))] space-y-2">
      ${state.detail.addr ? `<div id="quickbar" class="flex items-center gap-1.5 overflow-x-auto no-scrollbar">${renderQuickbarHtml()}</div>` : ""}
      <form id="composer-form" class="flex items-end gap-2 rounded-2xl bg-[#12151E] border border-white/[0.1] focus-within:border-[#58A6FF]/60 p-1.5 pl-3 transition-colors duration-150">
        <textarea id="composer-input" rows="1" placeholder="${bot && !state.detail.addr ? "输入消息自动唤醒 Bot…" : isDesktop() ? "输入消息或指令…（Enter 发送，Shift+Enter 换行）" : "输入消息或指令…"}" class="flex-1 min-w-0 max-h-32 py-1.5 bg-transparent text-[14px] leading-snug text-slate-100 placeholder:text-slate-500 resize-none focus:outline-none">${escapeHtml(state.composerText)}</textarea>
        <button type="submit" ${state.sending ? "disabled" : ""} class="inline-flex items-center justify-center gap-1.5 h-9 px-3.5 rounded-xl bg-[#58A6FF] hover:bg-[#74B5FF] disabled:opacity-45 text-[#06111F] text-[13px] font-semibold shrink-0 cursor-pointer transition-colors duration-150">${ICONS.send}<span class="hidden sm:inline">发送</span></button>
      </form>
    </div>`;
}

function renderInspectorHtml() {
  if (!state.showInspector || state.nav !== "workspace" || !state.detail) return "";
  const bot = currentBot();
  const meta = currentTerminalMeta();
  const events = (state.snapshot?.events || []).filter((e) => (bot ? e.bot_id === bot.id : true)).slice(0, 6);
  const schedules = (state.snapshot?.schedules || []).filter((s) => (bot ? s.bot_id === bot.id || s.target === bot.id : false));

  return `
    <aside id="inspector-pane" class="hidden xl:flex w-[296px] shrink-0 bg-[#0C0E14] border-l border-white/[0.07] flex-col min-h-0">
      <div class="shrink-0 h-14 px-4 flex items-center justify-between border-b border-white/[0.07]">
        <span class="text-[13px] font-semibold text-slate-200">${bot ? "Bot 详情" : "终端信息"}</span>
        <button id="btn-close-inspector" class="text-slate-500 hover:text-slate-200 p-1 rounded-md cursor-pointer transition-colors duration-150">${ICONS.close}</button>
      </div>
      <div id="inspector-scroll" class="flex-1 min-h-0 overflow-y-auto thin-scroll p-4 space-y-5">
        <section class="space-y-2">
          <div class="text-[11px] font-medium text-slate-500">属性</div>
          <dl class="rounded-xl bg-[#11141C] border border-white/[0.07] divide-y divide-white/[0.06] text-[12px]">
            <div class="flex items-center justify-between gap-3 px-3 py-2">
              <dt class="text-slate-400">状态</dt>
              <dd class="font-medium text-slate-100">${statusLabel(meta?.status || bot?.status || "offline")}</dd>
            </div>
            <div class="flex items-center justify-between gap-3 px-3 py-2">
              <dt class="text-slate-400">Agent</dt>
              <dd class="font-term text-slate-200 truncate">${escapeHtml(bot?.agent || meta?.app || "terminal")}</dd>
            </div>
            ${bot?.model ? `<div class="flex items-center justify-between gap-3 px-3 py-2"><dt class="text-slate-400">模型</dt><dd class="font-term text-slate-200 truncate">${escapeHtml(bot.model)}</dd></div>` : ""}
            ${state.detail.addr ? `<div class="flex items-center justify-between gap-3 px-3 py-2"><dt class="text-slate-400">地址</dt><dd class="font-term text-slate-200">${escapeHtml(state.detail.addr)}</dd></div>` : ""}
            ${(meta?.cwd || bot?.cwd) ? `<div class="px-3 py-2 space-y-1"><dt class="text-slate-400">目录</dt><dd class="font-term text-[11px] text-slate-300 break-all">${escapeHtml(meta?.cwd || bot?.cwd)}</dd></div>` : ""}
          </dl>
        </section>

        ${
          bot
            ? `<section class="space-y-2">
                <div class="flex items-center justify-between">
                  <span class="text-[11px] font-medium text-slate-500">支线任务 · ${(bot.tasks || []).length}</span>
                  <button data-spawn-trigger="1" class="text-[11px] font-medium text-[#58A6FF] hover:text-[#74B5FF] cursor-pointer">+ 派发</button>
                </div>
                ${
                  (bot.tasks || []).length
                    ? `<div class="space-y-1.5">${bot.tasks
                        .map(
                          (k) => `
                        <button data-switch-addr="${escapeHtml(k.address)}" class="w-full text-left flex items-center gap-2 px-3 py-2 rounded-lg border transition-colors duration-150 cursor-pointer ${
                          state.detail.addr === k.address
                            ? "bg-[#58A6FF]/12 border-[#58A6FF]/35 text-white"
                            : "bg-[#11141C] border-white/[0.07] text-slate-300 hover:bg-[#171B26]"
                        }">
                          <span class="w-1.5 h-1.5 rounded-full shrink-0 ${statusDotCls(k.status)}"></span>
                          <span class="flex-1 min-w-0 text-[12px] truncate">${escapeHtml(k.title)}</span>
                        </button>`,
                        )
                        .join("")}</div>`
                    : `<div class="rounded-lg bg-[#11141C] border border-dashed border-white/[0.08] px-3 py-3 text-[12px] text-slate-500">暂无运行中的支线</div>`
                }
              </section>`
            : ""
        }

        ${
          schedules.length
            ? `<section class="space-y-2">
                <div class="text-[11px] font-medium text-slate-500">定时任务 · ${schedules.length}</div>
                <div class="space-y-1.5">
                  ${schedules
                    .map(
                      (s) => `
                    <div class="rounded-lg bg-[#11141C] border border-white/[0.07] px-3 py-2">
                      <div class="flex items-center gap-2">
                        <span class="text-slate-500">${ICONS.clock}</span>
                        <span class="text-[12px] font-medium text-slate-200 truncate flex-1">${escapeHtml(s.name)}</span>
                      </div>
                      <div class="mt-1 font-term text-[11px] text-slate-500 truncate">${escapeHtml(s.cron)}</div>
                    </div>`,
                    )
                    .join("")}
                </div>
              </section>`
            : ""
        }

        <section class="space-y-2">
          <div class="text-[11px] font-medium text-slate-500">${bot ? "最近动态" : "全局动态"}</div>
          ${
            events.length
              ? `<div class="space-y-2">${events
                  .map(
                    (e) => `
                  <div class="rounded-lg bg-[#11141C] border border-white/[0.06] px-3 py-2.5 space-y-1">
                    <div class="flex items-center justify-between gap-2">
                      <span class="text-[12px] font-medium text-slate-200 truncate">${escapeHtml(e.title || e.bot_name || "动态")}</span>
                      <span class="text-[10px] text-slate-500 shrink-0 tabular-nums">${relTime(e.created_at || e.at)}</span>
                    </div>
                    ${e.summary || e.message ? `<div class="text-[11px] text-slate-400 leading-relaxed line-clamp-2">${escapeHtml(e.summary || e.message)}</div>` : ""}
                  </div>`,
                  )
                  .join("")}</div>`
              : `<div class="text-[12px] text-slate-500">暂无记录</div>`
          }
        </section>
      </div>
    </aside>`;
}

function renderSettingsSheet() {
  if (!state.showSettings) return "";
  return `
    <div class="fixed inset-0 z-40 bg-black/65 backdrop-blur-sm flex items-end sm:items-center justify-center p-0 sm:p-4" id="sheet-backdrop">
      <div id="sheet-panel" class="w-full sm:max-w-md rounded-t-2xl sm:rounded-2xl bg-[#12151E] border border-white/[0.1] p-5 pb-[calc(20px+env(safe-area-inset-bottom,0px))] sm:pb-5 space-y-4 shadow-2xl">
        <div class="flex items-center justify-between">
          <h2 class="text-[16px] font-semibold text-white">连接设置</h2>
          <button id="close-sheet" class="inline-flex items-center justify-center w-8 h-8 rounded-lg bg-white/[0.06] hover:bg-white/[0.1] text-slate-300 cursor-pointer transition-colors duration-150">${ICONS.close}</button>
        </div>
        <dl class="rounded-xl bg-[#0B0D12] border border-white/[0.07] divide-y divide-white/[0.06] text-[13px]">
          <div class="flex items-center justify-between gap-3 px-3.5 py-2.5">
            <dt class="text-slate-400">当前主机</dt>
            <dd class="font-medium text-white truncate">${escapeHtml(state.hostName || "Mac")}</dd>
          </div>
          <div class="flex items-center justify-between gap-3 px-3.5 py-2.5">
            <dt class="text-slate-400">连接通路</dt>
            <dd class="font-medium text-slate-200">${BASE ? "Alma Relay 中继" : "局域网 / 本机直连"}</dd>
          </div>
          <div class="flex items-center justify-between gap-3 px-3.5 py-2.5">
            <dt class="text-slate-400">实时状态</dt>
            <dd class="inline-flex items-center gap-1.5 text-slate-200"><span class="w-2 h-2 rounded-full ${connDotCls()}"></span>${escapeHtml(connLabel())}</dd>
          </div>
          ${
            state.wsError
              ? `<div class="px-3.5 py-2.5 bg-red-500/[0.08] text-[12px] text-red-200 break-words">异常原因：${escapeHtml(state.wsError)}</div>`
              : ""
          }
        </dl>
        <div class="space-y-2">
          ${
            BASE && state.lanUrl
              ? `<button id="btn-switch-lan" class="w-full h-10 px-3.5 rounded-xl bg-white/[0.05] hover:bg-white/[0.09] border border-white/[0.09] text-[13px] font-medium text-slate-100 flex items-center justify-center gap-2 cursor-pointer transition-colors duration-150">${ICONS.wifi}<span>切换局域网直连</span></button>`
              : ""
          }
          ${
            BASE && state.tailscaleUrl
              ? `<button id="btn-switch-tailscale" class="w-full h-10 px-3.5 rounded-xl bg-emerald-500/12 hover:bg-emerald-500/20 border border-emerald-400/25 text-[13px] font-medium text-emerald-200 flex items-center justify-center gap-2 cursor-pointer transition-colors duration-150">${ICONS.wifi}<span>切换 Tailscale 直连</span></button>`
              : ""
          }
          <button id="btn-refresh-now" class="w-full h-10 px-3.5 rounded-xl bg-white/[0.05] hover:bg-white/[0.09] border border-white/[0.09] text-[13px] font-medium text-slate-200 flex items-center justify-center gap-2 cursor-pointer transition-colors duration-150">${ICONS.refresh}<span>立即刷新状态</span></button>
          <button id="btn-unpair" class="w-full h-10 px-3.5 rounded-xl bg-red-500/12 hover:bg-red-500/20 border border-red-400/25 text-[13px] font-medium text-red-300 cursor-pointer transition-colors duration-150">退出配对</button>
        </div>
      </div>
    </div>`;
}

function renderSpawnSheet() {
  const bot = currentBot();
  if (!state.showSpawn || !bot) return "";
  return `
    <div class="fixed inset-0 z-40 bg-black/65 backdrop-blur-sm flex items-end sm:items-center justify-center p-0 sm:p-4" id="sheet-backdrop">
      <form id="spawn-form" class="w-full sm:max-w-md rounded-t-2xl sm:rounded-2xl bg-[#12151E] border border-white/[0.1] p-5 pb-[calc(20px+env(safe-area-inset-bottom,0px))] sm:pb-5 space-y-4 shadow-2xl">
        <div class="flex items-center justify-between">
          <h2 class="text-[16px] font-semibold text-white">派发支线 · ${escapeHtml(bot.name)}</h2>
          <button type="button" id="close-sheet" class="inline-flex items-center justify-center w-8 h-8 rounded-lg bg-white/[0.06] hover:bg-white/[0.1] text-slate-300 cursor-pointer transition-colors duration-150">${ICONS.close}</button>
        </div>
        <label class="block space-y-1.5">
          <span class="text-[12px] font-medium text-slate-400">支线标题</span>
          <input name="title" required placeholder="例如：修复登录页样式" class="w-full h-10 px-3 rounded-xl bg-[#090A0E] border border-white/[0.1] text-[14px] text-white placeholder:text-slate-500 focus:outline-none focus:border-[#58A6FF]/60" />
        </label>
        <label class="block space-y-1.5">
          <span class="text-[12px] font-medium text-slate-400">项目目录（可选）</span>
          <input name="cwd" value="${escapeHtml(bot.cwd || "")}" placeholder="/Users/..." class="w-full h-10 px-3 rounded-xl bg-[#090A0E] border border-white/[0.1] text-[13px] font-term text-white placeholder:text-slate-500 focus:outline-none focus:border-[#58A6FF]/60" />
        </label>
        <label class="block space-y-1.5">
          <span class="text-[12px] font-medium text-slate-400">任务说明</span>
          <textarea name="task" required rows="3" placeholder="清晰描述要完成的事" class="w-full px-3 py-2.5 rounded-xl bg-[#090A0E] border border-white/[0.1] text-[14px] text-white placeholder:text-slate-500 resize-none focus:outline-none focus:border-[#58A6FF]/60"></textarea>
        </label>
        <button type="submit" class="w-full h-10 rounded-xl bg-[#58A6FF] hover:bg-[#74B5FF] text-[#06111F] text-[14px] font-semibold cursor-pointer transition-colors duration-150">启动支线</button>
      </form>
    </div>`;
}

function renderPairScreen() {
  return `
    <div class="h-dvh w-full flex items-center justify-center p-5 bg-[#090A0E] pair-glow overflow-y-auto">
      <form id="pair-form" class="w-full max-w-[400px] rounded-2xl bg-[#11141C]/95 border border-white/[0.09] p-6 sm:p-7 shadow-2xl space-y-5">
        <div class="space-y-3">
          <div class="w-11 h-11 rounded-xl bg-[#191D28] border border-white/[0.1] flex items-center justify-center">${ICONS.logo}</div>
          <div>
            <h1 class="text-[22px] font-semibold tracking-tight text-white">连接 Herdr</h1>
            <p class="mt-1 text-[13px] leading-relaxed text-slate-400">扫描桌面端「手机连接」二维码，或粘贴一次性配对码接入远程工作台。</p>
          </div>
        </div>
        <div class="space-y-3.5">
          <label class="block space-y-1.5">
            <span class="text-[12px] font-medium text-slate-400">配对码</span>
            <input name="code" placeholder="粘贴配对码" autocomplete="off" required class="w-full h-11 px-3.5 rounded-xl bg-[#090A0E] border border-white/[0.1] font-term text-[14px] text-white placeholder:text-slate-600 focus:outline-none focus:border-[#58A6FF]/70" />
          </label>
          <label class="block space-y-1.5">
            <span class="text-[12px] font-medium text-slate-400">设备名称</span>
            <input name="deviceName" value="${escapeHtml(defaultDeviceName())}" class="w-full h-11 px-3.5 rounded-xl bg-[#090A0E] border border-white/[0.1] text-[14px] text-white focus:outline-none focus:border-[#58A6FF]/70" />
          </label>
        </div>
        ${state.pairError ? `<div class="rounded-lg bg-red-500/12 border border-red-400/25 px-3 py-2 text-[13px] text-red-200">${escapeHtml(state.pairError)}</div>` : ""}
        <button type="submit" ${state.pairing ? "disabled" : ""} class="w-full h-11 rounded-xl bg-[#58A6FF] hover:bg-[#74B5FF] disabled:opacity-50 text-[#06111F] text-[14px] font-semibold cursor-pointer transition-colors duration-150">
          ${state.pairing ? "正在配对…" : "立即连接"}
        </button>
      </form>
    </div>`;
}

function renderDesktopShell() {
  const urgentCount = (state.snapshot?.needsYou || []).length;
  const botsCount = (state.snapshot?.bots || []).length;
  const termsCount = (state.snapshot?.terminals || []).length;
  const schedCount = (state.snapshot?.schedules || []).length;

  const railBtn = (id, label, icon, badge = 0) => {
    const active = state.nav === id;
    return `
      <button data-desktop-nav="${id}" title="${label}" aria-label="${label}" class="relative w-10 h-10 rounded-xl flex items-center justify-center cursor-pointer transition-colors duration-150 ${
        active
          ? "bg-[#58A6FF]/15 text-[#74B5FF] ring-1 ring-inset ring-[#58A6FF]/30"
          : "text-slate-400 hover:text-slate-100 hover:bg-white/[0.06]"
      }">
        ${icon}
        ${badge > 0 ? `<span class="absolute top-1.5 right-1.5 w-2 h-2 rounded-full bg-red-400 ring-2 ring-[#08090C]"></span>` : ""}
      </button>`;
  };

  let mainContent = "";
  if (state.nav === "inbox") {
    mainContent = `<div id="main-scroll" class="flex-1 min-h-0 overflow-y-auto thin-scroll">${renderInboxViewHtml({ compact: false })}</div>`;
  } else if (state.nav === "activity") {
    mainContent = `<div id="main-scroll" class="flex-1 min-h-0 overflow-y-auto thin-scroll">${renderActivityViewHtml({ compact: false })}</div>`;
  } else {
    mainContent = renderStageHtml();
  }

  return `
    <div class="h-dvh w-full flex overflow-hidden bg-[#090A0E]">
      <!-- Far-left icon rail -->
      <nav class="w-14 shrink-0 bg-[#08090C] border-r border-white/[0.06] flex flex-col items-center py-3 gap-2">
        <button data-desktop-nav="workspace" title="Herdr 工作台" class="w-10 h-10 mb-2 rounded-xl bg-[#12151E] border border-white/[0.08] flex items-center justify-center cursor-pointer hover:border-white/[0.16] transition-colors duration-150">${ICONS.logo}</button>
        ${railBtn("workspace", "工作台", ICONS.workspace)}
        ${railBtn("inbox", "待办总览", ICONS.inbox, urgentCount)}
        ${railBtn("activity", "动态与定时", ICONS.activity)}
        <div class="mt-auto flex flex-col items-center gap-3">
          <span data-conn-dot="1" title="${escapeHtml(connLabel())}" class="w-2 h-2 rounded-full ${connDotCls()}"></span>
          <button id="btn-settings" title="连接设置" aria-label="设置" class="w-10 h-10 rounded-xl flex items-center justify-center text-slate-400 hover:text-slate-100 hover:bg-white/[0.06] cursor-pointer transition-colors duration-150">${ICONS.settings}</button>
        </div>
      </nav>

      ${
        state.nav === "workspace"
          ? `<aside class="w-[256px] lg:w-[296px] xl:w-[320px] shrink-0 bg-[#0D0F15] border-r border-white/[0.07] flex flex-col min-h-0">
              <div class="shrink-0 h-14 px-3.5 flex items-center justify-between gap-2 border-b border-white/[0.07]">
                <div class="min-w-0 flex-1">
                  <div class="text-[14px] font-semibold text-white truncate">${escapeHtml(state.hostName || "Herdr")}</div>
                </div>
                <span data-conn-pill="1" class="inline-flex items-center gap-1.5 h-6 px-2.5 rounded-full border text-[11px] font-medium shrink-0 transition-colors duration-150 ${connPillCls()}">
                  <span class="w-1.5 h-1.5 rounded-full ${connDotCls()}"></span>${escapeHtml(connLabel())}
                </span>
                <button id="btn-refresh-inline" title="刷新状态" class="inline-flex items-center justify-center w-7 h-7 rounded-lg text-slate-400 hover:text-white hover:bg-white/[0.06] shrink-0 cursor-pointer transition-colors duration-150">${ICONS.refresh}</button>
              </div>
              <div class="shrink-0 px-3 pt-3 pb-2">
                <div class="relative">
                  <span class="absolute left-2.5 top-1/2 -translate-y-1/2 text-slate-500 pointer-events-none">${ICONS.search}</span>
                  <input id="sidebar-search" type="search" value="${escapeHtml(state.searchQuery)}" placeholder="搜索 Bot 或终端… (/)" autocomplete="off" class="w-full h-8 pl-8 pr-7 rounded-lg bg-[#090A0E] border border-white/[0.08] text-[12px] text-slate-100 placeholder:text-slate-500 focus:outline-none focus:border-[#58A6FF]/60" />
                  ${state.searchQuery ? `<button data-clear-search="1" class="absolute right-1.5 top-1/2 -translate-y-1/2 text-slate-500 hover:text-slate-200 p-0.5 cursor-pointer">${ICONS.close}</button>` : ""}
                </div>
              </div>
              <div id="sidebar-scroll" class="flex-1 min-h-0 overflow-y-auto thin-scroll px-2.5 py-1.5">
                <div id="sidebar-tree">${renderSidebarTreeHtml()}</div>
              </div>
              <div class="shrink-0 px-3.5 py-2 border-t border-white/[0.06] text-[11px] text-slate-500 tabular-nums">
                ${botsCount} Bots · ${termsCount} 终端 · ${schedCount} 定时
              </div>
            </aside>`
          : ""
      }

      <main class="flex-1 min-w-0 flex flex-col min-h-0 bg-[#090A0E]">
        <div data-conn-banner="1">${renderConnBannerHtml()}</div>
        ${mainContent}
      </main>

      ${renderInspectorHtml()}
    </div>
    ${renderSpawnSheet()}${renderSettingsSheet()}`;
}

function renderMobileShell() {
  if (state.detail) {
    return `<div class="h-dvh w-full flex flex-col bg-[#090A0E] overflow-hidden">${renderStageHtml()}</div>${renderSpawnSheet()}${renderSettingsSheet()}`;
  }

  const urgentCount = (state.snapshot?.needsYou || []).length;
  const tabHtml =
    state.mobileTab === "inbox"
      ? renderInboxViewHtml({ compact: true })
      : state.mobileTab === "bots"
        ? renderMobileBotsTab()
        : state.mobileTab === "terms"
          ? renderMobileTermsTab()
          : renderActivityViewHtml({ compact: true });

  const navBtn = (id, label, icon, badge = 0) => {
    const active = state.mobileTab === id;
    return `
      <button data-mobile-tab="${id}" class="relative flex-1 h-12 rounded-xl flex flex-col items-center justify-center gap-0.5 transition-colors duration-150 ${
        active ? "text-[#74B5FF]" : "text-slate-500 active:text-slate-200"
      }">
        ${icon}
        <span class="text-[10px] font-medium">${label}</span>
        ${badge > 0 ? `<span class="absolute top-1 left-[calc(50%+6px)] min-w-[16px] h-4 px-1 rounded-full bg-red-500 text-white text-[10px] font-bold flex items-center justify-center tabular-nums">${badge}</span>` : ""}
      </button>`;
  };

  return `
    <div class="h-dvh w-full flex flex-col bg-[#090A0E] overflow-hidden">
      <header class="shrink-0 flex items-center gap-2.5 h-14 px-3.5 pt-safe box-content bg-[#0C0E14]/92 backdrop-blur-md border-b border-white/[0.07]">
        <div class="w-8 h-8 rounded-lg bg-[#151823] border border-white/[0.08] flex items-center justify-center shrink-0">${ICONS.logo}</div>
        <div class="flex-1 min-w-0">
          <div class="text-[15px] font-semibold text-white truncate">${escapeHtml(state.hostName || "Herdr")}</div>
        </div>
        <span data-conn-pill="1" class="inline-flex items-center gap-1.5 h-6 px-2.5 rounded-full border text-[11px] font-medium shrink-0 ${connPillCls()}">
          <span class="w-1.5 h-1.5 rounded-full ${connDotCls()}"></span>${escapeHtml(connLabel())}
        </span>
        <button id="btn-settings" aria-label="设置" class="inline-flex items-center justify-center w-9 h-9 rounded-lg bg-white/[0.05] text-slate-300 active:bg-white/[0.1] shrink-0">${ICONS.settings}</button>
      </header>
      <div data-conn-banner="1">${renderConnBannerHtml()}</div>
      <main id="main-scroll" class="flex-1 min-h-0 overflow-y-auto thin-scroll">
        ${tabHtml}
      </main>
      <nav class="shrink-0 flex items-center px-2 pt-1.5 pb-[calc(6px+env(safe-area-inset-bottom,0px))] bg-[#0C0E14]/95 backdrop-blur-md border-t border-white/[0.07]">
        ${navBtn("inbox", "待办", ICONS.inbox, urgentCount)}
        ${navBtn("bots", "Bots", ICONS.bots)}
        ${navBtn("terms", "终端", ICONS.terminal)}
        ${navBtn("activity", "动态", ICONS.activity)}
      </nav>
    </div>
    ${renderSettingsSheet()}`;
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

  // Save scroll offsets before replacing DOM.
  const prevSidebarScroll = document.getElementById("sidebar-scroll")?.scrollTop || 0;
  const prevMainScroll = document.getElementById("main-scroll")?.scrollTop || 0;
  const prevInspectorScroll = document.getElementById("inspector-scroll")?.scrollTop || 0;

  app.innerHTML = isDesktop() ? renderDesktopShell() : renderMobileShell();

  const nextSidebar = document.getElementById("sidebar-scroll");
  if (nextSidebar && prevSidebarScroll > 0) nextSidebar.scrollTop = prevSidebarScroll;
  const nextMain = document.getElementById("main-scroll");
  if (nextMain && prevMainScroll > 0) nextMain.scrollTop = prevMainScroll;
  const nextInspector = document.getElementById("inspector-scroll");
  if (nextInspector && prevInspectorScroll > 0) nextInspector.scrollTop = prevInspectorScroll;

  bindCommonEvents();
  bindDetailEvents();
  bindSheetEvents();
}

function bindListItemActions(scope = document) {
  scope.querySelectorAll("[data-open-bot-id]").forEach((el) => {
    el.addEventListener("click", () => {
      const bot = (state.snapshot?.bots || []).find((b) => b.id === el.dataset.openBotId);
      if (bot) openBotDetail(bot);
    });
  });
  scope.querySelectorAll("[data-open-term]").forEach((el) => {
    el.addEventListener("click", () => {
      openTerminalDetail(el.dataset.openTerm, el.dataset.openBot || "");
    });
  });
  scope.querySelectorAll("[data-go-inbox]").forEach((el) => {
    el.addEventListener("click", () => {
      if (isDesktop()) {
        state.nav = "inbox";
      } else {
        state.detail = null;
        state.mobileTab = "inbox";
      }
      render();
    });
  });
}

function bindCommonEvents() {
  document.getElementById("btn-settings")?.addEventListener("click", () => {
    state.showSettings = true;
    render();
  });
  document.querySelectorAll("[data-reconnect-now]").forEach((el) => {
    el.addEventListener("click", () => {
      reconnectAttempt = 0;
      connectWs();
    });
  });
  document.getElementById("btn-refresh-inline")?.addEventListener("click", () => {
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ type: "refresh" }));
      toast("已刷新", "ok");
    } else {
      connectWs();
    }
  });
  document.querySelectorAll("[data-desktop-nav]").forEach((el) => {
    el.addEventListener("click", () => {
      state.nav = el.dataset.desktopNav;
      render();
    });
  });
  document.querySelectorAll("[data-mobile-tab]").forEach((el) => {
    el.addEventListener("click", () => {
      state.mobileTab = el.dataset.mobileTab;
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
    el.addEventListener("click", () => el.classList.toggle("event-clamp"));
  });

  bindListItemActions(document);

  document.querySelectorAll("[data-clear-search]").forEach((el) => {
    el.addEventListener("click", () => {
      state.searchQuery = "";
      render();
    });
  });

  const sidebarSearch = document.getElementById("sidebar-search");
  sidebarSearch?.addEventListener("input", () => {
    state.searchQuery = sidebarSearch.value;
    const tree = document.getElementById("sidebar-tree");
    if (tree) {
      tree.innerHTML = renderSidebarTreeHtml();
      bindListItemActions(tree);
    }
  });
  sidebarSearch?.addEventListener("blur", flushPendingRender);

  const mobileSearch = document.getElementById("mobile-term-search");
  mobileSearch?.addEventListener("input", () => {
    state.searchQuery = mobileSearch.value;
    const list = document.getElementById("mobile-terms-list");
    if (list) {
      list.innerHTML = renderMobileTermsListHtml();
      bindListItemActions(list);
    }
  });
  mobileSearch?.addEventListener("blur", flushPendingRender);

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
        if (input) input.value = "";
        flushPendingRender();
      } catch (err) {
        toast(err.message, "err");
      }
    });
    const input = form.querySelector("input[name=reply]");
    input?.addEventListener("blur", flushPendingRender);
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
  document.querySelectorAll("[data-spawn-trigger]").forEach((el) => {
    el.addEventListener("click", () => {
      state.showSpawn = true;
      render();
    });
  });
  document.getElementById("btn-toggle-inspector")?.addEventListener("click", () => {
    state.showInspector = !state.showInspector;
    saveInspectorPref(state.showInspector);
    render();
  });
  document.getElementById("btn-close-inspector")?.addEventListener("click", () => {
    state.showInspector = false;
    saveInspectorPref(false);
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
      if (!state.detail) return;
      state.detail.addr = el.dataset.switchAddr || "";
      state.screen = null;
      state.autoScroll = true;
      sendWatch(state.detail.addr);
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
        if (!shouldAuto && !jump) {
          const btn = document.createElement("button");
          btn.id = "btn-jump-bottom";
          btn.className = "absolute right-4 bottom-3 inline-flex items-center gap-1 h-8 px-3 rounded-full bg-[#151A26]/95 border border-[#58A6FF]/45 text-[#8AC4FF] text-[12px] font-medium shadow-lg cursor-pointer hover:bg-[#1C2333] transition-colors duration-150";
          btn.innerHTML = `${ICONS.down}<span>回到底部</span>`;
          btn.addEventListener("click", () => {
            state.autoScroll = true;
            pre.scrollTop = pre.scrollHeight;
            btn.remove();
          });
          pre.parentElement?.appendChild(btn);
        } else if (shouldAuto && jump) {
          jump.remove();
        }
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
  const form = document.getElementById("composer-form");
  input?.addEventListener("input", () => {
    state.composerText = input.value;
    input.style.height = "auto";
    input.style.height = `${Math.min(128, input.scrollHeight)}px`;
  });
  input?.addEventListener("keydown", (e) => {
    if (e.isComposing) return;
    if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
      e.preventDefault();
      form?.requestSubmit();
    } else if (e.key === "Enter" && !e.shiftKey && !isCoarsePointer()) {
      e.preventDefault();
      form?.requestSubmit();
    }
  });
  input?.addEventListener("blur", flushPendingRender);

  form?.addEventListener("submit", async (e) => {
    e.preventDefault();
    const text = state.composerText.trim();
    if (!text || state.sending || !state.detail) return;
    state.sending = true;
    try {
      if (state.detail.type === "bot" && state.detail.botId && (!state.detail.addr || state.detail.addr === currentBot()?.address)) {
        const res = await api(`/api/mobile/bots/${encodeURIComponent(state.detail.botId)}/send`, {
          method: "POST",
          body: { text },
        });
        if (res.address) {
          state.detail.addr = res.address;
          sendWatch(res.address);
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
      state.pendingRender = false;
      render();
    }
  });
}

function bindSheetEvents() {
  const panel = document.getElementById("sheet-panel") || document.getElementById("spawn-form");
  panel?.addEventListener("click", (e) => e.stopPropagation());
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
  document.getElementById("btn-switch-tailscale")?.addEventListener("click", () => {
    if (state.tailscaleUrl) location.href = state.tailscaleUrl;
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

// Global shortcuts for desktop speed
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape") {
    if (state.showSettings || state.showSpawn) {
      state.showSettings = false;
      state.showSpawn = false;
      render();
    } else if (document.activeElement?.id === "sidebar-search" && state.searchQuery) {
      state.searchQuery = "";
      render();
    }
    return;
  }
  const tag = document.activeElement?.tagName;
  const inField = tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT";
  if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
    const s = document.getElementById("sidebar-search") || document.getElementById("mobile-term-search");
    if (s) {
      e.preventDefault();
      s.focus();
    }
  } else if (e.key === "/" && !inField && isDesktop()) {
    const s = document.getElementById("sidebar-search");
    if (s) {
      e.preventDefault();
      s.focus();
    }
  }
});

// Re-render smoothly when crossing md breakpoint
window.matchMedia("(min-width: 768px)").addEventListener("change", () => {
  if (state.token) {
    maybeAutoSelectDesktop();
    render();
  }
});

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
