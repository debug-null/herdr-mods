# Herdr 历史存档与会话归档设计

## 意图与原因

`herdr-mods` 当前已经具备 `mods/history`（跨机索引 Claude Code、Codex、Pi、Cursor、OpenCode、Antigravity、Devin 的历史 transcript，支持时间分组、置顶、对话内搜索与复制恢复命令），但缺少真正的**会话归档（Archive）**与**生命周期状态**能力：

- Herdr 原生（`herdr-app 0.1.21` / `herdr 0.9.1`）仅在重启时恢复当时仍存活的终端；一旦用户为了释放内存或清理工作区而关闭 Tab / Space，就没有内置归档与恢复入口。
- `mods/history` 仅扫描磁盘上的 Agent transcript，无法区分会话是「运行中」「已归档」「已结束」还是「已删除隐藏」，也无法保存原启动参数（`--model`、权限参数等）、Tab / Space 元数据或退出原因。
- 实测本机与远端 `mac-mini` 运行环境（`herdr-core 0.1.23`）确认，主流活跃 Agent 均可实现**确定性、零猜测的 `session_id` 解析**，且 `herdr-core` 原生支持 `hc events` 实时事件流，因此可以一次性把归档架构做扎实，而不是退而求其次做启发式匹配。

## 目标

- **精确归档与恢复**：支持归档 Space、Tab 或单个 Pane，真正终止底层终端进程以释放内存；恢复时在原机器、原目录重建终端并携带清洗后的原参数精确 `--resume` 原会话，保留原 Space / Tab 名称与顺序（尽量保留分屏拓扑）。
- **零丢会话的安全事务**：使用租约锁 + SQLite 单事务落盘 + append-only 审计流水，确保「先完整落盘、后关闭终端」；恢复具备幂等性，中途失败重试不会双开终端。
- **统一生命周期与墓碑（Tombstone）**：在 `mods/history` 中统一展示并筛选「全部 / 运行中 / 已归档 / 已结束」，支持永久隐藏（Tombstone）已结束或丢弃的历史会话，防止重扫复现。
- **跨机一致**：本机与 `mac-mini` 等 SSH 远端共用同一套解析脚本与数据结构，复用 `mods/history` 现有的 `ensureRemoteScript` 同步模式。
- **为后续演进留好同库底座**：同一 SQLite 数据库可直接承接 M2 的 `hc events` 后台生命周期监听和 M3 的 FTS5 跨会话全文搜索与摘要。

## 非目标

- 本设计不包含 Herdr Bot、多 Bot 群聊、外部 IM 桥接（Slack / Telegram / 飞书）或看板联动改造。
- 不保存和回放终端 scrollback 屏幕缓冲内容，不持久化运行中的非 Agent 进程（dev server、构建任务、未提交输入等）。
- 不修改 Herdr 宿主二进制或依赖未安装的外部运行时（不引入 npm 构建链或 Rust 编译链，仅使用 macOS 自带 `python3` + 内置 `sqlite3`/FTS5）。
- 不删除 Agent 自己磁盘上的原始 transcript 文件（`discard` / 隐藏只写本地墓碑）。
- 不实现自动闲置 N 天 sweep 归档（留待后续评估，避免误杀长跑任务）。

## 反目标

- **绝不能出现「终端已关闭但归档记录未落盘」**。
- **绝不能用 `mtime` 猜测静默伪装成精确 `session_id`**；无法确定性解析时必须显式标注 `session_confidence = "inferred"` 或 `"none"`。
- **绝不能在恢复中途失败重试时重复拉起同一个终端/会话**。
- **绝不能污染左侧 `Spaces` 列表**（不创建灰色 `archived` 占位空间和 `sleep 300` 占位进程）。

## 约束

- 宿主环境：`herdr-app 0.1.21`、`herdr-core 0.1.23`（注意 `hc` 不在默认 shell `PATH` 中，位于 `/Users/user/.local/share/herdr-core/current/Contents/MacOS/herdr-core`；Mod JS 统一通过 `import { hc } from "herdr"` 调用，Python CLI/watcher 通过 `HC_BIN` 环境变量或已知路径定位）。
- 运行时约束：`readTextFile` 存在 1 MiB 上限，因此持久化状态、审计流水和后续全文索引均落盘 SQLite，不放在 `shared.json` 或超大 JSONL 中。`shared()` 仅存放租约锁 `archive.lock`、变更版本号 `archive.version`（用于跨 Mod 触发刷新）和轻量活跃会话缓存 `archive.live`（`{ [addr]: { agent, session_id, cwd, tab, pane } }`）。
- `hc ls` vs `hc get` 约束：实测 `terminals()`（对齐 `hc ls --json`）**不含 `records` 和 `foreground.pid`**，只有 `hc get <addr> --json` 才返回完整字段。因此「运行中」会话映射必须在后台增量解析并写入 `shared("archive.live")`，禁止在渲染路径同步猜测或阻塞调用。
- 键位约束：`keys.json` 中 `cmd-d` 已被 `pane.split:right` 占用，归档快捷键避开冲突键（采用 `cmd-shift-a` / `cmd-alt-shift-a`）。
- 仓库边界：只新增/修改与历史归档直接相关的文件，不触碰工作树里已有的其他未提交改动。

## 本机实测事实（架构依据）

基于对本机与 `mac-mini` 实时终端执行 `hc get <addr> --json` 与本地文件检查：

1. **OpenCode**（实测 `t3t`）：`hc get` 返回的 `records` 对象键名即为精确 session ID（如 `ses_d53937010ffer05siS8fItOaR1`）。
2. **Claude Code**：`~/.claude/sessions/<fg.pid>.json` 包含精确 `sessionId`、`cwd`、`name`、`status`，并可校验 `~/.claude/projects/*/<sessionId>.jsonl` 是否存在。
3. **Devin**（实测 `t3v`，`fg.pid = 4388`）：`hc get` 不含 `records`，但子进程 `PPID = 4388`（`PID 4414`，`devin acp --process-model=in-process`）会写入 `~/.local/share/devin/cli/session_locks/<slug>.lock`（内容为 `4414`），`<slug>` 精确对应 `~/.local/share/devin/cli/transcripts/<slug>.json` 与 `devin --resume <slug>`。此方式完全避开扫描 2.4 GB 的 `sessions.db`。
4. **omp**（实测 `mac-mini/t1x`）：`hc get` 的 `labels` 包含 `alma.session`（如 `"omp:id:01a2abd0-0e65-762c-b93e-9871c912a2c6"`）。
5. **herdr-core 布局同步信号**：`labels.where`（如 `"herdr-mods / 1"`）反映 `herdr-app` 已保存的最新布局状态，可用于恢复流程的 `settle()` 等待。
6. **herdr-core 事件流**：`hc events` 原生支持实时订阅终端变更（供 M2 watcher 使用）。

## 实现方案

### 备选方案对比

1. **方案 A（未选）：照搬 `yigitkonur/herdr-archive`（`records.json` + `log.jsonl` + 左侧栏灰色 `archived` 空间）**
   - 缺点：引入 `sleep 300` 占位进程、`lowspace.ids`、跨空间 `prune` 等脆弱状态同步，污染左侧 `Spaces` 列表；JSON 文件无事务保护且受 1 MiB 读取上限限制；仅覆盖 Claude Code，不支持 Devin / OpenCode / `omp` 的精确解析。
2. **方案 B（未选）：轻量纯 JSON 版（`data/archive/records.json` 塞进 `mods/history`，不建 SQLite、不监听 `hc events`）**
   - 缺点：并发写易互相覆盖，无法无缝承接生命周期墓碑、主动关闭捕获和 FTS5 全文搜索，后续必然重写。
3. **方案 C（选定）：SQLite 单库 + 确定性跨机解析器 + 事务级控制器 + `mods/history` 统一中心（分 M1→M2→M3 交付）**
   - 优点：零外部依赖（Python 内置 `sqlite3` + FTS5）；事务原子性与审计流水可靠；本机实测验证 OpenCode/Claude/Devin/`omp` 全精确解析；不污染左侧栏；一次定型后续不返工。

### 关键决定记录

**用户已定下的方向**：
- 本次聚焦做「历史存档 / 会话归档」，暂不展开 Bot。
- 不因复杂度妥协，选最优工程方案。
- 认可 M1 → M2 → M3 的整体架构方向。

**我作为默认定下的决定（请核对，如需调整可随时推翻）**：
- **归档展示位置**：统一集成在 `mods/history` 的「已归档」视图，不额外在左侧栏建灰色 `archived` 空间。
- **保护确认策略**：当待归档目标含 `working`/`blocked` Agent 或非 Agent 活跃进程（如 dev server）时，弹出确认框（展示将被终止的进程清单）后才继续执行；仅含 `idle`/`done` Agent 或空 shell 时直接归档并弹 toast。
- **快捷键**：`cmd-shift-a` 归档当前 Tab，`cmd-alt-shift-a` 归档当前 Space（避开已占用的 `cmd-d`）。

## 详细设计

### 1. 文件与模块布局与职责边界

```text
archive/
  archive          # Python CLI（软链 ~/.local/bin/herdr-archive）
  db.py            # SQLite schema、事务操作、租约锁辅助、FTS5(M3)
  resolve.py       # 跨机确定性 session_id 解析与 argv 清洗（同步至远端）
  watcher.py       # (M2) hc events 常驻监听，记录终端生命周期
  AGENTS.md        # 给 Agent 的 CLI 使用说明
mods/
  archive/         # 无界面控制器 + 确认弹窗视图（复用同一 mod，按 props().mode 切换）
    mod.json
    main.js
    controller.js
  history/         # 升级为统一历史与归档中心（复用现有 history.py 与缓存逻辑）
    main.js        # 新增状态筛选条、运行中/已归档/已结束卡片操作与墓碑隐藏
    history.py     # 兼容补充 lifecycle 联合输出（不破坏现有 list/show 契约）
  menu-actions/
    main.js        # 右键菜单增加「归档此窗格 / 归档此标签页」
layouts/
  scm.json         # floating 中增加 zero-size { id: "archive-ctrl", mod: "archive" }
keys.json          # 新增归档快捷键
install.sh         # 同步 archive/、软链 ~/.local/bin/herdr-archive、初始化数据目录
```

**CLI 与 Mod 职责边界（避免双写竞态）**：
- 涉及 Herdr UI / 布局 / 终端关闭重建的操作（`archive`、`restore`）：`herdr-archive` CLI 作为**薄代理**，通过 `herdr-app do archive.<cmd>` 转发给常驻的 `mods/archive` 控制器执行，确保统一走租约锁、保护检查和 `settle()` 布局同步。
- 纯数据读写操作（`ls`、`show`、`events`、`discard`、`hide`、`unhide`）：CLI 直接操作 SQLite，写操作完成后调用 `herdr-app do archive.bump`（失败静默忽略，UI 侧另有 mtime 刷新兜底）通知 `mods/history` 更新。

运行时数据目录：`~/.config/herdr-app/data/history-archive.db`（WAL 模式，`PRAGMA foreign_keys = ON`）。

### 2. SQLite Schema（`archive/db.py`）

```sql
CREATE TABLE IF NOT EXISTS meta (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS archives (
  id           TEXT PRIMARY KEY,          -- ar + 12 hex
  kind         TEXT NOT NULL CHECK (kind IN ('space', 'tab', 'pane')),
  machine      TEXT,                      -- NULL 表示本机
  space_id     TEXT NOT NULL,             -- 原始 local space id（不含 machine/ 前缀）
  space_name   TEXT NOT NULL,
  space_named  INTEGER NOT NULL DEFAULT 0,
  tab_id       TEXT,                      -- space 归档时为 NULL（记录在 archive_terminals）
  tab_name     TEXT,
  tab_named    INTEGER NOT NULL DEFAULT 0,
  tab_order    INTEGER,
  title        TEXT NOT NULL,
  layout_json  TEXT,                      -- 保存 pane 拓扑/方向/相对顺序（尽力还原）
  state        TEXT NOT NULL CHECK (state IN ('archived', 'restoring', 'restored', 'discarded')),
  archived_at  INTEGER NOT NULL,          -- epoch ms
  restored_at  INTEGER,
  discarded_at INTEGER,
  summary      TEXT                       -- M3 可选摘要
);

CREATE TABLE IF NOT EXISTS archive_terminals (
  id                 INTEGER PRIMARY KEY AUTOINCREMENT,
  archive_id         TEXT NOT NULL REFERENCES archives(id) ON DELETE CASCADE,
  tab_id             TEXT NOT NULL,       -- 原始 local tab id
  tab_name           TEXT NOT NULL DEFAULT '',
  tab_named          INTEGER NOT NULL DEFAULT 0,
  tab_order          INTEGER NOT NULL DEFAULT 0,
  pane_key           TEXT NOT NULL,
  cwd                TEXT,
  argv_json          TEXT,                -- 原始 foreground.argv
  agent              TEXT,                -- 归一化 agent key（claude/opencode/devin/omp/codex/pi/cursor/antigravity/shell）
  session_id         TEXT,
  session_confidence TEXT NOT NULL CHECK (session_confidence IN ('exact', 'label', 'argv', 'inferred', 'none')),
  resume_cmd_json    TEXT,                -- 已清洗冲突参数的 argv 数组
  transcript_path    TEXT,
  title              TEXT,
  restored_addr      TEXT                 -- 恢复时记录已拉起的 terminal address，防重试双开
);

CREATE TABLE IF NOT EXISTS archive_events (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  archive_id   TEXT NOT NULL,
  action       TEXT NOT NULL CHECK (action IN ('archive', 'restore_start', 'restore_done', 'restore_fail', 'discard')),
  payload_json TEXT NOT NULL,
  created_at   INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS session_lifecycle (
  host          TEXT NOT NULL,            -- 'local' 或 machine 名
  agent         TEXT NOT NULL,
  session_id    TEXT NOT NULL,
  state         TEXT NOT NULL CHECK (state IN ('live', 'archived', 'closed', 'deleted')),
  archive_id    TEXT,
  cwd           TEXT,
  last_exit_at  INTEGER,
  exit_reason   TEXT,                     -- 'archived' | 'user_closed' | 'agent_exit' | 'unknown'
  last_argv_json TEXT,
  pinned_at     INTEGER,
  deleted_at    INTEGER,                  -- 非空即为永久 Tombstone
  updated_at    INTEGER NOT NULL,
  PRIMARY KEY (host, agent, session_id)
);
```

- 兼容迁移：首次初始化时，若 `shared("history.pins")` 存在现有置顶记录，保留读取兼容并可选单向导入 `session_lifecycle.pinned_at`（不删除原 `history.pins`）。
- M3 预留：同一 DB 追加 `files(path, dev, ino, byte_offset, mtime_ms, size_bytes, prefix_hash, state)`、`messages`、`messages_fts`（FTS5 `unicode61`，保留 `_.-/+` 作为词元字符）。

### 3. 确定性会话解析链（`archive/resolve.py`）

对每个目标终端，按严格优先级解析，首个命中的确定性来源获胜：

1. **`records`（`exact`）**：`hc get` 返回的 `records` 对象中存在匹配当前 `status.app` 的 session key（如 OpenCode `ses_...`）。
2. **`labels`（`label`）**：解析已知结构化 label（如 `alma.session` 匹配 `<agent>:id:<uuid>` → 提取 `agent` 与 `session_id`）。
3. **`argv`（`argv`）**：从 `foreground.argv` 中提取显式会话参数（`--resume`、`-r`、`--session`、`--session-id`、`--conversation`）。
4. **Agent 专属 PID 映射（`exact`）**：
   - `claude`：读取 `~/.claude/sessions/<fg.pid>.json` 中的 `sessionId`，并校验 `~/.claude/projects/*/<sessionId>.jsonl` 存在。
   - `devin`：通过 **`pgrep -P <fg.pid>`**（已本机实测，跨 macOS/Linux 标准）获取子进程 PID 集合 `{fg.pid, ...children}`，同时通过 `ps -o lstart= -p <fg.pid>` 获取进程启动时间；扫描 `~/.local/share/devin/cli/session_locks/*.lock` 中内容匹配目标 PID 的锁文件，**防御 PID 复用**：若有多个命中，按「对应 `~/.local/share/devin/cli/transcripts/<slug>.json` 的 `cwd` 匹配 `fg.cwd`」与「锁文件 `mtime` 最接近进程启动时间且不早于启动时间前 5 秒」优选唯一 `<slug>`。
   - *(M2 补充)* `codex` / `pi` / `cursor` / `antigravity` 的精确句柄/索引映射。
5. **启发式兜底（`inferred`）**：仅当以上 4 步全部落空且确有活跃 Agent 时，才按 `(cwd, 最近 mtime)` 给出最多 1 个候选并显式标为 `inferred`；无候选则 `none`。
6. **普通 Shell（`none`）**：仅记录 `cwd`、`argv`、`title`。

**`resume_cmd_json` 参数清洗规则**：
- 剔除旧的会话选择参数（`-c`、`--continue`、`--fork-session`、`-r <v>`、`--resume <v>`、`--session-id <v>`、`--session <v>`、`--conversation <v>` 及其值，以及 `=<v>` 形式）。
- 剔除启动时一次性传入的位置参数 prompt（避免恢复时把旧 prompt 再发一遍）。
- 保留模型、审批/权限、配置等 flags（如 `--model`、`--dangerously-skip-permissions` 等）。
- 在末尾追加精确恢复参数（与 `mods/history` `AGENTS` 表对齐）：
  - `claude`: `["claude", ...keptFlags, "--resume", session_id]`（无 ID 时退化 `["claude", ...keptFlags, "--continue"]`）
  - `opencode`: `["opencode", ...keptFlags, "--session", session_id]`
  - `devin`: `["devin", ...keptFlags, "--resume", session_id]`
  - `codex`: `["codex", "resume", ...keptFlags, session_id]`
  - `pi`: `["pi", ...keptFlags, "--session", transcript_path]`
  - `cursor`: `["cursor", "agent", ...keptFlags, "--resume", session_id]`
  - `antigravity`: `["agy", ...keptFlags, "--conversation", session_id]`
  - `omp`: 先保留原 `argv` + 已知恢复参数（实际 `omp` CLI resume 语法在实施时用 `omp --help` 验证确认）。

**远端执行**：当 `machine != null` 时，通过 `exec("sh", ["-lc", ...], { on: machine })` 运行同步到远端的 `resolve.py`（SHA-256 校验，逻辑复用 `mods/history` 的 `ensureRemoteScript`）。

### 4. 安全事务与并发协议

**租约锁**：
- 使用 `shared("archive.lock")` 存放 `{ id, owner, at }`，TTL 60 秒；每次异步等待或步骤之间调用 `renew()` 校验 `owner` 未被抢占。
- 控制器内部用内存 Promise `chain` + `waiting` Set 去重排队，避免连点触发并发操作。

**后台活跃会话缓存（`shared("archive.live")`）**：
- `mods/archive` 监听 `terminals()` 的地址/状态摘要变化（带防抖），仅对新增或状态变更的终端增量执行 `hc get` + `resolve.py`，把 `{ [addr]: { host, agent, session_id, confidence, cwd, tab, pane, title } }` 写入 `shared("archive.live")`，供 `mods/history` O(1) 匹配「运行中」状态。

**归档流程（两阶段，弹窗期间不持锁）**：
1. **无锁预检阶段**：
   - 校验目标 machine 在 `machines()` 中为 `layout === "ready"`，采集待归档 terminals 列表。
   - 对每个终端执行 `hc get <addr> --json` + `resolve.py`（远端在 `machine` 上执行）。
   - 拦截检查：如果存在 `status.state` 为 `working`/`blocked` 的 Agent，或非 Agent 且非 shell 的活跃进程（如 `node`、`python`、`vite`、`cargo`），**不持有 `archive.lock`**，通过 `openOverlay({ mod: "archive", kind: "dialog", props: { mode: "confirm", ... } })` 复用同一 mod 弹出确认框列出将被终止的进程；用户取消则直接结束。
2. **持锁提交阶段（`enqueue`）**：
   - 获取 `archive.lock`；二次核验目标终端仍在 `live` 态（若部分已退出则以最新快照为准）。
   - 在 SQLite **单事务**中写入 `archives(state='archived')`、`archive_terminals`、`archive_events(action='archive')`，并 upsert `session_lifecycle(state='archived', archive_id=id)`。
   - **落盘确认成功后**才发送关闭命令：
     - `space` → `run("space.close", { id: spaceId, confirmed: true })`
     - `tab` → 若是该 space 最后一个 tab 则提升为归档该 space；否则 `run("tab.close", { id: tabId, confirmed: true })`
     - `pane` → 若是该 tab 最后一个 pane 则提升为归档该 tab；否则 `run("pane.close", { pane })`
   - 轮询等待目标终端全部离开 `state === "live"`（远端最多 20 秒）。
     - 如果关闭前发生任何异常且所有目标终端仍在 `live` 态，回滚删除该条 `archives` 记录（并写错误日志）。
     - 如果关闭指令已发出，则**保留归档记录**（防止慢远端延迟生效导致记录丢失）。
   - 更新 `shared("archive.version", Date.now())` 触发 `mods/history` 刷新，并弹 toast 汇报「已归档 N 个终端 / M 个精确会话」。

**恢复流程（`restore(archiveId)`，幂等 + 按 `kind` 区分语义）**：
1. 获取锁 → 读取 `archives` 与 `archive_terminals`；校验目标 machine `layout === "ready"`。
2. 标记 `state = 'restoring'` 并写 `archive_events('restore_start')`。
3. 执行 `settle(machine)`：等待该机器所有 pane 的 `labels.where` 与当前 `spaces()` 名称对齐，避免与 `herdr-app` 尚未落地的布局保存产生竞态。
4. 确定目标归属（**按 `kind` 区分，防误覆盖用户现有 Tab**）：
   - `kind === 'pane'`：
     - 原 `tab_id` 仍存在 → 采纳回原 `(space_id, tab_id)`，**不执行** `space.rename` / `tab.rename` / `tab.move`；
     - 原 `tab_id` 已不存在但原 `space_id` 存在 → 在原 space 内用新 `tab_id` 建新 tab 恢复；
     - 原 `space_id` 也不存在 → 重建原 `space_id` + `tab_id` 恢复并还原名称。
   - `kind === 'tab'` / `'space'`：按原 `space_id` / `tab_id` 恢复（若原 space 已存在则仅恢复对应 tab，不改原 space 名）。
5. 按 `(tab_order, id)` 顺序逐终端恢复：
   - 若 `term.restored_addr` 已记录且在 `terminals()` 中为 `live`，直接跳过（幂等防双开）。
   - 启动方式（**消除 `hc send` 与 `.zshrc` 加载竞态**）：
     - 无 `resume_cmd_json`（普通 shell）：`hc run --bg --json --no-parent --no-notify --keep [--on machine] [--cwd cwd] --label herdr.space=<target_space> --label herdr.tab=<target_tab>`。
     - 有 `resume_cmd_json`：优先使用 `hc run ... -- /bin/zsh -lic '<quoted_resume_cmd>; exec /bin/zsh -l'`（实施前先用单条实测确认 `hc run` 传参下交互 TTY、信号与退出后落回 shell 均正常；若目标机器非 zsh 或 TTY 异常，自动退回 `hc run` 空 shell + 短延迟 `hc send`）。
     - 若 `cwd` 不存在则回退到远端/本机 `$HOME` 并在 toast 中提示。
   - 立即把新 `address` 写入 `archive_terminals.restored_addr`。
   - 等待该终端出现在 `panes()` 中并完成 `settle(machine)`。
6. 名称与顺序回放（仅对新建的 space / tab 执行，不覆盖既有 tab）：执行 `space.rename`、`tab.rename` 与 `tab.move`，并用 `stick()`（最多 3 次校验 + `settle()`）确保生效。
   - 若 `layout_json` 记录了分屏方向信息，M1 先保证同一 tab 下所有终端完整恢复且顺序正确（分屏拓扑精确还原作为 best-effort，不阻断基础恢复）。
7. 标记 `archives.state = 'restored'`、`restored_at = now`、写 `archive_events('restore_done')`、将 `session_lifecycle.state` 更新回 `live`（清除 `archive_id`），更新 `shared("archive.version")`，并选中恢复的 space / tab。
8. 若恢复途中失败：保留 `state = 'archived'`（并保留已写入的 `restored_addr`），写 `archive_events('restore_fail', error)` 并 toast 报错，用户再次点击「恢复」可从断点继续而不双开。

### 5. `mods/history` 统一视图、去重与作用域规则

保留现有 `mods/history` 的作用域切换（`本目录 / 本仓库 / 全部 / 全局`）、Agent 筛选、时间分组、置顶和会话详情/搜索功能，新增：

- **状态筛选栏**：`全部` | `运行中 N` | `已归档 N` | `已结束`。
- **联合数据源**：`history.py` 原有磁盘 transcript 列表 + `herdr-archive ls --state archived --json` + `session_lifecycle` + `shared("archive.live")`。
- **严格去重与显示规则**：
  - **Tombstone 隐藏**：命中 `session_lifecycle.state === 'deleted'` 的会话在所有视图默认隐藏（可通过 CLI `herdr-archive unhide` 恢复显示）。
  - **运行中**：命中 `shared("archive.live")` 的会话标为「运行中」，点击直接 `pane.focus` 跳转到 live 窗格；悬停提供「归档」按钮。
  - **已归档去重**：「已归档」视图按归档卡片展示（支持展开查看包含的每个终端及其对话 transcript）；在「全部」视图中，若某条磁盘 transcript 的 `(host, agent, session_id)` 已被 `state = 'archived'` 的归档记录覆盖，则**折叠归属到该归档卡片，不再重复显示为单独的「已结束」行**；「已结束」视图只展示未运行、未归档、未 Tombstone 的纯历史会话。
  - **作用域与搜索一致**：归档卡片同样遵守 `本目录 / 本仓库 / 全部 / 全局` 作用域（按其 `archive_terminals.cwd` 与 `archives.machine` 匹配），并参与顶部标题/路径/机器关键词搜索和 Agent 筛选。
  - **归档卡片操作**：「恢复」「查看对话（若有 transcript）」「丢弃记录」。`丢弃记录` 将 `archives.state` 设为 `discarded` 并写 `archive_events('discard')`，询问是否同时将对应会话加入 Tombstone（默认不删除磁盘 transcript）。
- **其他入口**：
  - `mods/menu-actions`：终端右键菜单增加「归档此窗格」「归档此标签页」。
  - `keys.json`：`cmd-shift-a` → `archive.archive-tab`、`cmd-alt-shift-a` → `archive.archive-space`。
  - CLI `herdr-archive`：`ls [--state archived|restored|discarded] [--json]`、`show <id> [--json]`、`archive --tab <id> | --space <id> | --pane <id> [--force]`、`restore <id>`、`discard <id> [--tombstone]`、`hide <host> <agent> <session_id>`、`unhide <host> <agent> <session_id>`、`events <id> [--json]`。

## 分期里程碑

- **M1（核心闭环，当前计划范围）**：
  - `archive/db.py`（4 张主表）+ `archive/resolve.py`（OpenCode / Claude Code / Devin / `omp` + `argv` 兜底 + 跨机同步）+ `archive/archive` CLI
  - `mods/archive/` 无界面控制器（租约锁、保护确认、事务落盘、幂等恢复、名称/顺序回放）
  - `mods/history/` 状态筛选与四态联动（运行中跳转/归档、已归档恢复/查看/丢弃、已结束 Tombstone 隐藏）
  - `mods/menu-actions` 右键入口、`layouts/scm.json` 挂载、`keys.json` 绑定、`install.sh` 同步
- **M2（无感生命周期监听）**：
  - `archive/watcher.py` 常驻监听 `hc events`，自动登记活跃终端的 `argv`、`session_id`、退出时间与退出原因
  - 补齐 Codex / Pi / Cursor / Antigravity 的精确 PID/句柄映射
- **M3（全文检索与摘要）**：
  - 同库启用 `files(byte_offset, prefix_hash)` + `messages_fts`（FTS5 `unicode61` 保留 `_.-/+`，`phrase → AND → OR` 降级）
  - 可选复用 `reflections/` 的 `claude -p --no-session-persistence` 思路为已归档/已结束会话生成一行摘要

## 留给建造者决定的细节

- 确认弹窗的视觉样式与组件复用方式（可沿用 `open-in-editor` 或 `confirm` mod 风格）。
- `archive/db.py` 的具体 SQL 索引和连接重试参数（`busy_timeout`）。
- `mods/archive` 与 `mods/history` 之间是否通过 `exec("herdr-archive", ...)` 或直接调用 `python3 <appHome>/archive/archive` 通信（优先兼容 PATH 未配置场景）。
- `omp` CLI 具体的 resume 命令参数（实现时通过 `mac-mini` 上 `omp --help` 验证确认）。
- 精确分屏拓扑在恢复时的 best-effort 重建细节（保证不阻断基础恢复）。

## 验证策略

- **单元测试（Python）**：覆盖 `resolve.py` 对 OpenCode `records`、`omp` `labels`、Claude `sessions/<pid>.json`、Devin 子进程 PID + `session_locks`、`argv` 清洗与参数保留、以及 `inferred` 降级；覆盖 `db.py` 的单事务归档、恢复幂等 `restored_addr`、Tombstone 抑制和事件审计。
- **Node/控制器仿真测试**：覆盖租约锁抢占/过期、落盘失败不关终端、关闭后不回滚、恢复重试不双开。
- **端到端验证（本机 + `mac-mini`）**：创建测试 Tab（分别跑 shell / Claude / OpenCode / Devin / `omp`），执行归档确认终端确实结束且 SQLite 记录完整；执行恢复确认目录、名称、会话 ID 均准确恢复；执行 `herdr-app check`、`herdr-app status` 检查 Mod 无加载报错并截图确认 `mods/history` 界面与右键菜单。
