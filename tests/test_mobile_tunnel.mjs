import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { spawn } from "node:child_process";
import test from "node:test";
import { BIN, decodeBinaryFrame, encodeBinaryFrame } from "../mobile/relay_client.mjs";
import { createMobileServer } from "../mobile/server.mjs";
import { coreWsUrl, extractSessionArg, parsePairUrl, probeLanDirect, probePeerEndpoints, runJoin, runTunnel, sanitizeAlias } from "../mobile/tunnel.mjs";
import { getPeer, isTailscaleIp, savePeer } from "../mobile/config.mjs";
import { attachWebSocketServer } from "../mobile/ws_server.mjs";

const sha256Hex = (s) => crypto.createHash("sha256").update(s).digest("hex");

function startMockRelay() {
  const agents = new Map();
  let nextWsId = 1;
  let coreWsCount = 0;
  const server = http.createServer(async (req, res) => {
    const m = String(req.url || "").match(/^\/c\/([A-Za-z0-9_-]{16,128})(\/.*)?$/);
    if (!m) {
      res.writeHead(404);
      res.end();
      return;
    }
    const agent = agents.get(sha256Hex(m[1]));
    if (!agent?.ws?.isOpen()) {
      res.writeHead(502);
      res.end();
      return;
    }
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = Buffer.concat(chunks);
    const id = `r${nextWsId++}`;
    agent.http.set(id, { res, headSent: false });
    agent.ws.send(
      JSON.stringify({
        t: "hreq",
        id,
        method: req.method,
        path: m[2] || "/",
        headers: req.headers,
        ...(body.length ? { b: body.toString("base64") } : {}),
      }),
    );
  });

  const wsServer = attachWebSocketServer(server, (ws, req) => {
    const urlObj = new URL(req.url || "/", "http://localhost");
    if (urlObj.pathname === "/agent") {
      const th = urlObj.searchParams.get("th") || "";
      ws.onMessage((data, isBinary) => {
        if (isBinary) {
          const frame = decodeBinaryFrame(data);
          const agent = agents.get(th);
          if (!frame || !agent) return;
          if (frame.kind === BIN.HCHUNK) {
            agent.http.get(frame.id)?.res.write(frame.data);
          } else if (frame.kind === BIN.WTEXT) {
            agent.sockets.get(frame.id)?.send(frame.data.toString("utf8"));
          } else if (frame.kind === BIN.WBIN) {
            agent.sockets.get(frame.id)?.send(frame.data);
          }
          ws.send(JSON.stringify({ t: "ack", id: frame.id, n: frame.data.byteLength }));
          return;
        }
        const msg = JSON.parse(data);
        if (msg.t === "register") {
          agents.set(msg.tokenHash, { ws, http: new Map(), sockets: new Map() });
          ws.send(JSON.stringify({ t: "registered", proto: 3, window: 1024 * 1024, resumed: [] }));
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
        } else if (msg.t === "hend") {
          const h = agent.http.get(msg.id);
          if (h) {
            h.res.end();
            agent.http.delete(msg.id);
          }
        } else if (msg.t === "wclose") {
          const c = agent.sockets.get(msg.id);
          if (c) {
            c.close(msg.code || 1000, msg.reason || "");
            agent.sockets.delete(msg.id);
          }
        }
      });
      return;
    }

    const m = urlObj.pathname.match(/^\/c\/([A-Za-z0-9_-]{16,128})(\/.*)?$/);
    if (!m) {
      ws.close(4004, "not found");
      return;
    }
    const agent = agents.get(sha256Hex(m[1]));
    if (!agent?.ws?.isOpen()) {
      ws.close(1012, "offline");
      return;
    }
    const wid = `w${nextWsId++}`;
    const subPath = (m[2] || "/") + urlObj.search;
    if (subPath.startsWith("/ws/core")) coreWsCount++;
    agent.sockets.set(wid, ws);
    agent.ws.send(JSON.stringify({ t: "wopen", id: wid, path: subPath }));
    ws.onMessage((data, isBinary) => {
      if (!agent.ws?.isOpen()) return;
      agent.ws.send(
        encodeBinaryFrame(isBinary ? BIN.WBIN : BIN.WTEXT, wid, isBinary ? data : Buffer.from(data, "utf8")),
      );
    });
    ws.onClose(() => {
      agent.sockets.delete(wid);
      if (agent.ws?.isOpen()) agent.ws.send(JSON.stringify({ t: "wclose", id: wid, code: 1000 }));
    });
  });

  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      resolve({
        url: `http://127.0.0.1:${server.address().port}`,
        getCoreWsCount: () => coreWsCount,
        close: () => {
          wsServer.dispose();
          return new Promise((res) => server.close(() => res()));
        },
      });
    });
  });
}

test("tunnel URL and session parsing helpers", () => {
  assert.deepEqual(
    parsePairUrl("https://relay.weilai.info/c/abcdef0123456789/#p=CodeXYZ_123"),
    { baseUrl: "https://relay.weilai.info/c/abcdef0123456789", code: "CodeXYZ_123" },
  );
  assert.equal(coreWsUrl("https://relay.weilai.info/c/abc"), "wss://relay.weilai.info/c/abc/ws/core");
  assert.equal(extractSessionArg("HC_SESSION=my-test.1 exec herdr-core connect"), "my-test.1");
  assert.equal(extractSessionArg("exec herdr-core connect --session dev_2"), "dev_2");
  assert.equal(sanitizeAlias("My MacBook Pro!"), "my-macbook-pro");
  assert.equal(isTailscaleIp("100.64.0.1"), true);
  assert.equal(isTailscaleIp("100.124.226.6"), true);
  assert.equal(isTailscaleIp("100.127.255.254"), true);
  assert.equal(isTailscaleIp("100.63.255.254"), false);
  assert.equal(isTailscaleIp("100.128.0.1"), false);
  assert.equal(isTailscaleIp("192.168.1.5"), false);
});

test("/ws/core enforces machine role, pipes lossless binary over relay, and cuts off on disable", async () => {
  const relay = await startMockRelay();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-mobile-tunnel-"));
  const configPath = path.join(dir, "config.json");
  const peersPath = path.join(dir, "peers.json");

  const adapter = {
    async getSnapshot() {
      return { ts: Date.now(), hostName: "mock-mac", needsYou: [], bots: [], terminals: [], groups: [], events: [], schedules: [] };
    },
    async readScreen(addr) {
      return { addr, terminal: null, raw: "", clean: "", lines: [], quickActions: [], updatedAt: Date.now() };
    },
    spawnCoreConnect(session) {
      // Echo binary stdin back unchanged, emit stderr tag with session name, exit 0 on EOF.
      const script = [
        `process.stderr.write("SESSION=" + ${JSON.stringify(session || "default")} + "\\n");`,
        `process.stdin.on("data", (c) => process.stdout.write(c));`,
        `process.stdin.on("end", () => process.exit(0));`,
      ].join("");
      return spawn(process.execPath, ["-e", script], { stdio: ["pipe", "pipe", "pipe"] });
    },
    startWatcher() {},
    stopWatcher() {},
  };

  const srv = createMobileServer({
    configPath,
    port: 0,
    allowMachine: true,
    config: {
      version: 1,
      port: 0,
      lanEnabled: false,
      allowMachine: true,
      relayUrl: relay.url,
      relayKey: "",
      connectCode: "tunnel-test-connect-code-1234567890",
      devices: [],
    },
    adapter,
    enableWatcher: false,
  });
  await srv.start();

  try {
    await new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error("relay register timeout")), 5000);
      if (srv.relayClient.getState().status === "connected") {
        clearTimeout(t);
        resolve();
        return;
      }
      srv.relayClient.once("registered", () => {
        clearTimeout(t);
        resolve();
      });
    });

    const localBase = `http://127.0.0.1:${srv.getPort()}`;
    const status = await fetch(`${localBase}/api/admin/status`).then((r) => r.json());
    assert.equal(status.allowMachine, true);
    assert.ok(status.activeMachineInvite?.relayPairUrl);
    assert.ok(status.activeMachineInvite?.joinCmd);

    // Mobile pairing code must NOT work on /ws/core or runJoin
    await assert.rejects(
      () => runJoin({ url: status.activeInvite.relayPairUrl, name: "bad", register: false, peersPath }),
      /仅限手机/,
    );

    // Machine pairing code succeeds and saves peer
    const peer = await runJoin({
      url: status.activeMachineInvite.relayPairUrl,
      name: "test-mac",
      register: false,
      peersPath,
    });
    assert.equal(peer.name, "test-mac");

    // Lossless binary roundtrip (all byte values 0x00..0xFF) over real relay framing
    const allBytes = Buffer.from(Array.from({ length: 256 }, (_, i) => i));
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const outChunks = [];
    const errChunks = [];
    stdout.on("data", (c) => outChunks.push(c));
    stderr.on("data", (c) => errChunks.push(c));

    const tunnelDone = runTunnel({
      peerName: "test-mac",
      remoteCmd: "HC_SESSION=lab-1 exec herdr-core connect",
      peersPath,
      stdin,
      stdout,
      stderr,
    });
    stdin.write(allBytes);
    stdin.end();
    const exitCode = await tunnelDone;

    assert.equal(exitCode, 0);
    assert.deepEqual(Buffer.concat(outChunks), allBytes);
    assert.ok(Buffer.concat(errChunks).toString("utf8").includes("SESSION=lab-1"));

    // Disabling allowMachine rejects subsequent tunnel connections
    await fetch(`${localBase}/api/admin/config`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ allowMachine: false }),
    });
    await assert.rejects(
      () =>
        runTunnel({
          peerName: "test-mac",
          peersPath,
          stdin: new PassThrough(),
          stdout: new PassThrough(),
          stderr: new PassThrough(),
        }),
      /未开启|disabled/i,
    );
  } finally {
    await srv.stop();
    await relay.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("runTunnel prefers direct LAN when reachable and falls back to Relay otherwise", async () => {
  const relay = await startMockRelay();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-mobile-lanfirst-"));
  const configPath = path.join(dir, "config.json");
  const peersPath = path.join(dir, "peers.json");

  const adapter = {
    async getSnapshot() {
      return { ts: Date.now(), hostName: "lan-mac", needsYou: [], bots: [], terminals: [], groups: [], events: [], schedules: [] };
    },
    async readScreen(addr) {
      return { addr, terminal: null, raw: "", clean: "", lines: [], quickActions: [], updatedAt: Date.now() };
    },
    spawnCoreConnect() {
      return spawn(process.execPath, ["-e", 'process.stdin.on("data",(c)=>process.stdout.write(c));process.stdin.on("end",()=>process.exit(0));'], {
        stdio: ["pipe", "pipe", "pipe"],
      });
    },
    startWatcher() {},
    stopWatcher() {},
  };

  const srv = createMobileServer({
    configPath,
    port: 0,
    allowMachine: true,
    config: {
      version: 1,
      port: 0,
      lanEnabled: false,
      allowMachine: true,
      relayUrl: relay.url,
      relayKey: "",
      connectCode: "lan-first-connect-code-1234567890",
      devices: [],
    },
    adapter,
    enableWatcher: false,
  });
  await srv.start();

  try {
    await new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error("relay register timeout")), 5000);
      if (srv.relayClient.getState().status === "connected") {
        clearTimeout(t);
        resolve();
        return;
      }
      srv.relayClient.once("registered", () => {
        clearTimeout(t);
        resolve();
      });
    });

    const localBase = `http://127.0.0.1:${srv.getPort()}`;
    const health = await fetch(`${localBase}/healthz`).then((r) => r.json());
    assert.ok(health.nodeId && health.nodeId.length === 16);

    // 1. Direct LAN probe succeeds for matching nodeId and rejects mismatched nodeId
    assert.equal(await probeLanDirect(localBase, health.nodeId, 500), true);
    assert.equal(await probeLanDirect(localBase, "0000000000000000", 500), false);

    // Pair machine via relay URL
    const status = await fetch(`${localBase}/api/admin/status`).then((r) => r.json());
    const peer = await runJoin({
      url: status.activeMachineInvite.relayPairUrl,
      name: "lan-peer",
      register: false,
      peersPath,
    });
    assert.equal(peer.nodeId, health.nodeId);

    // 2. When lanUrl is reachable and nodeId matches, runTunnel bypasses Relay completely!
    savePeer({ ...peer, lanUrl: localBase }, peersPath);
    const stdin1 = new PassThrough();
    const stdout1 = new PassThrough();
    const out1 = [];
    stdout1.on("data", (c) => out1.push(c));
    const t1 = runTunnel({
      peerName: "lan-peer",
      peersPath,
      lanTimeoutMs: 400,
      stdin: stdin1,
      stdout: stdout1,
      stderr: new PassThrough(),
    });
    stdin1.write(Buffer.from("DIRECT_LAN"));
    stdin1.end();
    assert.equal(await t1, 0);
    assert.equal(Buffer.concat(out1).toString("utf8"), "DIRECT_LAN");
    assert.equal(relay.getCoreWsCount(), 0, "LAN-first must not hit relay when LAN is reachable");

    // 3. When lanUrl is unreachable (dead port), runTunnel falls back to Relay and refreshes peers.json
    const staleLan = "http://127.0.0.1:1";
    savePeer({ ...peer, lanUrl: staleLan, nodeId: "" }, peersPath);
    const stdin2 = new PassThrough();
    const stdout2 = new PassThrough();
    const out2 = [];
    stdout2.on("data", (c) => out2.push(c));
    const t0 = Date.now();
    const t2 = runTunnel({
      peerName: "lan-peer",
      peersPath,
      lanTimeoutMs: 300,
      stdin: stdin2,
      stdout: stdout2,
      stderr: new PassThrough(),
    });
    stdin2.write(Buffer.from("RELAY_FALLBACK"));
    stdin2.end();
    assert.equal(await t2, 0);
    assert.ok(Date.now() - t0 < 2000, "Fallback to Relay should be fast");
    assert.equal(Buffer.concat(out2).toString("utf8"), "RELAY_FALLBACK");
    assert.equal(relay.getCoreWsCount(), 1);
    const refreshed = getPeer("lan-peer", peersPath);
    assert.equal(refreshed.nodeId, health.nodeId, "ready frame should auto-refresh nodeId in peers.json");

    // 4. Tailscale direct chosen in auto mode when LAN is unreachable (0 additional relay calls)
    const relayBeforeTs = relay.getCoreWsCount();
    savePeer({ ...peer, mode: "auto", lanUrl: staleLan, tailscaleUrl: localBase }, peersPath);
    const probeRes = await probePeerEndpoints(getPeer("lan-peer", peersPath), { lanTimeoutMs: 250, tailscaleTimeoutMs: 400 });
    assert.equal(probeRes.recommended, "tailscale");
    assert.equal(probeRes.results.find((r) => r.transport === "tailscale")?.ok, true);
    assert.equal(probeRes.results.find((r) => r.transport === "lan")?.ok, false);

    const stdin3 = new PassThrough();
    const stdout3 = new PassThrough();
    const out3 = [];
    stdout3.on("data", (c) => out3.push(c));
    const t3 = runTunnel({
      peerName: "lan-peer",
      peersPath,
      lanTimeoutMs: 250,
      tailscaleTimeoutMs: 400,
      stdin: stdin3,
      stdout: stdout3,
      stderr: new PassThrough(),
    });
    stdin3.write(Buffer.from("TAILSCALE_DIRECT"));
    stdin3.end();
    assert.equal(await t3, 0);
    assert.equal(Buffer.concat(out3).toString("utf8"), "TAILSCALE_DIRECT");
    assert.equal(relay.getCoreWsCount(), relayBeforeTs, "Tailscale hit must bypass Relay");
    assert.equal(getPeer("lan-peer", peersPath).lastTransport, "tailscale");

    // 5. Manual mode: relay forces relay even when direct is reachable; lan fails loudly when down
    savePeer({ ...peer, mode: "relay", lanUrl: localBase, tailscaleUrl: localBase }, peersPath);
    const stdin4 = new PassThrough();
    const stdout4 = new PassThrough();
    const out4 = [];
    stdout4.on("data", (c) => out4.push(c));
    const t4 = runTunnel({
      peerName: "lan-peer",
      peersPath,
      stdin: stdin4,
      stdout: stdout4,
      stderr: new PassThrough(),
    });
    stdin4.write(Buffer.from("FORCED_RELAY"));
    stdin4.end();
    assert.equal(await t4, 0);
    assert.equal(Buffer.concat(out4).toString("utf8"), "FORCED_RELAY");
    assert.equal(relay.getCoreWsCount(), relayBeforeTs + 1);
    assert.equal(getPeer("lan-peer", peersPath).lastTransport, "relay");

    savePeer({ ...peer, mode: "lan", lanUrl: staleLan }, peersPath);
    await assert.rejects(
      () =>
        runTunnel({
          peerName: "lan-peer",
          peersPath,
          stdin: new PassThrough(),
          stdout: new PassThrough(),
          stderr: new PassThrough(),
        }),
      /lan 连接中断/i,
    );
    const failedLanPeer = getPeer("lan-peer", peersPath);
    assert.ok(failedLanPeer.lastError && failedLanPeer.lastError.includes("lan"), "dead lan failure should persist lastError");
    assert.ok(failedLanPeer.lastErrorAt > 0);

    // 6. Admin peer mode & probe endpoints reject relay callers with 403
    const modeThroughRelay = await fetch(`${peer.relayUrl}/api/admin/peers/lan-peer/mode`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ mode: "auto" }),
    });
    assert.equal(modeThroughRelay.status, 403);
  } finally {
    await srv.stop();
    await relay.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("/ws/core heartbeat keeps healthy tunnels alive, fails fast on blackhole, and cleans up idle server children", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-mobile-hb-"));
  const configPath = path.join(dir, "config.json");
  const peersPath = path.join(dir, "peers.json");
  let lastChild = null;
  let lastChildExited = null;

  const adapter = {
    async getSnapshot() {
      return { ts: Date.now(), hostName: "hb-mac", needsYou: [], bots: [], terminals: [], groups: [], events: [], schedules: [] };
    },
    async readScreen(addr) {
      return { addr, terminal: null, raw: "", clean: "", lines: [], quickActions: [], updatedAt: Date.now() };
    },
    spawnCoreConnect() {
      const child = spawn(
        process.execPath,
        ["-e", 'process.stdin.on("data",(c)=>process.stdout.write(c));process.stdin.on("end",()=>process.exit(0));'],
        { stdio: ["pipe", "pipe", "pipe"] },
      );
      lastChild = child;
      lastChildExited = new Promise((resolve) => child.once("exit", (code, signal) => resolve({ code, signal })));
      return child;
    },
    startWatcher() {},
    stopWatcher() {},
  };

  const srv = createMobileServer({
    configPath,
    port: 0,
    allowMachine: true,
    coreIdleTimeoutMs: 180,
    config: {
      version: 1,
      port: 0,
      lanEnabled: false,
      allowMachine: true,
      relayUrl: "",
      relayKey: "",
      connectCode: "hb-test-connect-code-1234567890",
      devices: [],
    },
    adapter,
    enableWatcher: false,
  });
  await srv.start();

  // Mock blackhole server: accepts /ws/core, answers auth with ready, then ignores pings forever.
  const blackholeServer = http.createServer((req, res) => {
    if (req.url === "/healthz") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, service: "herdr-mobile", nodeId: "blackhole0000000" }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  const blackholeWs = attachWebSocketServer(blackholeServer, (ws) => {
    ws.onMessage((raw, isBinary) => {
      if (isBinary) return;
      try {
        const msg = JSON.parse(raw);
        if (msg?.type === "auth") {
          ws.send(JSON.stringify({ type: "ready", hostName: "blackhole", nodeId: "blackhole0000000" }));
        }
      } catch {
        // Ignore invalid JSON.
      }
    });
  });
  await new Promise((resolve) => blackholeServer.listen(0, "127.0.0.1", resolve));
  const blackholeUrl = `http://127.0.0.1:${blackholeServer.address().port}`;

  try {
    const localBase = `http://127.0.0.1:${srv.getPort()}`;
    const status = await fetch(`${localBase}/api/admin/status`).then((r) => r.json());
    const pairUrl = status.activeMachineInvite.localPairUrl || `${localBase}/#p=${status.activeMachineInvite.code}`;
    const peer = await runJoin({ url: pairUrl, name: "hb-peer", register: false, peersPath });
    savePeer({ ...peer, mode: "lan", lanUrl: localBase, relayUrl: "", baseUrl: localBase }, peersPath);

    // 1. Healthy tunnel survives > coreIdleTimeoutMs via ping/pong cycles, then echoes payload cleanly
    const stdin1 = new PassThrough();
    const stdout1 = new PassThrough();
    const out1 = [];
    stdout1.on("data", (c) => out1.push(c));
    const t1 = runTunnel({
      peerName: "hb-peer",
      peersPath,
      pingIntervalMs: 50,
      pongTimeoutMs: 150,
      stdin: stdin1,
      stdout: stdout1,
      stderr: new PassThrough(),
    });
    await new Promise((r) => setTimeout(r, 260));
    stdin1.write(Buffer.from("ALIVE_AFTER_HB"));
    stdin1.end();
    assert.equal(await t1, 0);
    assert.equal(Buffer.concat(out1).toString("utf8"), "ALIVE_AFTER_HB");

    // 2. Blackhole server triggers fast client heartbeat timeout (< 1000ms)
    savePeer(
      {
        ...peer,
        name: "bh-peer",
        mode: "lan",
        lanUrl: blackholeUrl,
        relayUrl: "",
        baseUrl: blackholeUrl,
        nodeId: "blackhole0000000",
      },
      peersPath,
    );
    const bhStderr = new PassThrough();
    const bhErrChunks = [];
    bhStderr.on("data", (c) => bhErrChunks.push(c));
    const t0 = Date.now();
    await assert.rejects(
      () =>
        runTunnel({
          peerName: "bh-peer",
          peersPath,
          pingIntervalMs: 50,
          pongTimeoutMs: 150,
          stdin: new PassThrough(),
          stdout: new PassThrough(),
          stderr: bhStderr,
        }),
      /心跳超时/,
    );
    assert.ok(Date.now() - t0 < 1000, "Blackhole heartbeat timeout should fail fast");
    assert.ok(Buffer.concat(bhErrChunks).toString("utf8").includes("heartbeat timeout"));
    const failedBhPeer = getPeer("bh-peer", peersPath);
    assert.ok(failedBhPeer.lastError && failedBhPeer.lastError.includes("心跳超时"), "heartbeat timeout should persist lastError");
    assert.ok(failedBhPeer.lastErrorAt > 0);

    // Recovering on healthy endpoint clears persisted lastError
    savePeer({ ...failedBhPeer, name: "bh-recover", lanUrl: localBase, baseUrl: localBase, nodeId: "" }, peersPath);
    const stdinRec = new PassThrough();
    const recDone = runTunnel({
      peerName: "bh-recover",
      peersPath,
      pingIntervalMs: 50,
      pongTimeoutMs: 150,
      stdin: stdinRec,
      stdout: new PassThrough(),
      stderr: new PassThrough(),
    });
    stdinRec.end();
    assert.equal(await recDone, 0);
    assert.equal(getPeer("bh-recover", peersPath).lastError, "", "successful tunnel should clear lastError");

    // 3. Silent authenticated client is torn down by server idle watchdog and child process exits
    const silentWs = new WebSocket(coreWsUrl(localBase));
    silentWs.binaryType = "arraybuffer";
    await new Promise((resolve, reject) => {
      silentWs.addEventListener("open", () => {
        silentWs.send(JSON.stringify({ type: "auth", token: peer.token }));
      });
      silentWs.addEventListener("message", (event) => {
        if (typeof event.data === "string" && JSON.parse(event.data).type === "ready") resolve();
      });
      silentWs.addEventListener("error", () => reject(new Error("silent ws error")));
    });
    assert.ok(lastChild, "spawnCoreConnect should have been called");
    const statusBefore = await fetch(`${localBase}/api/admin/status`).then((r) => r.json());
    assert.equal(statusBefore.activeCoreTunnels, 1);

    await Promise.race([
      lastChildExited,
      new Promise((_, reject) => setTimeout(() => reject(new Error("idle watchdog did not kill child")), 1500)),
    ]);
    await new Promise((r) => setTimeout(r, 40));
    const statusAfter = await fetch(`${localBase}/api/admin/status`).then((r) => r.json());
    assert.equal(statusAfter.activeCoreTunnels, 0, "activeCoreTunnels should return to 0 after idle teardown");
    try {
      silentWs.close();
    } catch {
      // Already closed by server.
    }
  } finally {
    blackholeWs.dispose();
    await new Promise((r) => blackholeServer.close(() => r()));
    await srv.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
