// Terminal-native Bot runtime.
//
// A Bot is a real Herdr space, a topic chat is a real tab in that space, and
// the agent runs in a real terminal whose cwd is the bot home (so the agent
// loads the managed AGENTS.md / CLAUDE.md itself). Messaging goes through
// Herdr's own `hc send`, which is also how bots talk to each other.

export const BOT_LABEL = "herdr.bot";
export const BOT_CHAT_LABEL = "herdr.bot_chat";
export const BOT_SPACE_LABEL = "herdr.space";
export const BOT_TAB_LABEL = "herdr.tab";

export function botTerminals(terminals, botId) {
  return (terminals || []).filter((t) => t?.labels?.[BOT_LABEL] === botId);
}

export function findBotTerminal(terminals, botId, chatId = null) {
  const mine = botTerminals(terminals, botId);
  if (!mine.length) return null;
  if (chatId) {
    // Exact chat only: never fall back to another topic's terminal (cross-talk).
    const exact = mine.filter((t) => t?.labels?.[BOT_CHAT_LABEL] === chatId);
    return exact.find((t) => t?.state !== "finished") || exact[0] || null;
  }
  return mine.find((t) => t?.state !== "finished") || mine[0] || null;
}

/** Remote machines show ids as `<machine>/<id>`; labels keep the local id. */
export function qualifyId(machine, id) {
  if (!id) return null;
  if (!machine || machine === "local") return id;
  if (String(id).includes("/")) return id;
  return `${machine}/${id}`;
}

export function findSpaceById(spaces, spaceId) {
  if (!spaceId) return null;
  return (spaces || []).find((s) => s.id === spaceId) || null;
}

export function findTabById(space, tabId) {
  if (!space || !tabId) return null;
  return (space.tabs || []).find((t) => t.id === tabId) || null;
}

/**
 * What has to happen to show a chat in a real terminal.
 *
 * - "select"      a live terminal already runs this chat
 * - "create-tab"  the bot's space exists but this chat has no live terminal
 * - "create-space" the bot has no space yet
 */
export function planBotActivation({ bot, chat, terminals, spaces }) {
  const chatId = chat?.id || null;
  const machine = bot?.machine && bot.machine !== "local" ? bot.machine : null;
  const live = findBotTerminal(terminals, bot?.id, chatId);
  if (live) {
    return {
      action: "select",
      address: live.address || null,
      spaceId: qualifyId(machine, live.labels?.[BOT_SPACE_LABEL] || chat?.space_id),
      tabId: qualifyId(machine, live.labels?.[BOT_TAB_LABEL] || chat?.tab_id),
    };
  }
  const space = findSpaceById(spaces, chat?.space_id);
  if (space) {
    return { action: "create-tab", address: null, spaceId: space.id, tabId: null };
  }
  return { action: "create-space", address: null, spaceId: null, tabId: null };
}

export function buildPeersMarkdown(bot, peers) {
  const rows = (peers || [])
    .filter((p) => p && p.id !== bot?.id)
    .map((p) => {
      const where = p.address
        ? `终端 ${p.address}${p.chatTitle ? ` · ${p.chatTitle}` : ""}`
        : p.chatTitle
          ? `未启动 · ${p.chatTitle}`
          : "未启动";
      return `- ${p.name} (${p.id}) — ${where}`;
    });
  return [
    "# Bot 同行目录（系统托管）",
    "",
    "本文件由 Herdr Bots 自动维护，列出其他常驻 Bot 及其当前终端地址。",
    "",
    "## 用法",
    "",
    '- 给其他 Bot 发消息：`hc send <终端地址> "消息"`',
    "- 对方回执形如 `<hc from=\"t7 name\">…</hc>`，读到后按同样方式回复。",
    "- 只有主人明确要求时才主动联系其他 Bot。",
    "",
    "## 当前在线",
    "",
    ...(rows.length ? rows : ["- （暂无其他 Bot 在线）"]),
    "",
  ].join("\n");
}

export function buildPeerSectionMarkdown() {
  return [
    "## Bot 间通信（系统托管）",
    "",
    "- 同目录 `PEERS.md` 列出其他常驻 Bot 的终端地址。",
    '- 用 `hc send <终端地址> "消息"` 给其他 Bot 发消息；回执形如 `<hc from="t7 name">…</hc>`。',
    "- 只有主人明确要求时才主动联系其他 Bot。",
    "",
  ].join("\n");
}

export function createBotRuntime(deps) {
  const localBotCli = () => `${deps.appHome()}/bots/bot`;
  const localDriver = () => `${deps.appHome()}/bots/remote_driver.py`;

  function shQuote(value) {
    const s = String(value ?? "");
    if (!s) return "''";
    return /^[A-Za-z0-9_@%+=:,./-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`;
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

  /** Run an app command through the CLI so we get its structured result back. */
  async function appDo(cmd, args = {}) {
    const argv = ["do", cmd];
    for (const [key, value] of Object.entries(args)) {
      if (value === undefined || value === null) continue;
      argv.push(`--${key}`, typeof value === "string" ? value : JSON.stringify(value));
    }
    const r = await deps.exec("herdr-app", argv, { timeout: 45000 });
    if (r.code !== 0) {
      throw new Error((r.stderr || r.stdout || "").trim() || `herdr-app do ${cmd} exit ${r.code}`);
    }
    const out = String(r.stdout || "").trim();
    return out ? JSON.parse(out) : {};
  }

  async function syncRemoteBotHome(machine, botId) {
    const payload = await runLocalBotCli(["remote-sync-payload", botId]);
    const cmd = `printf %s ${shQuote(JSON.stringify(payload))} | python3 ${shQuote(localDriver())} write-home`;
    const r = await deps.exec("sh", ["-lc", cmd], { on: machine, timeout: 30000 });
    if (r.code !== 0) {
      throw new Error(`同步远端 Bot 目录失败: ${(r.stderr || r.stdout || "").trim()}`);
    }
    return JSON.parse(r.stdout).home;
  }

  function liveAddressFor(bot, chatId) {
    const live = findBotTerminal(deps.terminals(), bot?.id, chatId);
    return live?.address || null;
  }

  async function ensureChatTerminal({ bot, chat }) {
    const live = findBotTerminal(deps.terminals(), bot.id, chat.id);
    if (live) {
      return {
        address: live.address,
        spaceId: live.labels?.[BOT_SPACE_LABEL] || chat.space_id || null,
        tabId: live.labels?.[BOT_TAB_LABEL] || chat.tab_id || null,
        created: false,
      };
    }

    const plan = await runLocalBotCli(["launch", bot.id, "--chat", chat.id, "--json"]);
    const remote = bot.machine && bot.machine !== "local" ? bot.machine : null;
    const home = remote ? await syncRemoteBotHome(remote, bot.id) : plan.home;

    const spaces = deps.spaces() || [];
    // A topic without its own space belongs to the bot's space (if it has one).
    let space = findSpaceById(spaces, chat.space_id);
    if (!space) {
      const sibling = (bot.chats || []).find((c) => c.id !== chat.id && c.space_id);
      space = sibling ? findSpaceById(spaces, sibling.space_id) : null;
    }
    let made;
    if (space) {
      made = await appDo("tab.new", {
        name: chat.title || bot.name,
        space: space.id,
        folder: home,
        argv: plan.argv,
      });
    } else {
      made = await appDo("space.new", {
        name: bot.name,
        tab: chat.title || bot.name,
        folder: home,
        argv: plan.argv,
        machine: remote ?? "",
      });
    }
    if (!made?.terminal) throw new Error("Herdr 没有返回新建终端的地址");

    await deps
      .hc(["label", made.terminal, `${BOT_LABEL}=${bot.id}`, `${BOT_CHAT_LABEL}=${chat.id}`])
      .catch(() => {});

    await runLocalBotCli([
      "bind",
      bot.id,
      "--chat",
      chat.id,
      "--space",
      String(made.space ?? ""),
      "--tab",
      String(made.tab ?? ""),
      "--terminal",
      String(made.terminal ?? ""),
      "--json",
    ]).catch(() => {});

    return {
      address: made.terminal,
      spaceId: made.space ?? null,
      tabId: made.tab ?? null,
      created: true,
    };
  }

  /** Show a chat as a real Herdr terminal (space + tab). */
  async function activateChat({ bot, chat }) {
    const t = await ensureChatTerminal({ bot, chat });
    const machine = bot.machine && bot.machine !== "local" ? bot.machine : null;
    const spaceId = qualifyId(machine, t.spaceId);
    const tabId = qualifyId(machine, t.tabId);
    if (spaceId) deps.run("space.select", { id: spaceId });
    if (tabId) deps.run("tab.select", { id: tabId });
    return { ...t, spaceId, tabId };
  }

  /** Herdr's own message passing: paste the text into the terminal and press enter. */
  async function sendToTerminal(address, text) {
    const body = String(text ?? "").trim();
    if (!address) throw new Error("目标终端不存在");
    if (!body) throw new Error("消息为空");
    const r = await deps.hc(["send", address, body]);
    if (r.code !== 0) {
      throw new Error((r.stderr || r.stdout || "").trim() || `hc send 失败 (${r.code})`);
    }
    return { address, sent: body };
  }

  async function sendToChat({ bot, chat, text }) {
    const live = findBotTerminal(deps.terminals(), bot.id, chat.id);
    if (!live) {
      const made = await ensureChatTerminal({ bot, chat });
      return sendToTerminal(made.address, text);
    }
    return sendToTerminal(live.address, text);
  }

  function collectPeers(bots, selfId) {
    const terminals = deps.terminals() || [];
    return (bots || [])
      .filter((b) => b && b.id !== selfId)
      .map((b) => {
        const chat =
          (b.chats || []).find((c) => c.id === b.active_chat_id) || (b.chats || [])[0] || null;
        const live = findBotTerminal(terminals, b.id, chat?.id);
        return {
          id: b.id,
          name: b.name,
          address: live?.address || null,
          chatTitle: chat?.title || null,
        };
      });
  }

  /** Keep every bot's PEERS.md in sync so agents can message each other. */
  async function syncPeers(bots) {
    const list = bots || [];
    const written = [];
    for (const bot of list) {
      const peers = collectPeers(list, bot.id);
      const body = buildPeersMarkdown(bot, peers);
      const path = `${deps.appHome()}/bots/${bot.id}/PEERS.md`;
      const remote = bot.machine && bot.machine !== "local" ? bot.machine : null;
      try {
        if (remote) {
          const cmd = `printf %s ${shQuote(body)} > ${shQuote(path)}`;
          const r = await deps.exec("sh", ["-lc", cmd], { on: remote, timeout: 15000 });
          if (r.code !== 0) continue;
        } else {
          // writeTextFile is a compare-and-swap: pass the snapshot we read.
          const prev = await deps.readTextFile(path).catch(() => null);
          await deps.writeTextFile(path, body, prev);
        }
        written.push(bot.id);
      } catch {}
    }
    return written;
  }

  return {
    runLocalBotCli,
    appDo,
    ensureChatTerminal,
    activateChat,
    sendToTerminal,
    sendToChat,
    collectPeers,
    syncPeers,
    liveAddressFor,
  };
}
