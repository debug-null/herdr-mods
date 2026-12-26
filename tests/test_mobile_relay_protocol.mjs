import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { BIN, decodeBinaryFrame, encodeBinaryFrame } from "../mobile/relay_client.mjs";
import { createMobileServer } from "../mobile/server.mjs";
import { attachWebSocketServer } from "../mobile/ws_server.mjs";

function sha256Hex(s) {
  return crypto.createHash("sha256").update(s).digest("hex");
}

// Minimal Protocol 3 + Resume mock alma-relay matching docs/PROTOCOL.md.
function startMockAlmaRelay({ requiredKey = "", proto = 3, window = 64 * 1024 } = {}) {
  const agents = new Map(); // tokenHash -> { ws, http: Map, sockets: Map, away: boolean }
  let nextReqId = 1;
  let nextWsId = 1;

  const server = http.createServer(async (req, res) => {
    if (req.url === "/healthz") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, edition: "mock", protocol: proto }));
      return;
    }
    const m = String(req.url || "").match(/^\/c\/([A-Za-z0-9_-]{16,128})(\/.*)?$/);
    if (!m) {
      res.writeHead(404);
      res.end("not found");
      return;
    }
    const tokenHash = sha256Hex(m[1]);
    const subPath = m[2] || "/";
    const agent = agents.get(tokenHash);
    if (!agent || !agent.ws || !agent.ws.isOpen()) {
      res.writeHead(502, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "agent offline" }));
      return;
    }

    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = Buffer.concat(chunks);
    const id = `r${nextReqId++}`;

    agent.http.set(id, { res, headSent: false });
    if (body.length > 0 && agent.proto >= 2) {
      agent.ws.send(JSON.stringify({ t: "hreq", id, method: req.method, path: subPath, headers: req.headers, stream: true }));
      agent.ws.send(encodeBinaryFrame(BIN.HBODY, id, body));
      agent.ws.send(JSON.stringify({ t: "hreqend", id }));
    } else {
      agent.ws.send(
        JSON.stringify({
          t: "hreq",
          id,
          method: req.method,
          path: subPath,
          headers: req.headers,
          ...(body.length ? { b: body.toString("base64") } : {}),
        }),
      );
    }
  });

  const wsServer = attachWebSocketServer(server, (ws, req) => {
    const urlObj = new URL(req.url || "/", "http://localhost");
    if (urlObj.pathname === "/agent") {
      const th = urlObj.searchParams.get("th") || "";
      ws.onMessage((data, isBinary) => {
        if (isBinary) {
          const frame = decodeBinaryFrame(data);
          if (!frame) return;
          const agent = agents.get(th);
          if (!agent) return;
          if (frame.kind === BIN.HCHUNK) {
            const h = agent.http.get(frame.id);
            if (h) h.res.write(frame.data);
            if (agent.proto >= 3) {
              ws.send(JSON.stringify({ t: "ack", id: frame.id, n: frame.data.byteLength }));
            }
          } else if (frame.kind === BIN.WTEXT) {
            const b = agent.sockets.get(frame.id);
            if (b) b.client.send(frame.data.toString("utf8"));
            if (agent.proto >= 3) {
              ws.send(JSON.stringify({ t: "ack", id: frame.id, n: frame.data.byteLength }));
            }
          } else if (frame.kind === BIN.WBIN) {
            const b = agent.sockets.get(frame.id);
            if (b) b.client.send(frame.data);
            if (agent.proto >= 3) {
              ws.send(JSON.stringify({ t: "ack", id: frame.id, n: frame.data.byteLength }));
            }
          }
          return;
        }
        const msg = JSON.parse(data);
        if (msg.t === "register") {
          if (requiredKey && msg.key !== requiredKey) {
            ws.send(JSON.stringify({ t: "error", message: "bad registration key" }));
            ws.close(4003, "bad key");
            return;
          }
          const existing = agents.get(msg.tokenHash);
          const resumed = [];
          if (existing && Array.isArray(msg.resume)) {
            for (const rid of msg.resume) {
              if (existing.sockets.has(rid)) resumed.push(rid);
            }
          }
          const agent = existing || { http: new Map(), sockets: new Map() };
          agent.ws = ws;
          agent.proto = Math.min(proto, msg.proto || 1);
          agent.away = false;
          agents.set(msg.tokenHash, agent);
          ws.send(JSON.stringify({ t: "registered", proto: agent.proto, window, resumed }));
          return;
        }
        const agent = agents.get(th);
        if (!agent) return;
        if (msg.t === "hres") {
          const h = agent.http.get(msg.id);
          if (h && !h.headSent) {
            h.headSent = true;
            h.res.writeHead(msg.status, msg.headers || {});
          }
        } else if (msg.t === "hchunk") {
          const h = agent.http.get(msg.id);
          if (h) h.res.write(Buffer.from(msg.b, "base64"));
        } else if (msg.t === "hend") {
          const h = agent.http.get(msg.id);
          if (h) {
            h.res.end();
            agent.http.delete(msg.id);
          }
        } else if (msg.t === "herr") {
          const h = agent.http.get(msg.id);
          if (h) {
            h.res.writeHead(502);
            h.res.end(msg.message);
            agent.http.delete(msg.id);
          }
        } else if (msg.t === "wopened") {
          const b = agent.sockets.get(msg.id);
          if (b) b.opened = true;
        } else if (msg.t === "wmsg") {
          const b = agent.sockets.get(msg.id);
          if (b) b.client.send(msg.s ?? Buffer.from(msg.b, "base64"));
        } else if (msg.t === "wclose") {
          const b = agent.sockets.get(msg.id);
          if (b) {
            b.client.close(msg.code || 1000, msg.reason || "");
            agent.sockets.delete(msg.id);
          }
        }
      });
      ws.onClose(() => {
        const agent = agents.get(th);
        if (agent && agent.ws === ws) {
          agent.away = true;
          agent.ws = null;
          // Keep agent.sockets alive for resume test!
        }
      });
      return;
    }

    const m = urlObj.pathname.match(/^\/c\/([A-Za-z0-9_-]{16,128})(\/.*)?$/);
    if (!m) {
      ws.close(4004, "not found");
      return;
    }
    const tokenHash = sha256Hex(m[1]);
    const agent = agents.get(tokenHash);
    if (!agent || !agent.ws || !agent.ws.isOpen()) {
      ws.close(1012, "offline");
      return;
    }
    const wid = `w${nextWsId++}`;
    agent.sockets.set(wid, { client: ws, opened: false });
    agent.ws.send(JSON.stringify({ t: "wopen", id: wid, path: (m[2] || "/") + urlObj.search }));

    ws.onMessage((data, isBinary) => {
      if (!agent.ws || !agent.ws.isOpen()) return;
      if (agent.proto >= 2) {
        agent.ws.send(
          encodeBinaryFrame(
            isBinary ? BIN.WBIN : BIN.WTEXT,
            wid,
            isBinary ? data : Buffer.from(data, "utf8"),
          ),
        );
      } else {
        agent.ws.send(JSON.stringify(isBinary ? { t: "wmsg", id: wid, b: data.toString("base64") } : { t: "wmsg", id: wid, s: data }));
      }
    });
    ws.onClose(() => {
      agent.sockets.delete(wid);
      if (agent.ws && agent.ws.isOpen()) agent.ws.send(JSON.stringify({ t: "wclose", id: wid, code: 1000 }));
    });
  });

  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      resolve({
        url: `http://127.0.0.1:${port}`,
        dropAgent(tokenHash) {
          const agent = agents.get(tokenHash);
          if (agent?.ws) agent.ws.close(1006, "simulated blip");
        },
        close() {
          wsServer.dispose();
          return new Promise((res) => server.close(() => res()));
        },
      });
    });
  });
}

function mockAdapter() {
  let tick = 0;
  return {
    async getSnapshot() {
      tick++;
      return {
        ts: Date.now(),
        hostName: "relay-mac",
        needsYou: [],
        bots: [{ id: "chief", name: "幕僚长", agent: "opencode", status: "idle", online: true, address: "t1", tasks: [], taskCount: 0, scheduleCount: 0 }],
        terminals: [],
        groups: [],
        events: [],
        schedules: [],
        tick,
      };
    },
    async readScreen(addr) {
      return { addr, terminal: { address: addr, status: "idle" }, raw: "ok", clean: "ok", lines: ["ok"], quickActions: [], updatedAt: Date.now() };
    },
    startWatcher() {},
    stopWatcher() {},
  };
}

function waitForStatus(client, expected, timeoutMs = 6000) {
  if (client.getState().status === expected) return Promise.resolve(client.getState());
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timed out waiting for ${expected}, got ${client.getState().status}`)), timeoutMs);
    const onStatus = (st) => {
      if (st.status === expected) {
        clearTimeout(timer);
        client.off("status", onStatus);
        resolve(st);
      }
    };
    client.on("status", onStatus);
  });
}

test("AlmaRelayClient speaks Protocol 3, blocks /api/admin through relay, and survives resume", async () => {
  const relay = await startMockAlmaRelay({ requiredKey: "secret-key-1", proto: 3 });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-mobile-relay-"));
  const configPath = path.join(dir, "config.json");
  const srv = createMobileServer({
    configPath,
    port: 0,
    config: {
      version: 1,
      port: 0,
      lanEnabled: false,
      relayUrl: relay.url,
      relayKey: "secret-key-1",
      connectCode: "my-super-secret-connect-code-123456",
      devices: [],
    },
    adapter: mockAdapter(),
    enableWatcher: false,
  });
  await srv.start();

  try {
    const st = await waitForStatus(srv.relayClient, "connected");
    assert.equal(st.proto, 3);

    const token = srv.getRoutingToken();
    const relayBase = `${relay.url}/c/${token}`;

    // Static PWA served through relay
    const html = await fetch(`${relayBase}/`).then((r) => r.text());
    assert.ok(html.includes("Herdr Mobile"));

    // /api/admin/* MUST be blocked through relay
    const adminThroughRelay = await fetch(`${relayBase}/api/admin/status`);
    assert.equal(adminThroughRelay.status, 403);

    // Pair through streamed POST body over relay
    const localAdmin = await fetch(`http://127.0.0.1:${srv.getPort()}/api/admin/status`).then((r) => r.json());
    const pairRes = await fetch(`${relayBase}/api/pair`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code: localAdmin.activeInvite.code, deviceName: "RelayPhone" }),
    });
    assert.equal(pairRes.status, 200);
    const { deviceToken } = await pairRes.json();

    // Authenticated snapshot over relay
    const snap = await fetch(`${relayBase}/api/mobile/snapshot`, {
      headers: { authorization: `Bearer ${deviceToken}` },
    }).then((r) => r.json());
    assert.equal(snap.bots[0].name, "幕僚长");

    // Bridged WebSocket + forced agent drop + resume!
    const ws = new WebSocket(`${relayBase.replace("http://", "ws://")}/ws`);
    let snapshotCount = 0;
    let wsClosed = false;
    ws.addEventListener("close", () => {
      wsClosed = true;
    });
    const gotFirstSnap = new Promise((resolve) => {
      ws.addEventListener("open", () => ws.send(JSON.stringify({ type: "auth", token: deviceToken })));
      ws.addEventListener("message", (ev) => {
        const msg = JSON.parse(ev.data);
        if (msg.type === "snapshot") {
          snapshotCount++;
          if (snapshotCount === 1) resolve(msg.data);
        }
      });
    });
    await gotFirstSnap;

    // Simulate network blip dropping agent socket, then wait for a brand-new registration
    const reRegistered = new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error("agent did not re-register after drop")), 6000);
      srv.relayClient.once("registered", (nextState) => {
        clearTimeout(t);
        resolve(nextState);
      });
    });
    relay.dropAgent(sha256Hex(token));
    await reRegistered;
    assert.equal(wsClosed, false, "phone WS must stay alive across agent resume");

    // Phone WS continues receiving refreshed snapshots after resume
    const gotSecondSnap = new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error("no post-resume snapshot")), 3000);
      ws.addEventListener("message", (ev) => {
        const msg = JSON.parse(ev.data);
        if (msg.type === "snapshot" && snapshotCount >= 2) {
          clearTimeout(t);
          resolve(msg.data);
        }
      });
      ws.send(JSON.stringify({ type: "refresh" }));
    });
    await gotSecondSnap;
    ws.close();
  } finally {
    await srv.stop();
    await relay.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("AlmaRelayClient surfaces auth_error on 4003 bad registration key", async () => {
  const relay = await startMockAlmaRelay({ requiredKey: "right-key", proto: 3 });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-mobile-auth-"));
  const srv = createMobileServer({
    configPath: path.join(dir, "config.json"),
    port: 0,
    config: {
      version: 1,
      port: 0,
      lanEnabled: false,
      relayUrl: relay.url,
      relayKey: "wrong-key",
      connectCode: "another-connect-code-1234567890",
      devices: [],
    },
    adapter: mockAdapter(),
    enableWatcher: false,
  });
  await srv.start();
  try {
    const st = await waitForStatus(srv.relayClient, "auth_error", 4000);
    assert.ok(st.lastError.includes("bad registration key") || st.lastError.includes("密钥"));
  } finally {
    await srv.stop();
    await relay.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
