# macOS 每日精选任务

仓库保存可重复安装的程序。私有目录保存配对信息、待发视频、留言和回执。程序直接从当前工作树启动，移动仓库或 Python 环境后需重新安装启动项。

## 恢复前的检查

先完成[录像接收、个人清单和日结配置](../README.md)。使用 Python 3.11 以上的独立环境，安装本模块依赖和 FFmpeg，确认能从当前 macOS 用户访问 OrbStack 的私人 Lab，能在其 OpenClaw 容器中调用 Gateway。需要已存在的主人 WhatsApp 私聊会话。不得指向公开环境。

在仓库根目录设置本机路径。两项都有默认值，可以按实际安装位置覆盖。需要非默认的主机配置时，将 AMADEUS_HOST_PROFILE 指向私有配置文件的绝对路径。

```sh
umask 077
export PUBG_CLIPS_STATE_DIR="$HOME/Library/Application Support/Amadeus/PubgClips"
export PUBG_CLIPS_PYTHON="$HOME/.local/share/amadeus/clips-venv/bin/python"
app="$PWD/apps/pubg-clips/automation"
private="$PUBG_CLIPS_STATE_DIR/automation"
mkdir -p "$private"
chmod 700 "$PUBG_CLIPS_STATE_DIR" "$private"
```

将本机 home.json 放在状态目录，其 state 必须与该目录一致。在 automation 私有目录准备以下单行文件，权限 600。请在本机安全编辑，所有这些文件均不得入库。

| 文件 | 内容 |
|---|---|
| player | 受保护名册里的 clipsPlayerId |
| model | Lab 的 Kurisu 私聊模型标识，格式为提供方/模型名 |
| machine | 经核对的私人 Lab 机器名，必须匹配主机配置 ORBSTACK_MACHINE |
| data-dir | 经核对的容器宿主数据目录，必须匹配 OPENCLAW_DATA_DIR |
| recipient.sha | 私聊账号和目标的配对摘要。首次安装用下方 pin 命令建立 |

已有环境迁移时先停止旧投递任务，备份用户启动项、完整私有状态和导出目录。保留已有 recipient.sha、*.sent、*.sending、*.letter、*.mobile 和 *.mobile.json，避免重发。保留 started.json、calendar.sqlite、通知、任务和配乐账本。不要在两个环境同时启动。新机恢复时重新核实卷标识和全部私有路径。

## 安装与回退

```sh
# 仅首次配对，核实目标后使用。已有配对时跳过，命令拒绝覆盖。
bash "$app/start.sh" pin
bash "$app/start.sh" check
"$PUBG_CLIPS_PYTHON" "$app/install.py"
# 显式应用后会立即开始收件和检查可投递的成片。
"$PUBG_CLIPS_PYTHON" "$app/install.py" --apply
```

默认只列出三个任务。应用时逐个备份原 plist 到私有目录的 launchagents-* 子目录，安装失败时尝试恢复。手动回退时先对三个任务执行 launchctl bootout gui/当前用户数字编号/任务名，恢复原 plist，再对原先已加载的任务执行 launchctl bootstrap gui/当前用户数字编号 原文件路径。没有旧版的任务应移走新增 plist。不要回退回执或用旧通知库覆盖新记录。

| 用户 LaunchAgent | 行为 |
|---|---|
| com.amadeus.pubg-intelligence-lab-refresh | 每小时第 20 分钟复用快照脚本，收集日结证据 |
| com.amadeus.pubg-clips-receive | 登录后常驻 watch，异常退出重启，处理入库、日结和失败通知 |
| com.amadeus.pubg-clips-delivery | 每 90 秒补查，09:20 开始核对版本和手机文件摘要，09:30 触发投递。仅在上海开局日次日 09:30 至当天结束前投递，已有回执或发送结果不明时跳过 |

没有新增监听端口。手机副本提前编码，使用同一渲染锁，保留 1080p60，目标视频码率 6 Mbps，单个副本小于 96 MB。使用前确认目标 WhatsApp 账户的 mediaMaxMb 已设为 100 或更高。收件、快照、投递各有本地日志。模型只收到文字摘要，失败时只发视频。发送前重新核对版本、配对、私聊会话和连接。只有明确尚未发送的预检错误可自动重试。收到确认后写入 .sent 并清理手机副本。若只有 .sending，先在本人私聊和 Gateway 日志核查，禁止盲目清除标记。

## 运维

```sh
bash "$app/start.sh" cron                       # 检查小时同步任务
bash "$app/start.sh" notices                    # 最近通知状态
bash "$app/start.sh" verify "$DAY"              # 按开局日核对最近 24 小时内的回执
bash "$app/start.sh" cron --apply               # 需要补拉时才强制运行现有小时任务
```

verify 只输出匹配结果。日志已轮转、没有回执或不匹配都不能证明发送失败。收件人变化时先停投递并在 Lab 核实账号，再备份旧配对并重新配对。

快照更新失败后依次等待 1、3、5 分钟再试，每次从新备份开始。已生成且核验过的成片遇到等待二次确认或数据过期时，只有对局及 Telemetry 版本、素材签名、人工选择和成片编号全部一致且没有待上传文件才能继续投递。新对局或素材触发重新核对。手动投递回执和发送状态不明的记录仍阻止自动重复发送。
