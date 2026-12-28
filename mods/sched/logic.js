// logic.js — 定时任务的纯逻辑（不依赖 herdr，可直接用 node 测）。
// 与 mods/sched-entry/logic.js 内容相同：mod 不能互相 import，由 tests/test_sched_logic.mjs 保证一致。

const ALIVE_SEC = 22;

/** 把一台电脑的 jobs.json / state.json 解析成一份数据；读失败时沿用上次的任务并带上原因。 */
export function buildSource(read, prev, nowMs) {
  const base = { machine: read.machine, online: read.online };
  const stale = (error) => ({
    ...base,
    error,
    jobs: prev?.jobs || [],
    st: prev?.st || {},
    alive: false,
    readAt: prev?.readAt || null,
  });
  if (!read.online) return stale(null);
  if (read.error) return stale(read.error);
  let jobs;
  let st = {};
  try {
    jobs = JSON.parse(read.jobsRaw || "{}").jobs || [];
  } catch (e) {
    return stale(`jobs.json 解析失败：${e.message}`);
  }
  try {
    st = JSON.parse(read.stateRaw || "{}") || {};
  } catch {}
  const now = read.clock || nowMs / 1000;
  const hb = Number(st.engine?.heartbeat || 0);
  return {
    ...base,
    error: null,
    jobs: jobs.filter((j) => j?.id),
    st,
    alive: hb > 0 && now - hb < ALIVE_SEC,
    readAt: nowMs,
  };
}

/** 对比上次看到的执行时间，找出需要提醒的新结果。seen 为空的电脑只记录、不提醒。 */
export function newAlerts(sources, seen) {
  const next = { ...seen };
  const alerts = [];
  for (const src of sources) {
    if (!src.readAt || src.error || !src.online) continue;
    const key = src.machine || "";
    const before = seen[key];
    const now = {};
    for (const job of src.jobs) {
      const js = src.st.jobs?.[job.id];
      const last = Number(js?.last_run || 0);
      now[job.id] = last;
      if (!before || !last || last <= Number(before[job.id] || 0)) continue;
      const status = js.last_status;
      if (job.notify === "always" || (job.notify === "err" && status === "err")) {
        alerts.push({ machine: src.machine, id: job.id, job: job.name || job.id, status, msg: js.last_msg || "", ts: last });
      }
    }
    next[key] = now;
  }
  return { alerts, seen: next };
}

/** 终端地址换成目标电脑自己认识的写法；不在那台电脑上时返回 null。 */
export function addressFor(machine, address) {
  const addr = String(address || "").trim();
  if (!machine) return addr;
  if (addr.startsWith(`${machine}/`)) return addr.slice(machine.length + 1);
  return addr.includes("/") ? null : addr;
}

function cronField(spec, lo, hi) {
  const vals = new Set();
  for (const raw of spec.split(",")) {
    const [body, st] = raw.split("/");
    const step = st === undefined ? 1 : Number(st);
    let [a, b] = body === "*" || body === "" ? [lo, hi] : body.split("-").map(Number);
    if (b === undefined) b = a;
    if (![a, b, step].every(Number.isInteger) || step < 1 || a < lo || b > hi || a > b) return null;
    for (let v = a; v <= b; v += step) vals.add(v);
  }
  return vals;
}

/** 5 段 cron 之后最近的 count 次触发时间（Date），规则与 engine.py 的 cron_next 一致。 */
export function cronRuns(expr, from, count = 1) {
  const f = String(expr || "").trim().split(/\s+/);
  if (f.length !== 5) return [];
  const [mins, hrs, dom, mons, dowRaw] = [[0, 59], [0, 23], [1, 31], [1, 12], [0, 7]].map(([lo, hi], i) => cronField(f[i], lo, hi));
  if (!mins || !hrs || !dom || !mons || !dowRaw) return [];
  const dows = new Set([...dowRaw].map((d) => d % 7));
  const either = f[2] !== "*" && f[4] !== "*";
  const hours = [...hrs].sort((a, b) => a - b);
  const minutes = [...mins].sort((a, b) => a - b);
  const out = [];
  for (let day = 0; day < 4 * 366 && out.length < count; day++) {
    const d = new Date(from.getFullYear(), from.getMonth(), from.getDate() + day);
    if (!mons.has(d.getMonth() + 1)) continue;
    const inDom = dom.has(d.getDate());
    const inDow = dows.has(d.getDay());
    if (either ? !inDom && !inDow : !inDom || !inDow) continue;
    for (const h of hours) {
      for (const m of minutes) {
        const t = new Date(d.getFullYear(), d.getMonth(), d.getDate(), h, m);
        if (t > from && out.length < count) out.push(t);
      }
    }
  }
  return out;
}

/** "30 9 * * 1-5" → { time: "09:30", days: [1,2,3,4,5] }；不是「某几天的固定时刻」时返回 null。 */
export function weeklyFromCron(expr) {
  const f = String(expr || "").trim().split(/\s+/);
  if (f.length !== 5 || !/^\d+$/.test(f[0]) || !/^\d+$/.test(f[1]) || f[2] !== "*" || f[3] !== "*") return null;
  const days = cronField(f[4], 0, 7);
  if (!days || Number(f[0]) > 59 || Number(f[1]) > 23) return null;
  const pad = (n) => String(n).padStart(2, "0");
  return { time: `${pad(f[1])}:${pad(f[0])}`, days: [...new Set([...days].map((d) => d % 7))].sort() };
}

export function cronFromWeekly(time, days) {
  const m = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(String(time || "").trim());
  if (!m || !days.length) return null;
  const list = [...days].sort();
  const dow = list.length === 7 ? "*" : list.join(",") === "1,2,3,4,5" ? "1-5" : list.join(",");
  return `${Number(m[2])} ${Number(m[1])} * * ${dow}`;
}
