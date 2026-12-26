#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  DEFAULT_PORT,
  VALID_PEER_MODES,
  defaultAppHome,
  deriveRoutingToken,
  getPeer,
  loadConfig,
  normalizeRelayUrl,
  resolveConfigPath,
  rotateConnectCode,
  saveConfig,
  updatePeer,
} from "./config.mjs";
import { createMobileServer } from "./server.mjs";
import { bypassProxyForHost, listSavedPeers, probePeerEndpoints, runJoin, runTunnel } from "./tunnel.mjs";

if (typeof globalThis.WebSocket !== "function") {
  console.error(
    `herdr-mobile: 需要 Node >= 22（当前 ${process.version}，缺少内置 WebSocket），请执行 nvm install 22 或 brew install node`,
  );
  process.exit(1);
}

bypassProxyForHost("127.0.0.1");
bypassProxyForHost("localhost");

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const WRAPPER_SCRIPT = path.join(__dirname, "herdr-mobile");
const SERVICE_LABEL = "com.herdr-mobile.service";

function xmlEscape(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function plistPath() {
  return path.join(os.homedir(), "Library", "LaunchAgents", `${SERVICE_LABEL}.plist`);
}

function logDir() {
  return path.join(defaultAppHome(), "mobile", "logs");
}

function apiUrl(subpath, port = DEFAULT_PORT) {
  return `http://127.0.0.1:${port}${subpath}`;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function fetchJson(url, opts = {}) {
  const res = await fetch(url, opts);
  const text = await res.text();
  let data = {};
  try {
    data = JSON.parse(text);
  } catch {
    data = { raw: text };
  }
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

function parseFlags(args) {
  const out = {};
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--relay-url") out.relayUrl = args[++i];
    else if (a === "--relay-key") out.relayKey = args[++i];
    else if (a === "--lan") out.lan = args[++i];
    else if (a === "--allow-machine") out.allowMachine = args[++i];
    else if (a === "--port") out.port = Number(args[++i]);
    else if (a === "--rotate") out.rotate = true;
    else if (a === "--label") out.label = args[++i];
    else if (a === "--name") out.name = args[++i];
    else if (a === "--code") out.code = args[++i];
    else if (a === "--no-register") out.noRegister = true;
    else if (a === "--replace") out.replace = true;
    else if (a === "--with-proxy") out.withProxy = true;
  }
  return out;
}

function tailLog(filePath, lines = 10) {
  try {
    const raw = fs.readFileSync(filePath, "utf8").trim();
    if (!raw) return "";
    return raw.split("\n").slice(-lines).join("\n");
  } catch {
    return "";
  }
}

function buildPlistXml(cfg, { withProxy = false } = {}) {
  const appHome = defaultAppHome();
  const entry = path.join(appHome, "mobile", "cli.mjs");
  const script = fs.existsSync(entry) ? entry : __filename;
  const nodeBin = process.execPath;
  const nodeDir = path.dirname(nodeBin);
  const logs = logDir();
  fs.mkdirSync(logs, { recursive: true });

  const pathParts = [
    nodeDir,
    path.join(os.homedir(), ".local", "bin"),
    "/opt/homebrew/bin",
    "/usr/local/bin",
    "/usr/bin",
    "/bin",
  ];
  const envPath = [...new Set(pathParts)].join(":");

  const envEntries = [
    ["PATH", envPath],
    ["HERDR_APP_HOME", appHome],
    ["NODE_USE_ENV_PROXY", "1"],
  ];

  // Only bake proxy env vars into the LaunchAgent when explicitly requested or using *.workers.dev
  // (custom domains like relay.weilai.info work directly and must not break when Clash is off).
  const needsProxyFallback = withProxy || /\.workers\.dev(?:\/|$)/i.test(String(cfg?.relayUrl || ""));
  if (needsProxyFallback) {
    for (const k of ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY"]) {
      const val = process.env[k] || process.env[k.toLowerCase()];
      if (val) envEntries.push([k, val]);
    }
  }

  const envXml = envEntries
    .map(([k, v]) => `    <key>${xmlEscape(k)}</key>\n    <string>${xmlEscape(v)}</string>`)
    .join("\n");

  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${xmlEscape(SERVICE_LABEL)}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${xmlEscape(nodeBin)}</string>
    <string>${xmlEscape(script)}</string>
    <string>serve</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
${envXml}
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>StandardOutPath</key>
  <string>${xmlEscape(path.join(logs, "stdout.log"))}</string>
  <key>StandardErrorPath</key>
  <string>${xmlEscape(path.join(logs, "stderr.log"))}</string>
</dict>
</plist>
`;
}

function uid() {
  return process.getuid();
}

function runLaunchctl(args, ignoreErr = false) {
  try {
    return {
      ok: true,
      out: execFileSync("launchctl", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }),
    };
  } catch (err) {
    const out = String(err.stderr || err.stdout || err.message || "").trim();
    if (ignoreErr) return { ok: false, out };
    throw new Error(out || `launchctl ${args.join(" ")} failed`);
  }
}

function isServiceLoaded(target) {
  return runLaunchctl(["print", target], true).ok;
}

function checkLoopbackHealth(port, timeoutMs = 1000) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (ok) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(ok);
    };
    const req = http.get(
      { hostname: "127.0.0.1", port, path: "/healthz", agent: false },
      (res) => {
        res.resume();
        finish(res.statusCode >= 200 && res.statusCode < 300);
      },
    );
    const timer = setTimeout(() => {
      req.destroy();
      finish(false);
    }, timeoutMs);
    timer.unref?.();
    req.on("error", () => finish(false));
  });
}

async function waitForHealth(port, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await checkLoopbackHealth(port, 1000)) return true;
    await sleep(250);
  }
  return false;
}

async function cmdServe() {
  const server = createMobileServer();
  let info;
  try {
    info = await server.start();
  } catch (err) {
    if (err && err.code === "EADDRINUSE") {
      console.error(`[herdr-mobile] 端口 ${server.getConfig().port} 已被占用，请先停止旧进程或修改配置端口`);
    } else {
      console.error(`[herdr-mobile] 启动失败: ${err?.message || err}`);
    }
    process.exit(1);
  }
  console.log(
    `[herdr-mobile] listening on ${info.localUrl} (bind=${info.host}, relay=${info.relay.status}${info.relay.relayUrl ? ` -> ${info.relay.relayUrl}` : ""})`,
  );
  const shutdown = async () => {
    await server.stop();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

async function cmdStatus() {
  const cfg = loadConfig(resolveConfigPath());
  try {
    const status = await fetchJson(apiUrl("/api/admin/status", cfg.port));
    console.log(JSON.stringify(status, null, 2));
  } catch {
    console.log(
      JSON.stringify(
        {
          ok: false,
          running: false,
          port: cfg.port,
          relayUrl: cfg.relayUrl,
          lanEnabled: cfg.lanEnabled,
          allowMachine: Boolean(cfg.allowMachine),
          routingToken: deriveRoutingToken(cfg.connectCode),
          devicesCount: cfg.devices.length,
        },
        null,
        2,
      ),
    );
    process.exitCode = 1;
  }
}

async function cmdPair(args) {
  const flags = parseFlags(args);
  const cfg = loadConfig(resolveConfigPath());
  const data = await fetchJson(apiUrl("/api/admin/pair", cfg.port), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ label: flags.label || "mobile" }),
  });
  const inv = data.activeInvite;
  console.log("配对码:", inv.code);
  if (inv.relayPairUrl) console.log("中继配对链接:", inv.relayPairUrl);
  if (inv.lanPairUrl) console.log("局域网配对链接:", inv.lanPairUrl);
  console.log("过期时间:", new Date(inv.expiresAt).toLocaleString());
}

async function cmdMachineInvite(args) {
  const flags = parseFlags(args);
  const cfg = loadConfig(resolveConfigPath());
  const data = await fetchJson(apiUrl("/api/admin/pair", cfg.port), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ kind: "machine", label: flags.label || "machine" }),
  });
  const inv = data.activeMachineInvite || data.activeInvite;
  console.log("电脑配对码:", inv.code);
  if (inv.relayPairUrl) console.log("中继配对链接:", inv.relayPairUrl);
  if (inv.lanPairUrl) console.log("局域网配对链接:", inv.lanPairUrl);
  if (inv.joinCmd) console.log("接入命令:\n ", inv.joinCmd);
  console.log("过期时间:", new Date(inv.expiresAt).toLocaleString());
}

async function cmdJoin(args) {
  const url = args.find((a) => !a.startsWith("-"));
  const flags = parseFlags(args);
  if (!url) throw new Error("用法: herdr-mobile join <配对链接> [--name 名称] [--code 配对码] [--no-register] [--replace]");
  const peer = await runJoin({
    url,
    code: flags.code || "",
    name: flags.name || "",
    register: !flags.noRegister,
    replace: Boolean(flags.replace),
    cliScript: WRAPPER_SCRIPT,
  });
  console.log(`已绑定远程主机 "${peer.name}" -> ${peer.baseUrl}`);
}

async function cmdTunnel(args) {
  const peerName = args[0];
  const remoteCmd = args.slice(1).join(" ");
  if (!peerName) throw new Error("用法: herdr-mobile tunnel <主机名>");
  const code = await runTunnel({ peerName, remoteCmd });
  process.exit(code);
}

function cmdPeers() {
  console.log(JSON.stringify({ peers: listSavedPeers() }, null, 2));
}

async function cmdPeer(args) {
  const action = args[0];
  const cfg = loadConfig(resolveConfigPath());
  if (action === "mode") {
    const name = args[1];
    const mode = args[2];
    if (!name || !VALID_PEER_MODES.includes(mode)) {
      throw new Error(`用法: herdr-mobile peer mode <主机名> <${VALID_PEER_MODES.join("|")}>`);
    }
    try {
      const res = await fetchJson(apiUrl(`/api/admin/peers/${encodeURIComponent(name)}/mode`, cfg.port), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ mode }),
      });
      console.log(JSON.stringify({ ok: true, name, mode, peers: res.peers }, null, 2));
    } catch {
      const updated = updatePeer(name, { mode });
      if (!updated) throw new Error(`未找到远程电脑 "${name}"`);
      console.log(JSON.stringify({ ok: true, name, mode, offline: true }, null, 2));
    }
    return;
  }

  if (action === "probe") {
    const targetName = args[1];
    const allPeers = targetName ? [getPeer(targetName)].filter(Boolean) : listSavedPeers();
    if (allPeers.length === 0) throw new Error(targetName ? `未找到远程电脑 "${targetName}"` : "暂无已绑定远程电脑");
    const out = [];
    for (const p of allPeers) {
      const full = getPeer(p.name) || p;
      const probed = await probePeerEndpoints(full);
      updatePeer(p.name, { lastProbe: { at: Date.now(), ...probed } });
      out.push({ name: p.name, mode: full.mode || "auto", ...probed });
    }
    console.log(JSON.stringify({ results: out }, null, 2));
    return;
  }

  throw new Error("用法: herdr-mobile peer mode <主机名> <auto|lan|tailscale|relay> | probe [主机名]");
}

async function cmdConfig(args) {
  const flags = parseFlags(args);
  const cfgPath = resolveConfigPath();
  const cfg = loadConfig(cfgPath);

  if (flags.rotate) {
    try {
      const res = await fetchJson(apiUrl("/api/admin/rotate", cfg.port), { method: "POST" });
      console.log("已重置连接码（服务已热更新）");
      console.log(JSON.stringify({ publicUrl: res.publicUrl, devices: res.devices.length }, null, 2));
    } catch {
      rotateConnectCode(cfg, cfgPath);
      console.log("已重置连接码（离线写入配置）");
    }
    return;
  }

  const patch = {};
  if (flags.relayUrl !== undefined) patch.relayUrl = normalizeRelayUrl(flags.relayUrl);
  if (flags.relayKey !== undefined) patch.relayKey = String(flags.relayKey).trim();
  if (flags.lan === "on" || flags.lan === "true") patch.lanEnabled = true;
  if (flags.lan === "off" || flags.lan === "false") patch.lanEnabled = false;
  if (flags.allowMachine === "on" || flags.allowMachine === "true") patch.allowMachine = true;
  if (flags.allowMachine === "off" || flags.allowMachine === "false") patch.allowMachine = false;

  if (Number.isInteger(flags.port) && flags.port > 0 && flags.port < 65536) {
    cfg.port = flags.port;
    saveConfig(cfg, cfgPath);
  }

  if (Object.keys(patch).length > 0) {
    try {
      const res = await fetchJson(apiUrl("/api/admin/config", cfg.port), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(patch),
      });
      console.log(JSON.stringify(res, null, 2));
      return;
    } catch {
      Object.assign(cfg, patch);
      saveConfig(cfg, cfgPath);
    }
  }
  console.log(
    JSON.stringify(
      {
        port: cfg.port,
        lanEnabled: cfg.lanEnabled,
        allowMachine: Boolean(cfg.allowMachine),
        relayUrl: cfg.relayUrl,
        hasRelayKey: Boolean(cfg.relayKey),
        devicesCount: cfg.devices.length,
      },
      null,
      2,
    ),
  );
}

async function cmdService(args) {
  const action = args[0] || "status";
  const flags = parseFlags(args.slice(1));
  const cfgPath = resolveConfigPath();
  const cfg = loadConfig(cfgPath);
  const plist = plistPath();
  const domain = `gui/${uid()}`;
  const target = `${domain}/${SERVICE_LABEL}`;
  const stderrFile = path.join(logDir(), "stderr.log");

  if (action === "stop") {
    runLaunchctl(["bootout", target], true);
    console.log(`已停止 ${SERVICE_LABEL}`);
    return;
  }

  if (action === "status") {
    const res = runLaunchctl(["print", target], true);
    console.log(res.out.split("\n").slice(0, 14).join("\n") || "未运行");
    return;
  }

  if (action === "install" || action === "restart" || action === "start") {
    fs.mkdirSync(path.dirname(plist), { recursive: true });
    fs.writeFileSync(plist, buildPlistXml(cfg, { withProxy: Boolean(flags.withProxy) }), "utf8");

    if (action === "install" || action === "restart") {
      runLaunchctl(["bootout", target], true);
      const unloadDeadline = Date.now() + 2000;
      while (Date.now() < unloadDeadline && isServiceLoaded(target)) {
        await sleep(100);
      }
      let lastBootErr = null;
      let bootstrapped = false;
      for (let attempt = 0; attempt < 3; attempt++) {
        const res = runLaunchctl(["bootstrap", domain, plist], true);
        if (res.ok) {
          bootstrapped = true;
          break;
        }
        lastBootErr = res.out || "launchctl bootstrap 失败";
        await sleep(250);
      }
      if (!bootstrapped) {
        throw new Error(String(lastBootErr).trim() || "launchctl bootstrap 失败");
      }
      runLaunchctl(["kickstart", "-k", target], true);
    } else {
      if (!isServiceLoaded(target)) {
        runLaunchctl(["bootstrap", domain, plist]);
      }
      const kick = runLaunchctl(["kickstart", "-k", target], true);
      if (!kick.ok) {
        runLaunchctl(["bootstrap", domain, plist], true);
        runLaunchctl(["kickstart", "-k", target]);
      }
    }

    const ok = await waitForHealth(cfg.port, 4000);
    if (!ok) {
      const errTail = tailLog(stderrFile, 10);
      const detail = errTail ? `\n最近错误日志:\n${errTail}` : `\n请运行 herdr-mobile doctor 排查`;
      throw new Error(`服务启动后 4 秒内 :${cfg.port}/healthz 未就绪${detail}`);
    }
    console.log(`已启动 ${SERVICE_LABEL} (http://127.0.0.1:${cfg.port})`);
    return;
  }

  throw new Error(`未知 service 子命令: ${action}（支持 install|start|stop|restart|status）`);
}

async function cmdDoctor() {
  const cfgPath = resolveConfigPath();
  const cfg = loadConfig(cfgPath);
  const plist = plistPath();
  const target = `gui/${uid()}/${SERVICE_LABEL}`;
  const launchPrint = runLaunchctl(["print", target], true);
  const pidMatch = launchPrint.out.match(/pid\s*=\s*(\d+)/);

  let localHealth = null;
  let adminStatus = null;
  try {
    const r = await fetch(apiUrl("/healthz", cfg.port), { signal: AbortSignal.timeout(2000) });
    if (r.ok) localHealth = await r.json();
  } catch (err) {
    localHealth = { ok: false, error: err?.message || String(err) };
  }
  try {
    adminStatus = await fetchJson(apiUrl("/api/admin/status", cfg.port));
  } catch {
    adminStatus = null;
  }

  let relayHealth = null;
  if (cfg.relayUrl) {
    const t0 = Date.now();
    try {
      const r = await fetch(`${cfg.relayUrl}/healthz`, { signal: AbortSignal.timeout(6000) });
      const body = await r.json().catch(() => ({}));
      relayHealth = { ok: r.ok, status: r.status, rttMs: Date.now() - t0, body };
    } catch (err) {
      relayHealth = { ok: false, rttMs: Date.now() - t0, error: err?.cause?.code || err?.message || String(err) };
    }
  }

  const stderrTail = tailLog(path.join(logDir(), "stderr.log"), 10);
  const report = {
    node: { path: process.execPath, version: process.version, hasWebSocket: typeof globalThis.WebSocket === "function" },
    config: {
      path: cfgPath,
      port: cfg.port,
      lanEnabled: cfg.lanEnabled,
      allowMachine: Boolean(cfg.allowMachine),
      relayUrl: cfg.relayUrl,
      hasRelayKey: Boolean(cfg.relayKey),
      devicesCount: cfg.devices.length,
    },
    service: {
      label: SERVICE_LABEL,
      plistExists: fs.existsSync(plist),
      loaded: launchPrint.ok,
      pid: pidMatch ? Number(pidMatch[1]) : null,
    },
    localHealth,
    relayState: adminStatus?.relay || null,
    relayHealth,
    peersCount: listSavedPeers().length,
    stderrTail: stderrTail || null,
  };
  console.log(JSON.stringify(report, null, 2));
}

function usage() {
  console.log(`herdr-mobile — Herdr & Bots mobile & cross-computer bridge (Alma Relay Protocol 3)

Usage:
  herdr-mobile serve
  herdr-mobile status
  herdr-mobile doctor
  herdr-mobile pair [--label NAME]
  herdr-mobile machine-invite [--label NAME]
  herdr-mobile join <pairUrl> [--name ALIAS] [--code CODE] [--no-register] [--replace]
  herdr-mobile tunnel <peerName> [remoteCmd...]
  herdr-mobile peers
  herdr-mobile peer mode <name> <auto|lan|tailscale|relay>
  herdr-mobile peer probe [name]
  herdr-mobile config [--relay-url URL] [--relay-key KEY] [--lan on|off] [--allow-machine on|off] [--port N] [--rotate]
  herdr-mobile service install|start|stop|restart|status [--with-proxy]`);
}

const [, , cmd, ...rest] = process.argv;
try {
  if (cmd === "serve") await cmdServe();
  else if (cmd === "status") await cmdStatus();
  else if (cmd === "doctor") await cmdDoctor();
  else if (cmd === "pair") await cmdPair(rest);
  else if (cmd === "machine-invite") await cmdMachineInvite(rest);
  else if (cmd === "join") await cmdJoin(rest);
  else if (cmd === "tunnel") await cmdTunnel(rest);
  else if (cmd === "peers") cmdPeers();
  else if (cmd === "peer") await cmdPeer(rest);
  else if (cmd === "config") await cmdConfig(rest);
  else if (cmd === "service") await cmdService(rest);
  else usage();
} catch (err) {
  console.error(`herdr-mobile: ${err?.message || err}`);
  process.exit(1);
}
