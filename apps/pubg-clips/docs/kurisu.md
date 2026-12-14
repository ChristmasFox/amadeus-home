# 私人通知与按需日语解说

`clips.notify` 和 `clips.narration` 在 M204 上运行。两者都把 `state` 视为可信的本机私有目录。SMB 投递目录不能用作状态目录，客户端不能直接提交通知内容或配音请求。

## 通知事件

`record(state, event)` 只写入 `state/notifications.sqlite3`。首次记录返回 `True`，重放返回 `False`。每个事件都需要 `kind` 和 `key`。调用方为对象、版本、阶段和本次故障组合一个稳定的键。重复尝试使用同一个键，恢复后的新阶段使用新键。队列按首次记录顺序处理，同键只保留第一次的内容。

| 事件 | 需要的其他字段 |
| --- | --- |
| `upload_ok` | 正数 `duration`，单位为秒，只确认这一段入库 |
| `upload_failed` | 无 |
| `day_ready`、`day_corrected` | `day` 和相等且大于零的 `expected`、`verified` |
| `day_waiting` | `day`。局数未知时省略两个计数 |
| `uploads_waiting` | `day` 和未收齐回执的片段数 `count` |
| `day_empty` | `day` 和均为零的 `expected`、`verified`。仅用于独立核实的空日 |
| `edit_started`、`edit_ready`、`edit_failed`、`edit_skipped` | `day` |
| `voice_started`、`voice_ready`、`voice_failed` | `day` |

`day` 为上海自然日，格式为 `YYYY-MM-DD`。可选字段 `count` 表示片段数。所有计数都是非负整数，`verified` 不能大于 `expected`。失败、等待和跳过事件可用 `reason` 指定 [固定原因码](../clips/notify.py)。未知原因不写入队列。其他额外字段会被拒绝。适配器只输出固定文案、日期和数值。事件键使用 `pubg-clips:` 前缀和摘要。对局事件沿用 `pubg-sync`，其余沿用 `media`。

## 主人队列

`flush(state, outbox=path, machine=None)` 显式调用仓库的 [notify-owner.sh](../../../scripts/notify-owner.sh)。本地测试使用独立的临时状态目录和临时队列，否则测试会消耗正式待发事件。目录参数必须是专用绝对路径，已存在的本地目录须为私有目录。脚本会设置目录权限。指定 `machine` 时，脚本会通过 OrbStack 写到该机器的 `notifications` 目录并设置属主。连接实际队列可能触发主人私聊投递。测试不得指向实际队列。

`queued` 是本次核实入队的数量。适配器检查 `pending`、`gateway-owned.pending` 或 `sent` 文件中的事件键。任一标记匹配即可停止重投。`failed` 为 1 表示本轮在第一条未确认事件处停止。`pending` 是仍待处理的数量。修复队列后再调用 `flush`，可沿用同一事件键重试。主人队列负责后续发送，入队不能证明送达。收件回执和成片不依赖通知成功。

## 按需配音

只在请求解说版的进程中提供以下环境变量。服务通过本机 9Router 访问现有语音路由。桥接服务可能调用云端。凭据只放在进程环境中。

| 变量 | 约定 |
| --- | --- |
| `CLIPS_TTS_BASE_URL` | 本机回环 HTTP 地址，包含 `/v1`，例如 `http://localhost:20128/v1` |
| `CLIPS_TTS_API_KEY` | 具有该语音路由访问权的 9Router 凭据 |
| `CLIPS_TTS_REVISION` | 非敏感的引擎或声音配置版本。后端模型、音色或风格变化时更新 |

`prepare(state, cues)` 直接请求 `/v1/audio/speech`，不走系统代理，不跟随重定向。请求使用 `amadeus-tts`、`kurisu-v1`、`default` 和 `opus`。只有日文台词进入合成文本。中文、证据编号和媒体都留在本机。独立测试可用 `prepare(state, cues, synth=callback, voice_id="fixture-r1")`，其中 `callback(ja)` 返回 WAV 或 Ogg 字节，`voice_id` 需标识声音和引擎版本。

## 双语时间轴

一条输入对应一个按成片秒数计算的空隙。上游剪辑程序负责核实证据归属、台词事实和队聊留白。输入按时间排序且不能重叠。每句必须有非空的证据编号列表。日文需含假名，中文需含汉字。每行最多 80 个字符，不接受控制标记、换行或路径分隔符。

```json
[
  {
    "start": 1.25,
    "end": 3.5,
    "ja": "間に合ったね。",
    "zh": "赶上了。",
    "evidence": ["event-1"]
  }
]
```

修改输入中的 `ja` 或 `zh` 后重新生成。保留原始空隙的结束时间。输出会新增本机 `audio_path`，并将 `end` 缩至实际语音结束时间。合成音频保存在 `state/narration`，格式为单声道 48 kHz、16 位 PCM WAV。完全相同的日文和语音配置复用缓存。仅修改中文或移动空隙不会重复合成。单句放不下时整句跳过，不截断音频。没有任何句子可用时报告 `no_voice_window`。配置缺失报告 `tts_unconfigured`，请求或解码失败报告 `tts_failed`。已经成功的句子可在重试时复用。

## 隔离验证

在 `apps/pubg-clips` 下运行以下测试。测试使用临时队列、合成音频和本地套接字，不连接真实语音服务或消息渠道。

```sh
python3.11 -m unittest discover -s tests -p 'test_notify*.py'
python3.11 -m unittest discover -s tests -p 'test_narration*.py'
```
