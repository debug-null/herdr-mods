import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const DEFAULT_PORT = 8379;
export const DEFAULT_INVITE_TTL_MS = 10 * 60 * 1000;
export const PROTOCOL_VERSION = "1.0.0";

export function defaultAppHome() {
  return process.env.HERDR_APP_HOME || path.join(os.homedir(), ".config", "herdr-app");
}

export function resolveConfigPath(override) {
  if (override) return override;
  if (process.env.HERDR_MOBILE_CONFIG) return process.env.HERDR_MOBILE_CONFIG;
  return path.join(defaultAppHome(), "mobile", "config.json");
}

export function sha256Hex(value) {
  return crypto.createHash("sha256").update(String(value)).digest("hex");
}

export function randomToken(bytes = 32) {
  return crypto.randomBytes(bytes).toString("base64url");
}

export function deriveRoutingToken(connectCode) {
  return crypto
    .createHmac("sha256", String(connectCode))
    .update("herdr-mobile-route-v1")
    .digest("base64url");
}

export function verifyTokenHash(token, expectedHash) {
  if (typeof token !== "string" || typeof expectedHash !== "string") return false;
  if (!/^[0-9a-f]{64}$/i.test(expectedHash)) return false;
  const actual = Buffer.from(sha256Hex(token), "hex");
  const expected = Buffer.from(expectedHash, "hex");
  if (actual.length !== expected.length) return false;
  return crypto.timingSafeEqual(actual, expected);
}

export function defaultConfig() {
  return {
    version: 1,
    port: DEFAULT_PORT,
    lanEnabled: false,
    allowMachine: false,
    relayUrl: "",
    relayKey: "",
    connectCode: randomToken(32),
    devices: [],
  };
}

export function normalizeRelayUrl(url) {
  const raw = String(url || "").trim();
  if (!raw) return "";
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error("中继地址格式无效，请输入完整的 http:// 或 https:// 地址");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("中继地址必须以 https:// 或 http:// 开头");
  }
  const cleanPath = parsed.pathname.replace(/\/+$/, "");
  return `${parsed.origin}${cleanPath}`;
}

export function loadConfig(configPath) {
  const target = resolveConfigPath(configPath);
  try {
    const raw = fs.readFileSync(target, "utf8");
    const parsed = JSON.parse(raw);
    const cfg = {
      ...defaultConfig(),
      ...parsed,
      version: 1,
      port: Number.isInteger(parsed?.port) && parsed.port > 0 && parsed.port < 65536 ? parsed.port : DEFAULT_PORT,
      lanEnabled: Boolean(parsed?.lanEnabled),
      allowMachine: Boolean(parsed?.allowMachine),
      relayUrl: typeof parsed?.relayUrl === "string" ? parsed.relayUrl.trim().replace(/\/+$/, "") : "",
      relayKey: typeof parsed?.relayKey === "string" ? parsed.relayKey.trim() : "",
      connectCode:
        typeof parsed?.connectCode === "string" && parsed.connectCode.length >= 16
          ? parsed.connectCode
          : randomToken(32),
      devices: Array.isArray(parsed?.devices) ? parsed.devices.filter((d) => d && d.id && d.tokenHash) : [],
    };
    return cfg;
  } catch (err) {
    if (err && err.code === "ENOENT") {
      const cfg = defaultConfig();
      saveConfig(cfg, target);
      return cfg;
    }
    throw err;
  }
}

export function saveConfig(cfg, configPath) {
  const target = resolveConfigPath(configPath);
  const dir = path.dirname(target);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = `${target}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(cfg, null, 2) + "\n", { mode: 0o600 });
  fs.renameSync(tmp, target);
  try {
    fs.chmodSync(target, 0o600);
  } catch {
    // Ignore on filesystems that don't support chmod.
  }
  return cfg;
}

export function createInviteStore(ttlMs = DEFAULT_INVITE_TTL_MS) {
  const invites = new Map();

  function purgeExpired(now = Date.now()) {
    for (const [code, entry] of invites) {
      if (entry.expiresAt <= now) invites.delete(code);
    }
  }

  function createInvite(label = "", customTtlMs = ttlMs, kind = "mobile") {
    const now = Date.now();
    purgeExpired(now);
    const code = randomToken(18);
    const normKind = kind === "machine" ? "machine" : "mobile";
    const entry = {
      code,
      label: String(label || "").slice(0, 64),
      kind: normKind,
      createdAt: now,
      expiresAt: now + Math.max(1000, customTtlMs),
    };
    invites.set(code, entry);
    return entry;
  }

  function activeInvite(kind = "mobile") {
    purgeExpired();
    const normKind = kind === "machine" ? "machine" : "mobile";
    let newest = null;
    for (const entry of invites.values()) {
      const entryKind = entry.kind === "machine" ? "machine" : "mobile";
      if (entryKind !== normKind) continue;
      if (!newest || entry.createdAt >= newest.createdAt) newest = entry;
    }
    return newest;
  }

  function consumeInvite(code) {
    if (typeof code !== "string" || !code.trim()) return null;
    const now = Date.now();
    purgeExpired(now);
    const needle = code.trim();
    for (const [stored, entry] of invites) {
      const a = Buffer.from(stored, "utf8");
      const b = Buffer.from(needle, "utf8");
      if (a.length === b.length && crypto.timingSafeEqual(a, b)) {
        invites.delete(stored);
        return entry;
      }
    }
    return null;
  }

  function clear() {
    invites.clear();
  }

  return { createInvite, activeInvite, consumeInvite, purgeExpired, clear };
}

export function addDevice(cfg, { name = "手机", ua = "", role = "mobile" } = {}, configPath) {
  const deviceToken = randomToken(32);
  const now = Date.now();
  const normRole = role === "machine" ? "machine" : "mobile";
  const device = {
    id: crypto.randomBytes(8).toString("hex"),
    name: String(name || (normRole === "machine" ? "电脑" : "手机")).trim().slice(0, 48) || (normRole === "machine" ? "电脑" : "手机"),
    role: normRole,
    tokenHash: sha256Hex(deviceToken),
    createdAt: now,
    lastSeenAt: now,
    ua: String(ua || "").slice(0, 160),
  };
  cfg.devices.push(device);
  saveConfig(cfg, configPath);
  return { device, deviceToken };
}

export function findDeviceByToken(cfg, token) {
  if (typeof token !== "string" || token.length < 16) return null;
  for (const device of cfg.devices) {
    if (verifyTokenHash(token, device.tokenHash)) return device;
  }
  return null;
}

export function revokeDevice(cfg, id, configPath) {
  const idx = cfg.devices.findIndex((d) => d.id === id);
  if (idx === -1) return null;
  const [removed] = cfg.devices.splice(idx, 1);
  saveConfig(cfg, configPath);
  return removed;
}

export function rotateConnectCode(cfg, configPath) {
  cfg.connectCode = randomToken(32);
  cfg.devices = [];
  saveConfig(cfg, configPath);
  return cfg;
}

export function publicDevices(cfg) {
  return cfg.devices.map(({ id, name, role, createdAt, lastSeenAt, ua }) => ({
    id,
    name,
    role: role === "machine" ? "machine" : "mobile",
    createdAt,
    lastSeenAt,
    ua,
  }));
}

export function resolvePeersPath(override) {
  if (override) return override;
  if (process.env.HERDR_MOBILE_PEERS) return process.env.HERDR_MOBILE_PEERS;
  return path.join(defaultAppHome(), "mobile", "peers.json");
}

export function loadPeers(peersPath) {
  const target = resolvePeersPath(peersPath);
  try {
    const parsed = JSON.parse(fs.readFileSync(target, "utf8"));
    return {
      version: 1,
      peers: Array.isArray(parsed?.peers) ? parsed.peers.filter((p) => p && p.name && p.baseUrl && p.token) : [],
    };
  } catch (err) {
    if (err && err.code === "ENOENT") return { version: 1, peers: [] };
    throw err;
  }
}

export function savePeer(peer, peersPath) {
  const target = resolvePeersPath(peersPath);
  const store = loadPeers(target);
  const idx = store.peers.findIndex((p) => p.name === peer.name);
  if (idx >= 0) store.peers[idx] = peer;
  else store.peers.push(peer);
  const dir = path.dirname(target);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = `${target}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(store, null, 2) + "\n", { mode: 0o600 });
  fs.renameSync(tmp, target);
  try {
    fs.chmodSync(target, 0o600);
  } catch {
    // Ignore on filesystems that don't support chmod.
  }
  return peer;
}

export function getPeer(name, peersPath) {
  const store = loadPeers(peersPath);
  return store.peers.find((p) => p.name === name) || null;
}

export function removePeer(name, peersPath) {
  const target = resolvePeersPath(peersPath);
  const store = loadPeers(target);
  const next = store.peers.filter((p) => p.name !== name);
  if (next.length === store.peers.length) return false;
  store.peers = next;
  fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
  const tmp = `${target}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(store, null, 2) + "\n", { mode: 0o600 });
  fs.renameSync(tmp, target);
  return true;
}

export const VALID_PEER_MODES = ["auto", "lan", "tailscale", "relay"];

export function updatePeer(name, patch, peersPath) {
  const target = resolvePeersPath(peersPath);
  const store = loadPeers(target);
  const idx = store.peers.findIndex((p) => p.name === name);
  if (idx === -1) return null;
  const next = { ...store.peers[idx], ...patch };
  store.peers[idx] = next;
  fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
  const tmp = `${target}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(store, null, 2) + "\n", { mode: 0o600 });
  fs.renameSync(tmp, target);
  try {
    fs.chmodSync(target, 0o600);
  } catch {
    // Ignore on filesystems that don't support chmod.
  }
  return next;
}

export function isTailscaleIp(ip) {
  const parts = String(ip || "").split(".");
  if (parts.length !== 4) return false;
  const a = Number(parts[0]);
  const b = Number(parts[1]);
  return a === 100 && b >= 64 && b <= 127;
}

export function getTailscaleIp() {
  const ifaces = os.networkInterfaces();
  for (const list of Object.values(ifaces)) {
    for (const info of list || []) {
      if (info.family !== "IPv4" || info.internal) continue;
      if (isTailscaleIp(info.address)) return info.address;
    }
  }
  return "";
}

export function getLanIp() {
  const ifaces = os.networkInterfaces();
  const candidates = [];
  for (const [name, list] of Object.entries(ifaces)) {
    for (const info of list || []) {
      if (info.family !== "IPv4" || info.internal) continue;
      if (info.address.startsWith("169.254.") || isTailscaleIp(info.address)) continue;
      candidates.push({ name, address: info.address });
    }
  }
  if (candidates.length === 0) return "";
  const preferred = candidates.find((c) => c.name === "en0") || candidates.find((c) => /^en\d+/.test(c.name));
  return (preferred || candidates[0]).address;
}
