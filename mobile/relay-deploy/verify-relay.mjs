#!/usr/bin/env node
// Smoke test for a self-hosted alma-relay deployment.
import { randomToken } from "../config.mjs";
import { AlmaRelayClient } from "../relay_client.mjs";

const relayUrl = String(process.argv[2] || "").trim().replace(/\/+$/, "");
const relayKey = String(process.argv[3] || "").trim();

if (!relayUrl) {
  console.error("Usage: node mobile/relay-deploy/verify-relay.mjs <relayUrl> [relayKey]");
  process.exit(1);
}

const health = await fetch(`${relayUrl}/healthz`).then((r) => r.json());
console.log("1. /healthz:", JSON.stringify(health));

const token = randomToken(24);
const client = new AlmaRelayClient({
  relayUrl,
  relayKey,
  routingToken: token,
  name: "verify-relay",
  ver: "1.0.0",
  onHttpRequest(req, writer) {
    writer.writeHead(200, { "content-type": "application/json" });
    writer.end(Buffer.from(JSON.stringify({ ok: true, path: req.path })));
  },
});

const registered = await new Promise((resolve, reject) => {
  const timer = setTimeout(() => reject(new Error("注册超时 (10s)")), 10_000);
  client.once("registered", (st) => {
    clearTimeout(timer);
    resolve(st);
  });
  client.once("status", (st) => {
    if (st.status === "auth_error" || st.status === "conflict") {
      clearTimeout(timer);
      reject(new Error(st.lastError || st.status));
    }
  });
  client.start();
});

console.log(`2. Agent 已注册: proto=${registered.proto}, window=${registered.window}`);

const t0 = Date.now();
const res = await fetch(`${relayUrl}/c/${token}/healthz`);
const body = await res.json();
const rtt = Date.now() - t0;
console.log(`3. 隧道往返成功: HTTP ${res.status}, RTT=${rtt}ms, body=${JSON.stringify(body)}`);

client.stop();
