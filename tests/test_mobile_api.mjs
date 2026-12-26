import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createMobileServer } from "../mobile/server.mjs";

function makeMockAdapter() {
  const calls = [];
  return {
    calls,
    async getSnapshot() {
      return {
        ts: Date.now(),
        hostName: "test-mac",
        needsYou: [
          {
            id: "decision:42",
            kind: "decision",
            logId: 42,
            botId: "chief",
            botName: "幕僚长",
            title: "是否发布",
            summary: "测试全部通过",
            options: ["发布", "暂缓"],
          },
        ],
        bots: [
          {
            id: "chief",
            name: "幕僚长",
            agent: "opencode",
            status: "idle",
            online: true,
            address: "t1",
            tasks: [],
            taskCount: 0,
            scheduleCount: 1,
          },
        ],
        terminals: [],
        groups: [],
        events: [],
        schedules: [],
      };
    },
    async readScreen(addr) {
      calls.push(["readScreen", addr]);
      return {
        addr,
        terminal: { address: addr, status: "working" },
        raw: "hello \x1b[32mworld\x1b[0m",
        clean: "hello world",
        lines: ["hello world"],
        quickActions: [],
        updatedAt: Date.now(),
      };
    },
    async sendToBot(botId, text) {
      calls.push(["sendToBot", botId, text]);
      return { ok: true, botId, address: "t1" };
    },
    async spawnSideTask(botId, payload) {
      calls.push(["spawnSideTask", botId, payload]);
      return { ok: true, terminal: "t2" };
    },
    async answerDecision(logId, text) {
      calls.push(["answerDecision", logId, text]);
      return { ok: true };
    },
    async sendTerminal(addr, text) {
      calls.push(["sendTerminal", addr, text]);
      return { ok: true, address: addr };
    },
    async sendKeys(addr, keys) {
      calls.push(["sendKeys", addr, keys]);
      return { ok: true, address: addr, keys };
    },
    async interruptTerminal(addr) {
      calls.push(["interruptTerminal", addr]);
      return { ok: true, address: addr };
    },
    async stopTask(addr, kill) {
      calls.push(["stopTask", addr, kill]);
      return { ok: true, address: addr, kill };
    },
    startWatcher() {},
    stopWatcher() {},
  };
}

function makeTempConfigPath() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-mobile-api-"));
  return { dir, configPath: path.join(dir, "config.json") };
}

test("pairing lifecycle, Bearer auth, mobile routes, revoke & rotate", async () => {
  const { dir, configPath } = makeTempConfigPath();
  const adapter = makeMockAdapter();
  const srv = createMobileServer({
    configPath,
    port: 0,
    lanEnabled: false,
    adapter,
    enableWatcher: false,
  });
  const info = await srv.start();
  const base = info.localUrl;

  try {
    // Health endpoint
    const health = await fetch(`${base}/healthz`).then((r) => r.json());
    assert.equal(health.ok, true);
    assert.equal(health.service, "herdr-mobile");

    // Admin status exposes invite
    const st1 = await fetch(`${base}/api/admin/status`).then((r) => r.json());
    assert.ok(st1.activeInvite?.code);

    // Unauthenticated mobile route rejected
    const unauth = await fetch(`${base}/api/mobile/snapshot`);
    assert.equal(unauth.status, 401);

    // Invalid pairing code rejected
    const badPair = await fetch(`${base}/api/pair`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code: "bad-code", deviceName: "TestPhone" }),
    });
    assert.equal(badPair.status, 403);

    // Valid one-time invite succeeds once, fails second time
    const inviteCode = st1.activeInvite.code;
    const pairRes = await fetch(`${base}/api/pair`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code: inviteCode, deviceName: "iPhone 16" }),
    });
    assert.equal(pairRes.status, 200);
    const pairData = await pairRes.json();
    assert.ok(pairData.deviceToken);
    assert.ok(pairData.deviceId);

    const replay = await fetch(`${base}/api/pair`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code: inviteCode, deviceName: "Replay" }),
    });
    assert.equal(replay.status, 403);

    const authHeaders = {
      authorization: `Bearer ${pairData.deviceToken}`,
      "content-type": "application/json",
    };

    // Mobile API roundtrips
    const snap = await fetch(`${base}/api/mobile/snapshot`, { headers: authHeaders }).then((r) => r.json());
    assert.equal(snap.bots[0].id, "chief");
    assert.equal(snap.needsYou.length, 1);

    await fetch(`${base}/api/mobile/bots/chief/send`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ text: "巡检一下" }),
    });
    await fetch(`${base}/api/mobile/bots/chief/spawn`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ title: "修复bug", task: "修一下" }),
    });
    await fetch(`${base}/api/mobile/decisions/42/answer`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ text: "发布" }),
    });
    await fetch(`${base}/api/mobile/terminals/t1/keys`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ keys: ["enter"] }),
    });
    await fetch(`${base}/api/mobile/terminals/t1/interrupt`, {
      method: "POST",
      headers: authHeaders,
    });

    assert.ok(adapter.calls.some((c) => c[0] === "sendToBot" && c[1] === "chief" && c[2] === "巡检一下"));
    assert.ok(adapter.calls.some((c) => c[0] === "spawnSideTask" && c[1] === "chief"));
    assert.ok(adapter.calls.some((c) => c[0] === "answerDecision" && c[1] === "42" && c[2] === "发布"));
    assert.ok(adapter.calls.some((c) => c[0] === "sendKeys" && c[1] === "t1"));
    assert.ok(adapter.calls.some((c) => c[0] === "interruptTerminal" && c[1] === "t1"));

    // Connect live WebSocket and verify revoke immediately closes it
    const wsUrl = base.replace("http://", "ws://") + "/ws";
    const ws = new WebSocket(wsUrl);
    const closed = new Promise((resolve) => ws.addEventListener("close", (e) => resolve(e.code)));
    const authed = new Promise((resolve, reject) => {
      ws.addEventListener("open", () => ws.send(JSON.stringify({ type: "auth", token: pairData.deviceToken })));
      ws.addEventListener("message", (ev) => {
        const msg = JSON.parse(ev.data);
        if (msg.type === "authed") resolve(msg);
      });
      ws.addEventListener("error", reject);
    });
    await authed;

    const afterRevoke = await fetch(`${base}/api/admin/devices/${pairData.deviceId}/revoke`, {
      method: "POST",
    }).then((r) => r.json());
    assert.equal(afterRevoke.devices.length, 0);
    const closeCode = await closed;
    assert.equal(closeCode, 4403);

    // Revoked token rejected on HTTP
    const postRevoke = await fetch(`${base}/api/mobile/snapshot`, { headers: authHeaders });
    assert.equal(postRevoke.status, 401);

    // Rotate changes routing token and clears devices
    const tokenBefore = srv.getRoutingToken();
    const rot = await fetch(`${base}/api/admin/rotate`, { method: "POST" }).then((r) => r.json());
    assert.notEqual(srv.getRoutingToken(), tokenBefore);
    assert.equal(rot.devices.length, 0);
    assert.ok(rot.activeInvite?.code);

    // Toggling lanEnabled responds promptly (<500ms) without deadlocking on self-close
    const t0 = Date.now();
    const cfgRes = await fetch(`${base}/api/admin/config`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ lanEnabled: true }),
    });
    const elapsed = Date.now() - t0;
    assert.equal(cfgRes.status, 200);
    assert.ok(elapsed < 500, `lanEnabled rebind response took ${elapsed}ms`);
    const cfgBody = await cfgRes.json();
    assert.equal(cfgBody.lanEnabled, true);

    // Server remains reachable after async rebind completes
    await new Promise((r) => setTimeout(r, 250));
    const stAfter = await fetch(`${base}/api/admin/status`).then((r) => r.json());
    assert.equal(stAfter.ok, true);
    assert.equal(stAfter.lanEnabled, true);
  } finally {
    await srv.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
