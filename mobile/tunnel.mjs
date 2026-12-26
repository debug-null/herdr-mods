// Client-side helpers to join and tunnel `herdr-core connect` over Alma Relay (/ws/core).
import { execFileSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { getPeer, loadPeers, savePeer } from "./config.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_CLI = path.join(__dirname, "herdr-mobile");

const SAFE_SESSION_RE = /^[A-Za-z0-9._-]{1,64}$/;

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

export async function runJoin({
  url,
  code = "",
  name = "",
  register = true,
  replace = false,
  peersPath,
  herdrCoreBin = "herdr-core",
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

  const alias = sanitizeAlias(name || data.hostName || "remote-mac");
  const peer = {
    name: alias,
    baseUrl: parsed.baseUrl,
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
  return loadPeers(peersPath).peers.map(({ name, baseUrl, hostName, addedAt, deviceId }) => ({
    name,
    baseUrl,
    hostName,
    deviceId,
    addedAt,
  }));
}

export function runTunnel({
  peerName,
  remoteCmd = "",
  peersPath,
  stdin = process.stdin,
  stdout = process.stdout,
  stderr = process.stderr,
} = {}) {
  const peer = getPeer(peerName, peersPath);
  if (!peer) {
    return Promise.reject(new Error(`未找到已绑定的远程主机 "${peerName}"，请先运行 herdr-mobile join`));
  }

  const session = extractSessionArg(remoteCmd);
  const wsUrl = coreWsUrl(peer.baseUrl);

  return new Promise((resolve, reject) => {
    let settled = false;
    let ready = false;
    let exitCode = 0;
    let stdinEnded = false;
    const pendingStdin = [];

    let ws;
    try {
      ws = new WebSocket(wsUrl);
    } catch (err) {
      reject(new Error(`无法连接 ${wsUrl}: ${err.message}`));
      return;
    }
    ws.binaryType = "arraybuffer";

    const cleanup = () => {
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
      if (err) reject(err);
      else resolve(code);
    };

    const flushStdin = () => {
      if (!ready || ws.readyState !== WebSocket.OPEN) return;
      while (pendingStdin.length > 0) {
        ws.send(pendingStdin.shift());
      }
      if (stdinEnded) {
        ws.send(JSON.stringify({ type: "eof" }));
      }
    };

    const onStdinData = (chunk) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      if (ready && ws.readyState === WebSocket.OPEN) {
        ws.send(buf);
      } else {
        pendingStdin.push(buf);
      }
    };

    const onStdinEnd = () => {
      stdinEnded = true;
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
          flushStdin();
        } else if (msg.type === "stderr" && msg.text) {
          stderr.write(msg.text);
        } else if (msg.type === "error") {
          clearTimeout(authTimer);
          stderr.write(`herdr-mobile tunnel: ${msg.message || "拒绝连接"}\n`);
          finish(1, new Error(msg.message || "拒绝连接"));
        } else if (msg.type === "exit") {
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
      if (!ready) {
        const msg = event?.reason || `连接中断 (${event?.code || 1006})`;
        finish(1, new Error(msg));
        return;
      }
      // Allow any buffered stdout write callback to flush cleanly before resolving.
      if (stdout === process.stdout) {
        setTimeout(() => finish(exitCode), 10);
      } else {
        finish(exitCode);
      }
    });

    ws.addEventListener("error", () => {
      // Close event handles teardown & error reporting.
    });
  });
}
