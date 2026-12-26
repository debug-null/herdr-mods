// Client-side helpers to join, speed-probe, and tunnel `herdr-core connect`
// across physical LAN, Tailscale (100.64.0.0/10), and Alma Relay with auto/manual modes.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { VALID_PEER_MODES, getPeer, loadPeers, savePeer } from "./config.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_CLI = path.join(__dirname, "herdr-mobile");

const SAFE_SESSION_RE = /^[A-Za-z0-9._-]{1,64}$/;
const DEFAULT_LAN_TIMEOUT_MS = 600;
const DEFAULT_TS_TIMEOUT_MS = 2000;
const DEFAULT_RELAY_TIMEOUT_MS = 2500;
const DEFAULT_PING_INTERVAL_MS = 10_000;
const DEFAULT_PONG_TIMEOUT_MS = 8_000;

export function defaultHerdrCoreBin() {
  if (process.env.HERDR_CORE_BIN) return process.env.HERDR_CORE_BIN;
  const home = os.homedir();
  for (const cand of [
    path.join(home, ".local", "bin", "herdr-core"),
    path.join(home, ".local", "bin", "hc"),
  ]) {
    if (fs.existsSync(cand)) return cand;
  }
  return "herdr-core";
}

export function shellQuote(value) {
  return `'${String(value ?? "").replace(/'/g, `'\\''`)}'`;
}

export function parsePairUrl(rawUrl, explicitCode = "") {
  const input = String(rawUrl || "").trim();
  if (!input) throw new Error("请提供配对链接");
  let parsed;
  try {
    parsed = new URL(input);
  } catch {
    throw new Error("配对链接格式无效");
  }
  const hashMatch = parsed.hash.match(/[#&]p=([A-Za-z0-9_-]+)/);
  const code = String(explicitCode || hashMatch?.[1] || "").trim();
  if (!code) throw new Error("配对链接缺少 #p=配对码，或请通过 --code 指定");

  const routeMatch = parsed.pathname.match(/^(\/c\/[^/]+)/);
  const basePath = routeMatch ? routeMatch[1] : "";
  const baseUrl = `${parsed.origin}${basePath}`;
  return { baseUrl, code };
}

export function extractSessionArg(remoteCmd = "") {
  const s = String(remoteCmd || "");
  const envMatch = s.match(/HC_SESSION=([A-Za-z0-9._-]{1,64})/);
  if (envMatch && SAFE_SESSION_RE.test(envMatch[1])) return envMatch[1];
  const flagMatch = s.match(/--session\s+['"]?([A-Za-z0-9._-]{1,64})['"]?/);
  if (flagMatch && SAFE_SESSION_RE.test(flagMatch[1])) return flagMatch[1];
  return "";
}

export function coreWsUrl(baseUrl) {
  const parsed = new URL(baseUrl);
  parsed.protocol = parsed.protocol === "https:" ? "wss:" : "ws:";
  const cleanPath = parsed.pathname.replace(/\/+$/, "");
  parsed.pathname = `${cleanPath}/ws/core`;
  parsed.search = "";
  parsed.hash = "";
  return parsed.toString();
}

export function sanitizeAlias(raw, fallback = "remote-mac") {
  const cleaned = String(raw || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32);
  return cleaned || fallback;
}

export function bypassProxyForHost(hostname) {
  const host = String(hostname || "").trim();
  if (!host) return;
  const current = String(process.env.NO_PROXY || process.env.no_proxy || "")
    .split(",")
    .map((x) => x.trim())
    .filter(Boolean);
  if (!current.includes(host)) {
    current.push(host);
    const next = current.join(",");
    process.env.NO_PROXY = next;
    process.env.no_proxy = next;
  }
}

// Pure node:http probe — never routes through HTTP_PROXY/HTTPS_PROXY.
export function probeDirectEndpoint(url, expectedNodeId = "", timeoutMs = DEFAULT_LAN_TIMEOUT_MS) {
  if (!url) return Promise.resolve({ ok: false, rttMs: null, error: "未配置" });
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return Promise.resolve({ ok: false, rttMs: null, error: "地址无效" });
  }
  if (parsed.protocol !== "http:") {
    return Promise.resolve({ ok: false, rttMs: null, error: "非 HTTP 直连地址" });
  }

  const healthUrl = new URL(`${parsed.origin}${parsed.pathname.replace(/\/+$/, "")}/healthz`);
  const t0 = Date.now();
  return new Promise((resolve) => {
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };

    const req = http.get(
      {
        hostname: healthUrl.hostname,
        port: healthUrl.port || 80,
        path: healthUrl.pathname,
        agent: false,
      },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          const rttMs = Date.now() - t0;
          if (res.statusCode !== 200) return finish({ ok: false, rttMs, error: `HTTP ${res.statusCode}` });
          try {
            const data = JSON.parse(Buffer.concat(chunks).toString("utf8"));
            if (!data || data.ok !== true || data.service !== "herdr-mobile") {
              return finish({ ok: false, rttMs, error: "非 herdr-mobile 服务" });
            }
            if (expectedNodeId && data.nodeId !== expectedNodeId) {
              return finish({ ok: false, rttMs, error: "主机指纹不匹配" });
            }
            finish({ ok: true, rttMs, error: "" });
          } catch {
            finish({ ok: false, rttMs, error: "响应无效" });
          }
        });
        res.on("error", (err) => finish({ ok: false, rttMs: Date.now() - t0, error: err?.code || err?.message || "读取失败" }));
      },
    );

    const timer = setTimeout(() => {
      req.destroy();
      finish({ ok: false, rttMs: Date.now() - t0, error: "超时" });
    }, Math.max(50, timeoutMs));
    timer.unref?.();

    req.on("error", (err) => finish({ ok: false, rttMs: Date.now() - t0, error: err?.code || err?.message || "不可达" }));
  });
}

export async function probeLanDirect(lanUrl, expectedNodeId = "", timeoutMs = DEFAULT_LAN_TIMEOUT_MS) {
  const res = await probeDirectEndpoint(lanUrl, expectedNodeId, timeoutMs);
  return res.ok;
}

export async function probeRelayEndpoint(relayUrl, expectedNodeId = "", timeoutMs = DEFAULT_RELAY_TIMEOUT_MS) {
  if (!relayUrl) return { ok: false, rttMs: null, error: "未配置" };
  const clean = String(relayUrl).trim().replace(/\/+$/, "");
  const t0 = Date.now();
  try {
    const res = await fetch(`${clean}/healthz`, { signal: AbortSignal.timeout(timeoutMs) });
    const rttMs = Date.now() - t0;
    if (!res.ok) return { ok: false, rttMs, error: `HTTP ${res.status}` };
    const data = await res.json().catch(() => null);
    if (!data || data.ok !== true) return { ok: false, rttMs, error: "响应无效" };
    if (expectedNodeId && data.nodeId && data.nodeId !== expectedNodeId) {
      return { ok: false, rttMs, error: "主机指纹不匹配" };
    }
    return { ok: true, rttMs, error: "" };
  } catch (err) {
    return { ok: false, rttMs: Date.now() - t0, error: err?.cause?.code || err?.name || err?.message || "不可达" };
  }
}

export async function probePeerEndpoints(
  peer,
  {
    lanTimeoutMs = DEFAULT_LAN_TIMEOUT_MS,
    tailscaleTimeoutMs = DEFAULT_TS_TIMEOUT_MS,
    relayTimeoutMs = DEFAULT_RELAY_TIMEOUT_MS,
  } = {},
) {
  const expected = peer?.nodeId || "";
  const relayUrl = peer?.relayUrl || (peer?.baseUrl && peer.baseUrl.includes("/c/") ? peer.baseUrl : "");
  const tasks = [];
  if (peer?.lanUrl) {
    tasks.push(
      probeDirectEndpoint(peer.lanUrl, expected, lanTimeoutMs).then((r) => ({
        transport: "lan",
        url: peer.lanUrl,
        ...r,
      })),
    );
  }
  if (peer?.tailscaleUrl) {
    tasks.push(
      probeDirectEndpoint(peer.tailscaleUrl, expected, tailscaleTimeoutMs).then((r) => ({
        transport: "tailscale",
        url: peer.tailscaleUrl,
        ...r,
      })),
    );
  }
  if (relayUrl) {
    tasks.push(
      probeRelayEndpoint(relayUrl, expected, relayTimeoutMs).then((r) => ({
        transport: "relay",
        url: relayUrl,
        ...r,
      })),
    );
  }

  const results = await Promise.all(tasks);
  const reachableDirect = results
    .filter((r) => r.ok && (r.transport === "lan" || r.transport === "tailscale"))
    .sort((a, b) => (a.rttMs ?? Infinity) - (b.rttMs ?? Infinity));
  const reachableRelay = results.find((r) => r.ok && r.transport === "relay");

  const recommended = reachableDirect[0]?.transport || reachableRelay?.transport || "";
  return { results, recommended };
}

export async function runJoin({
  url,
  code = "",
  name = "",
  register = true,
  replace = false,
  peersPath,
  herdrCoreBin = defaultHerdrCoreBin(),
  nodeBin = process.execPath,
  cliScript = DEFAULT_CLI,
} = {}) {
  const parsed = parsePairUrl(url, code);
  const res = await fetch(`${parsed.baseUrl}/api/pair`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ code: parsed.code, deviceName: os.hostname() }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.error || `配对失败 (HTTP ${res.status})`);
  }
  if (data.role !== "machine") {
    throw new Error("该配对码仅限手机使用，请在目标电脑「手机连接 → 跨电脑 Herdr 互联」生成电脑配对码");
  }

  const isRelayPairUrl = parsed.baseUrl.includes("/c/");
  const relayUrl = data.relayBaseUrl || (isRelayPairUrl ? parsed.baseUrl : "");
  const lanUrl = data.lanUrl || (!isRelayPairUrl ? parsed.baseUrl : "");

  const alias = sanitizeAlias(name || data.hostName || "remote-mac");
  const peer = {
    name: alias,
    baseUrl: relayUrl || parsed.baseUrl,
    relayUrl,
    lanUrl,
    tailscaleUrl: data.tailscaleUrl || "",
    nodeId: data.nodeId || "",
    mode: "auto",
    token: data.deviceToken,
    deviceId: data.deviceId,
    hostName: data.hostName || alias,
    addedAt: Date.now(),
  };
  savePeer(peer, peersPath);

  if (register) {
    if (replace) {
      try {
        execFileSync(herdrCoreBin, ["machine", "rm", alias], { stdio: "ignore" });
      } catch {
        // Ignore if not registered yet.
      }
    }
    const viaCmd = cliScript.endsWith(".mjs")
      ? `NODE_USE_ENV_PROXY=1 ${shellQuote(nodeBin)} ${shellQuote(cliScript)} tunnel ${shellQuote(alias)}`
      : `${shellQuote(cliScript)} tunnel ${shellQuote(alias)}`;
    try {
      execFileSync(herdrCoreBin, ["machine", "add", "--name", alias, "--via", viaCmd], {
        stdio: "pipe",
        encoding: "utf8",
      });
    } catch (err) {
      const msg = String(err.stderr || err.stdout || err.message || "").trim();
      if (/already exists|exists/i.test(msg)) {
        throw new Error(`机器名 "${alias}" 已存在，请加 --replace 覆盖或换一个 --name`);
      }
      throw new Error(msg || "herdr-core machine add 失败");
    }
  }

  return peer;
}

export function listSavedPeers(peersPath) {
  return loadPeers(peersPath).peers.map((p) => ({
    name: p.name,
    baseUrl: p.baseUrl,
    relayUrl: p.relayUrl || "",
    lanUrl: p.lanUrl || "",
    tailscaleUrl: p.tailscaleUrl || "",
    nodeId: p.nodeId || "",
    mode: VALID_PEER_MODES.includes(p.mode) ? p.mode : "auto",
    lastTransport: p.lastTransport || "",
    lastRttMs: Number.isFinite(p.lastRttMs) ? p.lastRttMs : null,
    lastConnectedAt: p.lastConnectedAt || 0,
    lastError: p.lastError || "",
    lastErrorAt: p.lastErrorAt || 0,
    lastProbe: p.lastProbe || null,
    hostName: p.hostName,
    deviceId: p.deviceId,
    addedAt: p.addedAt,
  }));
}

function extractWsError(event) {
  const err = event?.error;
  return String(err?.cause?.code || err?.code || err?.message || event?.message || "").trim();
}

function connectCandidate({
  candidate,
  peer,
  session,
  stdin,
  stdout,
  stderr,
  onPeerUpdate,
  onTunnelError = () => {},
  bufferedStdin,
  isStdinEnded,
  pingIntervalMs,
  pongTimeoutMs,
}) {
  const wsUrl = coreWsUrl(candidate.url);
  const t0 = Date.now();
  return new Promise((resolve, reject) => {
    let settled = false;
    let ready = false;
    let gotExit = false;
    let exitCode = 0;
    let lastWsErr = "";
    let pingTimer = null;
    let pongTimer = null;

    let ws;
    try {
      ws = new WebSocket(wsUrl);
    } catch (err) {
      reject(new Error(`无法连接 ${wsUrl}: ${err.message}`));
      return;
    }
    ws.binaryType = "arraybuffer";

    const clearPongTimer = () => {
      if (pongTimer) {
        clearTimeout(pongTimer);
        pongTimer = null;
      }
    };

    const stopHeartbeat = () => {
      if (pingTimer) {
        clearInterval(pingTimer);
        pingTimer = null;
      }
      clearPongTimer();
    };

    const startHeartbeat = () => {
      stopHeartbeat();
      if (!(pingIntervalMs > 0)) return;
      pingTimer = setInterval(() => {
        if (settled || !ready || ws.readyState !== WebSocket.OPEN || pongTimer) return;
        try {
          ws.send(JSON.stringify({ type: "ping", ts: Date.now() }));
        } catch {
          finish(1, new Error("隧道发送心跳失败"));
          return;
        }
        if (pongTimeoutMs > 0) {
          pongTimer = setTimeout(() => {
            pongTimer = null;
            if (settled || !ready) return;
            const reason = `${candidate.transport} 心跳超时（${Math.round(pongTimeoutMs / 1000)}s 无响应）`;
            onTunnelError(reason);
            stderr.write(`herdr-mobile tunnel: heartbeat timeout (${candidate.transport})\n`);
            finish(1, new Error(reason));
          }, pongTimeoutMs);
          pongTimer.unref?.();
        }
      }, pingIntervalMs);
      pingTimer.unref?.();
    };

    const cleanup = () => {
      stopHeartbeat();
      stdin.off("data", onStdinData);
      stdin.off("end", onStdinEnd);
    };

    const finish = (code, err) => {
      if (settled) return;
      settled = true;
      cleanup();
      try {
        if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
          ws.close(1000, "done");
        }
      } catch {
        // Ignore close errors.
      }
      if (err) reject(Object.assign(err, { fatal: ready }));
      else resolve(code);
    };

    const onStdinData = (chunk) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      if (ready && ws.readyState === WebSocket.OPEN) {
        ws.send(buf);
      } else {
        bufferedStdin.push(buf);
      }
    };

    const onStdinEnd = () => {
      isStdinEnded.value = true;
      if (ready && ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: "eof" }));
      }
    };

    stdin.on("data", onStdinData);
    stdin.on("end", onStdinEnd);
    stdin.resume?.();

    const authTimer = setTimeout(() => {
      if (!ready) finish(1, new Error("远程主机认证超时"));
    }, 10_000);
    authTimer.unref?.();

    ws.addEventListener("open", () => {
      const auth = { type: "auth", token: peer.token };
      if (session) auth.session = session;
      ws.send(JSON.stringify(auth));
    });

    ws.addEventListener("message", (event) => {
      clearPongTimer();
      if (typeof event.data === "string") {
        let msg;
        try {
          msg = JSON.parse(event.data);
        } catch {
          return;
        }
        if (msg.type === "ready") {
          clearTimeout(authTimer);
          ready = true;
          const rttMs = Number.isFinite(candidate.rttMs) ? candidate.rttMs : Date.now() - t0;
          onPeerUpdate(msg, candidate.transport, rttMs);
          startHeartbeat();
          while (bufferedStdin.length > 0 && ws.readyState === WebSocket.OPEN) {
            ws.send(bufferedStdin.shift());
          }
          if (isStdinEnded.value && ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({ type: "eof" }));
          }
        } else if (msg.type === "ping") {
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({ type: "pong", ts: Date.now() }));
          }
        } else if (msg.type === "pong") {
          return;
        } else if (msg.type === "stderr" && msg.text) {
          stderr.write(msg.text);
        } else if (msg.type === "error") {
          clearTimeout(authTimer);
          const err = new Error(msg.message || "拒绝连接");
          err.noFallback = true;
          stderr.write(`herdr-mobile tunnel: ${err.message}\n`);
          finish(1, err);
        } else if (msg.type === "exit") {
          gotExit = true;
          exitCode = Number.isInteger(msg.code) ? msg.code : 0;
        }
        return;
      }

      if (event.data instanceof ArrayBuffer) {
        stdout.write(Buffer.from(event.data));
      } else if (ArrayBuffer.isView(event.data)) {
        stdout.write(Buffer.from(event.data.buffer, event.data.byteOffset, event.data.byteLength));
      }
    });

    ws.addEventListener("close", (event) => {
      clearTimeout(authTimer);
      const code = event?.code || 1006;
      const detail = String(event?.reason || lastWsErr || "").trim();
      if (!ready) {
        const msg = detail
          ? `${candidate.transport} 连接失败 (${code}): ${detail}`
          : `${candidate.transport} 连接中断 (${code})`;
        const err = new Error(msg);
        if (code === 4403 || code === 4401) err.noFallback = true;
        finish(1, err);
        return;
      }
      if (!gotExit && code !== 1000) {
        const msg = detail
          ? `${candidate.transport} 连接中断 (${code}): ${detail}`
          : `${candidate.transport} 连接中断 (${code})`;
        onTunnelError(msg);
        stderr.write(`herdr-mobile tunnel: ${msg}\n`);
        if (exitCode === 0) exitCode = 1;
      }
      if (stdout === process.stdout) {
        setTimeout(() => finish(exitCode), 10);
      } else {
        finish(exitCode);
      }
    });

    ws.addEventListener("error", (event) => {
      lastWsErr = extractWsError(event);
    });
  });
}

export async function runTunnel({
  peerName,
  remoteCmd = "",
  peersPath,
  lanTimeoutMs = DEFAULT_LAN_TIMEOUT_MS,
  tailscaleTimeoutMs = DEFAULT_TS_TIMEOUT_MS,
  pingIntervalMs = DEFAULT_PING_INTERVAL_MS,
  pongTimeoutMs = DEFAULT_PONG_TIMEOUT_MS,
  stdin = process.stdin,
  stdout = process.stdout,
  stderr = process.stderr,
} = {}) {
  const peer = getPeer(peerName, peersPath);
  if (!peer) {
    throw new Error(`未找到已绑定的远程主机 "${peerName}"，请先运行 herdr-mobile join`);
  }

  const session = extractSessionArg(remoteCmd);
  const mode = VALID_PEER_MODES.includes(peer.mode) ? peer.mode : "auto";
  const relayTarget = peer.relayUrl || (peer.baseUrl && peer.baseUrl.includes("/c/") ? peer.baseUrl : peer.baseUrl);
  const candidates = [];
  const seen = new Set();
  const failures = [];

  const pushUnique = (transport, url, rttMs = null) => {
    const clean = String(url || "").trim().replace(/\/+$/, "");
    if (!clean || seen.has(clean)) return;
    seen.add(clean);
    candidates.push({ transport, url: clean, rttMs });
  };

  if (mode === "lan") {
    if (!peer.lanUrl) throw new Error(`"${peerName}" 尚未记录局域网地址，请先切换为「自动」或「中继」连接一次`);
    try {
      bypassProxyForHost(new URL(peer.lanUrl).hostname);
    } catch {
      // Ignore parse error.
    }
    pushUnique("lan", peer.lanUrl);
  } else if (mode === "tailscale") {
    if (!peer.tailscaleUrl) {
      throw new Error(`"${peerName}" 尚未记录 Tailscale 地址，请确认对端已启用 Tailscale 并先走「自动」连一次`);
    }
    try {
      bypassProxyForHost(new URL(peer.tailscaleUrl).hostname);
    } catch {
      // Ignore parse error.
    }
    pushUnique("tailscale", peer.tailscaleUrl);
  } else if (mode === "relay") {
    if (!relayTarget) throw new Error(`"${peerName}" 缺少中继地址`);
    pushUnique("relay", relayTarget);
  } else {
    // Auto mode: probe LAN and Tailscale in parallel, pick fastest reachable direct route, fallback to Relay.
    const directTasks = [];
    if (peer.lanUrl) {
      directTasks.push(
        probeDirectEndpoint(peer.lanUrl, peer.nodeId || "", lanTimeoutMs).then((r) => ({
          transport: "lan",
          url: peer.lanUrl,
          ...r,
        })),
      );
    }
    if (peer.tailscaleUrl) {
      directTasks.push(
        probeDirectEndpoint(peer.tailscaleUrl, peer.nodeId || "", tailscaleTimeoutMs).then((r) => ({
          transport: "tailscale",
          url: peer.tailscaleUrl,
          ...r,
        })),
      );
    }

    const directResults = await Promise.all(directTasks);
    for (const r of directResults) {
      if (!r.ok) failures.push(`${r.transport}: ${r.error || "不可达"}`);
    }
    const reachable = directResults
      .filter((r) => r.ok)
      .sort((a, b) => (a.rttMs ?? Infinity) - (b.rttMs ?? Infinity));

    for (const hit of reachable) {
      try {
        bypassProxyForHost(new URL(hit.url).hostname);
      } catch {
        // Ignore parse error.
      }
      pushUnique(hit.transport, hit.url, hit.rttMs);
    }
    pushUnique("relay", relayTarget);
    if (candidates.length === 0 && peer.lanUrl) pushUnique("lan", peer.lanUrl);
  }

  const bufferedStdin = [];
  const isStdinEnded = { value: false };
  const onEarlyData = (chunk) => bufferedStdin.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  const onEarlyEnd = () => {
    isStdinEnded.value = true;
  };
  stdin.on("data", onEarlyData);
  stdin.on("end", onEarlyEnd);

  const savePeerError = (errMsg) => {
    peer.lastError = String(errMsg || "").slice(0, 240);
    peer.lastErrorAt = Date.now();
    try {
      savePeer(peer, peersPath);
    } catch {
      // Never fail teardown if peers.json cannot be written.
    }
  };

  const onPeerUpdate = (msg, transport, rttMs) => {
    const nextLan = typeof msg.lanUrl === "string" ? msg.lanUrl.trim().replace(/\/+$/, "") : peer.lanUrl || "";
    const nextTs =
      typeof msg.tailscaleUrl === "string" ? msg.tailscaleUrl.trim().replace(/\/+$/, "") : peer.tailscaleUrl || "";
    const nextRelay =
      typeof msg.relayBaseUrl === "string" && msg.relayBaseUrl
        ? msg.relayBaseUrl.trim().replace(/\/+$/, "")
        : peer.relayUrl || "";
    const nextNodeId = typeof msg.nodeId === "string" && msg.nodeId ? msg.nodeId : peer.nodeId || "";
    const nextHost = typeof msg.hostName === "string" && msg.hostName ? msg.hostName : peer.hostName;

    peer.lanUrl = nextLan;
    peer.tailscaleUrl = nextTs;
    peer.relayUrl = nextRelay;
    peer.nodeId = nextNodeId;
    peer.hostName = nextHost;
    peer.lastTransport = transport;
    peer.lastRttMs = rttMs;
    peer.lastConnectedAt = Date.now();
    peer.lastError = "";
    peer.lastErrorAt = 0;
    if (nextRelay) peer.baseUrl = nextRelay;

    try {
      savePeer(peer, peersPath);
    } catch {
      // Never fail a live tunnel if peers.json cannot be refreshed.
    }
  };

  let lastErr = null;
  for (let i = 0; i < candidates.length; i++) {
    const candidate = candidates[i];
    stdin.off("data", onEarlyData);
    stdin.off("end", onEarlyEnd);
    try {
      return await connectCandidate({
        candidate,
        peer,
        session,
        stdin,
        stdout,
        stderr,
        onPeerUpdate,
        onTunnelError: savePeerError,
        bufferedStdin,
        isStdinEnded,
        pingIntervalMs,
        pongTimeoutMs,
      });
    } catch (err) {
      lastErr = err;
      const errText = String(err?.message || err);
      failures.push(errText.startsWith(`${candidate.transport}:`) ? errText : `${candidate.transport}: ${errText}`);
      if (err?.noFallback || err?.fatal || i === candidates.length - 1) {
        const summary = failures.length > 1 ? failures.join("；") : errText;
        savePeerError(summary);
        throw new Error(summary);
      }
      stdin.on("data", onEarlyData);
      stdin.on("end", onEarlyEnd);
    }
  }
  const summary = failures.length > 0 ? failures.join("；") : lastErr?.message || "没有可用的连接地址";
  savePeerError(summary);
  throw new Error(summary);
}
