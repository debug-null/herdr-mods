// Alma Relay wire protocol client (Protocol 1/2/3 + 30s resume).
// Spec: https://github.com/yetone/alma-relay/blob/main/docs/PROTOCOL.md
import { EventEmitter } from "node:events";
import { sha256Hex } from "./config.mjs";

export const BIN = Object.freeze({
  HCHUNK: 1,
  HBODY: 2,
  WBIN: 3,
  WTEXT: 4,
});

const DEFAULT_WINDOW = 1024 * 1024;
const RESUME_GRACE_MS = 30_000;
const CHUNK_SIZE = 256 * 1024;

export function encodeBinaryFrame(kind, id, payload) {
  const idBuf = Buffer.from(id, "utf8");
  const bodyBuf = Buffer.isBuffer(payload) ? payload : Buffer.from(payload);
  const out = Buffer.allocUnsafe(2 + idBuf.length + bodyBuf.length);
  out[0] = kind;
  out[1] = idBuf.length;
  idBuf.copy(out, 2);
  bodyBuf.copy(out, 2 + idBuf.length);
  return out;
}

export function decodeBinaryFrame(raw) {
  const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
  if (buf.length < 2) return null;
  const kind = buf[0];
  const idLen = buf[1];
  if (buf.length < 2 + idLen) return null;
  const id = buf.subarray(2, 2 + idLen).toString("utf8");
  const data = buf.subarray(2 + idLen);
  return { kind, id, data };
}

export function relayWsUrl(relayUrl, tokenHash) {
  const parsed = new URL(relayUrl);
  parsed.protocol = parsed.protocol === "https:" ? "wss:" : "ws:";
  const basePath = parsed.pathname.replace(/\/+$/, "");
  parsed.pathname = `${basePath}/agent`;
  parsed.search = `th=${encodeURIComponent(tokenHash)}`;
  parsed.hash = "";
  return parsed.toString();
}

export class AlmaRelayClient extends EventEmitter {
  constructor(opts = {}) {
    super();
    this.relayUrl = String(opts.relayUrl || "").trim().replace(/\/+$/, "");
    this.relayKey = String(opts.relayKey || "").trim();
    this.routingToken = String(opts.routingToken || "").trim();
    this.name = String(opts.name || "herdr-desktop").slice(0, 64);
    this.ver = String(opts.ver || "1.0.0").slice(0, 32);
    this.onHttpRequest = opts.onHttpRequest || (() => {});
    this.onWsOpen = opts.onWsOpen || (() => {});
    this.resumeGraceMs = Number.isFinite(opts.resumeGraceMs) ? opts.resumeGraceMs : RESUME_GRACE_MS;

    this.ws = null;
    this.status = this.relayUrl ? "idle" : "disabled";
    this.proto = 0;
    this.window = DEFAULT_WINDOW;
    this.connectedAt = null;
    this.lastError = "";
    this.stopped = true;
    this.reconnectTimer = null;
    this.graceTimer = null;
    this.reconnectAttempt = 0;
    this.generation = 0;

    // Active HTTP streams: id -> { ac, bodyChunks, bodyReady, headSent, ended, pendingChunks, unacked }
    this.httpStreams = new Map();
    // Active bridged WebSockets: id -> { socket, unacked, queue, closed, opened, messageListeners, closeListeners }
    this.bridgedWs = new Map();
  }

  get tokenHash() {
    return this.routingToken ? sha256Hex(this.routingToken) : "";
  }

  getState() {
    return {
      status: this.status,
      relayUrl: this.relayUrl,
      proto: this.proto,
      window: this.window,
      connectedAt: this.connectedAt,
      lastError: this.lastError,
      activeWsCount: this.bridgedWs.size,
    };
  }

  setStatus(status, lastError = "") {
    const changed = this.status !== status || this.lastError !== lastError;
    this.status = status;
    this.lastError = lastError;
    if (changed) this.emit("status", this.getState());
  }

  start() {
    if (!this.relayUrl || !this.routingToken) {
      this.stopped = true;
      this.setStatus("disabled", "");
      return;
    }
    this.stopped = false;
    this.reconnectAttempt = 0;
    this.connect();
  }

  stop() {
    this.stopped = true;
    this.generation++;
    clearTimeout(this.reconnectTimer);
    clearTimeout(this.graceTimer);
    this.reconnectTimer = null;
    this.graceTimer = null;
    this.abortAllHttp("Client stopped");
    this.dropAllBridgedWs(1001, "Client stopped");
    if (this.ws) {
      const sock = this.ws;
      this.ws = null;
      try {
        sock.close(1000, "Stopping");
      } catch {
        // Ignore close errors during teardown.
      }
    }
    this.connectedAt = null;
    this.setStatus(this.relayUrl ? "stopped" : "disabled", "");
  }

  reconfigure({ relayUrl, relayKey, routingToken }) {
    const nextUrl = String(relayUrl ?? this.relayUrl).trim().replace(/\/+$/, "");
    const nextKey = String(relayKey ?? this.relayKey).trim();
    const nextToken = String(routingToken ?? this.routingToken).trim();
    const routeChanged = nextUrl !== this.relayUrl || nextToken !== this.routingToken;
    const keyChanged = nextKey !== this.relayKey;

    if (!routeChanged && !keyChanged && (this.status === "connected" || this.status === "connecting")) {
      return;
    }

    this.stop();
    this.relayUrl = nextUrl;
    this.relayKey = nextKey;
    this.routingToken = nextToken;
    if (this.relayUrl && this.routingToken) {
      this.start();
    } else {
      this.setStatus("disabled", "");
    }
  }

  connect() {
    if (this.stopped || !this.relayUrl || !this.routingToken) return;
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;

    const gen = ++this.generation;
    const tokenHash = this.tokenHash;
    let url;
    try {
      url = relayWsUrl(this.relayUrl, tokenHash);
    } catch (err) {
      this.setStatus("auth_error", `中继地址无效: ${err.message}`);
      return;
    }

    this.setStatus(this.reconnectAttempt > 0 ? "reconnecting" : "connecting", this.lastError);

    let ws;
    try {
      ws = new WebSocket(url);
    } catch (err) {
      this.scheduleReconnect(`连接失败: ${err.message}`);
      return;
    }
    // CRITICAL for Node 24 global WebSocket (defaults to "blob").
    ws.binaryType = "arraybuffer";
    this.ws = ws;
    let lastWsErr = "";

    ws.addEventListener("open", () => {
      if (gen !== this.generation || this.ws !== ws) return;
      const resumeIds = [...this.bridgedWs.keys()];
      const reg = {
        t: "register",
        tokenHash,
        name: this.name,
        ver: this.ver,
        proto: 3,
        resume: resumeIds,
      };
      if (this.relayKey) reg.key = this.relayKey;
      this.sendJson(reg);
    });

    ws.addEventListener("message", (event) => {
      if (gen !== this.generation || this.ws !== ws) return;
      if (typeof event.data === "string") {
        let msg;
        try {
          msg = JSON.parse(event.data);
        } catch {
          return;
        }
        this.handleTextFrame(msg);
      } else if (event.data instanceof ArrayBuffer) {
        this.handleBinaryFrame(Buffer.from(event.data));
      } else if (ArrayBuffer.isView(event.data)) {
        this.handleBinaryFrame(Buffer.from(event.data.buffer, event.data.byteOffset, event.data.byteLength));
      }
    });

    ws.addEventListener("close", (event) => {
      if (gen !== this.generation) return;
      if (this.ws === ws) this.ws = null;
      this.connectedAt = null;
      this.abortAllHttp("Relay socket closed");

      const code = event?.code || 1006;
      const reason = String(event?.reason || "");

      if (this.stopped) return;

      if (code === 4000) {
        this.dropAllBridgedWs(1012, "Replaced by another agent");
        this.setStatus("conflict", "另一台设备使用了相同的连接码，请重置连接码");
        this.reconnectTimer = setTimeout(() => this.connect(), 60_000);
        this.reconnectTimer.unref?.();
        return;
      }

      if (code === 4002 || code === 4003 || code === 4401) {
        this.dropAllBridgedWs(1012, "Relay auth rejected");
        const msg =
          this.lastError ||
          reason ||
          (code === 4003 ? "中继注册密钥错误" : code === 4401 ? "中继令牌无效或已过期" : "路由哈希无效");
        this.setStatus("auth_error", msg);
        return;
      }

      this.armGraceTimer();
      const detail = reason || lastWsErr;
      this.scheduleReconnect(detail ? `连接中断 (${code}): ${detail}` : `连接中断 (${code})`);
    });

    ws.addEventListener("error", (event) => {
      const err = event?.error;
      lastWsErr = String(err?.cause?.code || err?.code || err?.message || event?.message || "").trim();
    });
  }

  armGraceTimer() {
    if (this.graceTimer || this.bridgedWs.size === 0) return;
    this.graceTimer = setTimeout(() => {
      this.graceTimer = null;
      this.dropAllBridgedWs(1012, "Resume grace expired");
    }, this.resumeGraceMs);
    this.graceTimer.unref?.();
  }

  scheduleReconnect(reason) {
    if (this.stopped) return;
    const base = Math.min(15_000, 1000 * 2 ** Math.min(this.reconnectAttempt, 4));
    const jitter = Math.floor(Math.random() * 400);
    this.reconnectAttempt++;
    this.setStatus("reconnecting", reason);
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = setTimeout(() => this.connect(), base + jitter);
    this.reconnectTimer.unref?.();
  }

  sendJson(obj) {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return false;
    try {
      this.ws.send(JSON.stringify(obj));
      return true;
    } catch {
      return false;
    }
  }

  sendBin(buf) {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return false;
    try {
      this.ws.send(buf);
      return true;
    } catch {
      return false;
    }
  }

  handleTextFrame(msg) {
    if (!msg || typeof msg !== "object") return;
    switch (msg.t) {
      case "registered": {
        clearTimeout(this.graceTimer);
        this.graceTimer = null;
        this.proto = Number.isInteger(msg.proto) && msg.proto >= 1 ? msg.proto : 1;
        this.window =
          Number.isInteger(msg.window) && msg.window >= 65536 ? msg.window : DEFAULT_WINDOW;
        this.reconnectAttempt = 0;
        this.connectedAt = Date.now();

        if (Array.isArray(msg.resumed)) {
          const kept = new Set(msg.resumed);
          for (const [id, entry] of [...this.bridgedWs]) {
            if (!kept.has(id)) {
              this.closeLocalBridge(id, entry, 1012, "Not resumed");
            } else {
              // Protocol 3: credit starts afresh after resume.
              entry.unacked = 0;
              this.drainWsQueue(id, entry);
            }
          }
        } else if (this.bridgedWs.size > 0) {
          this.dropAllBridgedWs(1012, "Relay does not support resume");
        }

        this.setStatus("connected", "");
        this.emit("registered", this.getState());
        break;
      }

      case "error": {
        const message = String(msg.message || "中继返回错误");
        this.lastError = message;
        this.emit("relay_error", message);
        break;
      }

      case "hreq":
        this.handleHttpReq(msg);
        break;

      case "hreqend": {
        const stream = this.httpStreams.get(msg.id);
        if (!stream || stream.bodyReady) break;
        stream.bodyReady = true;
        this.dispatchHttpRequest(stream);
        break;
      }

      case "hcancel": {
        const stream = this.httpStreams.get(msg.id);
        if (!stream) break;
        stream.ended = true;
        stream.pendingChunks.length = 0;
        stream.ac.abort(new Error("Client canceled"));
        this.httpStreams.delete(msg.id);
        break;
      }

      case "ack": {
        const n = Number(msg.n || 0);
        if (!(n > 0)) break;
        const hStream = this.httpStreams.get(msg.id);
        if (hStream) {
          hStream.unacked = Math.max(0, hStream.unacked - n);
          this.drainHttpChunks(hStream);
          break;
        }
        const wsEntry = this.bridgedWs.get(msg.id);
        if (wsEntry) {
          wsEntry.unacked = Math.max(0, wsEntry.unacked - n);
          this.drainWsQueue(msg.id, wsEntry);
        }
        break;
      }

      case "wopen":
        this.handleWsOpen(msg);
        break;

      case "wmsg": {
        const entry = this.bridgedWs.get(msg.id);
        if (!entry || entry.closed) break;
        if (typeof msg.s === "string") {
          this.emitBridgeMessage(entry, msg.s, false);
        } else if (typeof msg.b === "string") {
          this.emitBridgeMessage(entry, Buffer.from(msg.b, "base64"), true);
        }
        break;
      }

      case "wclose": {
        const entry = this.bridgedWs.get(msg.id);
        if (!entry) break;
        this.closeLocalBridge(msg.id, entry, msg.code || 1000, msg.reason || "");
        break;
      }

      default:
        break;
    }
  }

  handleBinaryFrame(buf) {
    const frame = decodeBinaryFrame(buf);
    if (!frame) return;
    const { kind, id, data } = frame;

    if (kind === BIN.HBODY) {
      const stream = this.httpStreams.get(id);
      if (!stream || stream.ended) return;
      stream.bodyChunks.push(Buffer.from(data));
      this.sendJson({ t: "hack", id, n: data.byteLength });
      return;
    }

    if (kind === BIN.WTEXT) {
      const entry = this.bridgedWs.get(id);
      if (!entry || entry.closed) return;
      this.emitBridgeMessage(entry, data.toString("utf8"), false);
      return;
    }

    if (kind === BIN.WBIN) {
      const entry = this.bridgedWs.get(id);
      if (!entry || entry.closed) return;
      this.emitBridgeMessage(entry, Buffer.from(data), true);
    }
  }

  handleHttpReq(msg) {
    const id = msg.id;
    const stream = {
      id,
      method: String(msg.method || "GET").toUpperCase(),
      path: String(msg.path || "/"),
      headers: msg.headers && typeof msg.headers === "object" ? msg.headers : {},
      bodyChunks: [],
      bodyReady: false,
      ac: new AbortController(),
      headSent: false,
      ended: false,
      pendingEnd: false,
      pendingChunks: [],
      unacked: 0,
    };
    this.httpStreams.set(id, stream);

    if (msg.stream) {
      // Wait for HBODY frames + hreqend.
      return;
    }
    if (typeof msg.b === "string" && msg.b.length > 0) {
      stream.bodyChunks.push(Buffer.from(msg.b, "base64"));
    }
    stream.bodyReady = true;
    this.dispatchHttpRequest(stream);
  }

  dispatchHttpRequest(stream) {
    const body = stream.bodyChunks.length ? Buffer.concat(stream.bodyChunks) : Buffer.alloc(0);
    stream.bodyChunks.length = 0;

    const sendRawChunk = (buf) => {
      if (this.proto >= 2) {
        return this.sendBin(encodeBinaryFrame(BIN.HCHUNK, stream.id, buf));
      }
      return this.sendJson({ t: "hchunk", id: stream.id, b: buf.toString("base64") });
    };

    const writer = {
      writeHead: (status, headers = {}) => {
        if (stream.ended || stream.headSent) return;
        stream.headSent = true;
        this.sendJson({ t: "hres", id: stream.id, status, headers });
      },
      write: (chunk) => {
        if (stream.ended) return;
        if (!stream.headSent) writer.writeHead(200, {});
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        if (buf.length === 0) return;
        for (let off = 0; off < buf.length; off += CHUNK_SIZE) {
          const piece = buf.subarray(off, Math.min(off + CHUNK_SIZE, buf.length));
          if (this.proto >= 3) {
            stream.pendingChunks.push(piece);
          } else {
            sendRawChunk(piece);
          }
        }
        if (this.proto >= 3) this.drainHttpChunks(stream);
      },
      end: (finalChunk) => {
        if (stream.ended) return;
        if (finalChunk !== undefined && finalChunk !== null) writer.write(finalChunk);
        if (!stream.headSent) writer.writeHead(200, {});
        stream.pendingEnd = true;
        if (this.proto >= 3 && stream.pendingChunks.length > 0) {
          this.drainHttpChunks(stream);
          return;
        }
        this.finishHttpStream(stream);
      },
      error: (message) => {
        if (stream.ended) return;
        stream.ended = true;
        stream.pendingChunks.length = 0;
        this.httpStreams.delete(stream.id);
        this.sendJson({ t: "herr", id: stream.id, message: String(message || "Internal error") });
      },
    };

    Promise.resolve()
      .then(() =>
        this.onHttpRequest(
          {
            id: stream.id,
            method: stream.method,
            path: stream.path,
            headers: stream.headers,
            body,
            signal: stream.ac.signal,
            source: "relay",
          },
          writer,
        ),
      )
      .catch((err) => {
        if (!stream.ended) {
          if (!stream.headSent) {
            writer.error(err?.message || "Handler failed");
          } else {
            this.finishHttpStream(stream);
          }
        }
      });
  }

  drainHttpChunks(stream) {
    if (stream.ended) return;
    while (stream.pendingChunks.length > 0 && stream.unacked < this.window) {
      const piece = stream.pendingChunks.shift();
      const ok = this.sendBin(encodeBinaryFrame(BIN.HCHUNK, stream.id, piece));
      if (!ok) return;
      stream.unacked += piece.byteLength;
    }
    if (stream.pendingEnd && stream.pendingChunks.length === 0) {
      this.finishHttpStream(stream);
    }
  }

  finishHttpStream(stream) {
    if (stream.ended) return;
    stream.ended = true;
    this.httpStreams.delete(stream.id);
    this.sendJson({ t: "hend", id: stream.id });
  }

  abortAllHttp(reason) {
    for (const [, stream] of this.httpStreams) {
      stream.ended = true;
      stream.pendingChunks.length = 0;
      stream.ac.abort(new Error(reason));
    }
    this.httpStreams.clear();
  }

  handleWsOpen(msg) {
    const id = msg.id;
    const reqPath = String(msg.path || "/");
    const entry = {
      id,
      closed: false,
      unacked: 0,
      queue: [],
      messageListeners: [],
      closeListeners: [],
      socket: null,
    };

    const socket = {
      id: `relay_${id}`,
      path: reqPath,
      source: "relay",
      remoteAddress: "",
      isOpen: () => !entry.closed,
      send: (data) => {
        if (entry.closed) return false;
        const isBin = Buffer.isBuffer(data) || data instanceof Uint8Array;
        const payload = isBin ? Buffer.from(data) : Buffer.from(String(data), "utf8");
        const item = { isBin, text: isBin ? null : String(data), payload };
        if (this.proto >= 3) {
          entry.queue.push(item);
          this.drainWsQueue(id, entry);
          return true;
        }
        return this.sendBridgeItem(id, item);
      },
      close: (code = 1000, reason = "") => {
        if (entry.closed) return;
        this.sendJson({ t: "wclose", id, code, reason: String(reason || "").slice(0, 123) });
        this.closeLocalBridge(id, entry, code, reason);
      },
      onMessage: (fn) => entry.messageListeners.push(fn),
      onClose: (fn) => entry.closeListeners.push(fn),
    };

    entry.socket = socket;
    this.bridgedWs.set(id, entry);

    try {
      const ok = this.onWsOpen(socket, reqPath);
      if (ok === false) {
        this.bridgedWs.delete(id);
        entry.closed = true;
        this.sendJson({ t: "werr", id, message: "Rejected" });
        return;
      }
      this.sendJson({ t: "wopened", id });
    } catch (err) {
      this.bridgedWs.delete(id);
      entry.closed = true;
      this.sendJson({ t: "werr", id, message: String(err?.message || "Failed to open socket") });
    }
  }

  sendBridgeItem(id, item) {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return false;
    if (this.proto >= 2) {
      return this.sendBin(encodeBinaryFrame(item.isBin ? BIN.WBIN : BIN.WTEXT, id, item.payload));
    }
    if (item.isBin) {
      return this.sendJson({ t: "wmsg", id, b: item.payload.toString("base64") });
    }
    return this.sendJson({ t: "wmsg", id, s: item.text });
  }

  drainWsQueue(id, entry) {
    if (entry.closed || !this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    while (entry.queue.length > 0 && entry.unacked < this.window) {
      const item = entry.queue.shift();
      if (!this.sendBridgeItem(id, item)) {
        entry.queue.unshift(item);
        return;
      }
      entry.unacked += item.payload.byteLength;
    }
  }

  emitBridgeMessage(entry, data, isBinary) {
    for (const fn of entry.messageListeners) {
      try {
        fn(data, isBinary);
      } catch {
        // Ignore listener errors.
      }
    }
  }

  closeLocalBridge(id, entry, code, reason) {
    if (entry.closed) return;
    entry.closed = true;
    entry.queue.length = 0;
    this.bridgedWs.delete(id);
    for (const fn of entry.closeListeners) {
      try {
        fn(code, reason);
      } catch {
        // Ignore teardown errors.
      }
    }
  }

  dropAllBridgedWs(code, reason) {
    for (const [id, entry] of [...this.bridgedWs]) {
      this.closeLocalBridge(id, entry, code, reason);
    }
  }
}
