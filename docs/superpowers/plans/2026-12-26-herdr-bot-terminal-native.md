# Herdr Bot 终端原生架构 实现计划

> **面向 AI 代理的工作者：** 必需子技能：使用 subagent-driven-development（推荐）或 executing-plans 逐任务实现此计划。步骤使用复选框（`- [ ]`）语法来跟踪进度。

**目标：** 把 Bot 从「mod 里画的假聊天界面」改成 Herdr 原生的 space / tab / terminal，用 `hc send` 做消息传递与 Agent 间通信。

**架构：** Bot = Herdr space（folder = Bot 家目录），话题 = 该 space 里的真实 tab，Agent CLI 跑在该 tab 的真实终端里（cwd = Bot 家目录，Agent 自动加载 `AGENTS.md`/`CLAUDE.md`）。左栏点击 Bot → `space.select` + `tab.select`；快速发送与 Bot 间通信统一走 `hc send`。删除假画布（`bot-chat` 的 `workspace`/`topbar`/`new-topic`）与隐藏 `hc run --no-parent` 终端，解除四处「无痕隔离」。

**技术栈：** Herdr GPUI mods（`gpui-kit` / `herdr`）、Python 3（SQLite WAL，`bots/db.py` + `bots/bot` CLI）、herdr-core `hc` CLI、Node `node:test`。

**规格：** `docs/superpowers/specs/2026-12-26-herdr-bot-terminal-native-design.md`

## 全局约束

- 不破坏 `~/.config/herdr-app/{layouts/scm.json,keys.json}` 中的 `herdr-t3` 条目；合并 live 配置时只做增量。
- 不触碰用户已有未提交改动：`mods/actions/main.js`、`mods/herdr-web-browser*/main.js`、`mods/image-annotate/*`、`mods/md-preview/*`。
- Python 脚本必须 `from __future__ import annotations`，兼容 macOS `/usr/bin/python3` 3.9.6。
- 不使用 Unicode emoji 作为 UI 图标；图标走 `mods/bots/icons/*.svg`。
- GPUI mod 之间不能跨目录 import（`../` 会让 `herdr-app check` 失败），helpers 在 `mods/bots/` 与 `mods/bot-chat/` 各存一份。
- `herdr-app check` 只跑默认 props 的 init/render；分支行为必须真机验证。
- 不使用 `git worktree` 作为 Bot 工作目录；Bot 家目录固定在 `~/.config/herdr-app/bots/<id>/`。
- SQLite 目录不做 `watchFolder` 监听，改用 `shared("bots.version")` 触发刷新。

## 审查重点（Review Focus）

1. **机器人离线 / 终端已死** → 点 Bot 必须重建终端并续跑旧 session，而不是静默失败或卡在 loading。
2. **同名 Bot / 同名话题** → 选择必须按 id 走，不能按显示名匹配。
3. **跨机 Bot** → 终端地址形如 `host/t7`；`hc label` 与 `space.select` 必须用对带机器前缀的 id。
4. **用户手动关掉了 Bot 的标签页** → 下次点 Bot 必须重建标签页，而不是跳到一个不存在的 tab。
5. **Agent 处于 `blocked`（等待授权）** → `hc send` 会被拒绝，必须把错误如实告诉用户，不能假装发送成功。

---

### 任务 1：数据库绑定列与启动计划

**文件：**
- 修改：`bots/db.py`
- 测试：`tests/test_bots_db.py`

- [ ] **步骤 1：编写失败的测试**

在 `tests/test_bots_db.py` 增加：

```python
def test_bind_chat_terminal_records_space_tab_and_address(self):
    # 建 bot -> home chat -> bind_chat_terminal -> get_chat 断言三个字段
def test_launch_plan_preassigns_session_for_claude_and_opencode(self):
    # claude: argv 含 --session-id <uuid>；opencode: argv 含 --session <uuid>
def test_launch_plan_resumes_existing_session(self):
    # 已有 session_id 时 argv 用 --resume / --session
```

- [ ] **步骤 2：运行测试验证失败**

运行：`python3 -m unittest tests.test_bots_db -v`
预期：FAIL，报错 `AttributeError: module 'bots.db' has no attribute 'bind_chat_terminal'`

- [ ] **步骤 3：实现**

在 `bots/db.py`：

```python
def bind_chat_terminal(conn, chat_id, *, space_id=None, tab_id=None, terminal_addr=None) -> None
def launch_plan(conn, bot_id, chat_id=None, *, bots_root=None) -> dict[str, Any]
```

`bot_chats` 增加 `space_id TEXT`、`tab_id TEXT`、`terminal_addr TEXT` 三列，
并在 `_migrate_schema` 里对 `bot_chats` 做同样的 `PRAGMA table_info` 增量迁移。
`launch_plan` 返回 `{bot_id, chat_id, home, agent, machine, model, effort, session_id, argv}`；
`argv` 由 `bots/remote_driver.py` 的 `build_launch_argv` 生成，
`PREASSIGN_UUID_AGENTS` 扩成 `{"claude", "opencode"}`（`opencode --session` 支持不存在时创建）。

- [ ] **步骤 4：运行测试验证通过**

运行：`python3 -m unittest tests.test_bots_db -v` 与 `/usr/bin/python3 -m unittest tests.test_bots_db -v`
预期：全部 PASS

- [ ] **步骤 5：Commit**

```bash
git add bots/db.py tests/test_bots_db.py
git commit -m "feat(bots): record native space/tab/terminal binding and launch plans"
```

---

### 任务 2：CLI `herdr-bot launch` / `bind`

**文件：**
- 修改：`bots/bot`
- 测试：`tests/test_bots_db.py`（CLI 级）

- [ ] **步骤 1：编写失败的测试**

```python
def test_cli_launch_and_bind_roundtrip(self):
    # herdr-bot launch <bot> --json -> argv 是列表、home 是绝对路径
    # herdr-bot bind <bot> --chat <chat> --space sp1 --tab tb1 --terminal t7 --json -> 回显三个字段
```

- [ ] **步骤 2：运行测试验证失败**

运行：`python3 -m unittest tests.test_bots_db -v`
预期：FAIL，`launch` 子命令不存在

- [ ] **步骤 3：实现**

在 `bots/bot` 增加 `cmd_launch`、`cmd_bind` 与对应 `add_parser`，
复用 `db.launch_plan` / `db.bind_chat_terminal`，JSON 输出字段与测试一致。

- [ ] **步骤 4：运行测试验证通过**

运行：`python3 -m unittest tests.test_bots_db -v`
预期：PASS

- [ ] **步骤 5：Commit**

```bash
git add bots/bot tests/test_bots_db.py
git commit -m "feat(bots): add herdr-bot launch and bind commands"
```

---

### 任务 3：终端原生运行时（JS）

**文件：**
- 创建：`mods/bots/runtime.js`
- 测试：`tests/test_bots_ui.mjs`

- [ ] **步骤 1：编写失败的测试**

```js
test("findBotTerminal matches live terminals by herdr.bot label", ...)
test("planBotActivation decides select vs create-space vs create-tab", ...)
test("buildPeersMarkdown lists peer bots with terminal addresses", ...)
```

- [ ] **步骤 2：运行测试验证失败**

运行：`node --test tests/test_bots_ui.mjs`
预期：FAIL，`Cannot find module '../mods/bots/runtime.js'`

- [ ] **步骤 3：实现**

`mods/bots/runtime.js` 导出：

```js
export function findBotTerminal(terminals, botId, chatId = null) // 返回带 labels 的终端
export function planBotActivation({ bot, chat, terminals, spaces }) // { action: "select"|"create-space"|"create-tab", spaceId, tabId }
export function buildPeersMarkdown(bot, peers) // PEERS.md 正文
export function createBotRuntime(deps) // ensureBotSpace / ensureBotTopic / activateBot / sendToBot / syncPeers
```

`deps` 注入：`run`（app 命令）、`exec`（跑 `herdr-app do`）、`hc`、`terminals`、`spaces`、`agents`。
`createBotSpace` 通过 `exec("herdr-app", ["do", "space.new", "--name", ..., "--folder", ..., "--argv", JSON.stringify(argv)])`
拿到 `{space, tab, terminal}`，随后 `hc(["label", terminal, "herdr.bot=…", "herdr.bot_chat=…"])`。

- [ ] **步骤 4：运行测试验证通过**

运行：`node --test tests/test_bots_ui.mjs`
预期：PASS

- [ ] **步骤 5：Commit**

```bash
git add mods/bots/runtime.js tests/test_bots_ui.mjs
git commit -m "feat(bots): add terminal-native bot runtime for spaces, tabs and hc send"
```

---

### 任务 4：左栏改为真实终端入口

**文件：**
- 修改：`mods/bots/main.js`、`mods/bots/helpers.js`
- 测试：`tests/test_bots_ui.mjs`

- [ ] **步骤 1：编写失败的测试**

```js
test("deriveBotRuntimeState reads live agent status from native terminals", ...)
```

- [ ] **步骤 2：运行测试验证失败**

运行：`node --test tests/test_bots_ui.mjs`
预期：FAIL

- [ ] **步骤 3：实现**

- `selectBot` 改为：写 `bots.ui`（保留 `botId/chatId/tab` 等）→ 调用 runtime `activateBot` →
  真实 `space.select` + `tab.select`；不再隐藏 `main`/`tabs`，不再显示 `bot-workspace`。
- 行渲染：状态点来自真实终端/agent 状态；话题行点击 = `tab.select`。
- 新增快速发送输入框（`InputState`），回车 → `hc send` 到该 Bot 活终端；无终端时先创建。
- `exitBot` 改为只清 `bots.ui` 并恢复右侧面板，不再动布局主区。

- [ ] **步骤 4：运行测试验证通过**

运行：`node --test tests/test_bots_ui.mjs`
预期：PASS

- [ ] **步骤 5：Commit**

```bash
git add mods/bots/main.js mods/bots/helpers.js tests/test_bots_ui.mjs
git commit -m "feat(bots): drive bots from native spaces and terminals in the left shelf"
```

---

### 任务 5：删除假聊天画布，右侧面板只做配置

**文件：**
- 修改：`mods/bot-chat/main.js`、`mods/bot-chat/helpers.js`、`mods/bot-chat/runtime.js`
- 测试：`tests/test_bots_ui.mjs`

- [ ] **步骤 1：编写失败的测试**

```js
test("bot-chat exposes only the inspector surface", ...)
```

- [ ] **步骤 2：运行测试验证失败**

运行：`node --test tests/test_bots_ui.mjs`
预期：FAIL

- [ ] **步骤 3：实现**

- 删除 `workspace` / `topbar` / `new-topic` 三个 mode 及其渲染函数（`renderWorkspace*`、`renderTopbar*`、
  消息气泡渲染、工具卡、内联审批等纯画布代码）。
- `inspector` 保留：主页 / 灵魂与记忆 / 连接器 / 话题 / 文件 / 设置。
- 「话题」页签改为真实 tab 列表：读 runtime 的 `terminals()` 标签，点击 `tab.select`，新建走 `tab.new`。
- 删除 `runtime.js` 中基于隐藏终端的 `sendTurn` / `pollChatState` / `answerBlockedPrompt` / `cleanupChatTerminals`；
  消息发送统一交给 `mods/bots/runtime.js` 的 `hc send`。

- [ ] **步骤 4：运行测试验证通过**

运行：`node --test tests/test_bots_ui.mjs`
预期：PASS

- [ ] **步骤 5：Commit**

```bash
git add mods/bot-chat/
git commit -m "refactor(bots): drop the fake chat canvas and keep an inspector-only panel"
```

---

### 任务 6：布局与「无痕隔离」解除

**文件：**
- 修改：`layouts/scm.json`、`mods/spaces-icons/main.js`、`mods/tabs-history/main.js`、`mods/agents/helpers.js`、`mods/archive/controller.js`
- 测试：`tests/test_bots_ui.mjs`、`tests/test_archive_controller.mjs`

- [ ] **步骤 1：编写失败的测试**

```js
test("bot spaces and tabs are no longer hidden from the native chrome", ...)
```

- [ ] **步骤 2：运行测试验证失败**

运行：`node --test tests/test_bots_ui.mjs`
预期：FAIL

- [ ] **步骤 3：实现**

- `layouts/scm.json`：删除 `bot-topbar`、`bot-workspace` 节点。
- `mods/tabs-history/main.js`：删掉按 `herdr.bot` 标签过滤标签页的逻辑。
- `mods/agents/helpers.js`：`filterNonBotAgents` 不再过滤 `herdr.bot` 终端。
- `mods/archive/controller.js`：不再特殊处理 `herdr.bot` / `__herdr_bots__`。
- `mods/spaces-icons/main.js`：移除 `exitBotsWorkspace()` 及其钩子。

- [ ] **步骤 4：运行测试验证通过**

运行：`node --test tests/test_bots_ui.mjs tests/test_archive_controller.mjs`
预期：PASS

- [ ] **步骤 5：Commit**

```bash
git add layouts/scm.json mods/spaces-icons/main.js mods/tabs-history/main.js mods/agents/helpers.js mods/archive/controller.js tests/
git commit -m "refactor(bots): expose bot spaces and tabs in the native Herdr chrome"
```

---

### 任务 7：文档同步

**文件：**
- 修改：`README.md`、`bots/AGENTS.md`

- [ ] **步骤 1：更新 README 的 Bot 行与 bots/AGENTS.md 的架构小节**

写清「Bot = space，话题 = tab，消息 = `hc send`」，并删除「三栏工作台 / 悬浮聊天窗」描述。

- [ ] **步骤 2：Commit**

```bash
git add README.md bots/AGENTS.md
git commit -m "docs(bots): describe the terminal-native bot architecture"
```

---

### 任务 8：真机验证

**文件：** 无（只验证）

- [ ] **步骤 1：同步 live 配置**

```bash
APP="$HOME/.config/herdr-app"
for m in bots bot-chat tabs-history spaces-icons agents archive; do
  rsync -a --exclude='gpui-kit.d.ts' --exclude='jsconfig.json' --exclude='__pycache__' "mods/$m/" "$APP/mods/$m/"
done
cp bots/bot bots/db.py bots/templates.py bots/remote_driver.py "$APP/bots/"
```

- [ ] **步骤 2：`herdr-app check` 全绿 + 全部测试通过**

运行：`herdr-app check ~/.config/herdr-app/mods/bots` 等；`python3 -m unittest discover -s tests`、`node --test tests/*.mjs`
预期：全部通过（仅 `layout mac-mini` SSH 离线报错，属既有问题）

- [ ] **步骤 3：真机走查**

点 Bot → 主区出现真实 Agent 终端；发消息 → 终端内可见回复；话题是真实标签页；
`hc ls --json` 能看到 `herdr.bot` 标签；Spaces/Tabs/Agents 能看到 Bot；
Bot A 用 `hc send` 给 Bot B 发消息并在 B 的终端里看到。

- [ ] **步骤 4：截图存档**

`herdr-app shot` 存到临时目录并逐张查看确认。

- [ ] **步骤 5：Commit（若验证中有修复）**

```bash
git add -A
git commit -m "fix(bots): address live terminal-native verification findings"
```
