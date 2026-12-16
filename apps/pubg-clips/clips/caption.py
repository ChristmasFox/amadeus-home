"""Prepare a text-only edit brief for Kurisu. No canned replies."""

import json
import re
import subprocess
from difflib import SequenceMatcher
from pathlib import Path

from .score import ROTATION
from .telemetry import instant


def brief(day, edit, matches, music, captures, recent):
    index = {e["id"]: (n, e) for n, match in enumerate(matches, 1) for e in match["events"]}
    cuts = []
    for shot in edit["shots"]:
        selected = []
        previous = {}
        for key, frame in zip(shot["evidence"], shot["event_frames"], strict=True):
            n, event = index[key]
            row = {"片中约第几秒": round(frame/60, 1), "对局序号": n, "事件": event["kind"], "当事人": event["actor"]}
            if "target" in event:
                row["对象"] = event["target"]
            if event["kind"] == "kill" and event["actor"] == "self":
                t = instant(event["at"])
                if n in previous:
                    row["距上次个人淘汰秒数"] = round((t - previous[n]).total_seconds(), 1)
                previous[n] = t
            selected.append(row)
        cuts.append({"段落": shot["role"], "片中起点秒": round(shot["at_frame"]/60, 1),
                     "时长秒": round((shot["out_frame"]-shot["in_frame"])/60, 1), "入选事件": selected})
    return {"日期": day, "成片秒数": round(edit["frames"]/60, 1), "当日对局数": len(matches),
            "候选录像数": captures, "配乐": music if music in ROTATION else ("自选" if music else None),
            "剪辑顺序": cuts, "近期短评": recent[:5]}


def generate(data: dict, runner: Path, machine: str) -> str:
    """Return an empty caption on timeout, malformed output or repetition."""
    try:
        result = subprocess.run(
            ["orb", "-m", machine, "-u", "root", "docker", "exec", "-i", "-w", "/app", "openclaw",
             "node", "--input-type=module", "-e", runner.read_text()],
            input=json.dumps(data, ensure_ascii=False).encode(), capture_output=True, timeout=65, check=True)
        reply = json.loads(result.stdout)["text"].strip()
        if not 4 <= len(reply) <= 100 or not re.search(r"[一-鿿]", reply):
            return ""
        if re.search(r"https?://|MEDIA:|NO_REPLY|\[\[|[<>\n]|\d{7,}|系统提示|调用失败", reply, re.I):
            return ""
        if any(SequenceMatcher(None, reply, old).ratio() > .8 for old in data["近期短评"]):
            return ""
        return reply
    except (OSError, subprocess.SubprocessError, ValueError, KeyError, TypeError, AttributeError):
        return ""
