// Adapter bridging herdr-core, herdr-bot, and scheduler state for mobile clients.
import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { defaultAppHome } from "./config.mjs";

const execFileAsync = promisify(execFile);

const ANSI_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-Z\\-_]/g;

export function stripAnsi(text) {
  return String(text || "").replace(ANSI_RE, "").replace(/\r\n/g, "\n").replace(/\r/g, "");
}

export function detectPromptActions(screenText, status) {
  const clean = stripAnsi(screenText);
  const tail = clean.split("\n").slice(-16).join("\n");
  const actions = [];
  const seen = new Set();

  const push = (label, keys, tone = "default") => {
    const key = `${label}|${keys.join(",")}`;
    if (seen.has(key)) return;
    seen.add(key);
    actions.push({ label, keys, tone });
  };

  if (/do you trust/i.test(tail)) {
    push("信任并继续", ["enter"], "primary");
    push("取消", ["esc"], "danger");
  } else if (/\[\s*y\/n\s*\]|\(\s*y\/n\s*\)|allow\?|approve\?|proceed\?/i.test(tail)) {
    push("允许 (y)", ["y", "enter"], "primary");
    push("拒绝 (n)", ["n", "enter"], "danger");
  } else if (/press enter|hit enter|continue\?/i.test(tail)) {
    push("确认 ↵", ["enter"], "primary");
  }

  // Detect simple numbered options when blocked (e.g. "1. Yes", "2. No").
  if (status === "blocked") {
    const numMatches = [...tail.matchAll(/^\s*[>›*]?\s*([1-4])[.)]\s+(.{2,36})$/gm)];
    if (numMatches.length >= 2) {
      for (const m of numMatches.slice(0, 4)) {
        const digit = m[1];
        const short = m[2].trim().slice(0, 18);
        push(`${digit}. ${short}`, [digit, "enter"], digit === "1" ? "primary" : "default");
      }
    }
    if (actions.length === 0) {
      push("确认 ↵", ["enter"], "primary");
      push("允许 (y)", ["y", "enter"], "default");
      push("拒绝 (n)", ["n", "enter"], "danger");
    }
    push("Esc", ["esc"], "muted");
    push("Ctrl+C", ["ctrl+c"], "danger");
  }

  return actions.slice(0, 6);
}

function defaultFindBin(name, envKey) {
  if (process.env[envKey]) return process.env[envKey];
  const local = path.join(os.homedir(), ".local", "bin", name);
  if (fs.existsSync(local)) return local;
  return name;
}

function folderLabel(cwd) {
  if (!cwd) return "其他";
  const base = path.basename(String(cwd).replace(/\/+$/, ""));
  return base || cwd;
}

const SHELLS = new Set(["zsh", "bash", "sh", "fish", "nu", "dash", "ksh"]);

export function normalizeStatus(raw) {
  if (raw && typeof raw === "object") {
    return {
      state: typeof raw.state === "string" && raw.state ? raw.state : "",
      app: typeof raw.app === "string" ? raw.app : "",
      msg: typeof raw.msg === "string" ? raw.msg : "",
    };
  }
  if (typeof raw === "string" && raw) {
    return { state: raw, app: "", msg: "" };
  }
  return { state: "", app: "", msg: "" };
}

export function extractApp(term) {
  const st = normalizeStatus(term?.status);
  return st.app || term?.foreground?.name || term?.agent || term?.program || "";
}

export function topicOf(title) {
  const s = String(title || "")
    .replace(/^\W*(devin|claude|codex|omp|pi|opencode|oc|antigravity|agy)\s*[:|·-]\s*/i, "")
    .trim();
  return /^(devin|claude code|claude|codex|omp|pi|opencode|antigravity)?$/i.test(s) ? "" : s;
}

export function resolveTerminalTitle(term) {
  if (!term) return "";
  const labels = term.labels || {};
  const botTitle = String(labels["herdr.bot_title"] || "").trim();
  if (botTitle) return botTitle;

  const rawTitle = String(term.title || "").trim();
  const bareShell = SHELLS.has(rawTitle.replace(/^-/, "").toLowerCase());
  if (rawTitle && !bareShell && rawTitle !== term.address) {
    return rawTitle;
  }

  const name = String(term.name || "").trim();
  if (name) return name;

  const app = extractApp(term);
  const where = String(labels.where || term.where || "").trim();
  if (where) {
    if (/\/\s*\d+$/.test(where) && app) return `${app} · ${where}`;
    return where;
  }

  const folder = folderLabel(term.cwd);
  if (folder && folder !== "其他") {
    return app ? `${app} · ${folder}` : folder;
  }
  return term.address || "";
}

export function resolveGroupName(term) {
  const where = String(term?.labels?.where || term?.where || "").trim();
  const idx = where.indexOf(" / ");
  if (idx > 0) return where.slice(0, idx).trim();
  return folderLabel(term?.cwd);
}

export function isInternalTerminal(term) {
  if (!term) return false;
  if (term.name === "sched-engine") return true;
  const labels = term.labels || {};
  if (labels["herdr.space"] || labels["herdr.bot"] || labels["herdr.bot_owner"]) return false;
  return String(term.cwd || "").endsWith("/sched");
}

function cleanPreview(text) {
  return String(text || "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 80);
}

function isBareShellForeground(term) {
  const fg = String(term?.foreground?.name || term?.agent || "").replace(/^-/, "").toLowerCase();
  return SHELLS.has(fg);
}

function readJsonSafe(filePath, fallback) {
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return fallback;
  }
}

export class HerdrAdapter {
  constructor(opts = {}) {
    this.appHome = opts.appHome || defaultAppHome();
    this.herdrCoreBin = opts.herdrCoreBin || defaultFindBin("herdr-core", "HERDR_CORE_BIN");
    this.pythonBin = opts.pythonBin || process.env.PYTHON_BIN || "python3";
    this.botCli = opts.botCli || path.join(this.appHome, "bots", "bot");
    this.execFn = opts.execFn || null;
    this.spawnFn = opts.spawnFn || spawn;
    this.watcher = null;
    this.watcherTimer = null;
    this.watcherStopped = true;
    this.debounceTimer = null;
  }

  async runCmd(bin, args, timeout = 20_000) {
    if (this.execFn) {
      return this.execFn(bin, args, { timeout });
    }
    const env = {
      ...process.env,
      HERDR_APP_HOME: this.appHome,
      PATH: `${path.join(os.homedir(), ".local", "bin")}:/opt/homebrew/bin:/usr/local/bin:${process.env.PATH || "/usr/bin:/bin"}`,
    };
    const { stdout, stderr } = await execFileAsync(bin, args, {
      timeout,
      maxBuffer: 8 * 1024 * 1024,
      env,
    });
    return { stdout: String(stdout || ""), stderr: String(stderr || "") };
  }

  async getTerminalDetail(addr) {
    try {
      const { stdout } = await this.runCmd(this.herdrCoreBin, ["get", String(addr), "--json"], 6_000);
      const parsed = JSON.parse(stdout || "null");
      return parsed && typeof parsed === "object" ? parsed : null;
    } catch {
      return null;
    }
  }

  async listTerminals() {
    let list = [];
    try {
      const { stdout } = await this.runCmd(this.herdrCoreBin, ["ls", "--json"], 10_000);
      const parsed = JSON.parse(stdout || "[]");
      if (Array.isArray(parsed)) list = parsed;
      else if (Array.isArray(parsed?.terminals)) list = parsed.terminals;
    } catch {
      return [];
    }

    // `herdr-core ls --json` omits title, labels, and foreground; enrich live entries in parallel.
    const enriched = await Promise.all(
      list.map(async (entry) => {
        if (!entry || !entry.address) return entry;
        const needsDetail =
          entry.state === "live" && (!entry.labels || entry.title === undefined);
        if (!needsDetail) return entry;
        const detail = await this.getTerminalDetail(entry.address);
        if (!detail) return entry;
        return {
          ...entry,
          ...detail,
          labels: detail.labels || entry.labels || {},
          where: detail.labels?.where || entry.where || "",
        };
      }),
    );
    return enriched;
  }

  async listBotsBundle() {
    if (!fs.existsSync(this.botCli)) return [];
    try {
      const { stdout } = await this.runCmd(this.pythonBin, [this.botCli, "bundle", "--json"], 12_000);
      const parsed = JSON.parse(stdout || "[]");
      if (Array.isArray(parsed)) return parsed;
      if (Array.isArray(parsed?.bots)) return parsed.bots;
      return [];
    } catch {
      return [];
    }
  }

  async listBotEvents(limit = 40) {
    if (!fs.existsSync(this.botCli)) return [];
    try {
      const { stdout } = await this.runCmd(
        this.pythonBin,
        [this.botCli, "events", "--limit", String(limit)],
        10_000,
      );
      const parsed = JSON.parse(stdout || "[]");
      if (Array.isArray(parsed)) return parsed;
      if (Array.isArray(parsed?.events)) return parsed.events;
      return [];
    } catch {
      return [];
    }
  }

  listSchedules() {
    const jobsDoc = readJsonSafe(path.join(this.appHome, "sched", "jobs.json"), { jobs: [] });
    const stateDoc = readJsonSafe(path.join(this.appHome, "sched", "state.json"), {});
    const jobs = Array.isArray(jobsDoc?.jobs) ? jobsDoc.jobs : [];
    const lastRuns = stateDoc?.jobs || stateDoc?.runs || stateDoc || {};
    return jobs.map((job) => {
      const st = lastRuns?.[job.id] || {};
      return {
        id: job.id,
        name: job.name || job.title || job.id,
        cron: job.cron || "",
        enabled: job.enabled !== false,
        botId: job.bot_id || job.bot || "",
        lastStatus: st.status || st.last_status || "",
        lastRunAt: st.last_run_at || st.lastRunAt || st.at || 0,
        lastError: st.error || st.last_error || "",
      };
    });
  }

  async readScreen(addr, lines = 160) {
    const safeLines = Math.max(0, Math.min(1000, Number(lines) || 0));
    let terminal = await this.getTerminalDetail(addr);
    if (!terminal) {
      const terminals = await this.listTerminals();
      terminal = terminals.find((t) => t.address === addr || t.name === addr) || null;
    }
    const { stdout } = await this.runCmd(
      this.herdrCoreBin,
      ["read", String(addr), "--lines", String(safeLines)],
      12_000,
    );
    const raw = String(stdout || "");
    const clean = stripAnsi(raw);
    const statusObj = normalizeStatus(terminal?.status);
    const status = statusObj.state || "idle";
    const quickActions = detectPromptActions(raw, status);
    return {
      addr: terminal?.address || addr,
      terminal: terminal
        ? {
            address: terminal.address,
            name: terminal.name || "",
            title: resolveTerminalTitle(terminal),
            cwd: terminal.cwd || "",
            status,
            statusMsg: statusObj.msg,
            app: extractApp(terminal),
            labels: terminal.labels || {},
            where: terminal.labels?.where || terminal.where || "",
          }
        : null,
      raw,
      clean,
      lines: clean.split("\n"),
      quickActions,
      updatedAt: Date.now(),
    };
  }

  async getSnapshot() {
    const [terminals, rawBots, events] = await Promise.all([
      this.listTerminals(),
      this.listBotsBundle(),
      this.listBotEvents(40),
    ]);
    const schedules = this.listSchedules();

    const byAddress = new Map();
    const botTermsById = new Map();
    const sideTasksByOwner = new Map();
    const projectTerminals = [];

    for (const term of terminals) {
      const addr = term.address || "";
      if (!addr) continue;
      byAddress.set(addr, term);
      const labels = term.labels || {};
      const botId = labels["herdr.bot"];
      const ownerId = labels["herdr.bot_owner"];
      const statusObj = normalizeStatus(term.status);
      const app = extractApp(term);

      if (botId) {
        if (!botTermsById.has(botId)) botTermsById.set(botId, []);
        botTermsById.get(botId).push(term);
      } else if (ownerId) {
        if (!sideTasksByOwner.has(ownerId)) sideTasksByOwner.set(ownerId, []);
        sideTasksByOwner.get(ownerId).push({
          address: addr,
          ownerId,
          title: resolveTerminalTitle(term),
          cwd: term.cwd || "",
          status: statusObj.state || labels["herdr.bot_state"] || "idle",
          statusMsg: statusObj.msg,
          app,
          updatedAt: term.status_ms || term.updated_at || term.updatedAt || 0,
        });
      } else if (!isInternalTerminal(term)) {
        projectTerminals.push({
          address: addr,
          name: term.name || "",
          title: resolveTerminalTitle(term),
          cwd: term.cwd || "",
          group: resolveGroupName(term),
          status: statusObj.state || "idle",
          statusMsg: statusObj.msg,
          app,
          where: labels.where || term.where || "",
          labels,
        });
      }
    }

    const bots = rawBots.map((bot) => {
      const candidates = botTermsById.get(bot.id) || [];
      const term =
        candidates.find((t) => {
          const chat = t.labels?.["herdr.bot_chat"];
          return !chat || chat === `home-${bot.id}`;
        }) ||
        candidates[0] ||
        null;
      const tasks = sideTasksByOwner.get(bot.id) || [];
      const botSchedules = schedules.filter((s) => s.botId === bot.id && s.enabled);
      const unreadEvents = events.filter((e) => (e.bot_id === bot.id || e.to_bot === bot.id) && !e.read).length;

      const statusObj = normalizeStatus(term?.status);
      const leftToShell = Boolean(term && !statusObj.state && isBareShellForeground(term));
      let status = !term ? "offline" : statusObj.state || "idle";
      if (tasks.some((k) => k.status === "blocked")) status = "blocked";
      else if (status === "idle" && tasks.some((k) => k.status === "working")) status = "working";

      const termTopic = topicOf(term?.title);
      const activeChatTitle = String(bot.active_chat?.title || "").trim();
      const preview = cleanPreview(
        bot.active_chat?.last_preview ||
          (Array.isArray(bot.chats) ? bot.chats.find((c) => c.is_home)?.last_preview : "") ||
          "",
      );

      return {
        id: bot.id,
        name: bot.name || bot.id,
        role: bot.role || bot.template || "",
        agent: bot.agent || "opencode",
        model: bot.model || "",
        color: bot.color || "#60A5FA",
        avatar: bot.avatar || "",
        status,
        statusMsg: leftToShell ? "终端空闲" : statusObj.msg,
        topic: termTopic || (activeChatTitle !== "主对话" ? activeChatTitle : ""),
        preview,
        where: term?.labels?.where || term?.where || "",
        online: Boolean(term),
        address: term?.address || "",
        cwd: term?.cwd || bot.cwd || "",
        tasks,
        taskCount: tasks.length,
        scheduleCount: botSchedules.length,
        unreadEvents,
      };
    });

    const botById = new Map(bots.map((b) => [b.id, b]));
    const needsYou = [];

    // 1. Unanswered blocked Bot decisions
    for (const ev of events) {
      if (ev.state === "blocked" && !ev.answered_at && !ev.answer && ev.id !== undefined) {
        const bot = botById.get(ev.bot_id || ev.from_bot);
        needsYou.push({
          id: `decision:${ev.id}`,
          kind: "decision",
          logId: ev.id,
          botId: bot?.id || ev.bot_id || "",
          botName: bot?.name || ev.bot_name || ev.bot_id || "Bot",
          botColor: bot?.color || "#F87171",
          title: ev.title || "等待你决定",
          summary: String(ev.summary || ev.message || ev.text || "").slice(0, 400),
          options: Array.isArray(ev.options) ? ev.options : [],
          at: ev.created_at || ev.at || 0,
        });
      }
    }

    // 2. Blocked live terminals (fetch tail screen to show exact prompt)
    const blockedTerms = terminals.filter((t) => normalizeStatus(t.status).state === "blocked").slice(0, 8);
    await Promise.all(
      blockedTerms.map(async (term) => {
        const addr = term.address;
        const labels = term.labels || {};
        const botId = labels["herdr.bot"] || labels["herdr.bot_owner"] || "";
        const bot = botById.get(botId);
        let tail = "";
        let quickActions = detectPromptActions("", "blocked");
        try {
          const { stdout } = await this.runCmd(this.herdrCoreBin, ["read", addr, "--lines", "0"], 5000);
          const clean = stripAnsi(stdout);
          tail = clean
            .split("\n")
            .filter((l) => l.trim().length > 0)
            .slice(-6)
            .join("\n");
          quickActions = detectPromptActions(stdout, "blocked");
        } catch {
          // Leave tail empty if read fails.
        }
        needsYou.push({
          id: `terminal:${addr}`,
          kind: "terminal_blocked",
          address: addr,
          botId: bot?.id || "",
          botName: bot?.name || "",
          botColor: bot?.color || "#F87171",
          title: resolveTerminalTitle(term),
          cwd: term.cwd || "",
          summary: tail || "终端等待你的确认或输入",
          quickActions,
          at: term.status_ms || term.updated_at || Date.now(),
        });
      }),
    );

    // 3. Recent failed scheduled jobs
    for (const s of schedules) {
      if (s.enabled && String(s.lastStatus).toLowerCase() === "failed") {
        needsYou.push({
          id: `sched:${s.id}`,
          kind: "sched_failed",
          scheduleId: s.id,
          title: `定时任务失败：${s.name}`,
          summary: s.lastError || "上次执行异常",
          at: s.lastRunAt || 0,
        });
      }
    }

    // Group project terminals by folder label
    const groupMap = new Map();
    for (const pt of projectTerminals) {
      if (!groupMap.has(pt.group)) groupMap.set(pt.group, []);
      groupMap.get(pt.group).push(pt);
    }
    const groups = [...groupMap.entries()].map(([name, items]) => ({ name, items }));

    return {
      ts: Date.now(),
      hostName: os.hostname(),
      needsYou,
      bots,
      terminals: projectTerminals,
      groups,
      events,
      schedules,
    };
  }

  async sendToBot(botId, text) {
    const cleanText = String(text || "").trim();
    if (!cleanText) throw new Error("消息内容不能为空");
    const terminals = await this.listTerminals();
    let target = terminals.find((t) => t.labels?.["herdr.bot"] === botId);
    let addr = target?.address || "";

    if (!addr) {
      const { stdout } = await this.runCmd(this.pythonBin, [this.botCli, "open", String(botId)], 45_000);
      try {
        const res = JSON.parse(stdout || "{}");
        addr = res.terminal || res.address || "";
      } catch {
        // Fallback re-query below.
      }
      if (!addr) {
        const refreshed = await this.listTerminals();
        addr = refreshed.find((t) => t.labels?.["herdr.bot"] === botId)?.address || "";
      }
    }

    if (!addr) throw new Error(`无法打开 Bot：${botId}`);
    await this.runCmd(this.herdrCoreBin, ["send", addr, cleanText], 30_000);
    return { ok: true, botId, address: addr };
  }

  async spawnSideTask(botId, { title, task, cwd, agent, model, notifyOwner = true } = {}) {
    if (!title || !String(title).trim()) throw new Error("支线标题不能为空");
    if (!task || !String(task).trim()) throw new Error("支线任务不能为空");
    const args = [this.botCli, "spawn", "--owner", String(botId), "--title", String(title).trim()];
    if (cwd) args.push("--cwd", String(cwd));
    if (agent) args.push("--agent", String(agent));
    if (model) args.push("--model", String(model));
    if (notifyOwner === false) args.push("--no-notify");
    args.push(String(task).trim());
    const { stdout } = await this.runCmd(this.pythonBin, args, 45_000);
    try {
      return JSON.parse(stdout || "{}");
    } catch {
      return { ok: true, output: stdout.trim() };
    }
  }

  async answerDecision(logId, text) {
    const cleanText = String(text || "").trim();
    if (!cleanText) throw new Error("回复内容不能为空");
    const { stdout } = await this.runCmd(
      this.pythonBin,
      [this.botCli, "answer", String(logId), cleanText],
      30_000,
    );
    try {
      return JSON.parse(stdout || "{}");
    } catch {
      return { ok: true, output: stdout.trim() };
    }
  }

  async sendTerminal(addr, text) {
    const cleanText = String(text || "");
    if (!cleanText.trim()) throw new Error("输入内容不能为空");
    await this.runCmd(this.herdrCoreBin, ["send", String(addr), cleanText], 30_000);
    return { ok: true, address: addr };
  }

  async sendKeys(addr, keys) {
    const list = Array.isArray(keys) ? keys.map((k) => String(k)).filter(Boolean) : [];
    if (list.length === 0) throw new Error("按键列表不能为空");
    await this.runCmd(this.herdrCoreBin, ["keys", String(addr), ...list], 15_000);
    return { ok: true, address: addr, keys: list };
  }

  async interruptTerminal(addr) {
    const { stdout } = await this.runCmd(this.herdrCoreBin, ["interrupt", String(addr)], 15_000);
    return { ok: true, address: addr, output: stdout.trim() };
  }

  async stopTask(addr, kill = false) {
    const args = [this.botCli, "stop", String(addr)];
    if (kill) args.push("--kill");
    const { stdout } = await this.runCmd(this.pythonBin, args, 20_000);
    try {
      return JSON.parse(stdout || "{}");
    } catch {
      return { ok: true, address: addr, output: stdout.trim() };
    }
  }

  startWatcher(onChange) {
    this.watcherStopped = false;
    const launch = () => {
      if (this.watcherStopped) return;
      let child;
      try {
        child = this.spawnFn(this.herdrCoreBin, ["events", "--json"], {
          stdio: ["ignore", "pipe", "ignore"],
          env: {
            ...process.env,
            HERDR_APP_HOME: this.appHome,
            PATH: `${path.join(os.homedir(), ".local", "bin")}:/opt/homebrew/bin:/usr/local/bin:${process.env.PATH || "/usr/bin:/bin"}`,
          },
        });
      } catch {
        this.watcherTimer = setTimeout(launch, 3000);
        this.watcherTimer.unref?.();
        return;
      }
      this.watcher = child;
      let leftover = "";

      child.stdout?.on("data", (chunk) => {
        leftover += String(chunk);
        const lines = leftover.split("\n");
        leftover = lines.pop() || "";
        let lastEvent = null;
        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed) continue;
          try {
            lastEvent = JSON.parse(trimmed);
          } catch {
            lastEvent = { raw: trimmed };
          }
        }
        if (lastEvent) {
          clearTimeout(this.debounceTimer);
          this.debounceTimer = setTimeout(() => {
            try {
              onChange(lastEvent);
            } catch {
              // Ignore listener errors.
            }
          }, 150);
          this.debounceTimer.unref?.();
        }
      });

      const respawn = () => {
        if (this.watcher === child) this.watcher = null;
        if (!this.watcherStopped) {
          clearTimeout(this.watcherTimer);
          this.watcherTimer = setTimeout(launch, 3000);
          this.watcherTimer.unref?.();
        }
      };

      child.on("exit", respawn);
      child.on("error", respawn);
    };

    launch();
  }

  spawnCoreConnect(session = "") {
    const args = ["connect"];
    if (session) args.push("--session", String(session));
    const env = {
      ...process.env,
      HERDR_APP_HOME: this.appHome,
      PATH: `${path.join(os.homedir(), ".local", "bin")}:/opt/homebrew/bin:/usr/local/bin:${process.env.PATH || "/usr/bin:/bin"}`,
    };
    return this.spawnFn(this.herdrCoreBin, args, {
      stdio: ["pipe", "pipe", "pipe"],
      env,
    });
  }

  stopWatcher() {
    this.watcherStopped = true;
    clearTimeout(this.watcherTimer);
    clearTimeout(this.debounceTimer);
    this.watcherTimer = null;
    this.debounceTimer = null;
    if (this.watcher) {
      try {
        this.watcher.kill();
      } catch {
        // Ignore kill errors.
      }
      this.watcher = null;
    }
  }
}
