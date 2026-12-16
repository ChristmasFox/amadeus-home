"""Build the Lab history from the image revision, never from untrusted commit text."""

import json
from pathlib import Path
import re
import subprocess
import sys


ROOT = Path(__file__).resolve().parents[4]
TOPICS = {
    "自身版本、更新与能力查询": ("plugins/amadeus/src/self",),
    "短动画制作": ("plugins/amadeus/src/animation", "plugins/amadeus/src/illustrated-animation",
                    "integrations/openclaw/hyperframes/"),
    "家居控制": ("plugins/amadeus/src/capabilities/habitat/",),
    "语音回复": ("plugins/amadeus/src/voice-", "plugins/amadeus/src/speech-", "scripts/openclaw-voice-"),
    "图片处理": ("plugins/amadeus/src/image-", "plugins/amadeus/src/web-image"),
    "记忆与回顾": ("plugins/amadeus/src/memory-", "plugins/amadeus/src/private-memory",
                     "plugins/amadeus/src/dm-digest", "plugins/amadeus/src/remember"),
    "Steam 查询": ("plugins/amadeus/src/steam/",),
    "PUBG 数据查询": ("plugins/pubg/src/",),
    "联网检索": ("plugins/amadeus/src/realtime-facts",),
    "动态与角色互动": ("plugins/amadeus/src/lab-",),
    "WhatsApp 消息处理": ("plugins/amadeus/src/whatsapp-", "scripts/patch-openclaw-whatsapp-"),
    "回复投递": ("plugins/amadeus/src/delivery-", "integrations/openclaw/delivery-boundary/"),
}


def git(*args: str) -> str:
    return subprocess.check_output(["git", *args], cwd=ROOT, text=True).strip()


def changes(base: str, revision: str) -> list[str]:
    files = git("diff", "--name-status", "--no-renames", base, revision).splitlines()
    paths = [line.split("\t", 1)[1] for line in files]
    notes = []
    for topic, prefixes in TOPICS.items():
        if any(path.startswith(prefixes) for path in paths):
            verb = "新增" if f"A\t{prefixes[0]}.ts" in files else "更新了"
            notes.append(verb + topic)
    if not notes and any(path.startswith(("plugins/amadeus/src/", "integrations/openclaw/",
                                          "infra/docker/casaos/openclaw/", "scripts/patch-openclaw-"))
                         for path in paths):
        notes.append("更新了 Lab 运行组件")
    return notes[:8]


def manifest(revision: str, built_at: str) -> dict:
    version = git("show", f"{revision}:VERSION")
    if not re.fullmatch(r"[0-9]+\.[0-9]+\.[0-9]+", version):
        raise ValueError("invalid image version")
    boundaries = git("log", "--first-parent", "-4", "--format=%H", revision, "--", "VERSION").splitlines()
    releases = []
    for release, previous in zip(boundaries, boundaries[1:]):
        number = git("show", f"{release}:VERSION")
        if re.fullmatch(r"[0-9]+\.[0-9]+\.[0-9]+", number):
            releases.append({"version": number, "notes": changes(previous, release)})
    return {"version": version, "revision": revision, "builtAt": built_at,
            "changes": changes(boundaries[0], revision) if boundaries else [], "releases": releases}


if __name__ == "__main__":
    print(json.dumps(manifest(*sys.argv[1:]), ensure_ascii=False, separators=(",", ":")))
