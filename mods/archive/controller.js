// Archive controller core logic (pure JS, dependency-injected so `node --test`
// can verify locking, rollback, idempotent restore, sticky sessions, smart-close, and passive auto-archive).

export const LOCK_KEY = "archive.lock";
export const VERSION_KEY = "archive.version";
export const LIVE_KEY = "archive.live";
export const STICKY_KEY = "archive.sticky";
export const SCRIPT_SYNC_KEY = "archive.resolve.script";
export const LOCK_TTL_MS = 60_000;

export const machineOf = (id) => (id && String(id).includes("/") ? String(id).split("/")[0] : null);
export const localId = (id) =>
  id && String(id).includes("/") ? String(id).split("/").slice(1).join("/") : String(id || "");
export const fullId = (m, id) => (m ? `${m}/${localId(id)}` : localId(id));
export const hostKey = (m) => (!m || m === "local" ? "local" : m);

export function randomHex(len = 12) {
  let out = "";
  for (let i = 0; i < len; i++) {
    out += "0123456789abcdef"[Math.floor(Math.random() * 16)];
  }
  return out;
}

export function shQuote(value) {
  const s = String(value ?? "");
  if (!s) return "''";
  return /^[A-Za-z0-9_@%+=:,./-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`;
}

export function buildResumeShellWrapper(resumeCmd) {
  if (!Array.isArray(resumeCmd) || !resumeCmd.length) return null;
  const first = String(resumeCmd[0]);
  const parts = first.includes("/")
    ? resumeCmd.map(shQuote)
    : ["command", ...resumeCmd.map(shQuote)];
  const resumeLine = parts.join(" ");
  const inner = `${resumeLine}; exec "$sh_bin" -l`;
  return ["sh", "-lc", `sh_bin="\${SHELL:-/bin/zsh}"; exec "$sh_bin" -lic ${shQuote(inner)}`];
}

export function buildRemoteSyncCommands(remoteFileExpr, b64Payload) {
  return {
    hashCmd: `f=${remoteFileExpr}; test -f "$f" && (shasum -a 256 "$f" 2>/dev/null || sha256sum "$f") | awk '{print $1}' || true`,
    writeCmd: `mkdir -p "$(dirname ${remoteFileExpr})" && printf %s ${shQuote(b64Payload)} | (base64 -d 2>/dev/null || base64 -D) > ${remoteFileExpr}.tmp && mv ${remoteFileExpr}.tmp ${remoteFileExpr}`,
  };
}

function isCodingAgent(agent) {
  return Boolean(agent && agent !== "shell" && agent !== "other");
}

export function createController(deps) {
  const now = () => (deps.now ? deps.now() : Date.now());
  const sleep = (ms) => (deps.sleep ? deps.sleep(ms) : new Promise((r) => setTimeout(r, ms)));
  const waitTimeoutSec = deps.waitTimeoutSec ?? 20;

  let currentOwner = null;
  let chain = Promise.resolve();
  const waiting = new Set();
  const liveMemo = new Map(); // addr -> { sig, entry }
  const stickyByAddr = new Map(); // addr -> sticky resolved agent info
  const watchedPanes = new Map(); // addr -> last live topology metadata
  const handledCloseAddrs = new Map(); // addr -> timestamp (prevents passive double-archive)
  let lastLiveJson = "";

  // Seed sticky map from shared("archive.sticky") if present
  const persistedSticky = deps.shared(STICKY_KEY);
  if (persistedSticky && typeof persistedSticky === "object" && !Array.isArray(persistedSticky)) {
    for (const [addr, val] of Object.entries(persistedSticky)) {
      if (val && typeof val === "object") stickyByAddr.set(addr, val);
    }
  }

  function persistSticky() {
    const entries = [...stickyByAddr.entries()];
    if (entries.length > 200) {
      entries.sort((a, b) => (b[1].seen_at || 0) - (a[1].seen_at || 0));
      stickyByAddr.clear();
      for (const [k, v] of entries.slice(0, 200)) stickyByAddr.set(k, v);
    }
    const obj = {};
    for (const [k, v] of stickyByAddr.entries()) obj[k] = v;
    deps.setShared(STICKY_KEY, obj);
  }

  function recordSticky(addr, res) {
    if (!addr || !res || !isCodingAgent(res.agent) || !res.session_id) return false;
    const prev = stickyByAddr.get(addr);
    const next = {
      agent: res.agent,
      session_id: res.session_id,
      session_confidence: res.session_confidence || "exact",
      resume_cmd: res.resume_cmd || prev?.resume_cmd || null,
      transcript_path: res.transcript_path || prev?.transcript_path || null,
      cwd: res.cwd || prev?.cwd || null,
      argv: res.argv || prev?.argv || null,
      title: res.title || prev?.title || "",
      seen_at: now(),
    };
    const changed = JSON.stringify(prev || null) !== JSON.stringify(next);
    stickyByAddr.set(addr, next);
    return changed;
  }

  function markHandledAddrs(addrs) {
    const ts = now();
    for (const a of addrs || []) {
      if (a) handledCloseAddrs.set(a, ts);
    }
    for (const [k, t] of [...handledCloseAddrs.entries()]) {
      if (ts - t > 120_000) handledCloseAddrs.delete(k);
    }
  }

  function liveLock() {
    const held = deps.shared(LOCK_KEY);
    if (!held || typeof held !== "object") return null;
    return now() - (held.at || 0) < LOCK_TTL_MS ? held : null;
  }

  function acquireLock(id) {
    if (liveLock()) return false;
    const owner = `${id}:${now()}:${randomHex(8)}`;
    currentOwner = owner;
    deps.setShared(LOCK_KEY, { id, owner, at: now() });
    return true;
  }

  function renew() {
    if (!currentOwner) return;
    const held = deps.shared(LOCK_KEY);
    if (!held || held.owner !== currentOwner) {
      throw new Error("归档锁已被其他操作接管，当前操作已安全中止");
    }
    deps.setShared(LOCK_KEY, { ...held, at: now() });
  }

  function releaseLock() {
    if (currentOwner && deps.shared(LOCK_KEY)?.owner === currentOwner) {
      deps.setShared(LOCK_KEY, null);
    }
    currentOwner = null;
  }

  function enqueue(key, work) {
    const k = String(key);
    if (waiting.has(k) || liveLock()?.id === k) return chain;
    waiting.add(k);
    const next = chain.then(async () => {
      try {
        while (!acquireLock(k)) {
          await sleep(150);
        }
        waiting.delete(k);
        return await work();
      } finally {
        waiting.delete(k);
        releaseLock();
      }
    });
    chain = next.catch(() => {});
    return next;
  }

  const termOf = (addr) => deps.terminals().find((t) => t.address === addr) || null;
  const spaceOf = (id) => deps.spaces().find((s) => s.id === id) || null;
  const tabInfo = (tabId) => {
    for (const sp of deps.spaces()) {
      const idx = (sp.tabs || []).findIndex((t) => t.id === tabId);
      if (idx >= 0) return { space: sp, tab: sp.tabs[idx], order: idx };
    }
    return null;
  };
  const machineReady = (m) => {
    const list = deps.machines ? deps.machines() : [{ name: null, layout: "ready" }];
    const entry = list.find((x) => (x.name ?? null) === (m ?? null));
    return entry ? entry.layout === "ready" : !m;
  };

  async function until(predicate, what, sec = waitTimeoutSec) {
    const stepMs = 100;
    const maxSteps = Math.max(1, Math.ceil((sec * 1000) / stepMs));
    for (let i = 0; i < maxSteps; i++) {
      if (predicate()) return;
      renew();
      await sleep(stepMs);
    }
    if (!predicate()) {
      throw new Error(`timed out waiting for ${what}`);
    }
  }

  function inSync(machine) {
    const m = machine ?? null;
    const expected = new Map();
    for (const sp of deps.spaces()) {
      if ((sp.machine ?? null) !== m) continue;
      for (const tb of sp.tabs || []) {
        expected.set(tb.id, `${sp.name} / ${tb.name}`);
      }
    }
    for (const p of deps.panes()) {
      if (!p.terminal || (machineOf(p.terminal) ?? null) !== m) continue;
      const tm = termOf(p.terminal);
      const where = tm?.labels?.where;
      if (where && expected.has(p.tab) && where !== expected.get(p.tab)) {
        return false;
      }
    }
    return true;
  }

  async function settle(machine) {
    await until(() => inSync(machine), `${machine ?? "local"} layout sync`, 30);
    await sleep(machine ? 350 : 100);
    await until(() => inSync(machine), `${machine ?? "local"} layout sync`, 30);
  }

  async function stick(machine, ok, act, what) {
    for (let i = 0; i < 3 && !ok(); i++) {
      act();
      await settle(machine);
    }
    if (!ok()) {
      throw new Error(`${what} did not stick`);
    }
  }

  function resolveTargetTopology(kind, targetId) {
    if (kind === "pane") {
      const pane = deps.panes().find((p) => p.pane === targetId);
      if (!pane) throw new Error(`未找到窗格 ${targetId}`);
      const ti = tabInfo(pane.tab);
      if (!ti) throw new Error(`未找到窗格所属标签页 ${pane.tab}`);
      const tabPanes = deps.panes().filter((p) => p.tab === pane.tab && p.terminal);
      if (tabPanes.length <= 1) {
        return resolveTargetTopology("tab", pane.tab);
      }
      return {
        kind: "pane",
        targetId: pane.pane,
        space: ti.space,
        machine: ti.space.machine ?? null,
        tabs: [{ tab: ti.tab, order: ti.order, panes: [pane] }],
      };
    }

    if (kind === "tab") {
      const ti = tabInfo(targetId);
      if (!ti) throw new Error(`未找到标签页 ${targetId}`);
      if ((ti.space.tabs || []).length <= 1) {
        return resolveTargetTopology("space", ti.space.id);
      }
      const tabPanes = deps.panes().filter((p) => p.tab === ti.tab.id && p.terminal);
      return {
        kind: "tab",
        targetId: ti.tab.id,
        space: ti.space,
        machine: ti.space.machine ?? null,
        tabs: [{ tab: ti.tab, order: ti.order, panes: tabPanes }],
      };
    }

    if (kind === "space") {
      const sp = spaceOf(targetId);
      if (!sp) throw new Error(`未找到空间 ${targetId}`);
      const tabs = (sp.tabs || []).map((tb, order) => ({
        tab: tb,
        order,
        panes: deps.panes().filter((p) => p.tab === tb.id && p.terminal),
      }));
      return {
        kind: "space",
        targetId: sp.id,
        space: sp,
        machine: sp.machine ?? null,
        tabs,
      };
    }

    throw new Error(`未知归档类型: ${kind}`);
  }

  function mergeWithSticky(addr, rawRes) {
    const res = rawRes || {};
    if (isCodingAgent(res.agent) && res.session_id) {
      if (recordSticky(addr, res)) persistSticky();
      return res;
    }
    const sticky = stickyByAddr.get(addr);
    if (sticky && isCodingAgent(sticky.agent) && sticky.session_id) {
      if (!res.agent || res.agent === "shell" || res.agent === sticky.agent) {
        return {
          ...res,
          agent: sticky.agent,
          session_id: sticky.session_id,
          session_confidence: sticky.session_confidence || "exact",
          resume_cmd: sticky.resume_cmd,
          transcript_path: sticky.transcript_path,
          cwd: res.cwd || sticky.cwd || null,
          argv: sticky.argv || res.argv || null,
          title:
            res.title && res.title.toLowerCase() !== sticky.agent && res.title !== "zsh"
              ? res.title
              : sticky.title || res.title || "",
        };
      }
    }
    return res;
  }

  async function inspectTopology(topo) {
    if (!machineReady(topo.machine)) {
      throw new Error(`机器 ${topo.machine || "本机"} 尚未就绪`);
    }
    const flatPanes = [];
    for (const tbEntry of topo.tabs) {
      for (const pane of tbEntry.panes) {
        if (pane.terminal) {
          flatPanes.push({ tbEntry, pane });
        }
      }
    }
    if (!flatPanes.length) {
      throw new Error("目标中没有正在运行的终端可归档");
    }

    const hcInfos = [];
    for (const { pane } of flatPanes) {
      renew();
      const r = await deps.hc(["get", pane.terminal, "--json"]);
      if (r.code !== 0) {
        throw new Error(`hc get ${pane.terminal} 失败: ${(r.stderr || r.stdout || "").trim()}`);
      }
      hcInfos.push(JSON.parse(r.stdout));
    }

    const resolvedList = await deps.resolveTerminals(topo.machine, hcInfos);
    const terminals = [];
    const warnings = [];

    for (let i = 0; i < flatPanes.length; i++) {
      const { tbEntry, pane } = flatPanes[i];
      const rawRes = resolvedList[i] || {};
      const res = mergeWithSticky(pane.terminal, rawRes);
      const item = {
        address: pane.terminal,
        tab_id: localId(tbEntry.tab.id),
        tab_name: tbEntry.tab.named ? tbEntry.tab.name : "",
        tab_named: Boolean(tbEntry.tab.named),
        tab_order: tbEntry.order,
        pane_key: pane.pane,
        cwd: res.cwd || pane.cwd || topo.space.folder || null,
        argv: res.argv || null,
        agent: res.agent || "shell",
        session_id: res.session_id || null,
        session_confidence: res.session_confidence || "none",
        resume_cmd: res.resume_cmd || null,
        transcript_path: res.transcript_path || null,
        title: res.title || pane.title || "",
      };
      terminals.push(item);
      if (rawRes.needs_confirm) {
        warnings.push({
          address: pane.terminal,
          agent: item.agent,
          title: item.title,
          reason: rawRes.confirm_reason || "存在活跃任务",
        });
      }
    }

    let title = topo.space.name;
    if (topo.kind === "tab") {
      const t0 = topo.tabs[0];
      const tabLabel = t0.tab.named ? t0.tab.name : String(t0.order + 1);
      title = `${topo.space.name} · ${tabLabel}`;
    } else if (topo.kind === "pane") {
      const t0 = topo.tabs[0];
      const tabLabel = t0.tab.named ? t0.tab.name : String(t0.order + 1);
      const termLabel = terminals[0]?.title || terminals[0]?.agent || "终端";
      title = `${topo.space.name} · ${tabLabel} · ${termLabel}`;
    }

    const firstTab = topo.tabs[0];
    const archive = {
      id: `ar${randomHex(12)}`,
      kind: topo.kind,
      machine: topo.machine,
      space_id: localId(topo.space.id),
      space_name: topo.space.name,
      space_named: Boolean(topo.space.named),
      tab_id: topo.kind === "space" ? null : localId(firstTab.tab.id),
      tab_name: topo.kind === "space" ? null : firstTab.tab.named ? firstTab.tab.name : "",
      tab_named: topo.kind === "space" ? false : Boolean(firstTab.tab.named),
      tab_order: topo.kind === "space" ? null : firstTab.order,
      title,
      layout_json: {
        tabs: topo.tabs.map((t) => ({
          tab_id: localId(t.tab.id),
          panes: t.panes.map((p) => p.pane),
        })),
      },
    };

    const hasAgentSession = terminals.some((t) => Boolean(t.session_id));

    return {
      kind: topo.kind,
      targetId: topo.targetId,
      machine: topo.machine,
      space: topo.space,
      archive,
      terminals,
      warnings,
      hasAgentSession,
      addrs: terminals.map((t) => t.address),
    };
  }

  async function planArchive(kind, targetId) {
    const topo = resolveTargetTopology(kind, targetId);
    return inspectTopology(topo);
  }

  function dispatchCloseCommand(kind, targetId) {
    if (kind === "space") {
      deps.run("space.close", { id: targetId, confirmed: true });
    } else if (kind === "tab") {
      deps.run("tab.close", { id: targetId, confirmed: true });
    } else if (kind === "pane") {
      deps.run("pane.close", { pane: targetId });
    }
  }

  async function commitLocked(kind, targetId, freshPlan = null) {
    let snap = freshPlan;
    if (
      !snap ||
      !snap.addrs?.length ||
      !snap.addrs.every((a) => termOf(a)?.state === "live")
    ) {
      const topo = resolveTargetTopology(kind, targetId);
      snap = await inspectTopology(topo);
    }
    const committed = await deps.cli(["commit"], {
      archive: snap.archive,
      terminals: snap.terminals,
    });
    markHandledAddrs(snap.addrs);

    let closeSent = false;
    try {
      closeSent = true;
      dispatchCloseCommand(snap.kind, snap.targetId);
      await until(
        () => snap.addrs.every((a) => termOf(a)?.state !== "live"),
        "terminals exiting",
        waitTimeoutSec,
      );
    } catch (err) {
      if (!closeSent && snap.addrs.every((a) => termOf(a)?.state === "live")) {
        await deps.cli(["rollback", committed.id, "--reason", String(err?.message || err)]).catch(
          () => {},
        );
      }
      throw err;
    }

    for (const a of snap.addrs) {
      watchedPanes.delete(a);
      stickyByAddr.delete(a);
    }
    persistSticky();
    deps.setShared(VERSION_KEY, now());
    const exactCount = snap.terminals.filter(
      (t) => t.session_id && t.session_confidence !== "none",
    ).length;
    return {
      archived: true,
      needsConfirm: false,
      archive: committed,
      summary:
        `${committed.title}：已关闭 ${snap.addrs.length} 个终端` +
        (exactCount ? `，保留 ${exactCount} 个会话` : ""),
    };
  }

  async function archiveTarget(kind, targetId, { force = false, onConfirmNeeded = null } = {}) {
    const plan = await planArchive(kind, targetId);
    if (!force && plan.warnings.length > 0) {
      if (onConfirmNeeded) onConfirmNeeded(plan);
      return { archived: false, needsConfirm: true, plan };
    }
    return enqueue(`archive:${plan.kind}:${plan.targetId}`, () =>
      commitLocked(plan.kind, plan.targetId, plan),
    );
  }

  async function smartClose(kind, targetId, { force = false, onConfirmNeeded = null } = {}) {
    let plan;
    try {
      plan = await planArchive(kind, targetId);
    } catch {
      // No live terminals (e.g. mod-only tab like Board) -> close directly
      dispatchCloseCommand(kind, targetId);
      return { archived: false, needsConfirm: false };
    }

    if (!plan.hasAgentSession) {
      if (!force && plan.warnings.length > 0) {
        if (onConfirmNeeded) onConfirmNeeded({ ...plan, smartClose: true });
        return { archived: false, needsConfirm: true, plan };
      }
      markHandledAddrs(plan.addrs);
      for (const a of plan.addrs) {
        watchedPanes.delete(a);
        stickyByAddr.delete(a);
      }
      dispatchCloseCommand(plan.kind, plan.targetId);
      return { archived: false, needsConfirm: false };
    }

    if (!force && plan.warnings.length > 0) {
      if (onConfirmNeeded) onConfirmNeeded({ ...plan, smartClose: true });
      return { archived: false, needsConfirm: true, plan };
    }

    return enqueue(`archive:${plan.kind}:${plan.targetId}`, () =>
      commitLocked(plan.kind, plan.targetId, plan),
    );
  }

  async function spawnRestoredTerminal(machine, targetSpaceLocal, targetTabLocal, term) {
    const wrapper = buildResumeShellWrapper(term.resume_cmd);
    const buildArgs = (cwd) => [
      "run",
      "--bg",
      "--json",
      "--no-parent",
      "--no-notify",
      "--keep",
      ...(machine ? ["--on", machine] : []),
      ...(cwd ? ["--cwd", cwd] : []),
      "--label",
      `herdr.space=${targetSpaceLocal}`,
      "--label",
      `herdr.tab=${targetTabLocal}`,
      ...(wrapper ? ["--", ...wrapper] : []),
    ];

    let cwdFallback = false;
    let r = await deps.hc(buildArgs(term.cwd));
    if (r.code !== 0 && term.cwd) {
      r = await deps.hc(buildArgs(null));
      if (r.code === 0) cwdFallback = true;
    }
    if (r.code !== 0) {
      throw new Error(`无法启动恢复终端: ${(r.stderr || r.stdout || "").trim()}`);
    }
    const addr = JSON.parse(r.stdout).address;
    return { addr, cwdFallback };
  }

  async function restoreArchive(archiveId) {
    return enqueue(`restore:${archiveId}`, async () => {
      const rec = await deps.cli(["show", archiveId, "--json"]);
      if (rec.state === "restored") {
        throw new Error(`归档「${rec.title}」已恢复，无需重复执行`);
      }
      if (rec.state === "discarded") {
        throw new Error(`归档「${rec.title}」已丢弃，无法恢复`);
      }
      const m = rec.machine ?? null;
      if (!machineReady(m)) {
        throw new Error(`机器 ${m || "本机"} 尚未连接或未就绪`);
      }

      const targetSpaceLocal = localId(rec.space_id);
      const targetSpaceFull = fullId(m, targetSpaceLocal);
      const priorAttemptAddrs = new Set(
        (rec.terminals || []).map((t) => t.restored_addr).filter(Boolean),
      );
      const existingSpace = spaceOf(targetSpaceFull);
      const spaceExistedBefore =
        Boolean(
          existingSpace &&
            deps
              .panes()
              .some(
                (p) =>
                  (existingSpace.tabs || []).some((tb) => tb.id === p.tab) &&
                  !priorAttemptAddrs.has(p.terminal),
              ),
        ) || Boolean(existingSpace && !priorAttemptAddrs.size);

      const paneOrigTabLocal = localId(
        rec.tab_id || rec.terminals?.[0]?.tab_id || `tb${randomHex(10)}`,
      );
      const paneOrigTabFull = fullId(m, paneOrigTabLocal);
      const existingPaneTab = tabInfo(paneOrigTabFull);
      const preserveExistingTab =
        rec.kind === "pane" &&
        Boolean(
          existingPaneTab &&
            deps
              .panes()
              .some((p) => p.tab === paneOrigTabFull && !priorAttemptAddrs.has(p.terminal)),
        );

      await deps.cli(["restore-start", archiveId]);

      let anyCwdFallback = false;
      try {
        await settle(m);

        const terms = [...(rec.terminals || [])].sort(
          (a, b) => (a.tab_order || 0) - (b.tab_order || 0) || (a.id || 0) - (b.id || 0),
        );

        // If restoring a tab archive whose original tab_id is STILL open with unrelated live terminals
        // (e.g. session was auto-archived on `/exit` while its zsh shell stayed open), allocate a fresh tab_id
        // so we don't split the user's open shell tab in half.
        const tabRemap = new Map();
        if (rec.kind !== "pane") {
          for (const term of terms) {
            const origLocal = localId(term.tab_id || paneOrigTabLocal);
            if (tabRemap.has(origLocal)) continue;
            const origFull = fullId(m, origLocal);
            const hasUnrelatedLivePane = deps
              .panes()
              .some((p) => p.tab === origFull && !priorAttemptAddrs.has(p.terminal));
            tabRemap.set(origLocal, hasUnrelatedLivePane ? `tb${randomHex(12)}` : origLocal);
          }
        }

        const tabsToStyle = new Map();
        for (const term of terms) {
          renew();
          const rawLocal =
            rec.kind === "pane" ? paneOrigTabLocal : localId(term.tab_id || paneOrigTabLocal);
          const tLocal = tabRemap.get(rawLocal) || rawLocal;
          const tFull = fullId(m, tLocal);

          if (!preserveExistingTab && !tabsToStyle.has(tLocal)) {
            tabsToStyle.set(tLocal, {
              local: tLocal,
              full: tFull,
              name:
                rec.kind === "pane"
                  ? rec.tab_named
                    ? rec.tab_name || ""
                    : ""
                  : term.tab_named
                    ? term.tab_name || ""
                    : "",
              named: rec.kind === "pane" ? Boolean(rec.tab_named) : Boolean(term.tab_named),
              order:
                rec.kind === "pane"
                  ? Number(rec.tab_order ?? 0)
                  : Number(term.tab_order ?? 0),
            });
          }

          if (term.restored_addr && termOf(term.restored_addr)?.state === "live") {
            continue;
          }

          const { addr, cwdFallback } = await spawnRestoredTerminal(
            m,
            targetSpaceLocal,
            tLocal,
            term,
          );
          if (cwdFallback) anyCwdFallback = true;
          term.restored_addr = addr;
          await deps.cli(["restore-addr", String(term.id), addr]);
          await until(
            () => deps.panes().some((p) => p.terminal === addr && p.tab === tFull),
            `terminal ${addr} attaching to tab`,
            waitTimeoutSec,
          );
          await settle(m);
        }

        if (!spaceExistedBefore && rec.space_name) {
          await stick(
            m,
            () => spaceOf(targetSpaceFull)?.name === rec.space_name,
            () => deps.run("space.rename", { id: targetSpaceFull, name: rec.space_name }),
            `renaming space to "${rec.space_name}"`,
          );
        }

        const orderedTabs = [...tabsToStyle.values()].sort((a, b) => a.order - b.order);
        for (let i = 0; i < orderedTabs.length; i++) {
          const tb = orderedTabs[i];
          if (tb.named && tb.name) {
            await stick(
              m,
              () => {
                const info = tabInfo(tb.full)?.tab;
                return Boolean(info?.named && info?.name === tb.name);
              },
              () => deps.run("tab.rename", { id: tb.full, name: tb.name }),
              `renaming tab to "${tb.name}"`,
            );
          }
          const spNow = spaceOf(targetSpaceFull);
          if (spNow && (spNow.tabs || []).length > 1) {
            const desiredIndex = spaceExistedBefore
              ? Math.min(Math.max(1, tb.order + 1), spNow.tabs.length)
              : Math.min(i + 1, spNow.tabs.length);
            await stick(
              m,
              () =>
                (spaceOf(targetSpaceFull)?.tabs || []).findIndex((x) => x.id === tb.full) ===
                desiredIndex - 1,
              () => deps.run("tab.move", { id: tb.full, index: desiredIndex }),
              "ordering restored tab",
            );
          }
        }

        await deps.cli(["restore-done", archiveId]);
        deps.setShared(VERSION_KEY, now());

        deps.run("space.select", { id: targetSpaceFull });
        const firstTabFull =
          orderedTabs[0]?.full || (rec.kind === "pane" ? paneOrigTabFull : null);
        if (firstTabFull && tabInfo(firstTabFull)) {
          deps.run("tab.select", { id: firstTabFull });
        }

        return {
          archive: rec,
          cwdFallback: anyCwdFallback,
          summary:
            `已恢复 ${rec.title}` +
            (anyCwdFallback ? "（原目录不存在，已回退至主目录）" : ""),
        };
      } catch (err) {
        await deps
          .cli(["restore-fail", archiveId, "--error", String(err?.message || err)])
          .catch(() => {});
        deps.setShared(VERSION_KEY, now());
        throw err;
      }
    });
  }

  async function reapClosedWatchedPanes(activeAddrs) {
    const groups = new Map(); // `${machine}\0${space_id}\0${tab_id}` -> items
    let stickyDirty = false;

    for (const [addr, meta] of [...watchedPanes.entries()]) {
      if (activeAddrs.has(addr)) continue;
      if (meta.machine && !machineReady(meta.machine)) {
        // Remote machine temporarily offline -> do NOT treat as closed!
        continue;
      }
      const tm = termOf(addr);
      if (tm && tm.state === "live") continue;

      watchedPanes.delete(addr);
      if (handledCloseAddrs.has(addr)) {
        stickyByAddr.delete(addr);
        stickyDirty = true;
        continue;
      }

      const sticky = stickyByAddr.get(addr);
      stickyByAddr.delete(addr);
      stickyDirty = true;

      if (!sticky || !sticky.session_id) {
        continue;
      }

      const gkey = `${meta.machine || ""}\0${meta.space_id}\0${meta.tab_id}`;
      if (!groups.has(gkey)) {
        groups.set(gkey, { meta, terms: [] });
      }
      groups.get(gkey).terms.push({
        tab_id: meta.tab_id,
        tab_name: meta.tab_name,
        tab_named: meta.tab_named,
        tab_order: meta.tab_order,
        pane_key: meta.pane_key,
        cwd: sticky.cwd || meta.cwd || null,
        argv: sticky.argv || null,
        agent: sticky.agent,
        session_id: sticky.session_id || null,
        session_confidence: sticky.session_confidence || "none",
        resume_cmd: sticky.resume_cmd || null,
        transcript_path: sticky.transcript_path || null,
        title: sticky.title || meta.title || "",
      });
    }

    if (stickyDirty) persistSticky();
    if (!groups.size) return;

    let anyCommitted = false;
    for (const { meta, terms } of groups.values()) {
      const stillOpenSpace = spaceOf(fullId(meta.machine, meta.space_id));
      const stillOpenTab = tabInfo(fullId(meta.machine, meta.tab_id));
      const kind = !stillOpenSpace ? "space" : !stillOpenTab ? "tab" : "pane";
      const tabLabel = meta.tab_named ? meta.tab_name : String((meta.tab_order || 0) + 1);
      const title =
        kind === "space"
          ? meta.space_name
          : kind === "tab"
            ? `${meta.space_name} · ${tabLabel}`
            : `${meta.space_name} · ${tabLabel} · ${terms[0].title || terms[0].agent}`;

      try {
        await deps.cli(["commit"], {
          archive: {
            id: `ar${randomHex(12)}`,
            kind,
            machine: meta.machine,
            space_id: meta.space_id,
            space_name: meta.space_name,
            space_named: meta.space_named,
            tab_id: kind === "space" ? null : meta.tab_id,
            tab_name: kind === "space" ? null : meta.tab_name,
            tab_named: kind === "space" ? false : meta.tab_named,
            tab_order: kind === "space" ? null : meta.tab_order,
            title,
            layout_json: {
              tabs: [{ tab_id: meta.tab_id, panes: terms.map((t) => t.pane_key) }],
            },
          },
          terminals: terms,
        });
        anyCommitted = true;
      } catch {}
    }

    if (anyCommitted) {
      deps.setShared(VERSION_KEY, now());
    }
  }

  async function autoArchiveStickyTerminal(meta, sticky) {
    if (!meta || !sticky || !sticky.session_id) return false;
    const tabLabel = meta.tab_named ? meta.tab_name : String((meta.tab_order || 0) + 1);
    const title = meta.tab_named
      ? `${meta.space_name} · ${tabLabel}`
      : `${meta.space_name} · ${sticky.title || tabLabel}`;
    try {
      await deps.cli(["commit"], {
        archive: {
          id: `ar${randomHex(12)}`,
          kind: "tab",
          machine: meta.machine,
          space_id: meta.space_id,
          space_name: meta.space_name,
          space_named: meta.space_named,
          tab_id: meta.tab_id,
          tab_name: meta.tab_name,
          tab_named: meta.tab_named,
          tab_order: meta.tab_order,
          title,
          layout_json: {
            tabs: [{ tab_id: meta.tab_id, panes: [meta.pane_key] }],
          },
        },
        terminals: [
          {
            tab_id: meta.tab_id,
            tab_name: meta.tab_name,
            tab_named: meta.tab_named,
            tab_order: meta.tab_order,
            pane_key: meta.pane_key,
            cwd: sticky.cwd || meta.cwd || null,
            argv: sticky.argv || null,
            agent: sticky.agent,
            session_id: sticky.session_id,
            session_confidence: sticky.session_confidence || "exact",
            resume_cmd: sticky.resume_cmd || null,
            transcript_path: sticky.transcript_path || null,
            title: sticky.title || meta.title || "",
          },
        ],
      });
      return true;
    } catch {
      return false;
    }
  }

  async function syncLiveCache() {
    const allPanes = deps.panes().filter((p) => p.terminal);
    const activeAddrs = new Set();
    const toQueryByMachine = new Map();
    const nextLive = {};
    let stickyDirty = false;
    let versionDirty = false;

    for (const p of allPanes) {
      const addr = p.terminal;
      const tm = termOf(addr);
      if (!tm || tm.state !== "live") continue;
      // A bot resumes its own conversation; it is never an archived session.
      if (tm.labels?.["herdr.bot"]) continue;
      activeAddrs.add(addr);

      const ti = tabInfo(p.tab);
      if (ti) {
        watchedPanes.set(addr, {
          addr,
          machine: ti.space.machine ?? null,
          space_id: localId(ti.space.id),
          space_name: ti.space.name,
          space_named: Boolean(ti.space.named),
          tab_id: localId(ti.tab.id),
          tab_name: ti.tab.named ? ti.tab.name : "",
          tab_named: Boolean(ti.tab.named),
          tab_order: ti.order,
          pane_key: p.pane,
          cwd: p.cwd || ti.space.folder || null,
          title: p.title || "",
        });
      }

      const sig = [
        tm.status || "",
        tm.turn ?? "",
        p.status || "",
        p.app || "",
        p.program?.key || "",
        p.cwd || "",
        p.title || "",
        p.tab,
        p.pane,
      ].join("\0");
      const hit = liveMemo.get(addr);
      const m = machineOf(addr);
      const recheckSticky =
        stickyByAddr.has(addr) && (!m || now() - (hit?.at || 0) >= 6000);
      if (hit && hit.sig === sig && !recheckSticky) {
        nextLive[addr] = hit.entry;
        continue;
      }
      if (!machineReady(m)) continue;
      if (!toQueryByMachine.has(m)) toQueryByMachine.set(m, []);
      toQueryByMachine.get(m).push({ pane: p, sig });
    }

    for (const oldAddr of [...liveMemo.keys()]) {
      if (!activeAddrs.has(oldAddr)) liveMemo.delete(oldAddr);
    }

    for (const [m, entries] of toQueryByMachine.entries()) {
      const hcInfos = [];
      const validEntries = [];
      for (const item of entries) {
        const r = await deps.hc(["get", item.pane.terminal, "--json"]).catch(() => null);
        if (r?.code === 0 && r.stdout) {
          try {
            hcInfos.push(JSON.parse(r.stdout));
            validEntries.push(item);
          } catch {}
        }
      }
      if (!hcInfos.length) continue;
      let resolved;
      try {
        resolved = await deps.resolveTerminals(m, hcInfos);
      } catch {
        continue;
      }
      if (!Array.isArray(resolved)) continue;
      for (let i = 0; i < validEntries.length; i++) {
        const { pane, sig } = validEntries[i];
        const res = resolved[i];
        if (!res) continue;

        // Detect agent session exit inside a still-open shell terminal (e.g. user typed `/exit` in Devin/Claude/OpenCode)
        if ((res.agent === "shell" || !res.agent) && stickyByAddr.has(pane.terminal)) {
          const exitedSticky = stickyByAddr.get(pane.terminal);
          stickyByAddr.delete(pane.terminal);
          stickyDirty = true;
          const meta = watchedPanes.get(pane.terminal);
          if (!handledCloseAddrs.has(pane.terminal) && exitedSticky?.session_id && meta) {
            const ok = await autoArchiveStickyTerminal(meta, exitedSticky);
            if (ok) {
              versionDirty = true;
              if (deps.notify) {
                deps.notify({
                  title: "会话结束，已自动归档至左侧栏",
                  body: `${meta.space_name} · ${exitedSticky.title || exitedSticky.agent}`,
                  level: "info",
                  timeout: 3200,
                });
              }
            }
          }
        } else if (recordSticky(pane.terminal, res)) {
          stickyDirty = true;
        }

        const effectiveSessionId =
          res.session_id ||
          (isCodingAgent(res.agent) ? stickyByAddr.get(pane.terminal)?.session_id || null : null);

        const entry = {
          address: pane.terminal,
          host: hostKey(m),
          agent: res.agent || "shell",
          session_id: effectiveSessionId,
          confidence: res.session_id
            ? res.session_confidence || "none"
            : effectiveSessionId
              ? stickyByAddr.get(pane.terminal)?.session_confidence || "exact"
              : "none",
          cwd: res.cwd || pane.cwd || null,
          tab: pane.tab,
          pane: pane.pane,
          title: res.title || pane.title || "",
        };
        liveMemo.set(pane.terminal, { sig, entry, at: now() });
        nextLive[pane.terminal] = entry;
      }
    }

    if (stickyDirty) persistSticky();
    if (versionDirty) deps.setShared(VERSION_KEY, now());
    await reapClosedWatchedPanes(activeAddrs);

    const serialized = JSON.stringify(nextLive);
    if (serialized !== lastLiveJson) {
      lastLiveJson = serialized;
      deps.setShared(LIVE_KEY, nextLive);
    }
    return nextLive;
  }

  return {
    enqueue,
    planArchive,
    archiveTarget,
    smartClose,
    restoreArchive,
    syncLiveCache,
  };
}
