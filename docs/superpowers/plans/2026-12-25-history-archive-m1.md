# Herdr 历史存档与会话归档（M1 核心闭环）实现计划

> **面向 AI 代理的工作者：** 必需子技能：使用 executing-plans 或 subagent-driven-development 逐任务实现此计划。步骤使用复选框（`- [ ]`）语法来跟踪进度。

**目标：** 在 `herdr-mods` 中落地 M1 历史存档与会话归档核心闭环：支持 Space / Tab / Pane 的确定性会话解析、事务级归档（真杀进程释放内存）与幂等恢复，并在 `mods/history` 中统一管理「运行中 / 已归档 / 已结束 / Tombstone 隐藏」四态。

**架构：** 后端采用零依赖 Python 3 + SQLite WAL 单库（`~/.config/herdr-app/data/history-archive.db`），拆分为 `archive/db.py`（数据层）、`archive/resolve.py`（可同步至远端的确定性会话解析与参数清洗）、`archive/archive`（CLI）；前端采用 `mods/archive/`（挂载于 `layouts/scm.json` 的无界面控制器，复用同 Mod 的 `mode: "confirm"` 弹窗）处理锁、活跃缓存与布局同步，并升级 `mods/history/`、`mods/menu-actions/`、`keys.json` 与 `install.sh`。

**技术栈：** Python 3.15（标准库 `sqlite3` / `unittest`）、Herdr Desktop Mod（`gpui-kit` / `gpui-base` / `herdr` API）、Node 24（`node --test` 仿真测试）。

**规格：** `docs/superpowers/specs/2026-12-25-history-archive-design.md`

---

## 全局约束

- 宿主环境：`herdr-app 0.1.21`、`herdr-core 0.1.23`；Mod JS 统一用 `import { hc } from "herdr"`，Python 侧通过 `HC_BIN` 或 `/Users/user/.local/share/herdr-core/current/Contents/MacOS/herdr-core` 定位。
- 零外部依赖：不引入 npm 依赖、pytest 或 Rust 编译链；Python 测试用 `python3 -m unittest`，JS 仿真测试用 `node --test`。
- 持久化边界：所有归档记录、终端快照、审计事件、生命周期与墓碑均存 SQLite，不塞进 `shared.json`；`shared()` 只存 `archive.lock`、`archive.version`、`archive.live`。
- 绝不出现「终端已关闭但归档记录未落盘」；恢复中途失败重试绝不双开终端；确认弹窗期间绝不持有 `archive.lock`。
- `keys.json` 不触碰已占用的 `cmd-d`，归档键绑定为 `cmd-shift-a`（Tab）与 `cmd-alt-shift-a`（Space）。
- 只改动与本功能相关的文件，不触碰工作树中其他已有未提交修改。

## 审查重点（Review Focus）

1. **Devin PID 复用误匹配**：`~/.local/share/devin/cli/session_locks/` 残留上千个历史 `.lock` 文件，若仅按 PID 匹配可能命中早年旧锁。正常行为：同时校验进程启动时间（`lstart`）与 `transcripts/<slug>.json` 的 `cwd`，选出唯一精确匹配，否则降级 `inferred`（由任务 2 测试钉住）。
2. **恢复中途中断后重试双开**：一个 2-pane Tab 恢复第 1 个终端成功、第 2 个失败后，用户再次点「恢复」。正常行为：第 1 个终端已有 `restored_addr` 且处于 `live` 态，重试时跳过它，只补拉第 2 个（由任务 4 测试钉住）。
3. **落盘失败仍误杀终端 / 关闭已发出却误删归档**：SQLite 写入抛错时绝不能调用 `tab.close`/`space.close`；而一旦关闭命令已发出，即便远端等待超时也绝不能回滚删除归档记录（由任务 4 测试钉住）。
4. **单 Pane 归档恢复破坏原 Tab**：用户归档某 Tab 中的 1 个 Pane 后重命名了该 Tab，再恢复该 Pane。正常行为：采纳回原 Tab 且不覆盖其现有名称和顺序；若原 Tab 已关则建新 Tab（由任务 4 测试钉住）。
5. **已归档会话在 `mods/history` 重复显示或无视 Tombstone**：同一个 Claude 会话既在归档记录里又在磁盘 `.jsonl` 里，或已被 Tombstone 隐藏。正常行为：「全部」视图折叠归属到归档卡片不重复出现，「已结束」视图排除运行中/已归档/已隐藏项，归档项服从 `本目录/本仓库/全部/全局` 作用域（由任务 5 测试钉住）。

---

## 文件结构

| 文件 | 职责 |
|---|---|
| `archive/db.py` | SQLite WAL 初始化、`meta`/`archives`/`archive_terminals`/`archive_events`/`session_lifecycle` 表的事务读写与单元测试支撑 |
| `archive/resolve.py` | 跨机确定性 `session_id` 解析（OpenCode / Claude / Devin / `omp` / `argv` / 兜底）与 `resume_cmd_json` 参数清洗（无外部依赖，单文件可同步至远端） |
| `archive/archive` | `herdr-archive` CLI：`ls`/`show`/`events`/`discard`/`hide`/`unhide` 直连 SQLite，`archive`/`restore` 代理到 `herdr-app do` |
| `archive/AGENTS.md` | 给 Agent 阅读的 `herdr-archive` CLI 使用说明 |
| `mods/archive/controller.js` | 纯逻辑与事务控制（租约锁、队列、活跃缓存、`archive*` 两阶段、`restore` 幂等、远端脚本同步、依赖注入便于 `node --test`） |
| `mods/archive/main.js` | 无界面控制器 View + `mode === "confirm"` 保护确认弹窗 View |
| `mods/archive/mod.json` | Mod 元数据 |
| `mods/history/helpers.js` | 列表合并、四态分类、已归档去重、Tombstone 过滤、作用域与搜索过滤（纯函数，便于 `node --test`） |
| `mods/history/main.js` | 升级历史面板 UI，接入四态筛选条、归档卡片操作、运行中跳转/归档、已结束隐藏 |
| `mods/menu-actions/main.js` | 右键菜单增加「归档此窗格」「归档此标签页」 |
| `layouts/scm.json` | `floating` 增加 `archive-ctrl` 零尺寸控制器 |
| `keys.json` | 增加 `cmd-shift-a`、`cmd-alt-shift-a` |
| `install.sh` | 同步 `archive/`、软链 `~/.local/bin/herdr-archive`、创建 `data/` |
| `tests/test_archive_db.py` | `archive/db.py` 单元测试 |
| `tests/test_archive_resolve.py` | `archive/resolve.py` 单元测试 |
| `tests/test_archive_cli.py` | `archive/archive` CLI 单元测试 |
| `tests/test_archive_controller.mjs` | `mods/archive/controller.js` 仿真测试 |
| `tests/test_history_merge.mjs` | `mods/history/helpers.js` 去重与四态测试 |

---

### 任务 1：SQLite 数据层（`archive/db.py`）

**文件：**
- 创建：`archive/db.py`
- 测试：`tests/test_archive_db.py`

**Interfaces（供后续任务调用）：**
- `default_db_path() -> str`：返回 `$HERDR_ARCHIVE_DB` 或 `$HERDR_APP_HOME/data/history-archive.db`（默认 `~/.config/herdr-app/data/history-archive.db`）。
- `open_db(path: str | None = None) -> sqlite3.Connection`：开启 `WAL`、`foreign_keys = ON`、`busy_timeout = 5000`，初始化 5 张表（`meta` + 4 张主表）及索引。
- `create_archive(conn, archive: dict, terminals: list[dict]) -> dict`：单事务写入 `archives(state='archived')`、`archive_terminals`、`archive_events('archive')`，对所有带 `session_id` 的终端 upsert `session_lifecycle(state='archived', archive_id=id)`。
- `rollback_archive(conn, archive_id: str, reason: str) -> None`：用于关闭终端前异常回滚，删除 `archives` 记录并恢复受影响 `session_lifecycle` 状态。
- `list_archives(conn, state: str | None = None) -> list[dict]`、`get_archive(conn, archive_id: str) -> dict | None`、`list_events(conn, archive_id: str) -> list[dict]`。
- `mark_restoring(conn, archive_id: str) -> None`、`record_restored_addr(conn, terminal_row_id: int, addr: str) -> None`、`mark_restored(conn, archive_id: str) -> None`、`mark_restore_failed(conn, archive_id: str, error: str) -> None`（保持 `state='archived'` 但保留已写入的 `restored_addr`）。
- `discard_archive(conn, archive_id: str, tombstone: bool = False) -> None`：设为 `discarded`、写事件；`tombstone=True` 时把对应会话 `session_lifecycle` 标为 `deleted` 并写 `deleted_at`。
- `set_tombstone(conn, host: str, agent: str, session_id: str, deleted: bool) -> None`、`list_lifecycle(conn) -> list[dict]`。

- [ ] **步骤 1：编写失败的单元测试 `tests/test_archive_db.py`**

覆盖以下用例与断言：
- `test_init_wal_and_schema`：验证 `PRAGMA journal_mode` 为 `wal`，5 张表均存在。
- `test_create_archive_transaction_and_lifecycle`：创建 2 终端归档（1 个有 `session_id`，1 个普通 shell），断言 `archives.state == 'archived'`、`len(terminals) == 2`、`archive_events` 含 1 条 `archive`、`session_lifecycle` 仅对有 `session_id` 的终端写入 `state == 'archived'`。
- `test_create_archive_atomic_rollback_on_invalid_confidence`：传入非法 `session_confidence`，断言抛 `sqlite3.IntegrityError` 且 `archives`、`archive_terminals`、`archive_events` 均为 0 行。
- `test_restore_idempotent_addr_preserved_on_failure`：`mark_restoring` → `record_restored_addr(row1, "t99")` → `mark_restore_failed("timeout")`，断言 `archives.state == 'archived'`、row1 的 `restored_addr == 't99'` 仍保留、`archive_events` 记录 `restore_start` 与 `restore_fail`。
- `test_mark_restored_updates_lifecycle_to_live`：`mark_restored` 后断言 `state == 'restored'`、`restored_at` 非空、`session_lifecycle.state == 'live'` 且 `archive_id is None`。
- `test_discard_with_tombstone_and_unhide`：`discard_archive(id, tombstone=True)` 后断言 `session_lifecycle.state == 'deleted'` 且 `deleted_at` 非空；调用 `set_tombstone(..., deleted=False)` 后断言回到 `closed` 且 `deleted_at is None`。

- [ ] **步骤 2：运行测试验证失败**

运行：`python3 -m unittest tests.test_archive_db -v`
预期：FAIL，报错 `ModuleNotFoundError: No module named 'archive'`

- [ ] **步骤 3：实现 `archive/db.py`**

严格按规格第 2 节的 SQL schema 和上述 Interfaces 签名实现；所有写操作使用 `with conn:` 事务包裹，时间统一用 `int(time.time() * 1000)`，返回纯 JSON 可序列化 dict。

- [ ] **步骤 4：运行测试验证通过**

运行：`python3 -m unittest tests.test_archive_db -v`
预期：全部 PASS

- [ ] **步骤 5：Commit**

```bash
git add archive/db.py tests/test_archive_db.py
git commit -m "feat(archive): add SQLite WAL storage and lifecycle schema"
```

---

### 任务 2：确定性跨机会话解析器（`archive/resolve.py`）

**文件：**
- 创建：`archive/resolve.py`
- 测试：`tests/test_archive_resolve.py`

**Interfaces：**
- CLI 入口：`python3 resolve.py` 从 stdin 读取 JSON（单个 `hc get` 对象或数组），输出 JSON 结果；纯标准库、单文件，可直接通过 `ensureRemoteScript` 同步至 `mac-mini`。
- `sanitize_resume_cmd(agent: str, argv: list[str] | None, session_id: str | None, transcript_path: str | None = None) -> list[str] | None`：清洗旧会话选择参数与一次性位置 prompt，保留 `--model` / 权限等 flags，按规格第 3 节拼装恢复命令数组（`omp` 若暂未确认 resume flag，保留原 `argv` 并附注释待任务 6 在 `mac-mini` 实测 `omp --help` 后补齐）。
- `resolve_terminal(hc_info: dict, *, home: str | None = None, get_children=None, get_proc_start=None) -> dict`：按严格优先级 `records (exact) → labels (label) → argv (argv) → claude/devin PID 映射 (exact) → 启发式兜底 (inferred) → shell (none)` 返回 `{ agent, session_id, session_confidence, transcript_path, cwd, argv, resume_cmd, title, needs_confirm, confirm_reason }`。

- [ ] **步骤 1：编写失败的单元测试 `tests/test_archive_resolve.py`**

覆盖以下用例（含 Review Focus #1）：
- `test_opencode_records_exact`：输入含 `records: {"ses_abc": {"app": "opencode", ...}}`，断言 `agent == 'opencode'`、`session_id == 'ses_abc'`、`session_confidence == 'exact'`、`resume_cmd == ['opencode', '--session', 'ses_abc']`。
- `test_omp_alma_session_label`：输入含 `labels: {"alma.session": "omp:id:01a2abd0-..."}`，断言 `agent == 'omp'`、`session_id == '01a2abd0-...'`、`session_confidence == 'label'`。
- `test_claude_pid_session_file_and_flag_sanitization`：在临时 `home` 下创建 `.claude/sessions/1234.json` 与 `.claude/projects/p1/<uuid>.jsonl`，输入 `argv: ["claude", "--model", "opus", "-c", "--dangerously-skip-permissions", "old prompt"]`，断言 `session_confidence == 'exact'`、`resume_cmd == ['claude', '--model', 'opus', '--dangerously-skip-permissions', '--resume', '<uuid>']`（不含 `-c` 和 `"old prompt"`）。
- `test_devin_child_pid_lock_with_pid_reuse_guard`（**Review Focus #1**）：在临时 `home` 创建 2 个含相同子进程 PID `4414` 的 `.lock` 文件：旧锁 `old-slug.lock`（mtime 远早于进程启动时间且 transcript cwd 不匹配）和新锁 `just-generation.lock`（mtime 接近启动时间且 `transcripts/just-generation.json` 的 cwd 匹配 `fg.cwd`），注入 `get_children=lambda pid: [4414]` 与 `get_proc_start`，断言精确选中 `just-generation`、`session_confidence == 'exact'`、`resume_cmd == ['devin', '--resume', 'just-generation']`。
- `test_devin_pid_lock_ambiguous_falls_back_not_exact`：若两个锁都无法通过启动时间/cwd 区分，断言不会错误标为 `exact`。
- `test_plain_shell_and_working_confirm_flags`：普通 `zsh` 返回 `agent == 'shell'`、`session_confidence == 'none'`、`needs_confirm == False`；`status.state == 'working'` 或运行 `node server.js` 时 `needs_confirm == True` 且 `confirm_reason` 非空。

- [ ] **步骤 2：运行测试验证失败**

运行：`python3 -m unittest tests.test_archive_resolve -v`
预期：FAIL，报错 `ModuleNotFoundError: No module named 'archive.resolve'`

- [ ] **步骤 3：实现 `archive/resolve.py`**

使用 `pgrep -P <pid>` 获取子进程、`ps -o lstart= -p <pid>` 解析进程启动时间戳；内置 Devin/Claude/OpenCode/Codex/Pi/Cursor/Antigravity 归一化与 `argv` 清洗；支持作为模块 import 或直接执行 `python3 resolve.py`（stdin → stdout JSON）。

- [ ] **步骤 4：运行测试验证通过**

运行：`python3 -m unittest tests.test_archive_resolve -v`
预期：全部 PASS

- [ ] **步骤 5：Commit**

```bash
git add archive/resolve.py tests/test_archive_resolve.py
git commit -m "feat(archive): add deterministic cross-machine session resolver"
```

---

### 任务 3：`herdr-archive` CLI 与 Agent 说明（`archive/archive` + `archive/AGENTS.md`）

**文件：**
- 创建：`archive/archive`（可执行 Python 脚本）
- 创建：`archive/AGENTS.md`
- 测试：`tests/test_archive_cli.py`

**Interfaces（子命令契约）：**
- 纯数据（直连 `db.py`）：
  - `ls [--state archived|restored|discarded] [--json]`
  - `show <id> [--json]`
  - `events <id> [--json]`
  - `lifecycle [--json]`（供 `mods/history` 一次拉取归档与 Tombstone 状态）
  - `commit`（从 stdin 读 `{archive, terminals}` JSON，供 `mods/archive` 控制器单事务落盘并打印归档 JSON）
  - `rollback <id> --reason <text>`、`restore-start <id>`、`restore-addr <term_row_id> <addr>`、`restore-done <id>`、`restore-fail <id> --error <text>`（供 `mods/archive` 控制器调用）
  - `discard <id> [--tombstone]`、`hide <host> <agent> <session_id>`、`unhide <host> <agent> <session_id>`（写完后 best-effort 调 `herdr-app do archive.bump`）
- UI/布局代理（转发至 `herdr-app do`）：
  - `archive --tab <id> | --space <id> | --pane <id> [--force]` → 调用 `herdr-app do archive.archive-<kind>-<id>`（带 `--force` 时附 `-force` 或对应命令名）
  - `restore <id>` → 调用 `herdr-app do archive.restore-<id>`

- [ ] **步骤 1：编写失败的单元测试 `tests/test_archive_cli.py`**

通过子进程或 `main(argv)` + 临时 `HERDR_ARCHIVE_DB` 与假 `HERDR_APP_BIN` 测试：
- `test_commit_ls_show_events_roundtrip`：`commit` 写入后，`ls --state archived --json`、`show <id> --json`、`events <id> --json` 输出符合结构。
- `test_discard_hide_unhide_triggers_bump`：验证 `discard --tombstone`、`hide`、`unhide` 更新 SQLite 且尝试触发 `herdr-app do archive.bump`（假 `HERDR_APP_BIN` 不可用时也不报错退出）。
- `test_archive_and_restore_proxy_to_herdr_app`：验证 `archive --tab tb1` 和 `restore ar123` 仅转发参数给 `HERDR_APP_BIN`，绝不绕过控制器直接改写 SQLite。

- [ ] **步骤 2：运行测试验证失败**

运行：`python3 -m unittest tests.test_archive_cli -v`
预期：FAIL

- [ ] **步骤 3：实现 `archive/archive` 与 `archive/AGENTS.md`**

`chmod +x archive/archive`；CLI 内部通过 `os.path.dirname(os.path.realpath(__file__))` 导入同目录 `db.py`，不依赖当前工作目录。

- [ ] **步骤 4：运行测试验证通过**

运行：`python3 -m unittest tests.test_archive_cli -v`
预期：全部 PASS

- [ ] **步骤 5：Commit**

```bash
git add archive/archive archive/AGENTS.md tests/test_archive_cli.py
git commit -m "feat(archive): add herdr-archive CLI and agent docs"
```

---

### 任务 4：无界面控制器与保护确认弹窗（`mods/archive/`）

**文件：**
- 创建：`mods/archive/controller.js`
- 创建：`mods/archive/main.js`
- 创建：`mods/archive/mod.json`
- 测试：`tests/test_archive_controller.mjs`

**Interfaces（`controller.js` 依赖注入工厂 `createController(deps)`，方便 `node --test` 全量仿真）：**
- `enqueue(key, work)`：内存队列去重 + `shared("archive.lock")` 租约锁（TTL 60s，`owner` token 校验与 `renew()`）。
- `syncLiveCache()`：比较 `terminals()` 摘要，仅对变更终端增量调 `hc(["get", addr, "--json"])` + `resolve.py`（远端先 `ensureRemoteScript`），更新 `shared("archive.live")`。
- `planArchive(kind, targetId)`：**无锁**采集目标 terminals、执行 `hc get` + `resolve.py`，返回 `{ kind, targetId, machine, space, tabs, items, warnings }`（不改任何状态、不占锁）。
- `commitArchive(plan)`：持锁二次核验终端仍 `live` → 调用 `archive commit` 单事务落盘 → 仅落盘成功后发 `space.close` / `tab.close` / `pane.close`（空/最后一项自动提升）→ 轮询等待离开 `live`（关闭前失败回滚，关闭发出后不回滚）→ 更新 `shared("archive.version")`。
- `restoreArchive(archiveId)`：持锁 → `restore-start` → `settle(machine)` → 按 `kind`（`pane`/`tab`/`space`）计算目标归属 → 逐终端检查 `restored_addr` 幂等跳过 → `hc run`（优先登录 shell 包装执行恢复命令并在退出后 `exec $SHELL -l`，先实测可用性，不兼容时退回 `hc send`）→ 立即 `restore-addr` → 等待 pane 出现 + `settle()` → 仅对新建 space/tab 执行 `stick()` 校验名称与顺序 → `restore-done` → 选中目标 space/tab；中途异常调 `restore-fail` 并保留 `restored_addr`。
- `main.js`：
  - 默认（无 `props().mode`）：渲染 `div().size(0)`，监听 `nextCommand()` 分发 `archive-tab` / `archive-space` / `archive-pane-<id>` / `archive-tab-<id>` / `archive-space-<id>` / `restore-<id>` / `bump`，定时/变更触发 `syncLiveCache()`；遇到 `warnings.length > 0` 且非 force 时通过 `openOverlay({ mod: "archive", kind: "dialog", width: 420, height: 280, props: { mode: "confirm", plan } })` 弹窗（不持锁）。
  - `props().mode === "confirm"`：展示将被终止的活跃 Agent / 进程列表，提供「取消」「确认归档」与 Esc/Enter 快捷键，确认后关闭弹窗并把 `plan` 交给控制器 `commitArchive`。

- [ ] **步骤 1：编写失败的仿真测试 `tests/test_archive_controller.mjs`**

覆盖以下用例（含 Review Focus #2、#3、#4）：
- `lock prevents concurrent moves and expires after 60s`
- `commitArchive does NOT close terminal if DB commit fails`（**Review Focus #3**）
- `commitArchive keeps DB record if close already sent and wait times out`（**Review Focus #3**）
- `restoreArchive skips already-live restored_addr on retry (no double spawn)`（**Review Focus #2**）
- `restoreArchive for kind=pane into existing tab does NOT rename or move tab`（**Review Focus #4**）
- `restoreArchive for kind=pane when original tab gone creates new tab in original space`（**Review Focus #4**）
- `planArchive does not acquire archive.lock while waiting for confirmation`

- [ ] **步骤 2：运行测试验证失败**

运行：`node --test tests/test_archive_controller.mjs`
预期：FAIL，模块不存在

- [ ] **步骤 3：验证 `hc run` 包装命令交互性并实现 `mods/archive/{controller.js,main.js,mod.json}`**

先在终端用一条无害命令实测 `herdr-core run --bg --rm -- /bin/zsh -lic 'echo ok'` 确认 `herdr-core 0.1.23` 接受命令数组且行为符合预期，随后实现 `controller.js`、`main.js`、`mod.json`（`checking()` 时跳过后台定时和 exec）。

- [ ] **步骤 4：运行测试验证通过**

运行：`node --test tests/test_archive_controller.mjs`
预期：全部 PASS

- [ ] **步骤 5：Commit**

```bash
git add mods/archive/ tests/test_archive_controller.mjs
git commit -m "feat(archive): add headless archive controller and confirm dialog"
```

---

### 任务 5：升级 `mods/history` 为统一四态历史与归档中心

**文件：**
- 创建：`mods/history/helpers.js`
- 修改：`mods/history/main.js`
- 测试：`tests/test_history_merge.mjs`

**Interfaces（`mods/history/helpers.js` 纯函数）：**
- `buildUnifiedItems({ sessions, archives, lifecycle, liveMap, pins }) -> { items, counts }`：
  - 过滤 `lifecycle` 中 `state === 'deleted'` 的 Tombstone 会话；
  - 将 `liveMap` 命中的会话标记为 `status: 'live'` 并附 `liveAddr`/`pane`/`tab`；
  - 将 `archives`（`state === 'archived'`）转为归档卡片项（`kind: 'archive'`、`status: 'archived'`），收集其覆盖的 `(host, agent, session_id)` 集合；
  - 在「全部」视图中，被归档卡片覆盖的磁盘 transcript 折叠归属到卡片内部，不重复作为独立行出现；
  - 返回 `counts: { all, live, archived, closed }`。
- `filterUnifiedItems(items, { statusFilter, scope, root, repo, agent, query, globalDays, pins }) -> list`：让归档卡片与普通会话统一服从 `本目录 / 本仓库 / 全部 / 全局`、Agent、时间窗口和关键词搜索。

- [ ] **步骤 1：编写失败的单元测试 `tests/test_history_merge.mjs`**

覆盖 Review Focus #5：
- `archived session is deduplicated in all view and excluded from closed view`
- `tombstoned session is hidden from all and closed views`
- `live session matched from archive.live gets focus metadata and counts under live`
- `archive cards obey scope (here/repo/all/global), agent filter, and query search`

- [ ] **步骤 2：运行测试验证失败**

运行：`node --test tests/test_history_merge.mjs`
预期：FAIL

- [ ] **步骤 3：实现 `mods/history/helpers.js` 并集成到 `mods/history/main.js`**

在 `mods/history/main.js` 中：
- 订阅 `shared("archive.version")` 变化自动重新拉取 `herdr-archive ls --state archived --json` 与 `herdr-archive lifecycle --json`；
- 顶部加入四态筛选栏：`全部` | `运行中 N` | `已归档 N` | `已结束`；
- `运行中` 行：点击 `run("pane.focus", { terminal: liveAddr })`，悬停显示「归档」按钮触发 `run("archive.archive-pane-" + pane)`；
- `已归档` 卡片：显示原 Space/Tab 名、机器、终端数、精确度角标（`精确` / `推断` / `仅目录`）、归档时间，支持展开查看内部终端的对话 transcript，操作按钮为「恢复」（`run("archive.restore-" + id)`）与「丢弃」；
- `已结束` 行：保留现有「继续」「置顶」「复制恢复命令」，新增「隐藏（Tombstone）」按钮调用 `herdr-archive hide`。

- [ ] **步骤 4：运行测试验证通过**

运行：`node --test tests/test_history_merge.mjs`
预期：全部 PASS

- [ ] **步骤 5：Commit**

```bash
git add mods/history/helpers.js mods/history/main.js tests/test_history_merge.mjs
git commit -m "feat(history): unify live, archived, closed, and tombstone views"
```

---

### 任务 6：入口接入、安装同步与端到端验证

**文件：**
- 修改：`mods/menu-actions/main.js`
- 修改：`layouts/scm.json`
- 修改：`keys.json`
- 修改：`install.sh`

- [ ] **步骤 1：接入右键菜单、布局、快捷键与安装脚本**

- `mods/menu-actions/main.js`：在 `关闭窗格` 之前增加「归档此窗格」（`archive.archive-pane-${tg.pane}`）与「归档此标签页」（`archive.archive-tab-${pane.tab}`）。
- `layouts/scm.json`：`floating` 数组追加 `{ "id": "archive-ctrl", "content": { "mod": "archive" }, "edge": "bottom", "align": "start" }`。
- `keys.json`：`global` 中追加 `"cmd-shift-a": "archive.archive-tab"`、`"cmd-alt-shift-a": "archive.archive-space"`。
- `install.sh`：创建 `$APP/archive`、`$APP/data`，复制 `archive/{archive,db.py,resolve.py,AGENTS.md}` 并 `chmod +x`，软链 `~/.local/bin/herdr-archive`（绝不覆盖已有 `data/history-archive.db`）。

- [ ] **步骤 2：全量自动化测试**

运行：
```bash
python3 -m unittest discover -s tests -v
node --test tests/test_archive_controller.mjs tests/test_history_merge.mjs
```
预期：全部 PASS。

- [ ] **步骤 3：同步受影响文件到 `~/.config/herdr-app/` 并执行 Mod 检查**

仅同步本次新增/修改的 `archive/`、`mods/archive/`、`mods/history/`、`mods/menu-actions/`、`layouts/scm.json`、`keys.json`（不覆盖工作树其他未提交 mod），然后运行：
```bash
herdr-app check ~/.config/herdr-app/mods/archive
herdr-app check ~/.config/herdr-app/mods/history
herdr-app check ~/.config/herdr-app/mods/menu-actions
herdr-app status
```
预期：全部 check 通过，`herdr-app status` 无加载错误，并出现 `archive-ctrl` floating block。

- [ ] **步骤 4：端到端真机验收（本机 + `mac-mini`）**

1. 顺手在 `mac-mini` 上检查 `omp --help`，若存在明确 resume 参数则补进 `archive/resolve.py` 并更新单测。
2. 新开一个测试 Tab（跑普通 shell 或临时 Agent），触发归档，验证：终端确实退出 `live`、SQLite `archives`/`archive_terminals`/`archive_events` 完整记录、`mods/history` 的「已归档」视图可见。
3. 点击「恢复」，验证：原目录与 Tab 名称恢复、重复点击不会双开、`archive_events` 写入 `restore_done`。
4. 用 `herdr-app shot` 截图检查 `mods/history` 四态视图与右键菜单视觉效果。

- [ ] **步骤 5：Commit**

```bash
git add mods/menu-actions/main.js layouts/scm.json keys.json install.sh
git commit -m "feat(archive): wire menu-actions, scm layout, keybinds, and install script"
```
