# Herdr Bot Phase 1（跨机单 Bot 闭环与高质感 UI）实现计划

> **面向 AI 代理的工作者：** 必需子技能：使用 executing-plans 逐任务实现此计划。步骤使用复选框（`- [ ]`）语法来跟踪进度。

**目标：** 在 `herdr-mods` 左侧栏最上方交付 T3/Orca 级视觉质感的跨机个人 Bot 系统（Phase 1）：支持本机与远端（如 `mac-mini`）Bot 创建、4 套中文模板、隐藏常驻 `hc` 终端（OpenCode / Claude Code / Devin / OMP / Codex / Pi）、多话题对话（Home Chat + Topic Chats）、人设记忆在线编辑与可拖拽常驻悬浮聊天窗。

**架构：** 本机 SQLite WAL（`~/.config/herdr-app/data/bots.db`）与 `~/.config/herdr-app/bots/<id>/` 作为唯一主数据源，保证远端离线可读写；单文件零依赖 `bots/remote_driver.py`（兼容 Python 3.9+）按需同步至远端执行会话发现、transcript 增量解析与 `blocked` 权限框抓屏；前端拆为 `mods/bots`（左上方动态高度抽屉 + 弹簧动效新建弹窗）与 `mods/bot-chat`（无边框自绘圆角阴影可拖拽常驻悬浮窗），全套使用统一 1.75px 描边定制 SVG 图标，并对后台 `herdr.bot` 终端在 `Spaces` / `Tabs` / `已归档` 做三处无痕隐藏。

**技术栈：** Python 3.9+（标准库 `sqlite3` / `unittest`）、Herdr Desktop GPUI Mod（`gpui-kit` / `gpui-base` / `herdr` API）、Node 24（`node --test`）。

**规格：** `docs/superpowers/specs/2026-12-25-herdr-bot-phase1-design.md`

---

## 全局约束

- 宿主兼容：`herdr-app 0.1.21`、`herdr-core 0.1.23`；所有 Python 脚本顶部必须声明 `from __future__ import annotations` 以兼容 macOS 系统 `/usr/bin/python3`（3.9.6）。
- 视觉与交互红线（遵循 `impeccable` craft-floor）：**禁止使用 Unicode Emoji 充当 UI 图标**，统一使用 `mods/bots/icons/*.svg`（1.75px 描边）与 `icons/*.svg` 真实 Agent 图标；所有浮层弹窗采用 `frame: "none"` + 自绘圆角阴影卡片 + GPUI `.transition("opacity")` / `.spring("top")` 动效；提供完整空状态、加载态、离线态、悬停态与键盘焦点边框。
- 无痕隔离：绝不调用 `terminal.park`（会杀死 `--no-parent` 终端）；后台终端统一带 `--label herdr.bot=<bot_id>`，并在 `mods/spaces-icons`、`mods/tabs-history`、`mods/archive` 中过滤豁免。
- 不实现任何 `git worktree` 自动创建逻辑；不监听 SQLite 目录的 `watchFolder`（状态同步一律走 `shared("bots.version")`）。
- 不触碰工作树里已有的其他未提交改动。

## 审查重点（Review Focus）

1. **同一 Bot 多话题串台**：同一 Bot 目录下存在「主对话」和「新话题 A」，若启动/恢复时用了 `--continue` 会串台。正常行为：Claude 预分配 UUID（`--session-id` / `--resume`），OpenCode/Devin 首轮后精确回填锁定 `session_id`，绝不使用模糊 `--continue`（任务 1 & 2 测试钉住）。
2. **`<hc>` 与 `<pasted_content>` 污染聊天气泡**：`hc send` 注入的消息在 transcript 中带 `<hc from="...">` 或 `<pasted_content>` 包裹，且发送后有 ~3s 延迟。正常行为：解析器彻底剥离包裹标签，前端乐观 `pending` 气泡在真实消息落盘后精确消重不闪烁、不重影（任务 2 & 5 测试钉住）。
3. **远端机器（`mac-mini`）离线导致 UI 卡死或空白**：SSH 超时不可达时，列表不能转圈卡死，点开该远端 Bot 仍能秒看本地 `transcript_cache` 历史并编辑保存 `SOUL.md` / `MEMORY.md`，仅在点发送时友好提示远端离线（任务 1 & 4 & 5 测试钉住）。
4. **后台 Bot 终端泄漏到顶栏标签、`Spaces` 或左下角 `已归档`**：启动、重启或切换 Bot 话题时，不能在用户当前工作空间蹦出新标签页，也不能被 `mods/archive` 自动归档器误收入 `已归档`（任务 3 测试钉住）。
5. **编辑 `SOUL.md` / `MEMORY.md` 后运行中会话无感知**：用户在聊天窗改了人设保存后接着发消息，无需杀进程重启，下一条消息自动携带变更块并更新会话已见 SHA-256（任务 1 测试钉住）。

---

### 任务 1：SQLite 存储、模板包与双层 Home 目录（`bots/templates.py` + `bots/db.py` + `bots/RULES.md`）

**文件：**
- 创建：`bots/RULES.md`
- 创建：`bots/templates.py`
- 创建：`bots/db.py`
- 测试：`tests/test_bots_db.py`

- [ ] **步骤 1：编写失败测试 `tests/test_bots_db.py`**
  覆盖：WAL 表初始化、基于模板创建本机与 `mac-mini` Bot（验证 `AGENTS.md`/`CLAUDE.md`/`bot.json` 生成且二次刷新不覆盖用户改过的 `SOUL.md`/`MEMORY.md`）、新建/切换/归档 Topic Chat、修改 `SOUL.md` 后 `consume_persona_diff` 仅在首次消费时返回变更文本并推进 `soul_sha`、以及 `transcript_cache` 读写。
- [ ] **步骤 2：运行 `python3 -m unittest tests.test_bots_db -v` 验证失败**
- [ ] **步骤 3：实现 `bots/RULES.md`、`bots/templates.py` 与 `bots/db.py`**
- [ ] **步骤 4：运行 `python3 -m unittest tests.test_bots_db -v` 验证通过**
- [ ] **步骤 5：Commit**

---

### 任务 2：跨机多 Agent 驱动与 `herdr-bot` CLI（`bots/remote_driver.py` + `bots/bot` + `bots/AGENTS.md`）

**文件：**
- 创建：`bots/remote_driver.py`
- 创建：`bots/bot`
- 创建：`bots/AGENTS.md`
- 测试：`tests/test_bots_driver.py`

- [ ] **步骤 1：编写失败测试 `tests/test_bots_driver.py`**
  覆盖：`<hc from="...">` 与 `<pasted_content>` 双层解包；OpenCode（`session_v2` SQLite）、Claude（`.jsonl`）、Devin（ATIF `.json`）在 Bot 目录下的对话与工具调用聚合解析及 `last_preview` 提取；各 Agent 精确启动/恢复 `argv` 生成（禁模糊 `--continue`）；`blocked` 屏幕 `Yes/No` 询问框解析与哈希；CLI 全链路以及 `/usr/bin/python3`（3.9.6）兼容性测试。
- [ ] **步骤 2：运行 `python3 -m unittest tests.test_bots_driver -v` 验证失败**
- [ ] **步骤 3：实现 `bots/remote_driver.py`、`bots/bot`（`chmod +x`）与 `bots/AGENTS.md`**
- [ ] **步骤 4：运行 `python3 -m unittest tests.test_bots_driver -v` 验证通过**
- [ ] **步骤 5：Commit**

---

### 任务 3：后台 Bot 终端三处无痕隔离（`mods/archive` + `mods/tabs-history` + `mods/spaces-icons`）

**文件：**
- 修改：`mods/archive/controller.js`
- 修改：`mods/tabs-history/main.js`
- 修改：`mods/spaces-icons/main.js`
- 测试：`tests/test_archive_controller.mjs`

- [ ] **步骤 1：在 `tests/test_archive_controller.mjs` 中编写失败测试**
  断言：带 `labels: { "herdr.bot": "chief" }` 的终端在运行与退出时均被 `syncLiveCache` 忽略，绝不写入 `archive.live`、`archive.sticky` 或自动归档库。
- [ ] **步骤 2：运行 `node --test tests/test_archive_controller.mjs` 验证失败**
- [ ] **步骤 3：在 `mods/archive/controller.js`、`mods/tabs-history/main.js`、`mods/spaces-icons/main.js` 加入 `herdr.bot` / `__herdr_bots__` 过滤**
- [ ] **步骤 4：运行 `node --test tests/test_archive_controller.mjs` 验证通过**
- [ ] **步骤 5：Commit**

---

### 任务 4：定制 SVG 图标集与左上方 `Bots` 抽屉 + 新建弹窗（`mods/bots/`）

**文件：**
- 创建：`mods/bots/icons/*.svg`（统一 1.75px 描边 SVG 图标，零 Emoji）
- 创建：`mods/bots/helpers.js`
- 创建：`mods/bots/main.js`
- 创建：`mods/bots/mod.json`
- 测试：`tests/test_bots_ui.mjs`

- [ ] **步骤 1：编写失败测试 `tests/test_bots_ui.mjs`（第一部分：侧栏模型）**
  覆盖：侧栏自适应高度计算（空/折叠 `36px`，展开按行数封顶 `210px`）、状态优先级与悬停期间冻结排序顺序（防鼠标点击瞬间跳行）、跨机离线状态识别与模板默认值映射。
- [ ] **步骤 2：运行 `node --test tests/test_bots_ui.mjs` 验证失败**
- [ ] **步骤 3：制作 SVG 图标集并实现 `mods/bots/{helpers.js,main.js,mod.json}`**
  包含左上方抽屉视图（色环 SVG 徽章、双行信息层级、悬停操作）与 `frame: "none"` 弹簧动效新建 Bot 弹窗（2×2 模板卡片、机器切换、Agent 品牌图标选择、Enter 快捷创建）。
- [ ] **步骤 4：运行 `node --test tests/test_bots_ui.mjs` 与 `herdr-app check mods/bots` 验证通过**
- [ ] **步骤 5：Commit**

---

### 任务 5：高质感可拖拽常驻悬浮聊天窗（`mods/bot-chat/`）

**文件：**
- 创建：`mods/bot-chat/helpers.js`
- 创建：`mods/bot-chat/runtime.js`
- 创建：`mods/bot-chat/main.js`
- 创建：`mods/bot-chat/mod.json`
- 测试：`tests/test_bots_ui.mjs`（第二部分：乐观气泡消重、日期分组、工具芯片模型、后台终端拉起与消息投递仿真）

- [ ] **步骤 1：在 `tests/test_bots_ui.mjs` 补充失败测试**
  覆盖：乐观 `pending` 发送气泡与真实落盘用户消息的精确消重（不重影、不丢失未落盘项）、连续工具调用摘要格式、远端离线降级标记及后台 `hc run` 参数构造。
- [ ] **步骤 2：运行 `node --test tests/test_bots_ui.mjs` 验证失败**
- [ ] **步骤 3：实现 `mods/bot-chat/{helpers.js,runtime.js,main.js,mod.json}`**
  实现可拖拽圆角阴影悬浮窗（支持最小化为 320×48 迷你条）、Topic Chat 切换与新建、Agent/Model 选择器、空对话欢迎卡 + 模板快捷提问芯片、工具折叠芯片、悬停复制、`blocked` 权限确认条（含 `terminal.peek`）、自适应多行输入框（`Enter` 发送、`Shift+Enter` 换行、`↑↓` 历史、运行中 `■` 中断）以及 `SOUL.md` / `MEMORY.md` 内置 `Editor` 在线编辑保存。
- [ ] **步骤 4：运行 `node --test tests/test_bots_ui.mjs` 与 `herdr-app check mods/bot-chat` 验证通过**
- [ ] **步骤 5：Commit**

---

### 任务 6：布局挂载、安装脚本更新与真机视觉截图验收

**文件：**
- 修改：`layouts/scm.json`
- 修改：`keys.json`（新增 `cmd-shift-m` 快捷唤出最近 Bot 聊天窗或新建弹窗）
- 修改：`install.sh`
- 修改：`README.md`

- [ ] **步骤 1：更新 `layouts/scm.json`（将 `bots-shelf` 放在左侧栏 `brand` 正下方最顶部）、`keys.json`、`install.sh`、`README.md`**
- [ ] **步骤 2：运行全量 Python + Node 测试套件**
- [ ] **步骤 3：非破坏性同步至 `~/.config/herdr-app/`（保留 `t3` 配置）并对所有改动 Mod 执行 `herdr-app check` 与 `herdr-app status`**
- [ ] **步骤 4：真机端到端交互与视觉截图验收（`herdr-app shot`）**
  1. 截图检查左侧栏最上方 `Bots` 抽屉与新建 Bot 弹簧弹窗的排版、对比度、间距与 SVG 图标质感；
  2. 真实创建一个本机 OpenCode Bot，打开悬浮聊天窗发送一条真实消息并等待回复渲染，检查气泡、工具折叠芯片、顶栏话题切换与 `人设与记忆` 编辑器视觉效果；
  3. 确认项目 `Spaces`、顶栏 `Tabs` 和左下角 `已归档` 均无任何后台终端泄漏；清理测试产生的临时 Bot 或按状态收尾。
- [ ] **步骤 5：Commit**
