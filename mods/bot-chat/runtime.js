// Cross-machine Bot process launcher, remote script/persona sync, message sender,
// and blocked-permission inspector (dependency-injected for clean testing).

export const DRIVER_SYNC_KEY = "bots.remote_driver.sha";
export const BOTS_SPACES_KEY = "bots.spaces";

export function shQuote(value) {
  const s = String(value ?? "");
  if (!s) return "''";
  return /^[A-Za-z0-9_@%+=:,./-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`;
}

export function randomHex(len = 12) {
  let out = "";
  for (let i = 0; i < len; i++) {
    out += "0123456789abcdef"[Math.floor(Math.random() * 16)];
  }
  return out;
}

export function buildBotShellCommand(launchArgv) {
  const argv = Array.isArray(launchArgv) && launchArgv.length ? launchArgv : ["opencode"];
  const first = String(argv[0]);
  const parts = first.includes("/") ? argv.map(shQuote) : ["command", ...argv.map(shQuote)];
  const inner = `${parts.join(" ")}; exec "$sh_bin" -l`;
  return ["sh", "-lc", `sh_bin="\${SHELL:-/bin/zsh}"; exec "$sh_bin" -lic ${shQuote(inner)}`];
}

export function buildBotHcRunArgs({
  machine = null,
  terminalName,
  cwd,
  botId,
  chatId,
  hiddenSpaceLocal,
  launchArgv,
}) {
  const m = machine && machine !== "local" ? machine : null;
  const wrapped = buildBotShellCommand(launchArgv);
  return [
    "run",
    "--bg",
    "--json",
    "--keep",
    "--no-parent",
    "--no-notify",
    ...(m ? ["--on", m] : []),
    ...(terminalName ? ["--name", terminalName] : []),
    ...(cwd ? ["--cwd", cwd] : []),
    "--label",
    `herdr.bot=${botId}`,
    "--label",
    `herdr.bot_chat=${chatId}`,
    ...(hiddenSpaceLocal ? ["--label", `herdr.space=${hiddenSpaceLocal}`] : []),
    "--",
    ...wrapped,
  ];
}

const REMOTE_DRIVER_EXPR = '"$HOME/.config/herdr-app/bots/remote_driver.py"';

export async function cleanupChatTerminals(botId, chatId, termList, hcFn) {
  const matches = (termList || []).filter(
    (tm) =>
      tm?.state === "live" &&
      tm?.labels?.["herdr.bot"] === botId &&
      (!chatId || tm?.labels?.["herdr.bot_chat"] === chatId),
  );
  for (const tm of matches) {
    await hcFn(["kill", tm.address]).catch(() => {});
    await hcFn(["rm", tm.address]).catch(() => {});
  }
}

export function createBotRuntime(deps) {
  const localBotCli = () => `${deps.appHome()}/bots/bot`;
  const localDriver = () => `${deps.appHome()}/bots/remote_driver.py`;

  const localId = (id) =>
    id && String(id).includes("/") ? String(id).split("/").slice(1).join("/") : String(id || "");
  const fullId = (m, id) => (m ? `${m}/${localId(id)}` : localId(id));

  function isMachineOnline(machine) {
    if (!machine || machine === "local") return true;
    const entry = (deps.machines() || []).find((m) => m.name === machine);
    return Boolean(entry && entry.layout === "ready");
  }

  async function runLocalBotCli(subargs, stdinText = null) {
    const argvPart = ["python3", localBotCli(), ...subargs].map(shQuote).join(" ");
    const cmd =
      stdinText !== null ? `printf %s ${shQuote(stdinText)} | ${argvPart}` : argvPart;
    const r = await deps.exec("sh", ["-lc", cmd], { timeout: 25000 });
    if (r.code !== 0) {
      throw new Error((r.stderr || r.stdout || "").trim() || `herdr-bot exit ${r.code}`);
    }
    const out = String(r.stdout || "").trim();
    return out ? JSON.parse(out) : {};
  }

  async function ensureRemoteDriver(machine) {
    if (!machine || machine === "local") return;
    const drv = localDriver();
    const hRes = await deps
      .exec("sh", ["-lc", `(shasum -a 256 ${shQuote(drv)} 2>/dev/null || sha256sum ${shQuote(drv)}) | awk '{print $1}'`])
      .catch(() => null);
    const hash = String(hRes?.stdout || "").trim();
    if (!hash) return;

    const synced = deps.shared(DRIVER_SYNC_KEY) || {};
    if (synced[machine] === hash) return;

    const remoteHashRes = await deps
      .exec(
        "sh",
        [
          "-lc",
          `f=${REMOTE_DRIVER_EXPR}; test -f "$f" && (shasum -a 256 "$f" 2>/dev/null || sha256sum "$f") | awk '{print $1}' || true`,
        ],
        { on: machine },
      )
      .catch(() => null);
    if (String(remoteHashRes?.stdout || "").trim() === hash) {
      deps.setShared(DRIVER_SYNC_KEY, { ...synced, [machine]: hash });
      return;
    }

    const b64 = await deps.exec("base64", ["-i", drv]).catch(() => null);
    const payload = String(b64?.stdout || "").replace(/\s+/g, "");
    if (!payload) return;

    const writeCmd = `mkdir -p "$(dirname ${REMOTE_DRIVER_EXPR})" && printf %s ${shQuote(payload)} | (base64 -d 2>/dev/null || base64 -D) > ${REMOTE_DRIVER_EXPR}.tmp && mv ${REMOTE_DRIVER_EXPR}.tmp ${REMOTE_DRIVER_EXPR}`;
    const wr = await deps.exec("sh", ["-lc", writeCmd], { on: machine, timeout: 60000 });
    if (wr.code === 0) {
      deps.setShared(DRIVER_SYNC_KEY, { ...(deps.shared(DRIVER_SYNC_KEY) || {}), [machine]: hash });
    }
  }

  async function syncRemoteBotHome(machine, botId) {
    await ensureRemoteDriver(machine);
    const syncPayload = await runLocalBotCli(["remote-sync-payload", botId]);
    const cmd = `printf %s ${shQuote(JSON.stringify(syncPayload))} | python3 ${REMOTE_DRIVER_EXPR} write-home`;
    const r = await deps.exec("sh", ["-lc", cmd], { on: machine, timeout: 30000 });
    if (r.code !== 0) {
      throw new Error(`同步远端 Bot 目录失败: ${(r.stderr || r.stdout || "").trim()}`);
    }
    return JSON.parse(r.stdout).home;
  }

  function resolveHiddenSpaceLocal(machine) {
    const key = machine && machine !== "local" ? machine : "local";
    const map = { ...(deps.shared(BOTS_SPACES_KEY) || {}) };
    const existingFull = map[key];
    if (existingFull) {
      return localId(existingFull);
    }
    const mintedLocal = `sp${randomHex(12)}`;
    map[key] = fullId(machine, mintedLocal);
    deps.setShared(BOTS_SPACES_KEY, map);
    return mintedLocal;
  }

  function settleHiddenSpaceAndTab(machine, spaceLocal, addr) {
    const fullSpace = fullId(machine, spaceLocal);
    const sp = (deps.spaces() || []).find((s) => s.id === fullSpace);
    if (sp && sp.name !== "__herdr_bots__") {
      deps.run("space.rename", { id: fullSpace, name: "__herdr_bots__" });
    }
    const tm = (deps.terminals() || []).find((t) => t.address === addr);
    const tbLocal = tm?.labels?.["herdr.tab"];
    if (tbLocal) {
      const fullTab = fullId(machine, tbLocal);
      deps.run("tab.settle", { id: fullTab });
    }
  }

  function findLiveChatTerminal(bot, chatId) {
    const m = bot?.machine && bot.machine !== "local" ? bot.machine : null;
    return (
      (deps.terminals() || []).find(
        (t) =>
          t?.state === "live" &&
          t?.labels?.["herdr.bot"] === bot?.id &&
          t?.labels?.["herdr.bot_chat"] === chatId &&
          (m ? String(t.address || "").startsWith(`${m}/`) : !String(t.address || "").includes("/")),
      ) || null
    );
  }

  async function ensureChatTerminal({ bot, chat, botHome, launchArgv, personaUpdated = false }) {
    const m = bot?.machine && bot.machine !== "local" ? bot.machine : null;
    if (!isMachineOnline(m)) {
      throw new Error(`远端机器 ${m} 当前离线，连接恢复后即可发送消息`);
    }
    const live = findLiveChatTerminal(bot, chat.id);
    if (live) {
      if (m && personaUpdated) {
        await syncRemoteBotHome(m, bot.id);
      }
      return { address: live.address, spawned: false };
    }

    const targetCwd = m ? await syncRemoteBotHome(m, bot.id) : botHome;
    const spaceLocal = resolveHiddenSpaceLocal(m);
    const staleRef = m ? `${m}/${chat.terminal_name}` : chat.terminal_name;
    await deps.hc(["rm", staleRef]).catch(() => {});

    const runArgs = buildBotHcRunArgs({
      machine: m,
      terminalName: chat.terminal_name,
      cwd: targetCwd,
      botId: bot.id,
      chatId: chat.id,
      hiddenSpaceLocal: spaceLocal,
      launchArgv,
    });
    const r = await deps.hc(runArgs);
    if (r.code !== 0) {
      throw new Error(`启动 Bot 终端失败: ${(r.stderr || r.stdout || "").trim()}`);
    }
    const addr = JSON.parse(r.stdout).address;

    // Wait briefly for the agent TUI to attach & report status before typing
    for (let i = 0; i < 16; i++) {
      await deps.sleep(200);
      const cur = (deps.terminals() || []).find((t) => t.address === addr);
      if (cur?.status) break;
    }
    settleHiddenSpaceAndTab(m, spaceLocal, addr);
    return { address: addr, spawned: true };
  }

  async function sendTurn(botId, chatId, userText) {
    const prep = await runLocalBotCli(
      ["prepare-send", botId, ...(chatId ? ["--chat", chatId] : []), "--json"],
      userText,
    );
    const { address, spawned } = await ensureChatTerminal({
      bot: prep.bot,
      chat: prep.chat,
      botHome: prep.bot_home,
      launchArgv: prep.launch_argv,
      personaUpdated: Boolean(prep.persona_updated),
    });
    if (spawned) {
      await deps.sleep(450);
    }
    const s = await deps.hc(["send", address, prep.payload]);
    if (s.code !== 0) {
      throw new Error(`发送消息失败: ${(s.stderr || s.stdout || "").trim()}`);
    }
    if (prep.persona_shas?.soul_sha && prep.persona_shas?.memory_sha) {
      await runLocalBotCli([
        "commit-persona-diff",
        prep.chat.id,
        "--soul-sha",
        prep.persona_shas.soul_sha,
        "--memory-sha",
        prep.persona_shas.memory_sha,
      ]).catch(() => {});
    }
    return { address, chat: prep.chat, personaUpdated: prep.persona_updated };
  }

  async function pollChatState(bot, chat) {
    const m = bot?.machine && bot.machine !== "local" ? bot.machine : null;
    if (m && !isMachineOnline(m)) {
      return { offline: true, messages: null, blockedAsk: null, terminalAddr: null };
    }

    let txResult;
    if (!m) {
      txResult = await runLocalBotCli(["local-transcript", bot.id, "--chat", chat.id]);
    } else {
      await ensureRemoteDriver(m);
      const otherSids = (bot.chats || [])
        .filter((c) => c.id !== chat.id && c.session_id)
        .map((c) => c.session_id);
      const req = {
        bot_id: bot.id,
        agent: chat.agent,
        session_id: chat.session_id,
        transcript_ref: chat.transcript_ref,
        exclude_sids: otherSids,
      };
      const cmd = `printf %s ${shQuote(JSON.stringify(req))} | python3 ${REMOTE_DRIVER_EXPR} transcript`;
      const r = await deps.exec("sh", ["-lc", cmd], { on: m, timeout: 30000 });
      if (r.code !== 0) {
        throw new Error((r.stderr || r.stdout || "").trim() || `remote transcript exit ${r.code}`);
      }
      txResult = JSON.parse(r.stdout);
      await runLocalBotCli(["record-transcript", chat.id], JSON.stringify(txResult)).catch(
        () => {},
      );
    }

    const live = findLiveChatTerminal(bot, chat.id);
    const agInfo = live ? (deps.agents() || []).find((a) => a.address === live.address) : null;
    const liveStatus = agInfo?.status || null;
    let blockedAsk = null;

    if (live && liveStatus === "blocked") {
      const scr = await deps.hc(["read", live.address]).catch(() => null);
      if (scr?.code === 0 && scr.stdout) {
        const askCmd = `printf %s ${shQuote(scr.stdout)} | python3 ${shQuote(localDriver())} inspect-ask`;
        const ar = await deps.exec("sh", ["-lc", askCmd], { timeout: 8000 }).catch(() => null);
        if (ar?.code === 0 && ar.stdout) {
          try {
            blockedAsk = JSON.parse(ar.stdout);
          } catch {}
        }
      }
    }

    return {
      offline: false,
      terminalAddr: live?.address || null,
      liveStatus,
      messages: Array.isArray(txResult?.messages) ? txResult.messages : [],
      sessionId: txResult?.session_id || chat.session_id || null,
      lastPreview: txResult?.last_preview || "",
      blockedAsk,
    };
  }

  async function answerBlockedPrompt(terminalAddr, askId, targetIdx) {
    if (!terminalAddr || targetIdx == null) return false;
    for (let step = 0; step < 10; step++) {
      const scr = await deps.hc(["read", terminalAddr]).catch(() => null);
      if (!scr || scr.code !== 0) return false;
      const askCmd = `printf %s ${shQuote(scr.stdout)} | python3 ${shQuote(localDriver())} inspect-ask`;
      const ar = await deps.exec("sh", ["-lc", askCmd], { timeout: 8000 }).catch(() => null);
      if (!ar || ar.code !== 0) return false;
      const cur = JSON.parse(ar.stdout || "null");
      if (!cur || cur.id !== askId || cur.cursor == null) return false;
      if (cur.cursor === targetIdx) {
        const pr = await deps.hc(["keys", terminalAddr, "enter"]);
        return pr.code === 0;
      }
      const key = cur.cursor < targetIdx ? "down" : "up";
      await deps.hc(["keys", terminalAddr, key]);
      await deps.sleep(160);
    }
    return false;
  }

  return {
    runLocalBotCli,
    findLiveChatTerminal,
    ensureChatTerminal,
    sendTurn,
    pollChatState,
    answerBlockedPrompt,
    isMachineOnline,
  };
}
