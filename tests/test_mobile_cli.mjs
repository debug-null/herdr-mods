import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");
const WRAPPER = path.join(REPO_ROOT, "mobile", "herdr-mobile");
const RUN_NODE = path.join(REPO_ROOT, "mobile", "run-node.sh");

const STRIPPED_ENV = {
  HOME: os.homedir(),
  PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
};

test("run-node.sh finds Node >= 22 with WebSocket even under stripped GUI PATH", () => {
  const out = execFileSync(RUN_NODE, ["-e", "console.log(typeof globalThis.WebSocket, process.env.NODE_USE_ENV_PROXY)"], {
    env: STRIPPED_ENV,
    encoding: "utf8",
  }).trim();
  assert.equal(out, "function 1");
});

test("herdr-mobile wrapper resolves symlinks under stripped GUI PATH", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-mobile-link-"));
  const link = path.join(dir, "herdr-mobile");
  fs.symlinkSync(WRAPPER, link);
  try {
    const out = execFileSync(link, ["--help"], {
      env: STRIPPED_ENV,
      encoding: "utf8",
    });
    assert.ok(out.includes("herdr-mobile doctor"));
    assert.ok(out.includes("herdr-mobile join"));
    assert.ok(out.includes("herdr-mobile tunnel"));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("run-node.sh fails loudly when HERDR_MOBILE_NODE is invalid", () => {
  let err = null;
  try {
    execFileSync(RUN_NODE, ["-v"], {
      env: { ...STRIPPED_ENV, HERDR_MOBILE_NODE: "/nonexistent/node-binary" },
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (e) {
    err = e;
  }
  assert.ok(err);
  assert.equal(err.status, 1);
  assert.ok(String(err.stderr || "").includes("HERDR_MOBILE_NODE"));
});
