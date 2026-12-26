# PUBG 每日精选

在 IBM-5100 上按一次 F10，OBS 保存配置时长内的回放（建议 150 秒）。Windows 助手立即通过家庭 SMB 投递原片。看到托盘绿色的**全部入库，可以关机**，才表示所有已登记的素材都拿到了 M204 的回执。之后的核验、剪辑和导出均可在游戏电脑关机时完成。

每天北京时间零点开始核对前一个开局日。具备两次独立的本人比赛清单、每场原始 Telemetry 和已知待传录像的回执后，M204 自动剪一条每日精选。在本机配置设置 `"hype_from": "YYYY-MM-DD"` 和 `"music": "rotate"`，从指定开局日起默认燃剪。剪辑按鼓点收紧片段，保留交手过程，使用动态片名和红青斜切转场。配乐增益为 -1 dB，保留游戏声、队聊、麦克风及对白避让。手选镜头和指定片尾沿用原剪法。日语解说和中日字幕另做一版，必须点名原声版本。

本模块提供 Windows 托盘和 M204 命令行，无新网页或公网入口。仓库更新不会设置共享、写入个人账号、注册自启或打开通知。使用实盘和真实通知前，先核对私有配置、最小权限及授权。

## 跑一次隔离验证

在仓库的 `apps/pubg-clips` 下执行。M204 使用 Python 3.11 以上、FFmpeg 和 ffprobe。导出需要 H.264、AAC、ebur128 和 alimiter。硬件编码用 VideoToolbox，手机副本用 libx264。双语字幕使用 macOS 的日文字体和简体中文字体。

```sh
umask 077
python3.11 -m venv "$HOME/.local/share/amadeus/clips-venv"
source "$HOME/.local/share/amadeus/clips-venv/bin/activate"
python -m pip install -r requirements.txt
python -m unittest discover -s tests
python -m clips --help
python package_windows.py "$HOME/Downloads/Windows-OBS-助手.zip"
```

测试会临时生成录像、模拟 OBS 应答、读取合成的 SQLite 快照和归档，向独立临时目录投递测试通知。打包只包含 Windows 所需模块、脚本、依赖列表和说明。目标文件已存在时会停止，不覆盖原文件。

## 实机准备

1. 按[收片与断线恢复](docs/ingest.md)设置 Avalon 上的两个 SMB 共享。只给 Windows 投递区写权限和回执区读权限。原片私库和成片库都不得由该账号写入。不要把整个 Avalon 授权给投递账号。使用 M204 家庭网卡固定地址，先从 Windows 验证路由、共享和 ACL。
2. 在 M204 准备五个分离的绝对路径。本机私有状态目录设为 `0700`，避免使用软链接。收件目录、原片库、成片库必须在同一个已挂载的 Avalon 卷。收件目录下建 `drop` 和 `replies`。归档用已有的 `PUBG_TELEMETRY_ARCHIVE_HOST_DIR`，只读。用 `diskutil info -plist /Volumes/Avalon | plutil -extract VolumeUUID raw -` 核实卷标识。
3. 把以下模板填成仓库外的私有 JSON，用 `CFG` 指向该文件。路径不会自动展开 `~`、环境变量或占位符。所有目录均需预先存在。配乐留空时请用 JSON 的 `null`，代表只保留现场原声。

```json
{
  "state": "/Users/<用户名>/Library/Application Support/Amadeus/PubgClips",
  "inbox": "/Volumes/Avalon/Clips/inbox",
  "library": "/Volumes/Avalon/Clips/library",
  "exports": "/Volumes/Avalon/Clips/exports",
  "archive": "/Users/<用户名>/.local/share/amadeus/pubg-telemetry-archive",
  "volume_id": "<核实后的卷标识>",
  "music": "rejoin",
  "music_db": -7,
  "encoder": "auto"
}
```

4. 需要自动日结时，在 Lab 的受保护团队配置里设置顶层 `clipsPlayerId`。它必须是现有成员的 PUBG 账号 ID。为快照刷新和本机剪辑进程提供同一 `PUBG_CLIPS_PLAYER_ID`。给原有快照刷新进程设置 `PUBG_CLIPS_STATE_DIR`，与配置的 `state` 相同，必要时用 `PUBG_CLIPS_PYTHON` 指定 Python 的绝对路径。见[插件选项](../../plugins/pubg/README.md#personal-highlights)和[日结证据](docs/day.md)。读取原始归档无需新增请求。启用普通局补缺后，下载会占用原预取预算。
5. 解压 Windows 包。先读 `windows/README.txt`，运行 `setup.cmd` 和只读的 `check.cmd`，再运行 `start.cmd`。OBS 回放选择 MKV 和专用本机目录，建议 1080p60、150 秒。音频依次录总混、游戏、队聊和自己。安装依赖需要联网，原片只通过家庭 SMB 传输。助手不接管关机操作。

## 接收和日结

```sh
python -m clips --config "$CFG" receive
python -m clips --config "$CFG" catalog
python -m clips --config "$CFG" watch
```

`receive` 只检查一次，适合单独收片。持续自动接收需要保持 `watch` 运行。它在前台同时处理收件和日结，Ctrl+C 会停止接新任务并等待当前工作结束。它不注册系统服务，未传 `--outbox` 时通知只保存在本地。自动日结和投递只处理上海时间的昨天，重启也不追补更早日期。macOS 使用目录事件接收上传，空闲时每 6 小时只核对目录属性，上传中保留 15 秒进度兜底。素材清单索引和自动剪辑方案保存在本机状态目录。投递前，新快照、入库和剪辑决定变化会触发复核，等待证据或失败时每十分钟重试，成功后停止定时复核。仅首次或素材、遥测证据、剪辑决定和相关设置变化时重新分析，投递只验证成片和输入是否匹配。投递中或结果不明时暂停复核，收到投递回执后停止该日的自动处理。凌晨三点仍缺证据或有待传录像时提醒。离线期间只留在 Windows 的保存请求，M204 需等重连后才能发现。

每日边界按上海时间开局，跨午夜的同一场留在开局日。两轮上游检查都要覆盖已知比赛结束，不能用同一快照读两遍。晚到对局会重新核验。无录像、时间不可信或没有可用事件时跳过自动剪辑，保留素材。缺档可提前手剪草稿。每个日期只有一个默认原声版本，老版本和草稿分开保存。自动导出失败会退避，手动 `run-day` 可立即重试。

## 剪辑和审片

下列日期用 `DAY=YYYY-MM-DD` 指定。省略 `--day` 时默认昨天。用本机私有目录 `WORK` 保存剪辑决定与字幕。请勿将输出、账号或真实素材提交到仓库。

```sh
python -m clips --config "$CFG" plan --day "$DAY"
python -m clips --config "$CFG" plan --manual --day "$DAY" > "$WORK/edit.json"
python -m clips --config "$CFG" draft --day "$DAY" --edl "$WORK/edit.json"
python -m clips --config "$CFG" run-day --day "$DAY"
python -m clips --config "$CFG" latest --day "$DAY"
```

- `plan` 显示事件依据、被放弃的素材和原因。它不发布成片。核验未完成时返回等待原因。只有 `plan --manual` 输出非空的 `shots` 才能直接作为草稿输入。没有 Telemetry 时可按 `catalog` 和[分镜示例](docs/director.md)手写清单。帧号以 60 fps 表示，从零起算，含入点、不含出点。
- 手动调整后先用 `draft` 试剪。要应用到日结，在本机状态目录的 `cuts/<日期>.json` 原子放入决定文件。可以保留自动选段并给出校准点、排除项和趣事结尾。使用完整手动镜头清单时不再自动选段，手动镜头无自动解说依据。移出决定文件后重新运行即可恢复自动选段。
- 设置 `"music": "rotate"` 后，新剪辑依次使用 Overdrive、Eclipse、Relay 和 Tempest，每分钟 144 拍，每拍 25 帧。日期和剪辑决定相同的重试沿用原曲，解说版沿用原声版配乐。选曲记录保存在私有状态目录的 `music.sqlite`。`"rejoin"` 固定使用《合流》。对使用权明确的本机歌曲，先运行 `python -m clips beats "$SONG"`，人工核实起、中、尾的拍点。在配置中将 `music` 改为该音频绝对路径，并填入 `bpm`、`beat_offset`。自选音乐需覆盖片长，最大 256 MiB。参见[拍点](docs/beats.md)、[混音](docs/sound.md)和[成片质检](docs/render.md)。
- 需要设计新节奏时参考[剪辑技能](../../skills/pubg-highlight-editing/SKILL.md)。默认原声剪辑使用本机规则，可选用[云端视觉审核](docs/director.md#可选的云端视觉审核)筛选观战高光。保留说话留白，避免把遥测的估计时刻当成逐帧画面证据。

## 选版本、做解说和取片

`ORIGINAL` 是 `latest` 返回并经确认的原声 ID。先查看语音空隙，再按需生成。实际配音只向[已配置的语音服务](docs/kurisu.md)提交日文台词，路由可能使用外部模型。过长的句子会跳过，语音出错也保留原声版。

```sh
python -m clips --config "$CFG" cues --day "$DAY" --original "$ORIGINAL" > "$WORK/lines.json"
python -m clips --config "$CFG" narrate --day "$DAY" --original "$ORIGINAL" --script "$WORK/lines.json"
python -m clips --config "$CFG" latest --day "$DAY" --kind voice
python -m clips --config "$CFG" mobile --day "$DAY" --id "$ORIGINAL"
```

`mobile` 仅在本地产生对应的手机副本。要取解说版，改用 `--kind voice` 和该解说版 ID。通过 Kurisu 私聊发送成片需单独核实本人请求，发送副本会产生外网流量。没有自动传原片、向公网托管或附带录像的行为。

用 `rollback --day "$DAY" --id "$OLD"` 固定曾发布的旧原声版本。用 `resume --day "$DAY"` 解除固定，再运行 `run-day` 或等下一次扫描。详见[版本恢复](docs/jobs.md)。

## 私人通知与停用

启用真实投递前先核对 Lab 机器、主人队列和授权。沿用现有主机配置的 `ORBSTACK_MACHINE` 与 `OPENCLAW_DATA_DIR`。只有下面两种显式命令会把已积累的状态交给所选队列。测试必须使用独立的状态目录和临时本地队列。

```sh
python -m clips --config "$CFG" flush --machine "$ORBSTACK_MACHINE" --outbox "$OPENCLAW_DATA_DIR/notifications"
python -m clips --config "$CFG" watch --machine "$ORBSTACK_MACHINE" --outbox "$OPENCLAW_DATA_DIR/notifications"
```

在本机配置里设置 `"notifications": "failures"` 后，入库、剪辑、解说和成片投递失败会进入 Amadeus 通知队列。上传连续 5 分钟无进展才提醒，曾告警的录像成功入库后会再通知一次。其余状态只在本地记录，切换设置也不会补发已静默的事件。默认 `"all"` 保留全流程通知。成片由独立的私聊投递任务调用 Kurisu 的私聊模型，将生成的 150～300 字赛后留言作为视频说明一并发送，保留自然分段。只向模型提供入选事件、时间线、对局与素材数量、配乐标识和最近五条已发送短评。模型超时、返回无效或近似重复内容时只发视频。通知交给队列不等于对方已读。收件回执和剪辑不会等待通知成功。

停止 `watch` 即停止本机持续接收和剪辑。移除快照收集变量可停用日结。按现有 Lab 配置变更流程移除 `clipsPlayerId` 可停用个人清单和普通局补缺。Windows 退出托盘仍保留未完成队列。

默认同时只渲染一条，收件可继续。按 20 Mbps 估算，每分钟录像约 150 MB，音轨另计。启用 [SSD 分块暂存](docs/ingest.md) 后，新分块在入库成功时清理，原片保存在 Avalon。未启用时投递块和原片各占一份，成片、版本、私有缓存和临时编码还需要额外空间。未启用保留策略时不会自动清理原片和暂存块。磁盘紧张时先停新录制，核实回执、私库及备份后再安排清理。

macOS 自动化安装、定时投递、收件人配对和回退见[每日精选任务](automation/README.md)。


## 录像保留策略

M204 的 watch 进程在北京时间每天 04:00 检查，停机错过则恢复后补跑。启用时在本机 state 目录创建 `retention.json`，内容为 `{"through":"YYYY-MM-DD"}`，填最后一个跳过的日期。移走该文件可停用后续批次。用 `retention.sweep(home, now)` 只预演，显式传入 `apply=True` 才执行。已发给 Windows 的放行回执会继续生效。

- 按 Avalon 的入库时间计算。每日剪辑已完成、当前成片可读、无未完成任务且已满 24 小时后，重新核对原片、清单、回执和暂存块，清理对应的 .part 文件，向只读回执区写入放行凭证。保留小型传输记录。日期无有效成片、手动锁定、原片缺失或校验异常时保留待核对。
- Windows 托盘启动时及每 15 分钟核对一次放行凭证，只清理已验收且本地文件标识和 SHA-256 均匹配的原片。离线时等恢复连接。要单独保留 Windows 文件，在同目录放置同名加 .keep 的文件，例如 Replay.mkv.keep。
- 入库满 7 天才清理 Avalon 的 original.mkv 和对应 manifest.json，记录过期状态。需要收藏时在该录像的时间目录创建名为 `KEEP` 的文件（无扩展名）。其他文件、成片和旧版本均保留。手动移走原片会使它不再参与自动选片，索引仍在，放回原目录可重新识别。
- 清理失败通过 Amadeus 通知。收到通知先检查挂载、缺失文件和权限。不要通过手工伪造回执或修改索引强制清理。
