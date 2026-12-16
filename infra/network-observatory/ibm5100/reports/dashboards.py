"""Render the three file-provisioned Grafana dashboards."""

import json
import sys
from pathlib import Path

SOURCE = {"type": "prometheus", "uid": "ano-ibm5100-vm"}
GAMES = json.loads(Path(__file__).parents[1].joinpath("games.json").read_text())
TITLES = {"daily": "每日报告", "performance": "游戏性能分析", "history": "长期趋势"}
LIVE = "ibm-5100-gaming"


def metric(name):
    target = ',target="internet"' if name.startswith("probe_") else ""
    return "ibm5100_" + name + '{job="ibm5100",instance="IBM-5100"' + target + "}"


def build(key):
    panels = []
    trend = key == "history"
    window = "24h" if trend else "$__range"
    step = "1h" if trend else "2s"

    def add(
        title, unit, series, *, stat=False, full=False, description="", mappings=None
    ):
        width = 24 if full else 8 if stat else 12
        height = 4 if stat else 8
        prev = panels[-1]["gridPos"] if panels else {"x": 0, "y": 0, "w": 0, "h": 0}
        x, y = prev["x"] + prev["w"], prev["y"]
        if x + width > 24 or prev["h"] != height:
            x, y = 0, y + prev["h"]
        defaults = {
            "unit": unit,
            "decimals": 1,
            "noValue": "无样本",
            "color": {"mode": "palette-classic"},
        }
        options = {
            "tooltip": {"mode": "multi"},
            "legend": {"displayMode": "list", "placement": "bottom"},
        }
        if stat:
            options = {
                "graphMode": "none",
                "colorMode": "value",
                "textMode": "value",
                "reduceOptions": {"calcs": ["lastNotNull"], "values": False},
            }
        else:
            defaults["custom"] = {
                "drawStyle": "line",
                "lineWidth": 2,
                "fillOpacity": 10,
                "showPoints": "auto",
                "spanNulls": False,
            }
        if mappings:
            defaults.update(mappings=mappings, decimals=0)
            defaults["custom"].update(lineInterpolation="stepAfter", fillOpacity=0)
        targets = [
            {
                "refId": chr(65 + i),
                "datasource": SOURCE,
                "legendFormat": label,
                "expr": expr,
                "instant": stat,
                "range": not stat,
                "interval": step,
            }
            for i, (label, expr) in enumerate(series)
        ]
        panels.append(
            {
                "id": len(panels) + 1,
                "type": "stat" if stat else "timeseries",
                "title": title,
                "gridPos": {"x": x, "y": y, "w": width, "h": height},
                "description": description,
                "datasource": SOURCE,
                "targets": targets,
                "options": options,
                "interval": step,
                "fieldConfig": {"defaults": defaults, "overrides": []},
            }
        )

    def roll(name, func="max"):
        return f"{func}_over_time({metric(name)}[{window}])"

    def raw(name):
        func = "max"
        if name == "game_id":
            func = "last"
        elif name in ("present_fps", "present_low_fps"):
            func = "min"
        return f"{func}_over_time({metric(name)}[$__interval])"

    def duration(name):
        return f"count_over_time({metric(name)}[{window}]) * 2"

    def card(title, unit, expr):
        add(title, unit, [(title, expr)], stat=True)

    online = roll("reachable", "sum") + " * 2"
    fps = roll("present_fps", "median")
    low = roll("present_low_fps", "median")
    p99 = roll("present_frame_p99_ms")
    if trend:
        add(
            "每个时点前 24 小时 · 采集时长",
            "s",
            [
                ("可达", online),
                ("游戏前台", duration("game_id")),
                ("有效帧率", duration("present_fps")),
            ],
            full=True,
            description="按 2 秒采样估算。下方均为滚动 24 小时，按小时取点，涵盖所有游戏。",
        )
        add("帧率 · 24h 中位数", "suffix:FPS", [("FPS", fps), ("1% Low", low)])
        add("最慢窗口 · 24h", "ms", [("P99 峰值", p99)])
    else:
        if key == "daily":
            card("采集可达 · 估算", "s", online)
            card("游戏前台 · 估算", "s", duration("game_id"))
            card("有效帧率 · 估算", "s", duration("present_fps"))
        card("FPS 中位数", "suffix:FPS", fps)
        card("1% Low · 窗口中位数", "suffix:FPS", low)
        card("P99 帧时间峰值", "ms", p99)
        if key == "daily":
            card("CPU 峰温", "celsius", roll("thermal_cpu_temperature_celsius"))
            card("GPU 热点峰温", "celsius", roll("adlx_gpu_hotspot_celsius"))
            card("公网往返中位数", "ms", roll("probe_rtt_ms", "median"))
            add(
                "内存与显存 · 区间峰值",
                "bytes",
                [
                    ("内存", raw("memory_used_bytes")),
                    ("显存", raw("gpu_memory_used_bytes")),
                ],
            )
            add(
                "网卡吞吐 · 区间峰值",
                "bps",
                [
                    ("下载", raw("network_receive_bps")),
                    ("上传", raw("network_send_bps")),
                ],
            )
        names = {k: {"text": v["title"]} for k, v in GAMES.items()}
        names["0"] = {"text": "未识别"}
        add(
            "前台游戏 · 拖选时段查看该段统计",
            "none",
            [("游戏", raw("game_id"))],
            mappings=[{"type": "value", "options": names}],
            full=True,
            description="统计包含所选区间内所有前台游戏。切出后留空，概览缩放可能漏掉短暂变化。",
        )
        add(
            "帧率与低帧 · 区间最低值",
            "suffix:FPS",
            [("FPS", raw("present_fps")), ("1% Low", raw("present_low_fps"))],
        )
        add(
            "帧时间 · 区间峰值",
            "ms",
            [
                ("平均", raw("present_frame_time_ms")),
                ("P99", raw("present_frame_p99_ms")),
            ],
        )
        if key == "performance":
            add(
                "负载与单核瓶颈线索",
                "percent",
                [
                    ("CPU", raw("cpu_busy_percent")),
                    ("最忙核心", raw("cpu_busiest_percent")),
                    ("GPU", raw("gpu_busy_percent")),
                ],
            )
            add(
                "内存与显存占用",
                "percent",
                [
                    (
                        label,
                        raw(name + "_used_bytes")
                        + " / "
                        + raw(name + "_total_bytes")
                        + " * 100",
                    )
                    for label, name in [("内存", "memory"), ("显存", "gpu_memory")]
                ],
            )
    for title, unit, fields in [
        (
            "温度",
            "celsius",
            [
                ("CPU", "thermal_cpu_temperature_celsius"),
                ("GPU", "gpu_temperature_celsius"),
                ("热点", "adlx_gpu_hotspot_celsius"),
            ],
        ),
        ("显卡功耗", "watt", [("板卡", "adlx_gpu_board_watts")]),
        (
            "公网探测 · 非游戏服",
            "ms",
            [("往返", "probe_rtt_ms"), ("抖动", "probe_jitter_ms")],
        ),
        ("公网丢包 · 30 次探测", "percent", [("丢包", "probe_loss_percent")]),
    ]:
        add(
            title + (" · 24h 峰值" if trend else " · 区间峰值"),
            unit,
            [(label, roll(name) if trend else raw(name)) for label, name in fields],
        )
    links = [
        {"type": "link", "title": label, "url": "/d/" + uid, "keepTime": False}
        for uid, label in [(LIVE, "实时监控")]
        + [("ibm-5100-" + k, v) for k, v in TITLES.items() if k != key]
    ]
    start, end = ("now-30d", "now") if trend else ("now-1d/d", "now-1d/d")
    return {
        "uid": "ibm-5100-" + key,
        "title": "IBM-5100 · " + TITLES[key],
        "schemaVersion": 39,
        "timezone": "Asia/Shanghai",
        "time": {"from": start, "to": end},
        "panels": panels,
        "links": links,
        "graphTooltip": 1,
        "editable": False,
        "refresh": "",
    }


if __name__ == "__main__":
    for name in TITLES:
        board = build(name)
        Path(sys.argv[1], board["uid"] + ".json").write_text(
            json.dumps(board, ensure_ascii=False, indent=2) + "\n"
        )
