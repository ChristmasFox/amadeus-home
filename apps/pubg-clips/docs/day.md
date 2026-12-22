# 核对上海自然日的比赛和原始归档

只有 `ready` 可交自动剪辑。它要求该账号有两轮完整、独立且一致的同步，并且清单上每场都有可复核的原始 Telemetry。相同条件下清单为空才返回 `empty`。其余情况下返回 `waiting`。此时 `expected` 仅指目前能从快照确认的场次，哪怕 `verified == expected` 也不能开剪。

## 在本机复核

在 `apps/pubg-clips` 下使用 Python 3.11 或以上版本。让进程从私有环境变量 `PUBG_CLIPS_PLAYER_ID` 读取本人 PUBG 账号 ID。不要使用昵称。以下变量分别指向仅自己可读写的本机状态目录、已校验的独立 SQLite 备份和只读原始归档目录。状态目录不能位于 SMB 共享中。

```sh
python3.11 -m clips.day observe --state "$STATE" --day "$DAY" --snapshot "$SNAPSHOT" --archive "$ARCHIVE"
python3.11 -m clips.day verify  --state "$STATE" --day "$DAY" --archive "$ARCHIVE"
python3.11 -m clips.day stored  --state "$STATE" --day "$DAY"
```

- `observe` 先提取一轮再复核。恢复旧备份时按时间顺序各执行一次。重复同一轮只计一次。过期的历史备份可以检查原件，无法授权自动剪辑。
- `verify` 只用 `calendar.sqlite` 里最新两轮的清单重读原件。补档后可直接重试。不要把正在写入的数据库或依赖 WAL 的文件当快照。
- `stored` 返回上次复核的摘要，新证据到达后在复核前返回 `null`。到期后降为 `waiting`。读取缓存无法发现归档被移走，开剪前调用 `verify`。
- `collect --state "$STATE" --snapshot "$SNAPSHOT"` 仅保存证据，默认覆盖最近 7 个已结束的自然日。可用 `--day YYYY-MM-DD` 指定更早日期。只保存每个账号、日期的最后两轮，不保留整份备份。

所有命令只输出摘要。检查 JSON 中的 `status` 决定后续动作。命令本身运行成功时，等待状态的退出码也是 0。

## 接入现有刷新流程

默认关闭。启用前需另行批准配置变更。在受保护的团队配置中将 `clipsPlayerId` 设为现有名册中的本人账号 ID。插件只保存这个账号的额外覆盖清单。给运行 `scripts/refresh-intelligence-snapshot.sh` 的进程同时提供 `PUBG_CLIPS_STATE_DIR` 和 `PUBG_CLIPS_PLAYER_ID`。使用绝对路径设置状态目录。若服务的 PATH 缺少 `python3.11`，将 `PUBG_CLIPS_PYTHON` 设为解释器的绝对路径。

刷新脚本校验传输摘要和 SQLite 完整性后、判断是否换库前，调用 `collect`。失败只记录 `PUBG_CLIPS_CALENDAR=failed`，原刷新继续。没有新轮次时旧证据会过期。取消任一启用变量即可停止收集，保留既有账本。没有新增网络请求或定时任务。

## 上游证据

以 `matches.timestamp_ms` 为开局时刻，关联 `match_players.account_id`，取上海当日零点含至次日零点不含的所有模式。没有录像的比赛也计入。结束时间跨日不改变归属。

单团队快照的 `sync_state.checked_at` 必须等于 `state_json.checkedAt`，代表原同步的检查时间。用团队键和检查时间判别来源，文件时间和读取次数不参与。要求 `source.syncInvoked` 为真、`playerApiCalls` 为正整数、无来源错误、`coverage` 中 `status=OK`、`freshness=fresh`、`complete=true`、`sourceUnavailable=false`。顶层和覆盖内的 `failedMatchIds` 都要为空。

旧快照只记录团队覆盖。原同步在玩家发现阶段掌握每人的返回结果，但这些快照没有保留个人列表及截断信息。即使 `coverage.complete` 为真，仍返回 `coverage_unknown`。预取日报、`checked_player_ids_json` 和已有比赛数量都不能证明当天本人列表完整。

`state_json.playerChecks` 需要且只能有一项匹配该账号。字段由本轮原同步写入。

| 字段 | 含义 |
| --- | --- |
| `accountId` | 与请求的账号严格相等 |
| `found` | 上游明确返回该账号，必须为真 |
| `truncated` | 有截断或无法排除截断时不能填假，只有明确为假才接受 |
| `coverageStart`、`coverageEnd` | 能证明的本人覆盖区间，必须包含上海整日，结束不得晚于检查时间 |
| `matchIds` | 本轮本人返回的完整列表。每项都在 `discoveredMatchIds` 中且能关联本人比赛行，必须包含全部已知当日比赛 |

时间字段使用带时区的 ISO 8601。两轮检查间隔最多两小时。最新个人覆盖结束距当前最多两小时。两轮覆盖结束时刻必须递增、都在日界及已知比赛结束之后，比赛集合和开局时间要一致。旧轮重放不会回退较新清单。同一检查时间给出不同清单会阻断日结。迟到比赛需要再有一轮确认。若上游漏掉已知场次，按缺口处理。

## 代码接口

`clips.day` 提供同名的 `observe(state, snapshot, archive, day, player_id)`、`collect(state, snapshot, day, player_id)`、`verify(state, archive, day, player_id)` 和 `stored(state, day, player_id)`。路径用 `pathlib.Path`，日期用 `YYYY-MM-DD`。测试可传 `now` 关键字指定带时区的时间。解码不占用日结账本的写锁。期间若新一轮检查到达，本次返回 `source_changed` 并等待重新复核。每次复核都核对压缩包摘要。进程只缓存最近 128 份已完整校验的精简事件，再次命中时省去解压和解析。复核结果另有 `revision`、`matches` 和按比赛编号索引的 `gaps`。修订号由账号、日期、比赛清单和已核实的原文摘要决定。结果含内部编号，不应写入日志或发给外部服务。

`clips.telemetry.read_match(archive, match_id, player_id)` 按 `RawTelemetryArchive` v1 格式只读最新版本，校验 gzip 和原文的长度与 SHA-256。压缩包上限 32 MiB，原文上限 96 MiB。校验比赛定义、唯一开局与结束事件，以及开局名单中的本人账号。日结另要求原始开局落在快照开局时刻后的首秒内。单场失败抛出 `TelemetryError`，日结保留其他通过的场次。

返回的 `start`、`end` 和事件的 `at` 均为 UTC。只保留本人及同队的击倒、淘汰、倒地、阵亡、扶人、本人重生和夺冠。以开局名单确定队友。事件的 `actor` 为 `self` 或 `squad`，倒地和阵亡时表示当事人，夺冠表示队伍。扶人另含 `target`。无关队伍的事件、昵称、原始账号和原始事件正文不会进入事件清单。
