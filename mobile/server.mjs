// Unified Herdr Mobile server: local HTTP/WS + Alma Relay Protocol 3 bridge.
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  PROTOCOL_VERSION,
  VALID_PEER_MODES,
  addDevice,
  createInviteStore,
  deriveRoutingToken,
  findDeviceByToken,
  getLanIp,
  getPeer,
  getTailscaleIp,
  loadConfig,
  normalizeRelayUrl,
  publicDevices,
  resolveConfigPath,
  revokeDevice,
  rotateConnectCode,
  saveConfig,
  sha256Hex,
  updatePeer,
} from "./config.mjs";
import { HerdrAdapter } from "./herdr_adapter.mjs";
import { encodeQr, qrToRuns } from "./qr.mjs";
import { AlmaRelayClient } from "./relay_client.mjs";
import { listSavedPeers, probePeerEndpoints } from "./tunnel.mjs";
import { attachWebSocketServer } from "./ws_server.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_WEB_DIR = path.join(__dirname, "web");

const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".webmanifest": "application/manifest+json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
};

const STATIC_FILES = new Set([
  "/",
  "/index.html",
  "/app.js",
  "/app.css",
  "/manifest.webmanifest",
  "/sw.js",
  "/icon.svg",
]);

function isLoopback(addr) {
  const s = String(addr || "");
  return s === "127.0.0.1" || s === "::1" || s === "::ffff:127.0.0.1";
}

function bearerToken(headers) {
  const auth = String(headers?.authorization || headers?.Authorization || "");
  const m = auth.match(/^Bearer\s+(.+)$/i);
  return m ? m[1].trim() : "";
}

function parseJsonBody(buf) {
  if (!buf || buf.length === 0) return {};
  try {
    return JSON.parse(Buffer.from(buf).toString("utf8"));
  } catch {
    throw new Error("请求体 JSON 格式无效");
  }
}

function sendJson(writer, status, payload, extraHeaders = {}) {
  const body = Buffer.from(JSON.stringify(payload), "utf8");
  writer.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    ...extraHeaders,
  });
  writer.end(body);
}

function readHttpBody(req, maxBytes = 2 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on("data", (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(new Error("Request body too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(chunks.length ? Buffer.concat(chunks) : Buffer.alloc(0)));
    req.on("error", reject);
  });
}

function createRateLimiter(limit = 10, windowMs = 60_000) {
  const buckets = new Map();
  return {
    allow(key) {
      const now = Date.now();
      const entry = buckets.get(key);
      if (!entry || entry.resetAt <= now) {
        buckets.set(key, { count: 1, resetAt: now + windowMs });
        return true;
      }
      if (entry.count >= limit) return false;
      entry.count++;
      return true;
    },
  };
}

export function createMobileServer(opts = {}) {
  const configPath = resolveConfigPath(opts.configPath);
  let cfg = opts.config || loadConfig(configPath);
  if (Number.isInteger(opts.port)) cfg.port = opts.port;
  if (typeof opts.lanEnabled === "boolean") cfg.lanEnabled = opts.lanEnabled;
  if (typeof opts.allowMachine === "boolean") cfg.allowMachine = opts.allowMachine;

  const webDir = opts.webDir || DEFAULT_WEB_DIR;
  const adapter = opts.adapter || new HerdrAdapter({ appHome: opts.appHome });
  const invites = createInviteStore(opts.inviteTtlMs);
  const pairLimiter = createRateLimiter(opts.pairRateLimit || 10, 60_000);
  const enableWatcher = opts.enableWatcher !== false;
  const coreIdleTimeoutMs = Number.isFinite(opts.coreIdleTimeoutMs) ? opts.coreIdleTimeoutMs : 45_000;

  // Authenticated WS clients: clientObj = { socket, deviceId, watchAddr, lastScreenHash, authTimer }
  const wsClients = new Set();
  // Active /ws/core binary bridges: entry = { socket, deviceId, child, authTimer }
  const coreSockets = new Set();
  let lastSnapshotPushAt = 0;
  let pendingSnapshotTimer = null;
  let pollTimer = null;
  let lastSavedSeenAt = 0;
  let httpServer = null;
  let wsServer = null;
  let activePort = cfg.port;
  let activeHost = cfg.lanEnabled ? "0.0.0.0" : "127.0.0.1";

  const routingToken = () => deriveRoutingToken(cfg.connectCode);
  const currentNodeId = () => sha256Hex(routingToken()).slice(0, 16);
  const currentLanUrl = () => {
    const ip = getLanIp();
    return cfg.lanEnabled && ip ? `http://${ip}:${activePort}` : "";
  };
  const currentTailscaleUrl = () => {
    const ip = getTailscaleIp();
    return cfg.lanEnabled && ip ? `http://${ip}:${activePort}` : "";
  };
  const currentRelayBaseUrl = () => (cfg.relayUrl ? `${cfg.relayUrl}/c/${routingToken()}` : "");

  const relayClient = new AlmaRelayClient({
    relayUrl: cfg.relayUrl,
    relayKey: cfg.relayKey,
    routingToken: routingToken(),
    name: os.hostname(),
    ver: PROTOCOL_VERSION,
    resumeGraceMs: opts.resumeGraceMs,
    onHttpRequest: (req, writer) => handleRequest(req, writer),
    onWsOpen: (socket, reqPath) => handleWsConnect(socket, reqPath),
  });

  function formatInvite(invite) {
    if (!invite) return null;
    const lanIp = getLanIp();
    const relayBase = cfg.relayUrl ? `${cfg.relayUrl}/c/${routingToken()}` : "";
    const relayPairUrl = relayBase ? `${relayBase}/#p=${invite.code}` : "";
    const lanPairUrl = cfg.lanEnabled && lanIp ? `http://${lanIp}:${activePort}/#p=${invite.code}` : "";
    let qrRelay = null;
    let qrLan = null;
    if (relayPairUrl) {
      try {
        qrRelay = qrToRuns(encodeQr(relayPairUrl));
      } catch {
        qrRelay = null;
      }
    }
    if (lanPairUrl) {
      try {
        qrLan = qrToRuns(encodeQr(lanPairUrl));
      } catch {
        qrLan = null;
      }
    }
    return {
      code: invite.code,
      label: invite.label,
      kind: invite.kind || "mobile",
      expiresAt: invite.expiresAt,
      relayPairUrl,
      lanPairUrl,
      qrRelay,
      qrLan,
    };
  }

  function safeHostAlias() {
    return String(os.hostname() || "remote-mac")
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 24) || "remote-mac";
  }

  function formatMachineInvite(invite) {
    const base = formatInvite(invite);
    if (!base) return null;
    const preferredUrl = base.relayPairUrl || base.lanPairUrl || "";
    return {
      ...base,
      joinCmd: preferredUrl ? `herdr-mobile join "${preferredUrl}" --name "${safeHostAlias()}"` : "",
    };
  }

  function ensureInvite() {
    return invites.activeInvite("mobile") || invites.createInvite("mobile", undefined, "mobile");
  }

  function ensureMachineInvite() {
    return invites.activeInvite("machine") || invites.createInvite("machine", undefined, "machine");
  }

  function buildAdminStatus() {
    const lanIp = getLanIp();
    const tailscaleIp = getTailscaleIp();
    const relayState = relayClient.getState();
    const publicUrl = cfg.relayUrl ? `${cfg.relayUrl}/c/${routingToken()}/` : "";
    const lanUrl = cfg.lanEnabled && lanIp ? `http://${lanIp}:${activePort}` : "";
    const tailscaleUrl = cfg.lanEnabled && tailscaleIp ? `http://${tailscaleIp}:${activePort}` : "";
    return {
      ok: true,
      service: "herdr-mobile",
      version: PROTOCOL_VERSION,
      port: activePort,
      host: activeHost,
      lanEnabled: cfg.lanEnabled,
      allowMachine: Boolean(cfg.allowMachine),
      activeCoreTunnels: coreSockets.size,
      lanIp,
      tailscaleIp,
      localUrl: `http://127.0.0.1:${activePort}`,
      lanUrl,
      tailscaleUrl,
      publicUrl,
      relayUrl: cfg.relayUrl,
      hasRelayKey: Boolean(cfg.relayKey),
      relay: relayState,
      devices: publicDevices(cfg),
      peers: listSavedPeers(opts.peersPath),
      activeInvite: formatInvite(ensureInvite()),
      activeMachineInvite: cfg.allowMachine ? formatMachineInvite(ensureMachineInvite()) : null,
    };
  }

  function touchDevice(device) {
    const now = Date.now();
    device.lastSeenAt = now;
    if (now - lastSavedSeenAt > 30_000) {
      lastSavedSeenAt = now;
      try {
        saveConfig(cfg, configPath);
      } catch {
        // Non-fatal bookkeeping failure.
      }
    }
  }

  function teardownCoreEntry(entry, code = 4403, reason = "Tunnel closed") {
    clearTimeout(entry.authTimer);
    if (entry.idleTimer) {
      clearInterval(entry.idleTimer);
      entry.idleTimer = null;
    }
    coreSockets.delete(entry);
    if (entry.child) {
      const child = entry.child;
      entry.child = null;
      try {
        child.stdin?.end();
      } catch {
        // Ignore pipe errors on close.
      }
      try {
        child.kill("SIGTERM");
      } catch {
        // Process already exited.
      }
      const killTimer = setTimeout(() => {
        try {
          if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
        } catch {
          // Already exited.
        }
      }, 800);
      killTimer.unref?.();
    }
    try {
      entry.socket.close(code, reason);
    } catch {
      // Ignore socket close errors.
    }
  }

  function closeCoreSockets(deviceId, code = 4403, reason = "Device revoked") {
    for (const entry of [...coreSockets]) {
      if (!deviceId || entry.deviceId === deviceId) {
        teardownCoreEntry(entry, code, reason);
      }
    }
  }

  function closeDeviceSockets(deviceId, code = 4403, reason = "Device revoked") {
    for (const client of [...wsClients]) {
      if (!deviceId || client.deviceId === deviceId) {
        try {
          client.socket.close(code, reason);
        } catch {
          // Ignore teardown errors.
        }
        wsClients.delete(client);
      }
    }
    closeCoreSockets(deviceId, code, reason);
  }

  function sendWsJson(client, obj) {
    if (!client.socket.isOpen()) return false;
    return client.socket.send(JSON.stringify(obj));
  }

  async function pushSnapshotToClients() {
    const authed = [...wsClients].filter((c) => c.deviceId && c.socket.isOpen());
    if (authed.length === 0) return;
    lastSnapshotPushAt = Date.now();
    let snap;
    try {
      snap = await adapter.getSnapshot();
    } catch {
      return;
    }
    const payload = JSON.stringify({ type: "snapshot", data: snap });
    for (const client of authed) {
      if (client.socket.isOpen()) client.socket.send(payload);
    }
  }

  function scheduleSnapshotPush() {
    const elapsed = Date.now() - lastSnapshotPushAt;
    if (elapsed >= 500 && !pendingSnapshotTimer) {
      pushSnapshotToClients();
      return;
    }
    if (pendingSnapshotTimer) return;
    pendingSnapshotTimer = setTimeout(() => {
      pendingSnapshotTimer = null;
      pushSnapshotToClients();
    }, Math.max(100, 500 - elapsed));
    pendingSnapshotTimer.unref?.();
  }

  async function pushWatchedScreens(force = false) {
    const watchers = [...wsClients].filter((c) => c.deviceId && c.watchAddr && c.socket.isOpen());
    if (watchers.length === 0) return;
    const byAddr = new Map();
    for (const c of watchers) {
      if (!byAddr.has(c.watchAddr)) byAddr.set(c.watchAddr, []);
      byAddr.get(c.watchAddr).push(c);
    }
    await Promise.all(
      [...byAddr.entries()].map(async ([addr, clients]) => {
        try {
          const screen = await adapter.readScreen(addr, 160);
          const hash = sha256Hex(`${screen.terminal?.status || ""}|${screen.raw}`);
          const payload = JSON.stringify({ type: "screen", addr: screen.addr, data: screen });
          for (const c of clients) {
            if (force || c.lastScreenHash !== hash) {
              c.lastScreenHash = hash;
              if (c.socket.isOpen()) c.socket.send(payload);
            }
          }
        } catch {
          // Terminal may have exited or core unavailable.
        }
      }),
    );
  }

  function handleCoreWsConnect(socket) {
    const entry = {
      socket,
      deviceId: null,
      child: null,
      authTimer: null,
      idleTimer: null,
      lastActivityAt: Date.now(),
    };
    coreSockets.add(entry);

    entry.authTimer = setTimeout(() => {
      if (!entry.deviceId) teardownCoreEntry(entry, 4401, "Auth timeout");
    }, 5000);
    entry.authTimer.unref?.();

    socket.onMessage((raw, isBinary) => {
      entry.lastActivityAt = Date.now();
      if (!entry.deviceId) {
        if (isBinary) {
          teardownCoreEntry(entry, 4401, "Authentication required");
          return;
        }
        let msg;
        try {
          msg = JSON.parse(typeof raw === "string" ? raw : Buffer.from(raw).toString("utf8"));
        } catch {
          teardownCoreEntry(entry, 4401, "Invalid auth frame");
          return;
        }
        if (!msg || msg.type !== "auth") {
          teardownCoreEntry(entry, 4401, "Authentication required");
          return;
        }
        if (!cfg.allowMachine) {
          socket.send(JSON.stringify({ type: "error", message: "主机未开启跨电脑 Herdr 接入" }));
          teardownCoreEntry(entry, 4403, "Machine access disabled");
          return;
        }
        const device = findDeviceByToken(cfg, String(msg.token || ""));
        if (!device || device.role !== "machine") {
          socket.send(JSON.stringify({ type: "error", message: "需要电脑接入凭据（非手机令牌）" }));
          teardownCoreEntry(entry, 4403, "Machine credential required");
          return;
        }
        const session = typeof msg.session === "string" ? msg.session.trim() : "";
        if (session && !/^[A-Za-z0-9._-]{1,64}$/.test(session)) {
          socket.send(JSON.stringify({ type: "error", message: "Invalid session name" }));
          teardownCoreEntry(entry, 4400, "Invalid session");
          return;
        }

        clearTimeout(entry.authTimer);
        entry.authTimer = null;
        entry.deviceId = device.id;
        touchDevice(device);

        let child;
        try {
          child = adapter.spawnCoreConnect(session);
        } catch (err) {
          socket.send(JSON.stringify({ type: "error", message: `无法启动 herdr-core connect: ${err?.message || err}` }));
          teardownCoreEntry(entry, 1011, "Spawn failed");
          return;
        }
        entry.child = child;
        socket.send(
          JSON.stringify({
            type: "ready",
            hostName: os.hostname(),
            nodeId: currentNodeId(),
            lanUrl: currentLanUrl(),
            tailscaleUrl: currentTailscaleUrl(),
            relayBaseUrl: currentRelayBaseUrl(),
          }),
        );
        if (coreIdleTimeoutMs > 0) {
          const checkEvery = Math.max(50, Math.min(10_000, Math.floor(coreIdleTimeoutMs / 3)));
          entry.idleTimer = setInterval(() => {
            if (Date.now() - entry.lastActivityAt > coreIdleTimeoutMs) {
              teardownCoreEntry(entry, 1006, "Heartbeat timeout");
            }
          }, checkEvery);
          entry.idleTimer.unref?.();
        }

        child.stdout?.on("data", (chunk) => {
          if (socket.isOpen()) socket.send(Buffer.from(chunk));
        });
        child.stderr?.on("data", (chunk) => {
          if (socket.isOpen()) {
            socket.send(JSON.stringify({ type: "stderr", text: chunk.toString("utf8") }));
          }
        });
        child.on("error", (err) => {
          if (socket.isOpen()) {
            socket.send(JSON.stringify({ type: "error", message: String(err?.message || err) }));
          }
          teardownCoreEntry(entry, 1011, "Core process error");
        });
        child.on("exit", (code, signal) => {
          const exitCode = code ?? (signal ? 1 : 0);
          if (entry.idleTimer) {
            clearInterval(entry.idleTimer);
            entry.idleTimer = null;
          }
          entry.child = null;
          coreSockets.delete(entry);
          if (socket.isOpen()) {
            socket.send(JSON.stringify({ type: "exit", code: exitCode }));
            socket.close(1000, "core exited");
          }
        });
        return;
      }

      if (isBinary) {
        if (entry.child?.stdin?.writable) {
          entry.child.stdin.write(Buffer.from(raw));
        }
        return;
      }
      let msg;
      try {
        msg = JSON.parse(typeof raw === "string" ? raw : Buffer.from(raw).toString("utf8"));
      } catch {
        return;
      }
      if (msg?.type === "eof") {
        try {
          entry.child?.stdin?.end();
        } catch {
          // Ignore pipe errors.
        }
      } else if (msg?.type === "ping") {
        if (socket.isOpen()) socket.send(JSON.stringify({ type: "pong", ts: Date.now() }));
      } else if (msg?.type === "pong") {
        return;
      }
    });

    socket.onClose(() => teardownCoreEntry(entry, 1000, "Client closed"));
    return true;
  }

  function handleWsConnect(socket, reqPath) {
    let pathname = "/";
    try {
      pathname = new URL(reqPath || "/", "http://localhost").pathname;
    } catch {
      return false;
    }
    if (pathname === "/ws/core") return handleCoreWsConnect(socket);
    if (pathname !== "/ws") return false;

    const client = {
      socket,
      deviceId: null,
      watchAddr: "",
      lastScreenHash: "",
      authTimer: null,
    };
    wsClients.add(client);

    client.authTimer = setTimeout(() => {
      if (!client.deviceId) {
        socket.close(4401, "Auth timeout");
        wsClients.delete(client);
      }
    }, 5000);
    client.authTimer.unref?.();

    socket.onMessage(async (raw) => {
      let msg;
      try {
        msg = JSON.parse(typeof raw === "string" ? raw : Buffer.from(raw).toString("utf8"));
      } catch {
        return;
      }
      if (!msg || typeof msg !== "object") return;

      if (msg.type === "ping") {
        sendWsJson(client, { type: "pong", ts: Date.now() });
        return;
      }

      if (!client.deviceId) {
        if (msg.type !== "auth") {
          socket.close(4401, "Authentication required");
          wsClients.delete(client);
          return;
        }
        const device = findDeviceByToken(cfg, String(msg.token || ""));
        if (!device) {
          socket.close(4401, "Invalid token");
          wsClients.delete(client);
          return;
        }
        clearTimeout(client.authTimer);
        client.authTimer = null;
        client.deviceId = device.id;
        touchDevice(device);
        sendWsJson(client, {
          type: "authed",
          deviceId: device.id,
          hostName: os.hostname(),
          nodeId: currentNodeId(),
          lanUrl: currentLanUrl(),
          tailscaleUrl: currentTailscaleUrl(),
        });
        try {
          const snap = await adapter.getSnapshot();
          sendWsJson(client, { type: "snapshot", data: snap });
        } catch {
          // Ignore snapshot error on initial connect.
        }
        return;
      }

      const device = cfg.devices.find((d) => d.id === client.deviceId);
      if (!device) {
        socket.close(4403, "Device revoked");
        wsClients.delete(client);
        return;
      }
      touchDevice(device);

      if (msg.type === "watch") {
        client.watchAddr = String(msg.addr || "").trim();
        client.lastScreenHash = "";
        if (client.watchAddr) {
          await pushWatchedScreens(true);
        }
      } else if (msg.type === "unwatch") {
        client.watchAddr = "";
        client.lastScreenHash = "";
      } else if (msg.type === "refresh") {
        const snap = await adapter.getSnapshot().catch(() => null);
        if (snap) sendWsJson(client, { type: "snapshot", data: snap });
        if (client.watchAddr) await pushWatchedScreens(true);
      }
    });

    socket.onClose(() => {
      clearTimeout(client.authTimer);
      wsClients.delete(client);
    });

    return true;
  }

  function serveStatic(pathname, writer) {
    const fileName = pathname === "/" ? "/index.html" : pathname;
    if (!STATIC_FILES.has(fileName)) return false;
    const fullPath = path.join(webDir, fileName.slice(1));
    if (!fullPath.startsWith(webDir) || !fs.existsSync(fullPath)) return false;
    const ext = path.extname(fullPath);
    const body = fs.readFileSync(fullPath);
    writer.writeHead(200, {
      "content-type": MIME_TYPES[ext] || "application/octet-stream",
      "cache-control": ext === ".svg" || ext === ".png" ? "public, max-age=3600" : "no-cache",
    });
    writer.end(body);
    return true;
  }

  async function handleAdminRoute(method, pathname, req, writer) {
    if (req.source !== "local" || !isLoopback(req.remoteAddress)) {
      sendJson(writer, 403, { error: "Admin API is loopback-only" });
      return;
    }

    if (method === "GET" && pathname === "/api/admin/status") {
      sendJson(writer, 200, buildAdminStatus());
      return;
    }

    if (method === "POST" && pathname === "/api/admin/pair") {
      const body = parseJsonBody(req.body);
      const kind = body.kind === "machine" ? "machine" : "mobile";
      const invite = invites.createInvite(body.label || kind, undefined, kind);
      const formatted = kind === "machine" ? formatMachineInvite(invite) : formatInvite(invite);
      sendJson(writer, 200, {
        ok: true,
        kind,
        activeInvite: formatted,
        ...(kind === "machine" ? { activeMachineInvite: formatted } : {}),
      });
      return;
    }

    if (method === "POST" && pathname === "/api/admin/config") {
      const body = parseJsonBody(req.body);
      const prevLan = cfg.lanEnabled;
      const prevAllowMachine = Boolean(cfg.allowMachine);
      const prevRelayUrl = cfg.relayUrl;
      const prevRelayKey = cfg.relayKey;

      if (body.relayUrl !== undefined) {
        cfg.relayUrl = normalizeRelayUrl(body.relayUrl);
      }
      if (body.relayKey !== undefined) {
        cfg.relayKey = String(body.relayKey || "").trim();
      }
      if (typeof body.lanEnabled === "boolean") {
        cfg.lanEnabled = body.lanEnabled;
      }
      if (typeof body.allowMachine === "boolean") {
        cfg.allowMachine = body.allowMachine;
      }

      saveConfig(cfg, configPath);

      if (prevAllowMachine && !cfg.allowMachine) {
        closeCoreSockets(null, 4403, "Machine access disabled");
      }

      if (cfg.relayUrl !== prevRelayUrl || cfg.relayKey !== prevRelayKey) {
        relayClient.reconfigure({
          relayUrl: cfg.relayUrl,
          relayKey: cfg.relayKey,
          routingToken: routingToken(),
        });
      }

      const needRebind = cfg.lanEnabled !== prevLan && Boolean(httpServer);
      const nextHost = cfg.lanEnabled ? "0.0.0.0" : "127.0.0.1";

      sendJson(writer, 200, buildAdminStatus(), needRebind ? { connection: "close" } : {});

      if (needRebind) {
        setTimeout(() => {
          rebindHttpServer(nextHost, activePort).catch(() => {});
        }, 30).unref?.();
      }
      return;
    }

    const revokeMatch = pathname.match(/^\/api\/admin\/devices\/([^/]+)\/revoke$/);
    if (method === "POST" && revokeMatch) {
      const id = decodeURIComponent(revokeMatch[1]);
      const removed = revokeDevice(cfg, id, configPath);
      if (!removed) {
        sendJson(writer, 404, { error: "未找到该设备" });
        return;
      }
      closeDeviceSockets(id, 4403, "Device revoked");
      sendJson(writer, 200, buildAdminStatus());
      return;
    }

    const peerModeMatch = pathname.match(/^\/api\/admin\/peers\/([^/]+)\/mode$/);
    if (method === "POST" && peerModeMatch) {
      const name = decodeURIComponent(peerModeMatch[1]);
      const body = parseJsonBody(req.body);
      const mode = String(body.mode || "").trim();
      if (!VALID_PEER_MODES.includes(mode)) {
        sendJson(writer, 400, { error: `无效模式，可选: ${VALID_PEER_MODES.join(" / ")}` });
        return;
      }
      const updated = updatePeer(name, { mode }, opts.peersPath);
      if (!updated) {
        sendJson(writer, 404, { error: `未找到远程电脑 "${name}"` });
        return;
      }
      sendJson(writer, 200, buildAdminStatus());
      return;
    }

    const peerProbeMatch = pathname.match(/^\/api\/admin\/peers\/([^/]+)\/probe$/);
    if (method === "POST" && peerProbeMatch) {
      const name = decodeURIComponent(peerProbeMatch[1]);
      const peer = getPeer(name, opts.peersPath);
      if (!peer) {
        sendJson(writer, 404, { error: `未找到远程电脑 "${name}"` });
        return;
      }
      const { results, recommended } = await probePeerEndpoints(peer);
      updatePeer(name, { lastProbe: { at: Date.now(), results, recommended } }, opts.peersPath);
      sendJson(writer, 200, { ok: true, name, results, recommended, status: buildAdminStatus() });
      return;
    }

    if (method === "POST" && pathname === "/api/admin/rotate") {
      rotateConnectCode(cfg, configPath);
      invites.clear();
      closeDeviceSockets(null, 4403, "Connect code rotated");
      relayClient.reconfigure({
        relayUrl: cfg.relayUrl,
        relayKey: cfg.relayKey,
        routingToken: routingToken(),
      });
      invites.createInvite("mobile");
      sendJson(writer, 200, buildAdminStatus());
      return;
    }

    sendJson(writer, 404, { error: "Admin endpoint not found" });
  }

  async function handleMobileRoute(method, pathname, urlObj, req, writer) {
    const token = bearerToken(req.headers);
    const device = findDeviceByToken(cfg, token);
    if (!device) {
      sendJson(writer, 401, { error: "未授权或设备已失效" });
      return;
    }
    touchDevice(device);

    if (method === "GET" && pathname === "/api/mobile/snapshot") {
      const snap = await adapter.getSnapshot();
      sendJson(writer, 200, snap);
      return;
    }

    const screenMatch = pathname.match(/^\/api\/mobile\/terminal\/([^/]+)\/screen$/);
    if (method === "GET" && screenMatch) {
      const addr = decodeURIComponent(screenMatch[1]);
      const lines = Number(urlObj.searchParams.get("lines") || 160);
      const data = await adapter.readScreen(addr, lines);
      sendJson(writer, 200, data);
      return;
    }

    const botSendMatch = pathname.match(/^\/api\/mobile\/bots\/([^/]+)\/send$/);
    if (method === "POST" && botSendMatch) {
      const botId = decodeURIComponent(botSendMatch[1]);
      const body = parseJsonBody(req.body);
      const result = await adapter.sendToBot(botId, body.text);
      scheduleSnapshotPush();
      sendJson(writer, 200, result);
      return;
    }

    const botSpawnMatch = pathname.match(/^\/api\/mobile\/bots\/([^/]+)\/spawn$/);
    if (method === "POST" && botSpawnMatch) {
      const botId = decodeURIComponent(botSpawnMatch[1]);
      const body = parseJsonBody(req.body);
      const result = await adapter.spawnSideTask(botId, body);
      scheduleSnapshotPush();
      sendJson(writer, 200, result);
      return;
    }

    const decisionMatch = pathname.match(/^\/api\/mobile\/decisions\/([^/]+)\/answer$/);
    if (method === "POST" && decisionMatch) {
      const logId = decodeURIComponent(decisionMatch[1]);
      const body = parseJsonBody(req.body);
      const result = await adapter.answerDecision(logId, body.text);
      scheduleSnapshotPush();
      sendJson(writer, 200, result);
      return;
    }

    const termSendMatch = pathname.match(/^\/api\/mobile\/terminals\/([^/]+)\/send$/);
    if (method === "POST" && termSendMatch) {
      const addr = decodeURIComponent(termSendMatch[1]);
      const body = parseJsonBody(req.body);
      const result = await adapter.sendTerminal(addr, body.text);
      scheduleSnapshotPush();
      sendJson(writer, 200, result);
      return;
    }

    const termKeysMatch = pathname.match(/^\/api\/mobile\/terminals\/([^/]+)\/keys$/);
    if (method === "POST" && termKeysMatch) {
      const addr = decodeURIComponent(termKeysMatch[1]);
      const body = parseJsonBody(req.body);
      const result = await adapter.sendKeys(addr, body.keys);
      setTimeout(() => pushWatchedScreens(false), 180).unref?.();
      scheduleSnapshotPush();
      sendJson(writer, 200, result);
      return;
    }

    const termIntMatch = pathname.match(/^\/api\/mobile\/terminals\/([^/]+)\/interrupt$/);
    if (method === "POST" && termIntMatch) {
      const addr = decodeURIComponent(termIntMatch[1]);
      const result = await adapter.interruptTerminal(addr);
      setTimeout(() => pushWatchedScreens(false), 200).unref?.();
      scheduleSnapshotPush();
      sendJson(writer, 200, result);
      return;
    }

    const termStopMatch = pathname.match(/^\/api\/mobile\/terminals\/([^/]+)\/stop$/);
    if (method === "POST" && termStopMatch) {
      const addr = decodeURIComponent(termStopMatch[1]);
      const body = parseJsonBody(req.body);
      const result = await adapter.stopTask(addr, Boolean(body.kill));
      scheduleSnapshotPush();
      sendJson(writer, 200, result);
      return;
    }

    sendJson(writer, 404, { error: "Mobile endpoint not found" });
  }

  async function handleRequest(req, writer) {
    try {
      const urlObj = new URL(req.path || "/", "http://localhost");
      const pathname = urlObj.pathname;
      const method = String(req.method || "GET").toUpperCase();

      if (method === "OPTIONS") {
        writer.writeHead(204, {
          "access-control-allow-origin": "*",
          "access-control-allow-methods": "GET,POST,OPTIONS",
          "access-control-allow-headers": "Authorization,Content-Type",
        });
        writer.end();
        return;
      }

      if (method === "GET" && pathname === "/healthz") {
        sendJson(writer, 200, {
          ok: true,
          service: "herdr-mobile",
          version: PROTOCOL_VERSION,
          nodeId: currentNodeId(),
          relay: relayClient.getState().status,
        });
        return;
      }

      if (pathname.startsWith("/api/admin/")) {
        await handleAdminRoute(method, pathname, req, writer);
        return;
      }

      if (method === "POST" && pathname === "/api/pair") {
        const rateKey = `${req.source}:${req.remoteAddress || "relay"}`;
        if (!pairLimiter.allow(rateKey)) {
          sendJson(writer, 429, { error: "配对尝试过于频繁，请稍后再试" });
          return;
        }
        const body = parseJsonBody(req.body);
        const consumed = invites.consumeInvite(body.code);
        if (!consumed) {
          sendJson(writer, 403, { error: "配对码无效、已过期或已被使用" });
          return;
        }
        const ua = String(req.headers?.["user-agent"] || req.headers?.["User-Agent"] || "");
        const role = consumed.kind === "machine" ? "machine" : "mobile";
        const defaultName = role === "machine" ? "电脑" : "手机";
        const { device, deviceToken } = addDevice(
          cfg,
          { name: body.deviceName || defaultName, ua, role },
          configPath,
        );
        sendJson(writer, 200, {
          ok: true,
          deviceId: device.id,
          deviceName: device.name,
          role: device.role,
          deviceToken,
          hostName: os.hostname(),
          nodeId: currentNodeId(),
          lanUrl: currentLanUrl(),
          tailscaleUrl: currentTailscaleUrl(),
          relayBaseUrl: currentRelayBaseUrl(),
        });
        return;
      }

      if (pathname.startsWith("/api/mobile/")) {
        await handleMobileRoute(method, pathname, urlObj, req, writer);
        return;
      }

      if (method === "GET" && serveStatic(pathname, writer)) {
        return;
      }

      sendJson(writer, 404, { error: "Not found" });
    } catch (err) {
      sendJson(writer, 400, { error: err?.message || "Bad request" });
    }
  }

  function createHttpHandler() {
    return async (rawReq, rawRes) => {
      let body = Buffer.alloc(0);
      if (rawReq.method !== "GET" && rawReq.method !== "HEAD" && rawReq.method !== "OPTIONS") {
        try {
          body = await readHttpBody(rawReq);
        } catch (err) {
          rawRes.writeHead(413, { "content-type": "application/json; charset=utf-8" });
          rawRes.end(JSON.stringify({ error: err.message }));
          return;
        }
      }
      const req = {
        method: rawReq.method,
        path: rawReq.url,
        headers: rawReq.headers,
        body,
        source: "local",
        remoteAddress: rawReq.socket?.remoteAddress || "",
      };
      const writer = {
        writeHead: (status, headers) => rawRes.writeHead(status, headers),
        write: (chunk) => rawRes.write(chunk),
        end: (chunk) => rawRes.end(chunk),
        error: (msg) => {
          if (!rawRes.headersSent) {
            rawRes.writeHead(500, { "content-type": "application/json; charset=utf-8" });
            rawRes.end(JSON.stringify({ error: msg }));
          } else {
            rawRes.end();
          }
        },
      };
      await handleRequest(req, writer);
    };
  }

  function bindHttpServer(host, port) {
    return new Promise((resolve, reject) => {
      const server = http.createServer(createHttpHandler());
      const ws = attachWebSocketServer(server, (socket, req) => {
        const ok = handleWsConnect(socket, req.url || "/");
        if (ok === false) socket.close(4004, "Not found");
      });
      server.once("error", reject);
      server.listen(port, host, () => {
        server.off("error", reject);
        const addr = server.address();
        activePort = typeof addr === "object" && addr ? addr.port : port;
        activeHost = host;
        httpServer = server;
        wsServer = ws;
        resolve({ port: activePort, host: activeHost });
      });
    });
  }

  async function rebindHttpServer(host, port) {
    if (httpServer) {
      const oldServer = httpServer;
      const oldWs = wsServer;
      httpServer = null;
      wsServer = null;
      oldWs?.dispose();
      oldServer.closeIdleConnections?.();
      const forceTimer = setTimeout(() => {
        oldServer.closeAllConnections?.();
      }, 150);
      forceTimer.unref?.();
      await new Promise((res) => oldServer.close(() => res()));
      clearTimeout(forceTimer);
    }
    await bindHttpServer(host, port);
  }

  async function start() {
    ensureInvite();
    const bindHost = cfg.lanEnabled ? "0.0.0.0" : "127.0.0.1";
    const info = await bindHttpServer(bindHost, cfg.port);

    if (cfg.relayUrl) {
      relayClient.start();
    }

    if (enableWatcher) {
      adapter.startWatcher(() => {
        scheduleSnapshotPush();
        pushWatchedScreens(false);
      });
    }

    pollTimer = setInterval(() => {
      if (wsClients.size > 0) pushWatchedScreens(false);
    }, 900);
    pollTimer.unref?.();

    return {
      ...info,
      localUrl: `http://127.0.0.1:${info.port}`,
      routingToken: routingToken(),
      relay: relayClient.getState(),
    };
  }

  async function stop() {
    clearTimeout(pendingSnapshotTimer);
    clearInterval(pollTimer);
    pendingSnapshotTimer = null;
    pollTimer = null;
    adapter.stopWatcher();
    relayClient.stop();
    closeDeviceSockets(null, 1001, "Server stopping");
    if (wsServer) {
      wsServer.dispose();
      wsServer = null;
    }
    if (httpServer) {
      const s = httpServer;
      httpServer = null;
      s.closeIdleConnections?.();
      s.closeAllConnections?.();
      await new Promise((res) => s.close(() => res()));
    }
  }

  return {
    start,
    stop,
    relayClient,
    invites,
    getConfig: () => cfg,
    getRoutingToken: routingToken,
    getPort: () => activePort,
    pushSnapshotToClients,
    pushWatchedScreens,
  };
}
