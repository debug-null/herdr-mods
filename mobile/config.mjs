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

  function createInvite(label = "", customTtlMs = ttlMs) {
    const now = Date.now();
    purgeExpired(now);
    const code = randomToken(18);
    const entry = {
      code,
      label: String(label || "").slice(0, 64),
      createdAt: now,
      expiresAt: now + Math.max(1000, customTtlMs),
    };
    invites.set(code, entry);
    return entry;
  }

  function activeInvite() {
    purgeExpired();
    let newest = null;
    for (const entry of invites.values()) {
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

export function addDevice(cfg, { name = "手机", ua = "" } = {}, configPath) {
  const deviceToken = randomToken(32);
  const now = Date.now();
  const device = {
    id: crypto.randomBytes(8).toString("hex"),
    name: String(name || "手机").trim().slice(0, 48) || "手机",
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
  return cfg.devices.map(({ id, name, createdAt, lastSeenAt, ua }) => ({
    id,
    name,
    createdAt,
    lastSeenAt,
    ua,
  }));
}

export function getLanIp() {
  const ifaces = os.networkInterfaces();
  const candidates = [];
  for (const [name, list] of Object.entries(ifaces)) {
    for (const info of list || []) {
      if (info.family !== "IPv4" || info.internal) continue;
      if (info.address.startsWith("169.254.")) continue;
      candidates.push({ name, address: info.address });
    }
  }
  if (candidates.length === 0) return "";
  const preferred = candidates.find((c) => c.name === "en0") || candidates.find((c) => /^en\d+/.test(c.name));
  return (preferred || candidates[0]).address;
}
