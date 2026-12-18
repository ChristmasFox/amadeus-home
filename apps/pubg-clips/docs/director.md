# 每日精选分镜

[分镜程序](../clips/director.py)接收入库清单和已核验的当天对局。它只输出剪辑清单。原片路径、游戏账号、聊天记录都留在本机。自动选段不调用模型。

## 手动锁片

不用等对局数据。给 `plan(materials, overrides=...)` 传入下面的结构。把示例摘要替换为本机入库清单的 `sha256`。数组顺序就是播放顺序，未列出的镜头不入片。

```json
{
  "shots": [
    {
      "sha256": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      "in_frame": 600,
      "out_frame": 900,
      "role": "hook"
    },
    {
      "sha256": "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
      "in_frame": 1200,
      "out_frame": 2100,
      "role": "climax",
      "accent_frame": 1680
    }
  ]
}
```

所有帧号从 0 开始，按每秒 60 帧计。区间含入点、不含出点。这里第一段取第 10 秒到第 15 秒，第二段取第 20 秒到第 35 秒。第二段的强调点在原片第 28 秒，对应成片第 13 秒。手动指定的入点、出点和顺序优先，程序不会再把它们吸附到节拍上。

`role` 允许 `manual`、`hook`、`setup`、`rise`、`pause`、`climax`、`payoff` 和 `outro`，默认 `manual`。`accent_frame` 可省略。单条合计最多 240 秒。重复使用同一原片时，各段不得重叠。空清单、失效的摘要、越界帧号、任意滤镜或命令均会被拒绝。

## 自动选段

`plan(materials, report, player_id=..., bpm=144, beat_offset=0.0)` 只接受以北京时间开局日核实的 `ready` 报告。每段只从校时可信且只命中一场的录像中选取。已标记观战、账号或比赛冲突、同场只有队友在别处完成的事件都留作手选。

### 每日燃剪 Hype V2

从配置的 `hype_from` 当天起，每日流程调用 `plan(..., hype=True)`。同设备的录像若缺少可信校时，可用另一条已校时录像中重叠的 4 秒动态画面核实时间。静止或匹配不唯一时放弃校准。击杀仍由对局数据确认。

同一录像可选多段，复活后的交战也能入选。重叠录像按事件去重。相邻交战优先连剪，预算紧张时先缩短前后文。按有画面的对局数、击杀、未配对击倒、救援和胜利分配时长，再按节拍调整。含尾声最多 120 秒。每个燃剪版本的 `coverage.json` 分列入选、预算不足和没有可用画面的事件数。

### 普通模式

普通模式在本人出局后停止选用这一局的后续事件。

| 模板 | 触发条件 | 剪法 |
| --- | --- | --- |
| `single` | 一个候选 | 保留起因和反应，不循环补时 |
| `build` | 多个候选 | 按时间排列。第一段交代前情，中段倒地或出局时放缓，末段收束 |
| `callback` | 前一场倒地后出局，后一场倒地后被救起，两段都有依据 | 先放救援前的短引子，回望第一场，再从引子下一帧接回。引子切点撞上对白时保留顺序剪辑 |
| `outro` | 只剩手动指定的尾声 | 完整保留指定区间。成功选出主段时，尾声追加在主段之后 |
| `empty` | 证据不足或无候选 | 返回空镜头及原因，保留原片 |

同一段中，事件间隔超过 12 秒或同一组超过 30 秒时另起一组。优先选择事件较多的一组，数量相同时取较近的一组。默认向前保留 8 秒，向后保留 5 秒。连续保存的候选时间重叠时，依次优先考虑双锚点、事件数、可用的前后文。只取一个版本。自动主段最多 6 段、总计最多 150 秒。

`bpm` 取 40 到 300。`beat_offset` 是第一个参考拍在成片中的秒数，可正可负。默认每 25 帧一拍，以成片时间累计相位。程序只在有余量时微调入点和出点，保留至少 2 秒的关键事件前后文才会主动收短相应一侧。原片不足时保留能用的区间。已测得的队聊和麦克风活动前后各留 12 帧，剪点遇到对白优先保留整句。

### 排除、校准和趣事尾声

自动模式可把下列可选项传给 `overrides`。这些字段和 `shots` 互斥。三项各用独立的原片摘要。

```json
{
  "exclude": ["aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"],
  "anchors": {
    "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb": [
      {"event_id": "first-confirmed-event", "frame": 1470},
      {"event_id": "second-confirmed-event", "frame": 1830}
    ]
  },
  "outro": {
    "sha256": "cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc",
    "in_frame": 420,
    "out_frame": 930
  }
}
```

锚点是你在原片中确认的本人相关事件。用报告中的实际 `event.id` 代替示例。首帧时刻按保存请求时间加上两机时差再减去片长估算。校时不确定度超过 2 秒，或时差绝对值与不确定度合计超过 3 秒，原片只供手选。

两处观测至少相隔 1 秒，且各自相对估算位置的偏移不超过 2 秒、偏移差不超过 12 帧，才按偏移中位数校准。超出偏差限制时，整段留作手选。只有一个可信锚点时保留宽镜头，省略精确强调帧。程序不会自动识别画面提示或转写笑声。

`outro` 可以指定一段没有统计事件的现场对话。该原片不再参与其他自动选段，尾声不生成旁白。

## 导出和解说

`validate(edit, materials)` 检查清单摘要、原片身份、时长、连续性、重复区间和事件标记。清单中 `at_frame`、`accent_frame` 和 `event_frames` 都是成片帧号。`in_frame` 与 `out_frame` 仍是原片帧号。`rejected` 记录未采用的摘要和原因，不参与分镜修订号 `revision` 的计算。

`cues(edit, report, materials)` 仅为有事件依据的镜头预留配音段。原片必须有独立的 `mic`、`chat` 音轨和测过的人声区间 `speech`。空数组表示已检查且无人声，缺失表示未检查。每段最多一句，留白 1.5 至 4 秒。没有合适空隙就跳过。

改写本地日文或中文后，用 `validate_cues(edit, report, materials, requests)` 检查时间和事件关联。可以缩短窗口或删句，不能扩大、倒序、复用或更换依据。改写后的语义由编辑者确认。[语音模块](kurisu.md)按实际音频时长收紧字幕区间，过长时整句跳过。

校时不确定度超过 1 秒且不超过 2 秒时，只选扩大误差范围后仍唯一匹配的对局。片段须含本人击倒、淘汰、救援或获救，事件组前后各留出误差和至少两秒余量。此时只取宽镜头，停用精确锚点与自动解说。
