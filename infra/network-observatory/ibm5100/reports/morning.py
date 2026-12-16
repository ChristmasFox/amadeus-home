"""Yesterday's IBM-5100 owner report. Preview unless explicitly queued."""

import argparse
import hashlib
import json
import math
import os
import statistics
import subprocess
import urllib.parse
import urllib.request
from collections import Counter, defaultdict
from datetime import datetime, time, timedelta
from pathlib import Path
from zoneinfo import ZoneInfo

ZONE = ZoneInfo("Asia/Shanghai")
HERE = Path(__file__).resolve().parent
OUTBOX = Path("/DATA/AppData/openclaw/notifications")
NAMES = [
    "reachable",
    "game_id",
    "present_fps",
    "present_low_fps",
    "present_frame_p99_ms",
    "thermal_cpu_temperature_celsius",
    "gpu_temperature_celsius",
    "adlx_gpu_hotspot_celsius",
    "adlx_gpu_board_watts",
    "gpu_busy_percent",
    "cpu_busiest_percent",
    "probe_rtt_ms",
    "probe_loss_percent",
]


def read_day(day):
    address = subprocess.check_output(
        [
            "docker",
            "inspect",
            "amadeus-network-observatory-victoriametrics-1",
            "--format",
            "{{.NetworkSettings.Networks.ano_internal.IPAddress}}",
        ],
        text=True,
        timeout=10,
    ).strip()
    if not address:
        raise RuntimeError("VictoriaMetrics network missing")
    start = int(datetime.combine(day, time.min, ZONE).timestamp())
    pattern = "ibm5100_(" + "|".join(NAMES) + ")"
    query = urllib.parse.urlencode(
        {
            "match[]": '{job="ibm5100",instance="IBM-5100",__name__=~"'
            + pattern
            + '"}',
            "start": start,
            "end": start + 86399.999,
            "max_rows_per_line": 1000,
        }
    )
    data = defaultdict(dict)
    http = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    with http.open(
        f"http://{address}:8428/api/v1/export?{query}", timeout=30
    ) as response:
        for line in response:
            row = json.loads(line)
            labels = row["metric"]
            if labels.get("target", "internet") != "internet":
                continue
            values = data[labels["__name__"].removeprefix("ibm5100_")]
            for t, v in zip(row["timestamps"], row["values"], strict=True):
                if v is not None and math.isfinite(v):
                    values[t] = v
    return data


def duration(samples):
    mins, secs = divmod(samples * 2, 60)
    return f"{mins}分{secs:02}秒" if mins < 60 else f"{mins // 60}小时{mins % 60:02}分"


def summarize(data, games):
    facts = []

    def add(label, value):
        facts.append({"label": label, "value": value})

    def number(name, fn=max, unit="", digits=0):
        values = data[name].values()
        return f"{fn(values):.{digits}f}{unit}" if values else "—"

    def title(gid):
        return games.get(str(int(gid)), {}).get("title", "未识别").split(" · ")[0]

    seen = data["reachable"]
    if not seen:
        return "全天缺少探测记录。请检查 M204 采集桥和监控存储。", facts
    online = sum(v == 1 for v in seen.values())
    add("采集可达", duration(online))
    if len(seen) < 43200:
        add("探测覆盖", f"{len(seen) / 43200:.2%} · 时长可能偏低")
    if not online:
        return (
            "未采到电脑数据。若昨天开过机，请检查局域网连接和 Windows 采集服务。",
            facts,
        )
    games_seen = Counter(data["game_id"].values())
    for gid, count in games_seen.most_common(3):
        if gid == 0 and count < 15:
            continue
        add("🎮 " + title(gid), "前台约 " + duration(count))
    fps = data["present_fps"]
    slow = data["present_frame_p99_ms"]
    if fps:
        add("有效帧率", duration(len(fps)) + " · 包含菜单")
        add(
            "FPS 中位",
            number("present_fps", statistics.median)
            + " · 1% Low 中位 "
            + number("present_low_fps", statistics.median),
        )
    if slow:
        t = max(slow, key=slow.get)
        clock = datetime.fromtimestamp(t / 1000, ZONE).strftime("%H:%M:%S")
        add("P99 峰值", f"{slow[t]:.1f} ms · {clock}")
    add(
        "🌡 峰温",
        "CPU "
        + number("thermal_cpu_temperature_celsius", unit="°")
        + " · GPU "
        + number("gpu_temperature_celsius", unit="°"),
    )
    add(
        "显卡",
        "热点 "
        + number("adlx_gpu_hotspot_celsius", unit="°")
        + " · 峰值 "
        + number("adlx_gpu_board_watts", unit=" W"),
    )
    add(
        "公网探测",
        "中位 "
        + number("probe_rtt_ms", statistics.median, " ms")
        + " · 峰值 "
        + number("probe_rtt_ms", unit=" ms"),
    )
    add("丢包峰值", number("probe_loss_percent", max, "%", 1) + " · 30 次窗口")
    if not fps:
        advice = (
            "检测到游戏前台，未取得帧率。请检查 PresentMon。"
            if games_seen
            else "未记录到前台游戏，以下为整机采样。"
        )
    elif not slow:
        advice = "帧时间样本不足，暂不判断卡顿。"
    elif slow[t] >= 50:
        gid = data["game_id"].get(t, 0)
        advice = f"{title(gid)} {clock} 出现长帧。"

        def peak(name):
            return max(
                (v for ts, v in data[name].items() if t - 10000 < ts <= t), default=-1
            )

        if peak("gpu_busy_percent") >= 98:
            advice += "同期 GPU 接近满载，建议回看显存和渲染负载。"
        elif peak("cpu_busiest_percent") >= 98:
            advice += "同期最忙核心接近满载，建议回看 CPU 负载和后台任务。"
        else:
            advice += "建议回看前后 30 秒，确认是否在加载或切换场景。"
    else:
        advice = "有效窗口内 P99 帧时间均低于 50 ms。"
    if data["probe_loss_percent"] and max(data["probe_loss_percent"].values()) > 0:
        add("排查", "公网曾丢包，建议对照网关和游戏内延迟。")
    return advice, facts


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--queue", action="store_true")
    args = parser.parse_args()
    day = datetime.now(ZONE).date() - timedelta(days=1)
    games = json.loads((HERE.parent / "games.json").read_text())
    summary, facts = summarize(read_day(day), games)
    headline = f"*D-Mail · IBM-5100*　{day:%m/%d} 晨报"
    if not args.queue:
        print(headline + "\n\n" + summary + "\n")
        for item in facts:
            print(f"- {item['label']}：{item['value']}")
        print("\nEl Psy Kongroo.")
        return
    key = f"ibm5100-report:{day}:morning"
    owner = OUTBOX.stat()
    if owner.st_uid != 1000:
        raise RuntimeError("Unexpected owner outbox")
    os.setgroups([])
    os.setgid(owner.st_gid)
    os.setuid(owner.st_uid)
    subprocess.run(
        [
            HERE / "notify-owner.sh",
            "--source",
            "homelab",
            "--event-key",
            key,
            "--theme",
            "dmail",
            "--headline",
            headline,
            "--summary",
            summary,
            "--facts-json",
            json.dumps(facts, ensure_ascii=False),
            "--worldline-closing",
            "--outbox-dir",
            OUTBOX,
        ],
        check=True,
    )
    digest = hashlib.sha256(key.encode()).hexdigest()[:40]
    if not any(
        (OUTBOX / f"{digest}.{state}.json").exists()
        for state in ("pending", "gateway-owned.pending", "sent")
    ):
        raise RuntimeError("Missing outbox receipt")


if __name__ == "__main__":
    main()
