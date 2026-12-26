// Zero-dependency RFC 6455 WebSocket server upgrade handler.
import crypto from "node:crypto";

const WS_MAGIC = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const MAX_MESSAGE_BYTES = 24 * 1024 * 1024;
let nextWsId = 1;

function encodeFrame(opcode, payloadBuf) {
  const len = payloadBuf.length;
  let header;
  if (len < 126) {
    header = Buffer.allocUnsafe(2);
    header[0] = 0x80 | opcode;
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.allocUnsafe(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.allocUnsafe(10);
    header[0] = 0x80 | opcode;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, payloadBuf]);
}

function buildClosePayload(code = 1000, reason = "") {
  const reasonBuf = Buffer.from(String(reason || ""), "utf8").subarray(0, 123);
  const out = Buffer.allocUnsafe(2 + reasonBuf.length);
  out.writeUInt16BE(code, 0);
  reasonBuf.copy(out, 2);
  return out;
}

export function attachWebSocketServer(httpServer, onSocket, { maxMessageBytes = MAX_MESSAGE_BYTES } = {}) {
  const sockets = new Set();

  function handleUpgrade(req, tcpSocket, head) {
    const key = req.headers["sec-websocket-key"];
    const upgrade = String(req.headers.upgrade || "").toLowerCase();
    if (!key || upgrade !== "websocket") {
      tcpSocket.write("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
      tcpSocket.destroy();
      return;
    }

    const accept = crypto.createHash("sha1").update(key + WS_MAGIC).digest("base64");
    tcpSocket.write(
      [
        "HTTP/1.1 101 Switching Protocols",
        "Upgrade: websocket",
        "Connection: Upgrade",
        `Sec-WebSocket-Accept: ${accept}`,
        "",
        "",
      ].join("\r\n"),
    );
    tcpSocket.setNoDelay?.(true);
    tcpSocket.setKeepAlive?.(true, 15_000);

    const id = `ws_${nextWsId++}`;
    let open = true;
    let closeEmitted = false;
    let buf = head && head.length ? Buffer.from(head) : Buffer.alloc(0);
    let fragOpcode = 0;
    let fragChunks = [];
    let fragLen = 0;

    const messageListeners = [];
    const closeListeners = [];

    const emitClose = (code = 1006, reason = "") => {
      if (closeEmitted) return;
      closeEmitted = true;
      open = false;
      sockets.delete(ws);
      for (const fn of closeListeners) {
        try {
          fn(code, reason);
        } catch {
          // Listener error should not break teardown.
        }
      }
    };

    const emitMessage = (data, isBinary) => {
      for (const fn of messageListeners) {
        try {
          fn(data, isBinary);
        } catch {
          // Listener error should not break socket loop.
        }
      }
    };

    const writeRaw = (bufToSend) => {
      if (!open || tcpSocket.destroyed) return false;
      try {
        tcpSocket.write(bufToSend);
        return true;
      } catch {
        return false;
      }
    };

    const ws = {
      id,
      path: req.url || "/",
      req,
      remoteAddress: tcpSocket.remoteAddress || "",
      source: "local",
      isOpen: () => open && !tcpSocket.destroyed,
      send(data) {
        if (Buffer.isBuffer(data) || data instanceof Uint8Array) {
          return writeRaw(encodeFrame(0x2, Buffer.from(data)));
        }
        return writeRaw(encodeFrame(0x1, Buffer.from(String(data), "utf8")));
      },
      ping(data = Buffer.alloc(0)) {
        return writeRaw(encodeFrame(0x9, Buffer.from(data)));
      },
      close(code = 1000, reason = "") {
        if (!open) return;
        // RFC 6455 forbids sending reserved status codes 1005/1006/1015 on the wire.
        if (code !== 1005 && code !== 1006 && code !== 1015) {
          writeRaw(encodeFrame(0x8, buildClosePayload(code, reason)));
        }
        open = false;
        if (code === 1006) {
          tcpSocket.destroy();
        } else {
          tcpSocket.end();
          setTimeout(() => {
            if (!tcpSocket.destroyed) tcpSocket.destroy();
          }, 250).unref?.();
        }
        emitClose(code, reason);
      },
      onMessage(fn) {
        messageListeners.push(fn);
      },
      onClose(fn) {
        closeListeners.push(fn);
      },
    };

    sockets.add(ws);

    const parseFrames = () => {
      while (open && buf.length >= 2) {
        const b0 = buf[0];
        const b1 = buf[1];
        const fin = (b0 & 0x80) !== 0;
        const opcode = b0 & 0x0f;
        const masked = (b1 & 0x80) !== 0;
        let payloadLen = b1 & 0x7f;
        let offset = 2;

        if (payloadLen === 126) {
          if (buf.length < 4) return;
          payloadLen = buf.readUInt16BE(2);
          offset = 4;
        } else if (payloadLen === 127) {
          if (buf.length < 10) return;
          const bigLen = buf.readBigUInt64BE(2);
          if (bigLen > BigInt(maxMessageBytes)) {
            ws.close(1009, "Message too big");
            return;
          }
          payloadLen = Number(bigLen);
          offset = 10;
        }

        if (payloadLen > maxMessageBytes) {
          ws.close(1009, "Message too big");
          return;
        }

        const maskBytes = masked ? 4 : 0;
        if (buf.length < offset + maskBytes + payloadLen) return;

        let mask = null;
        if (masked) {
          mask = buf.subarray(offset, offset + 4);
          offset += 4;
        }
        const payload = Buffer.from(buf.subarray(offset, offset + payloadLen));
        buf = buf.subarray(offset + payloadLen);

        if (mask) {
          for (let i = 0; i < payload.length; i++) {
            payload[i] ^= mask[i & 3];
          }
        }

        if (opcode === 0x8) {
          let code = 1005;
          let reason = "";
          if (payload.length >= 2) {
            code = payload.readUInt16BE(0);
            reason = payload.subarray(2).toString("utf8");
          }
          if (open) {
            writeRaw(encodeFrame(0x8, buildClosePayload(code === 1005 ? 1000 : code, reason)));
          }
          open = false;
          tcpSocket.end();
          emitClose(code, reason);
          return;
        }

        if (opcode === 0x9) {
          writeRaw(encodeFrame(0xa, payload));
          continue;
        }
        if (opcode === 0xa) {
          continue;
        }

        if (opcode === 0x1 || opcode === 0x2) {
          if (fin) {
            if (opcode === 0x1) emitMessage(payload.toString("utf8"), false);
            else emitMessage(payload, true);
          } else {
            fragOpcode = opcode;
            fragChunks = [payload];
            fragLen = payload.length;
          }
        } else if (opcode === 0x0 && fragOpcode) {
          fragLen += payload.length;
          if (fragLen > maxMessageBytes) {
            ws.close(1009, "Message too big");
            return;
          }
          fragChunks.push(payload);
          if (fin) {
            const full = Buffer.concat(fragChunks);
            const isBin = fragOpcode === 0x2;
            fragOpcode = 0;
            fragChunks = [];
            fragLen = 0;
            emitMessage(isBin ? full : full.toString("utf8"), isBin);
          }
        }
      }
    };

    tcpSocket.on("data", (chunk) => {
      if (!open) return;
      buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
      parseFrames();
    });

    tcpSocket.on("close", () => emitClose(1006, "Socket closed"));
    tcpSocket.on("error", () => emitClose(1006, "Socket error"));

    onSocket(ws, req);
    if (buf.length) parseFrames();
  }

  httpServer.on("upgrade", handleUpgrade);

  return {
    sockets,
    closeAll(code = 1001, reason = "Server closing") {
      for (const ws of [...sockets]) {
        ws.close(code, reason);
      }
    },
    dispose() {
      httpServer.off("upgrade", handleUpgrade);
      for (const ws of [...sockets]) {
        ws.close(1001, "Server closing");
      }
    },
  };
}
