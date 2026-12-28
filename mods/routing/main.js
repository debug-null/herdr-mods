// Routing — 1:1 复刻 Magpie Routing 实时路由舞台与喜鹊振翅飞行动画。
// 直连本机 Magpie 网关（GET /v1/magpie/trace?after=<seq>&wait=1），
// 用 GPUI 原生 PathBuilder + window.paint_path 绘制硬件加速三次贝塞尔连线，
// 喜鹊沿曲线振翅衔着 Agent 专属彩色光点飞往目标模型/账号并带回回答。
import { View, div, svg, PathBuilder } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import {
  checking,
  home,
  nextCommand,
  readTextFile,
  run,
  settings,
  theme,
  window as appWindow,
} from "herdr";

const ICON = (name) => `mods/routing/icons/${name}.svg`;
const GATEWAY_JSON = () => `${home()}/.config/magpie/gateway.json`;

// Magpie 官方 12 色无红调色板（红色专留给失败态）
const PALETTE = [
  "#d97757", "#bd8638", "#a59234", "#849e4a", "#5aa66c", "#25a98f",
  "#00a6b0", "#2e9fc9", "#5e95d7", "#858ad7", "#a47fca", "#bb77b1",
];
const HUES = {
  claude: 0, codex: 9, gemini: 7, copilot: 10, cursor: 5, opencode: 2,
  crush: 11, goose: 3, pi: 4, omp: 11, omo: 10, dsh: 6,
  commandcode: 1, mimocode: 8, deveco: 7,
};
const AGENT_NAMES = {
  claude: "Claude", codex: "Codex", cursor: "Cursor", gemini: "Gemini",
  pi: "Pi", opencode: "OpenCode", devin: "Devin", droid: "Droid",
  copilot: "Copilot", dsh: "DSH",
};

function hueOf(agentId) {
  const k = String(agentId || "").toLowerCase();
  if (k in HUES) return PALETTE[HUES[k]];
  let h = 0;
  for (const ch of k) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return PALETTE[h % PALETTE.length];
}

function agentLabel(id) {
  const k = String(id || "").toLowerCase();
  return AGENT_NAMES[k] || (id ? String(id) : "Agent");
}

function parseGatewayBase(raw) {
  try {
    const obj = JSON.parse(raw || "{}");
    const addr = String(obj.addr || "");
    const m = addr.match(/:(\d+)$/);
    if (m) return { base: `http://127.0.0.1:${m[1]}`, port: m[1], version: obj.version || "" };
  } catch {}
  return { base: "http://127.0.0.1:3425", port: "3425", version: "" };
}

function shortModel(m) {
  const s = String(m || "");
  const idx = s.lastIndexOf("/");
  return idx >= 0 ? s.slice(idx + 1) : s;
}

function seatId(entry) {
  return entry?.id || `${entry?.provider || "?"}/${entry?.model || ""}`;
}

function seatName(entry) {
  return entry?.name || entry?.provider || entry?.id || "Provider";
}

function fmtMs(ms) {
  if (ms == null || ms <= 0) return "—";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  return `${(ms / 1000).toFixed(1)}s`;
}

function fmtTok(n) {
  if (!n) return "0";
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1000) return `${(n / 1000).toFixed(1)}k`;
  return String(n);
}

function fmtClock(iso) {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const pad = (n) => String(n).padStart(2, "0");
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function easeInOut(t) {
  t = Math.max(0, Math.min(1, t));
  return t < 0.5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2;
}

/** Exact point on horizontal S-curve cubic Bezier matching Magpie's curve(x0, y0, mx, x3, y3) */
function evalCubicS(x0, y0, mx, x3, y3, u) {
  const inv = 1 - u;
  const x =
    inv * inv * inv * x0 +
    3 * inv * inv * u * mx +
    3 * inv * u * u * mx +
    u * u * u * x3;
  const y =
    inv * inv * inv * y0 +
    3 * inv * inv * u * y0 +
    3 * inv * u * u * y3 +
    u * u * u * y3;
  return { x, y };
}

function tryOk(tr) {
  return tr && tr.done && tr.status >= 200 && tr.status < 300 && !tr.fail;
}

function totalTokens(r) {
  let inp = 0, out = 0, cache = 0;
  for (const u of r?.usage || []) {
    inp += u.in || 0;
    out += u.out || 0;
    cache += u.cache_read || 0;
  }
  return { inp, out, cache, total: inp + out + cache };
}

export default class Routing extends View {
  init(_p, cx) {
    this.size = { width: 368, height: 640 };
    this.stageW = 340;
    this.gw = { base: "http://127.0.0.1:3425", port: "3425", version: "" };
    this.connected = false;
    this.offlineErr = null;
    this.seq = 0;
    this.routes = []; // newest last (from trace)
    this.totals = { requests: 0, rerouted: 0, errors: 0 };
    this.selectedId = null;

    // Active flights for animation:
    // Map<flightKey, { id, routeId, agent, color, seatId, phase: "out"|"hold"|"back"|"retry",
    //   err, startedAt, durMs, tryIdx, replay }>
    this.flights = new Map();
    this.seenRoutes = new Map(); // routeId -> { triesDone, done }
    this.pulseTick = 0;
    this.hubPulseUntil = 0;
    this.srcPulseUntil = {}; // agent -> ts
    this.hitTag = {}; // seatId -> { text, until }
    this.initialDemoPlayed = false;
    this.alive = true;

    if (checking()) return;
    this.startLoop(cx);
    // 30fps animation clock — ONLY calls cx.notify() when flights/pulses are actually active!
    cx.timer.every(33, (cx) => { if (appWindow()?.visible !== false) this.animTick(cx); });
    cx.spawn(async (cx) => {
      for (;;) {
        const c = await nextCommand();
        if (c === "replay") {
          const data = this.stageData();
          if (data.activeRoute) {
            this.replayRoute(data.activeRoute);
            cx.notify();
          }
        }
      }
    });
  }

  async close() {
    this.alive = false;
  }

  startLoop(cx) {
    if (this._polling) return;
    this._polling = true;
    cx.spawn(async (cx) => {
      try {
        const gwRaw = await readTextFile(GATEWAY_JSON()).catch(() => null);
        if (gwRaw) this.gw = parseGatewayBase(gwRaw);

        while (this.alive) {
          const qs = this.seq > 0 ? `?after=${this.seq}&wait=1` : "";
          const res = await fetch(`${this.gw.base}/v1/magpie/trace${qs}`);
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          const d = await res.json();
          if (!this.alive) return;
          if (d?.object !== "trace") throw new Error("非 Magpie 路由接口");

          this.connected = true;
          this.offlineErr = null;
          const prevSeq = this.seq;
          this.seq = d.seq || this.seq;
          this.totals = d.totals || this.totals;
          const incoming = Array.isArray(d.routes) ? d.routes : [];
          this.ingestRoutes(incoming, prevSeq === 0);
          cx.notify();
        }
      } catch (e) {
        if (!this.alive) return;
        this.connected = false;
        this.offlineErr = String(e?.message || e);
        cx.notify();
        cx.timer.after(2500, (cx) => this.startLoop(cx));
      } finally {
        this._polling = false;
      }
    });
  }

  ingestRoutes(incoming, isFirstLoad) {
    const now = Date.now();
    this.routes = incoming;

    for (const r of incoming) {
      const prev = this.seenRoutes.get(r.id);
      const tries = r.tries || [];
      const lastTry = tries[tries.length - 1];
      const triesDone = tries.filter((x) => x.done).length;

      if (isFirstLoad) {
        this.seenRoutes.set(r.id, { triesDone, done: Boolean(r.done) });
        // If any route is currently in flight on first open, show its held/flying state immediately
        if (!r.done && lastTry) {
          this.launchFlight(r, tries.length - 1, "out", false);
        }
        continue;
      }

      if (!prev) {
        // Brand new live request!
        this.seenRoutes.set(r.id, { triesDone, done: Boolean(r.done) });
        this.selectedId = r.id;
        this.srcPulseUntil[r.agent || "agent"] = now + 450;
        if (tries.length > 0) {
          this.launchFlight(r, tries.length - 1, "out", false);
        } else {
          this.launchFlight(r, -1, "out", false);
        }
      } else if (triesDone > prev.triesDone || (r.done && !prev.done)) {
        this.seenRoutes.set(r.id, { triesDone, done: Boolean(r.done) });
        const tr = lastTry;
        if (tr && tr.done) {
          const ok = tryOk(tr);
          const sid = seatId(tr);
          if (!ok) {
            this.hitTag[sid] = {
              text: `${tr.status || "ERR"}${tr.fail ? ` · ${tr.fail}` : ""}`,
              until: now + 2200,
            };
          }
          // Transition flight to return leg ("back" if route done/ok, or "retry" back to hub)
          const f = this.flights.get(r.id);
          const color = hueOf(r.agent);
          this.flights.set(r.id, {
            id: r.id,
            routeId: r.id,
            agent: r.agent || "agent",
            color,
            seatId: sid,
            phase: !ok && !r.done ? "retry" : "back",
            err: !ok,
            startedAt: now,
            durMs: !ok && !r.done ? 650 : 1250,
            tryIdx: tries.length - 1,
            replay: false,
          });
        }
      }
    }

    // On initial load, automatically replay the latest completed route once so the user immediately sees the signature magpie flight!
    if (isFirstLoad && !this.initialDemoPlayed && incoming.length > 0) {
      this.initialDemoPlayed = true;
      const latest = incoming[incoming.length - 1];
      this.selectedId = latest.id;
      if (latest.done && this.flights.size === 0) {
        this.replayRoute(latest);
      }
    }
  }

  launchFlight(r, tryIdx, phase, replay) {
    const now = Date.now();
    const tries = r.tries || [];
    const tr = tryIdx >= 0 ? tries[tryIdx] : null;
    const firstOrder = (r.order || [])[0];
    const sid = tr ? seatId(tr) : firstOrder ? seatId(firstOrder) : r.provider || "default";
    this.flights.set(r.id, {
      id: r.id,
      routeId: r.id,
      agent: r.agent || "agent",
      color: hueOf(r.agent),
      seatId: sid,
      phase,
      err: false,
      startedAt: now,
      durMs: phase === "out" ? 1200 : 1200,
      tryIdx,
      replay,
      route: r,
    });
    this.srcPulseUntil[r.agent || "agent"] = now + 450;
  }

  replayRoute(r) {
    if (!r) return;
    this.selectedId = r.id;
    const tries = r.tries || [];
    this.launchFlight(r, tries.length > 0 ? 0 : -1, "out", true);
  }

  animTick(cx) {
    const now = Date.now();
    let active = this.flights.size > 0;

    // Clean expired hit tags
    for (const [k, v] of Object.entries(this.hitTag)) {
      if (now >= v.until) {
        delete this.hitTag[k];
        active = true;
      } else {
        active = true;
      }
    }

    if (!active) return;
    this.pulseTick++;

    for (const [fid, f] of [...this.flights.entries()]) {
      const elapsed = now - f.startedAt;
      if (f.phase === "out") {
        // Trigger hub pulse as magpie crosses hub midpoint (~45%)
        if (elapsed >= f.durMs * 0.42 && elapsed <= f.durMs * 0.52) {
          this.hubPulseUntil = now + 380;
        }
        if (elapsed >= f.durMs) {
          const liveRoute = this.routes.find((x) => x.id === f.routeId) || f.route;
          const tries = liveRoute?.tries || [];
          const tr = f.tryIdx >= 0 ? tries[f.tryIdx] : null;

          if (f.replay) {
            // Replay holds briefly (420ms) at destination, then flies answer back!
            f.phase = "hold";
            f.startedAt = now;
            f.durMs = 420;
          } else if (tr && tr.done) {
            const ok = tryOk(tr);
            f.phase = !ok && !liveRoute?.done ? "retry" : "back";
            f.err = !ok;
            f.startedAt = now;
            f.durMs = 1200;
          } else {
            // Stay holding & pulsing at target seat until upstream answers
            f.phase = "hold";
            f.startedAt = now;
            f.durMs = 60000;
          }
        }
      } else if (f.phase === "hold") {
        if (f.replay && elapsed >= f.durMs) {
          const r = f.route;
          const tries = r?.tries || [];
          const tr = f.tryIdx >= 0 ? tries[f.tryIdx] : null;
          const ok = !tr || tryOk(tr);
          if (!ok) {
            this.hitTag[f.seatId] = {
              text: `${tr.status || "ERR"}${tr.fail ? ` · ${tr.fail}` : ""}`,
              until: now + 1800,
            };
          }
          const hasNext = f.tryIdx + 1 < tries.length;
          f.phase = !ok && hasNext ? "retry" : "back";
          f.err = !ok;
          f.startedAt = now;
          f.durMs = !ok && hasNext ? 650 : 1200;
        } else if (!f.replay) {
          const liveRoute = this.routes.find((x) => x.id === f.routeId);
          const tr = liveRoute?.tries?.[f.tryIdx];
          if (tr?.done || liveRoute?.done || elapsed > 120000) {
            const ok = !tr || tryOk(tr);
            f.phase = "back";
            f.err = !ok;
            f.startedAt = now;
            f.durMs = 1200;
          }
        }
      } else if (f.phase === "retry") {
        if (elapsed >= f.durMs) {
          this.hubPulseUntil = now + 380;
          const r = f.route || this.routes.find((x) => x.id === f.routeId);
          const nextIdx = f.tryIdx + 1;
          if (r && nextIdx < (r.tries || []).length) {
            const nextTr = r.tries[nextIdx];
            f.tryIdx = nextIdx;
            f.seatId = seatId(nextTr);
            f.phase = "out";
            f.err = false;
            f.startedAt = now;
            f.durMs = 950;
          } else {
            this.flights.delete(fid);
          }
        }
      } else if (f.phase === "back") {
        if (elapsed >= f.durMs * 0.45 && elapsed <= f.durMs * 0.55) {
          this.hubPulseUntil = now + 350;
        }
        if (elapsed >= f.durMs) {
          this.srcPulseUntil[f.agent] = now + 380;
          this.flights.delete(fid);
        }
      }
    }

    cx.notify();
  }

  // ---- derive stage nodes (Agents on left, Magpie hub center, Seats on right) ----

  stageData() {
    const recent = this.routes.slice(-24);
    const activeRoute =
      recent.find((r) => r.id === this.selectedId) ||
      recent[recent.length - 1] ||
      null;

    // Distinct agents (up to 4, newest last, matching Magpie's 4-agent stage cap)
    const agentMap = new Map();
    for (const r of recent) {
      const a = r.agent || "agent";
      agentMap.set(a, r);
    }
    const agentList = [...agentMap.entries()]
      .slice(-4)
      .map(([id, lastRoute]) => ({
        id,
        name: agentLabel(id),
        color: hueOf(id),
        model: shortModel(lastRoute.model),
        active: !lastRoute.done,
      }));
    if (agentList.length === 0) {
      agentList.push({ id: "claude", name: "Claude", color: hueOf("claude"), model: "等待请求…", active: false });
    }

    // Distinct destination seats from activeRoute.order + recent tries (up to 5 rows)
    const seatMap = new Map();
    const addSeat = (entry, lastTry = null) => {
      const id = seatId(entry);
      const existing = seatMap.get(id) || {
        id,
        name: seatName(entry),
        provider: entry.provider || "",
        model: shortModel(entry.model || lastTry?.served || lastTry?.model || ""),
        used: entry.used || 0,
        status: null,
        ms: null,
        active: false,
        resting: Boolean(entry.rest),
        lit: false,
        litColor: null,
      };
      if (lastTry) {
        existing.model = shortModel(lastTry.served || lastTry.model || existing.model);
        existing.status = lastTry.status || existing.status;
        existing.ms = lastTry.ms ?? existing.ms;
        existing.active = !lastTry.done;
        if (!lastTry.done || tryOk(lastTry)) {
          existing.lit = true;
        }
      }
      seatMap.set(id, existing);
    };

    if (activeRoute) {
      for (const o of activeRoute.order || []) addSeat(o);
      for (const tr of activeRoute.tries || []) {
        const matchOrder = (activeRoute.order || []).find((o) => seatId(o) === seatId(tr));
        addSeat(matchOrder || { id: tr.id, provider: tr.id, name: tr.id, model: tr.model }, tr);
        const s = seatMap.get(seatId(tr));
        if (s) s.litColor = hueOf(activeRoute.agent);
      }
    }
    // Also add seats from other recent routes if room (< 4 seats)
    for (let i = recent.length - 1; i >= 0 && seatMap.size < 4; i--) {
      const r = recent[i];
      for (const o of r.order || []) {
        if (!seatMap.has(seatId(o)) && seatMap.size < 4) addSeat(o);
      }
    }
    const seatList = [...seatMap.values()].slice(0, 5);
    if (seatList.length === 0) {
      seatList.push({
        id: "idle",
        name: "暂无路由记录",
        model: "发一条消息即可看到喜鹊起飞",
        used: 0,
        lit: false,
        resting: false,
      });
    }

    return { activeRoute, agentList, seatList };
  }

  // ---- render the signature animated 3-column Routing Stage ---------------

  renderStage(data, t) {
    const { activeRoute, agentList, seatList } = data;
    const W = Math.max(300, this.stageW || 340);
    const wide = W >= 520;
    const padX = wide ? 14 : 8;
    const padY = 18;
    const gapX = wide ? 44 : 26;
    const leftW = wide ? 112 : 76;
    const hubW = wide ? 104 : 72;
    const rightX = padX + leftW + gapX + hubW + gapX;
    const rightW = Math.max(106, W - rightX - padX);

    const agentCardH = agentList.length > 2 ? 48 : 56;
    const agentGap = 8;
    const seatCardH = wide ? 48 : 44;
    const seatGap = 7;

    const leftTotalH = agentList.length * agentCardH + Math.max(0, agentList.length - 1) * agentGap;
    const rightTotalH = seatList.length * seatCardH + Math.max(0, seatList.length - 1) * seatGap;
    const hubH = wide ? 86 : 74;
    const stageH = Math.max(leftTotalH, rightTotalH, hubH) + padY * 2;

    const hubX = padX + leftW + gapX;
    const hubY = Math.round((stageH - hubH) / 2);
    const hubLeftX = hubX;
    const hubRightX = hubX + hubW;
    const hubMidY = hubY + hubH / 2;

    const leftStartY = Math.round((stageH - leftTotalH) / 2);
    const rightStartY = Math.round((stageH - rightTotalH) / 2);

    const agentPos = new Map();
    agentList.forEach((ag, i) => {
      const y = leftStartY + i * (agentCardH + agentGap);
      agentPos.set(ag.id, { x: padX, y, w: leftW, h: agentCardH, rightX: padX + leftW, midY: y + agentCardH / 2 });
    });

    const seatPos = new Map();
    seatList.forEach((st, i) => {
      const y = rightStartY + i * (seatCardH + seatGap);
      seatPos.set(st.id, { x: rightX, y, w: rightW, h: seatCardH, leftX: rightX, midY: y + seatCardH / 2 });
    });

    const now = Date.now();
    const wireNodes = [];

    // 1. Left wires: Agent -> Magpie Hub
    for (const ag of agentList) {
      const ap = agentPos.get(ag.id);
      const x0 = ap.rightX;
      const y0 = ap.midY;
      const x3 = hubLeftX;
      const y3 = hubMidY;
      const mx = (x0 + x3) / 2;
      const isFlying = [...this.flights.values()].some((f) => f.agent === ag.id);
      const isLit = isFlying || activeRoute?.agent === ag.id;
      const pb = PathBuilder.stroke(isFlying ? 2.0 : 1.5)
        .move_to(x0, y0)
        .cubic_bezier_to(x3, y3, mx, y0, mx, y3);
      if (isFlying) pb.dash_array([4, 4]);
      wireNodes.push(
        window.paint_path(pb.build(), isLit ? ag.color : t.border).absolute().inset_0()
      );
    }

    // 2. Right wires: Magpie Hub -> Each Provider Seat
    for (const st of seatList) {
      const sp = seatPos.get(st.id);
      const x0 = hubRightX;
      const y0 = hubMidY;
      const x3 = sp.leftX;
      const y3 = sp.midY;
      const mx = (x0 + x3) / 2;
      const fl = [...this.flights.values()].find((f) => f.seatId === st.id);
      const isFlying = Boolean(fl);
      const wireColor = fl
        ? fl.err
          ? t.blocked
          : fl.color
        : st.lit
        ? st.litColor || t.accent
        : t.border;
      const pb = PathBuilder.stroke(isFlying ? 2.0 : 1.5)
        .move_to(x0, y0)
        .cubic_bezier_to(x3, y3, mx, y0, mx, y3);
      if (isFlying) pb.dash_array([4, 4]);
      else if (st.resting) pb.dash_array([2, 5]);
      wireNodes.push(window.paint_path(pb.build(), wireColor).absolute().inset_0());
    }

    // 3. Sky layer: Flying Magpies + Beak Packets + Held Pulsing Dots
    const skyNodes = [];
    const wingDown = Math.floor(now / 210) % 2 === 1;

    for (const f of this.flights.values()) {
      const ap = agentPos.get(f.agent) || agentPos.values().next().value;
      const sp = seatPos.get(f.seatId) || seatPos.values().next().value;
      if (!ap || !sp) continue;

      const elapsed = now - f.startedAt;
      const rawP = Math.max(0, Math.min(1, elapsed / Math.max(1, f.durMs)));

      let pt = null;
      let dir = "r"; // "r" right, "l" left, "hold" held dot only
      let isReturn = f.phase === "back" || f.phase === "retry";

      if (f.phase === "out") {
        // Leg 1 (0..0.44): Agent -> Hub ; Leg 2 (0.44..1.0): Hub -> Seat
        const e = easeInOut(rawP);
        if (e < 0.44) {
          const u = e / 0.44;
          const mx = (ap.rightX + hubLeftX) / 2;
          pt = evalCubicS(ap.rightX + 3, ap.midY, mx, hubLeftX, hubMidY, u);
        } else if (e < 0.52) {
          // Gliding across Magpie hub
          const u = (e - 0.44) / 0.08;
          pt = { x: hubLeftX + (hubRightX - hubLeftX) * u, y: hubMidY };
        } else {
          const u = (e - 0.52) / 0.48;
          const mx = (hubRightX + sp.leftX) / 2;
          pt = evalCubicS(hubRightX, hubMidY, mx, sp.leftX - 4, sp.midY, u);
        }
        dir = "r";
      } else if (f.phase === "hold") {
        pt = { x: sp.leftX - 5, y: sp.midY };
        dir = "hold";
      } else if (f.phase === "retry") {
        // Error returns from Seat back to Hub
        const u = easeInOut(rawP);
        const mx = (hubRightX + sp.leftX) / 2;
        pt = evalCubicS(sp.leftX - 4, sp.midY, mx, hubRightX, hubMidY, u);
        dir = "l";
      } else if (f.phase === "back") {
        // Answer flies from Seat -> Hub -> Agent
        const e = easeInOut(rawP);
        if (e < 0.48) {
          const u = e / 0.48;
          const mx = (hubRightX + sp.leftX) / 2;
          pt = evalCubicS(sp.leftX - 4, sp.midY, mx, hubRightX, hubMidY, u);
        } else if (e < 0.56) {
          const u = (e - 0.48) / 0.08;
          pt = { x: hubRightX - (hubRightX - hubLeftX) * u, y: hubMidY };
        } else {
          const u = (e - 0.56) / 0.44;
          const mx = (ap.rightX + hubLeftX) / 2;
          pt = evalCubicS(hubLeftX, hubMidY, mx, ap.rightX + 3, ap.midY, u);
        }
        dir = "l";
      }

      if (!pt) continue;

      // Packet dot at beak tip (solid color outgoing, white-center colored ring returning, red ring on error)
      const dotSize = isReturn ? 9 : 8;
      const pulseAlpha = dir === "hold" ? 0.45 + 0.55 * (0.5 + 0.5 * Math.sin(now / 190)) : 1;

      // Subtle glow halo behind packet
      skyNodes.push(
        div()
          .id(`pkt-halo-${f.id}`)
          .absolute()
          .left(pt.x - (dotSize + 6) / 2)
          .top(pt.y - (dotSize + 6) / 2)
          .size(dotSize + 6)
          .rounded_full()
          .bg(f.err ? t.blocked : f.color)
          .opacity(dir === "hold" ? pulseAlpha * 0.35 : 0.24)
      );
      skyNodes.push(
        div()
          .id(`pkt-${f.id}`)
          .absolute()
          .left(pt.x - dotSize / 2)
          .top(pt.y - dotSize / 2)
          .size(dotSize)
          .rounded_full()
          .opacity(pulseAlpha)
          .when(!isReturn, (el) => el.bg(f.color))
          .when(isReturn, (el) =>
            el
              .bg(t.surface)
              .border_2()
              .border_color(f.err ? t.blocked : f.color)
          )
      );

      // Flying flapping Magpie SVG right behind its beak packet!
      if (dir !== "hold") {
        const birdW = wide ? 34 : 28;
        const birdH = wide ? 32 : 26;
        // Anchor beak tip right at (pt.x, pt.y)
        const bx = dir === "r" ? pt.x - birdW + 3 : pt.x - 3;
        const by = pt.y - birdH * 0.52;
        const iconName =
          dir === "r"
            ? wingDown
              ? "flier-r-down"
              : "flier-r-up"
            : wingDown
            ? "flier-l-down"
            : "flier-l-up";
        skyNodes.push(
          div()
            .id(`bird-${f.id}`)
            .absolute()
            .left(bx)
            .top(by)
            .w(birdW)
            .h(birdH)
            .child(svg(ICON(iconName)).w(birdW).h(birdH).text_color(t.foreground))
        );
      }
    }

    const hubPulsing = now < this.hubPulseUntil;
    const inFlightCount = this.flights.size;

    return div()
      .id("rt-stage")
      .relative()
      .w_full()
      .h(stageH)
      .flex_none()
      .overflow_hidden()
      .on_size_change((sz, cx) => {
        if (Math.abs((this.stageW || 0) - sz.width) > 4) {
          this.stageW = sz.width;
          cx.notify();
        }
      })
      // Layer 1: Bezier wires
      .children(wireNodes)
      // Layer 2: Agent nodes (left)
      .children(
        agentList.map((ag) => {
          const p = agentPos.get(ag.id);
          const pulsed = now < (this.srcPulseUntil[ag.id] || 0);
          return v_flex()
            .id(`rt-ag-${ag.id}`)
            .absolute()
            .left(p.x)
            .top(p.y)
            .w(p.w)
            .h(p.h)
            .px(6)
            .items_center()
            .justify_center()
            .gap(2)
            .rounded(10)
            .bg(t.surface)
            .border_1()
            .border_color(pulsed ? ag.color : t.border)
            .when(pulsed, (el) => el.shadow_sm())
            .children([
              h_flex()
                .gap(5)
                .items_center()
                .children([
                  div().size(7).flex_none().rounded_full().bg(ag.color),
                  div().truncate().font_semibold().text_size(wide ? 12.5 : 11.5).text_color(t.foreground).child(ag.name),
                ]),
              div().max_w(p.w - 12).truncate().text_size(10).text_color(t.dim).child(ag.model || ""),
            ]);
        })
      )
      // Layer 3: Center Magpie Hub
      .child(
        v_flex()
          .id("rt-hub")
          .absolute()
          .left(hubX)
          .top(hubY)
          .w(hubW)
          .h(hubH)
          .px(6)
          .items_center()
          .justify_center()
          .gap(2)
          .rounded(12)
          .bg(t.surface)
          .border_1()
          .border_color(hubPulsing ? t.accent : t.foreground)
          .shadow_sm()
          .children([
            svg(ICON("bird-logo")).size(wide ? 24 : 20).text_color(t.foreground),
            div().font_semibold().text_size(wide ? 12.5 : 11.5).text_color(t.foreground).child("magpie"),
            div()
              .px(6)
              .h(16)
              .flex()
              .items_center()
              .rounded_full()
              .bg(t.solid)
              .text_color(t.solid_foreground)
              .text_size(9.5)
              .font_medium()
              .child(inFlightCount > 0 ? `${inFlightCount} 路由中` : `:${this.gw.port}`),
          ])
      )
      // Layer 4: Destination Provider/Account seats (right)
      .children(
        seatList.map((st, idx) => {
          const p = seatPos.get(st.id);
          const fl = [...this.flights.values()].find((f) => f.seatId === st.id);
          const isHolding = fl?.phase === "hold";
          const tag = this.hitTag[st.id];
          const dotC = fl
            ? fl.err
              ? t.blocked
              : fl.color
            : st.lit
            ? st.litColor || t.done
            : t.dim;
          return v_flex()
            .id(`rt-seat-${idx}`)
            .absolute()
            .left(p.x)
            .top(p.y)
            .w(p.w)
            .h(p.h)
            .px(9)
            .justify_center()
            .gap(2)
            .rounded(9)
            .bg(t.surface)
            .border_1()
            .when(st.resting, (el) => el.border_dashed().opacity(0.6))
            .border_color(tag ? t.blocked : isHolding ? dotC : st.lit ? t.foreground : t.border)
            .when(isHolding, (el) => el.shadow_sm())
            .children([
              h_flex()
                .gap(6)
                .items_center()
                .children([
                  div()
                    .size(7)
                    .flex_none()
                    .rounded_full()
                    .when(Boolean(st.lit || fl), (e) => e.bg(dotC))
                    .border_1()
                    .border_color(dotC),
                  div().flex_1().min_w(0).truncate().font_semibold().text_size(11.5).text_color(t.foreground).child(st.name),
                  ...(tag
                    ? [
                        div()
                          .px(5)
                          .h(16)
                          .flex()
                          .flex_none()
                          .items_center()
                          .rounded(4)
                          .bg(t.blocked)
                          .text_color("#ffffff")
                          .text_size(9.5)
                          .font_semibold()
                          .child(tag.text),
                      ]
                    : st.ms != null
                    ? [div().flex_none().text_size(10).text_color(t.dim).child(fmtMs(st.ms))]
                    : []),
                ]),
              div()
                .pl(13)
                .truncate()
                .text_size(10.5)
                .text_color(t.muted)
                .child(isHolding ? `等待响应 · ${st.model}` : st.model || st.provider || ""),
            ]);
        })
      )
      // Layer 5: Sky (flying magpies + packets over cards)
      .children(skyNodes);
  }

  // ---- active route detail caption ----------------------------------------

  renderCaption(r, t) {
    if (!r) {
      return div().px(12).py(8).text_size(11.5).text_color(t.dim).child("等待 Magpie 网关收到新的模型请求…");
    }
    const tries = r.tries || [];
    const last = tries[tries.length - 1];
    const ok = tryOk(last);
    const toks = totalTokens(r);
    const speed =
      last?.ms > 0 && toks.out > 0 ? `${(toks.out / (last.ms / 1000)).toFixed(1)} tok/s` : "—";
    const cacheRate =
      toks.inp + toks.cache > 0
        ? `${Math.round((toks.cache / (toks.inp + toks.cache)) * 100)}%`
        : "—";

    const fig = (label, val) =>
      v_flex()
        .flex_1()
        .min_w(0)
        .gap(1)
        .children([
          div().text_size(10).text_color(t.dim).child(label),
          div().truncate().text_size(12).font_semibold().text_color(t.foreground).child(val),
        ]);

    return v_flex()
      .flex_none()
      .px(12)
      .py(9)
      .gap(7)
      .border_t_1()
      .border_color(t.border)
      .bg(t.surface)
      .child(
        h_flex()
          .gap(6)
          .items_center()
          .justify_between()
          .children([
            h_flex()
              .flex_1()
              .min_w(0)
              .gap(6)
              .items_center()
              .children([
                div().size(7).flex_none().rounded_full().bg(hueOf(r.agent)),
                div().font_semibold().text_size(12).text_color(t.foreground).child(agentLabel(r.agent)),
                div().truncate().text_size(11.5).text_color(t.muted).child(`→ ${shortModel(last?.served || r.model)}`),
              ]),
            div()
              .px(6)
              .h(18)
              .flex()
              .flex_none()
              .items_center()
              .rounded(4)
              .bg(t.raised)
              .text_size(10)
              .font_medium()
              .text_color(!r.done ? t.working : ok ? t.done : t.blocked)
              .child(!r.done ? "进行中" : ok ? `HTTP ${last?.status || 200}` : `失败 ${last?.status || ""}`),
          ])
      )
      .child(
        h_flex()
          .gap(8)
          .children([
            fig("耗时", fmtMs(last?.ms)),
            fig("首字 TTFT", fmtMs(last?.ttft)),
            fig("Tokens", `${fmtTok(toks.inp + toks.cache)} / ${fmtTok(toks.out)}`),
            fig("缓存命中", cacheRate),
            ...(this.stageW >= 460 ? [fig("速度", speed)] : []),
          ])
      );
  }

  openWideTab() {
    run("tab.new", { name: "Routing", mod: "routing", focus: true });
  }

  render() {
    const t = theme();
    const data = this.stageData();
    const recentDesc = [...this.routes].reverse().slice(0, 40);
    const mono = settings().font_family || "JetBrains Mono";
    const isLive = this.connected;

    return v_flex()
      .id("routing-root")
      .size_full()
      .min_h(0)
      .rounded(10)
      .overflow_hidden()
      .bg(t.background)
      .border_1()
      .border_color(t.border)
      .text_color(t.foreground)
      .text_size(13)
      .on_size_change((sz, cx) => {
        if (Math.abs((this.size?.width || 0) - sz.width) > 6) {
          this.size = sz;
          cx.notify();
        }
      })
      // Header
      .child(
        h_flex()
          .h(42)
          .flex_none()
          .px(12)
          .gap(7)
          .items_center()
          .border_b_1()
          .border_color(t.border)
          .children([
            svg(ICON("routing")).size(14.5).flex_none().text_color(t.accent),
            div().font_semibold().child("Routing"),
            div()
              .size(7)
              .flex_none()
              .rounded_full()
              .bg(isLive ? t.done : t.blocked)
              .when(isLive && this.flights.size > 0, (el) =>
                el.loop("opacity", { from: 0.35, to: 1, period: 1100 })
              ),
            div()
              .text_size(11)
              .text_color(isLive ? t.dim : t.blocked)
              .child(isLive ? `实时 · ${this.totals.requests || 0}` : "网关离线"),
            div().flex_1(),
            ...(data.activeRoute
              ? [
                  h_flex()
                    .id("rt-replay-btn")
                    .h(24)
                    .px(8)
                    .gap(4)
                    .flex_none()
                    .items_center()
                    .rounded(6)
                    .bg(t.surface)
                    .border_1()
                    .border_color(t.border)
                    .text_size(11)
                    .text_color(t.muted)
                    .cursor_pointer()
                    .tooltip("重放当前选中请求的喜鹊飞行动画")
                    .hover((s) => s.bg(t.hover).text_color(t.foreground))
                    .on_click((_e, cx) => {
                      this.replayRoute(data.activeRoute);
                      cx.notify();
                    })
                    .children([svg(ICON("play")).size(10.5), "重放"]),
                ]
              : []),
            h_flex()
              .id("rt-expand")
              .size(24)
              .flex_none()
              .items_center()
              .justify_center()
              .rounded(6)
              .cursor_pointer()
              .text_color(t.muted)
              .tooltip("在大宽屏标签页打开 Routing 舞台")
              .hover((s) => s.bg(t.hover).text_color(t.foreground))
              .on_click(() => this.openWideTab())
              .child(svg(ICON("external")).size(13)),
          ])
      )
      // Offline notice if Magpie gateway isn't reachable
      .when(!isLive && Boolean(this.offlineErr), (el) =>
        el.child(
          h_flex()
            .flex_none()
            .px(12)
            .py(7)
            .gap(6)
            .items_center()
            .bg(t.surface)
            .border_b_1()
            .border_color(t.blocked)
            .text_size(11)
            .text_color(t.blocked)
            .child(`未连上 Magpie 网关 (${this.gw.base})：请确认 Magpie 正在运行`)
        )
      )
      // Stage Card (3-column live animated routing canvas + metrics caption)
      .child(
        v_flex()
          .flex_none()
          .m(10)
          .rounded(11)
          .bg(t.canvas)
          .border_1()
          .border_color(t.border)
          .overflow_hidden()
          .child(this.renderStage(data, t))
          .child(this.renderCaption(data.activeRoute, t))
      )
      // Stats strip
      .child(
        h_flex()
          .flex_none()
          .px(12)
          .py(6)
          .gap(14)
          .items_center()
          .justify_between()
          .border_t_1()
          .border_b_1()
          .border_color(t.border)
          .bg(t.chrome)
          .text_size(11)
          .children([
            div().font_medium().text_color(t.muted).child(`实时请求流水 (${recentDesc.length})`),
            h_flex()
              .gap(10)
              .text_color(t.dim)
              .children([
                div().child(`重路由 ${this.totals.rerouted || 0}`),
                div()
                  .text_color((this.totals.errors || 0) > 0 ? t.blocked : t.dim)
                  .child(`错误 ${this.totals.errors || 0}`),
              ]),
          ])
      )
      // Scrollable recent request list (click any row to replay its magpie flight!)
      .child(
        div()
          .id("rt-hist-scroll")
          .flex_1()
          .min_h(0)
          .w_full()
          .overflow_y_scrollbar()
          .child(
            v_flex()
              .w_full()
              .p(6)
              .gap(3)
              .when(recentDesc.length === 0, (el) =>
                el.child(div().p(14).text_size(12).text_color(t.dim).child("暂无实时路由记录"))
              )
              .children(
                recentDesc.map((r) => {
                  const tries = r.tries || [];
                  const last = tries[tries.length - 1];
                  const ok = tryOk(last);
                  const selected = data.activeRoute?.id === r.id;
                  const c = hueOf(r.agent);
                  const dst = (r.order || []).find((o) => last && seatId(o) === seatId(last));
                  return h_flex()
                    .id(`rt-row-${r.id}`)
                    .flex_none()
                    .px(9)
                    .py(7)
                    .gap(7)
                    .items_center()
                    .rounded(7)
                    .cursor_pointer()
                    .when(selected, (e) => e.bg(t.selected))
                    .when(!selected, (e) => e.hover((s) => s.bg(t.hover)))
                    .tooltip("点击重放此请求的喜鹊路由飞行动画")
                    .on_click((_e, cx) => {
                      this.replayRoute(r);
                      cx.notify();
                    })
                    .children([
                      div()
                        .size(7)
                        .flex_none()
                        .rounded_full()
                        .bg(!r.done ? t.working : ok ? c : t.blocked),
                      v_flex()
                        .flex_1()
                        .min_w(0)
                        .gap(1)
                        .children([
                          h_flex()
                            .gap(5)
                            .items_center()
                            .children([
                              div().font_medium().text_size(12).text_color(t.foreground).child(agentLabel(r.agent)),
                              div().truncate().text_size(11).text_color(t.muted).child(`→ ${dst?.name || last?.id || r.provider || ""}`),
                            ]),
                          div()
                            .truncate()
                            .font_family(mono)
                            .text_size(10.5)
                            .text_color(t.dim)
                            .child(`${shortModel(last?.served || r.model)}${tries.length > 1 ? ` · 重试 ${tries.length - 1} 次` : ""}`),
                        ]),
                      v_flex()
                        .flex_none()
                        .items_end()
                        .gap(1)
                        .children([
                          div()
                            .text_size(11)
                            .font_medium()
                            .text_color(!r.done ? t.working : ok ? t.muted : t.blocked)
                            .child(!r.done ? "飞行中" : fmtMs(last?.ms)),
                          div().text_size(10).text_color(t.dim).child(fmtClock(r.time)),
                        ]),
                    ]);
                })
              )
          )
      );
  }
}
