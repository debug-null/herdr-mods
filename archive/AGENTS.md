# archive — herdr-app 会话归档与生命周期管理

集中存储在 `~/.config/herdr-app/data/history-archive.db`（SQLite WAL），配合无界面控制器（`mods/archive`）与历史面板（`mods/history`），实现 Space / Tab / Pane 的确定性会话归档（真正终止终端释放内存）、幂等恢复与历史墓碑（Tombstone）隐藏。

## CLI：`herdr-archive`

已软链至 `~/.local/bin/herdr-archive`（指向 `~/.config/herdr-app/archive/archive`）：

```bash
# 查看归档列表 / 详情 / 审计流水
herdr-archive ls [--state archived|restored|discarded] [--json]
herdr-archive show <archive_id> [--json]
herdr-archive events <archive_id> [--json]
herdr-archive lifecycle [--json]

# 触发归档或恢复（自动代理给 herdr-app 中的 mods/archive 控制器，遵守租约锁与保护弹窗）
herdr-archive archive --tab <tab_id> [--force]
herdr-archive archive --space <space_id> [--force]
herdr-archive archive --pane <pane_id> [--force]
herdr-archive restore <archive_id>

# 丢弃归档记录 / 批量清理 / Tombstone 隐藏与恢复显示（均不删除磁盘原始 transcript）
herdr-archive discard <archive_id> [--tombstone]
herdr-archive clear [--older-than-days 30] [--json]
herdr-archive hide <host> <agent> <session_id>
herdr-archive unhide <host> <agent> <session_id>
```

## 职责边界

- `archive` / `restore` 通过 `herdr-app do archive.<cmd>` 委托给常驻的 `mods/archive` 执行，统一走 `shared("archive.lock")` 租约锁与 `settle()` 布局同步。
- `ls` / `show` / `events` / `lifecycle` / `discard` / `hide` / `unhide` 直接读写 SQLite，并在变更后通过 `herdr-app do archive.bump` 通知 `mods/history` 刷新。
