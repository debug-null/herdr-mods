// sources.js — 读各台电脑的定时数据、保活引擎。每台电脑各自跑 engine.py + jobs.json。
// 与 mods/sched-entry/sources.js 内容相同（见 logic.js 顶部说明）。
import { appHome, exec, hc, machines, readTextFile } from "herdr";
import { buildSource } from "./logic.js";

const ENGINE_NAME = "sched-engine";
const SEP = "\u001e";
const REMOTE_READ = [
  'd="$HOME/.config/herdr-app/sched"',
  '[ -f "$d/engine.py" ] || { echo "这台电脑还没安装定时插件" >&2; exit 3; }',
  'date +%s; printf "\\036"; cat "$d/jobs.json"; printf "\\036"; cat "$d/state.json" 2>/dev/null || true',
].join("\n");

/** 本机在前，其后是 `hc machine ls` 里的电脑：{ name: null | "mac-mini", label, online }。 */
export function machineOptions() {
  return [
    { name: null, label: "本机", online: true },
    ...(machines() || [])
      .filter((m) => m.name)
      .map((m) => ({ name: m.name, label: m.name, online: m.layout === "ready" })),
  ];
}

async function readRaw({ name, online }) {
  const base = { machine: name, online };
  if (!online) return base;
  try {
    if (!name) {
      const [jobsRaw, stateRaw] = await Promise.all([
        readTextFile(`${appHome()}/sched/jobs.json`),
        readTextFile(`${appHome()}/sched/state.json`),
      ]);
      return { ...base, jobsRaw, stateRaw };
    }
    const r = await exec("sh", ["-c", REMOTE_READ], { on: name, timeout: 15000 });
    if (r.code !== 0) return { ...base, error: (r.stderr || `退出码 ${r.code}`).trim().slice(0, 160) };
    const [clock, jobsRaw, stateRaw] = r.stdout.split(SEP);
    return { ...base, clock: Number(clock), jobsRaw, stateRaw };
  } catch (e) {
    return { ...base, error: String(e?.message || e).slice(0, 160) };
  }
}

/** 读全部电脑；prev 是上次的结果，读失败的电脑保留旧任务。 */
export async function readSources(prev = []) {
  const reads = await Promise.all(machineOptions().map(readRaw));
  const now = Date.now();
  return reads.map((r) => buildSource(r, prev.find((p) => p.machine === r.machine), now));
}

const triedAt = {};

/** 心跳断了才调用。终端还活着就不动它；同一台电脑 15 秒内只试一次。返回错误文字或 null。 */
export async function ensureEngine(machine, { restart = false } = {}) {
  const key = machine || "";
  if (!restart && Date.now() - (triedAt[key] || 0) < 15000) return null;
  triedAt[key] = Date.now();
  const address = machine ? `${machine}/${ENGINE_NAME}` : ENGINE_NAME;
  try {
    const got = await hc(["get", address, "--json"]);
    if (got.code === 0) {
      const live = JSON.parse(got.stdout).state === "live";
      if (live && !restart) return null;
      if (live) await hc(["kill", address]);
      await hc(["rm", address]).catch(() => null);
    }
    const r = await hc([
      "run", "--bg", ...(machine ? ["--on", machine] : []),
      "--name", ENGINE_NAME, "--label", "herdr.sched=engine", "--no-parent",
      "--", "sh", "-c", 'cd "${HERDR_APP_HOME:-$HOME/.config/herdr-app}/sched" && exec python3 engine.py',
    ]);
    return r.code === 0 ? null : (r.stderr || r.stdout || `退出码 ${r.code}`).trim().slice(0, 160);
  } catch (e) {
    return String(e?.message || e).slice(0, 160);
  }
}
