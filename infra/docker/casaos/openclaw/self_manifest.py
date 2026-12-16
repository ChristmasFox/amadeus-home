"""Build the Lab history from the image revision, never from untrusted commit text."""

import json
from pathlib import Path
import re
import subprocess
import sys


ROOT = Path(__file__).resolve().parents[4]
TOPICS = {
    "运行版本、变更记录和能力查询": ("plugins/amadeus/src/self",),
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


RELEASE_DETAILS = {
    "WhatsApp 视频支持结合关键画面和语音理解内容": "能结合画面和语音理解 WhatsApp 视频",
    "可按要求制作短动画，在聊天中直接发回": "能制作短动画并在聊天中发回",
    "赛后留言，还可另做日语解说和中日双语字幕版": "PUBG 赛后视频可附日语解说和中日双语字幕",
    "支持本地语音控制空调和音箱，追问时可沿用上次的设备": "用语音控制空调和音箱时能接着上次的设备追问",
    "修复 WhatsApp 群聊图片提及识别和 Steam 累计时长查询": "修复了群聊图片提及识别和 Steam 累计时长查询",
    "断线重连后恢复未发消息，回执不明时暂停重发": "重连后恢复未发消息，回执不明确时暂停重发",
    "修复空调切换模式时旧预设残留": "修复了空调切换模式后残留旧预设的问题",
    "新增多角色 WhatsApp 限时动态与群聊互动": "支持多角色参与 WhatsApp 限时动态和群聊",
    "完善日语语音和中日文字幕的交付": "改进了日语语音和中日文字幕的发送",
    "生图开始、完成和失败通知保留发起角色的语气": "生图进度通知会保留角色语气",
    "WhatsApp 连续发言支持短暂合并": "可以合并回复连续发来的 WhatsApp 消息",
    "在消息明确提及其他成员或 AI 时支持静默不打断": "群聊点名其他成员时可以保持安静",
    "语音回复的日文字幕改为由 speechText 确定性生成": "日文字幕改用实际朗读文本生成",
}


def git(*args: str) -> str:
    return subprocess.check_output(["git", *args], cwd=ROOT, text=True).strip()


def changes(base: str, revision: str) -> list[str]:
    paths = git("diff", "--name-only", "--no-renames", base, revision).splitlines()
    notes = []
    for topic, prefixes in TOPICS.items():
        if any(path.startswith(prefixes) for path in paths):
            notes.append("更新了" + topic)
    if not notes and any(path.startswith(("plugins/amadeus/src/", "integrations/openclaw/",
                                          "infra/docker/casaos/openclaw/", "scripts/patch-openclaw-"))
                         for path in paths):
        notes.append("更新了 Lab 运行组件")
    return notes[:8]


def release_details(revision: str, version: str) -> list[str]:
    if not git("ls-tree", "--name-only", revision, "--", "RELEASE_NOTES.md"):
        return []
    notes = git("show", f"{revision}:RELEASE_NOTES.md")
    if not notes.startswith(f"# Amadeus {version}\n"):
        return []
    return [description for phrase, description in RELEASE_DETAILS.items() if phrase in notes][:8]


def manifest(revision: str, built_at: str) -> dict:
    version = git("show", f"{revision}:VERSION")
    if not re.fullmatch(r"[0-9]+\.[0-9]+\.[0-9]+", version):
        raise ValueError("invalid image version")
    boundaries = git("log", "--first-parent", "-4", "--format=%H", revision, "--", "VERSION").splitlines()
    releases = []
    for release, previous in zip(boundaries, boundaries[1:]):
        number = git("show", f"{release}:VERSION")
        if re.fullmatch(r"[0-9]+\.[0-9]+\.[0-9]+", number):
            notes = release_details(release, number) or changes(previous, release)
            releases.append({"version": number, "notes": notes})
    return {"version": version, "revision": revision, "builtAt": built_at,
            "changes": changes(boundaries[0], revision) if boundaries else [], "releases": releases}


if __name__ == "__main__":
    print(json.dumps(manifest(*sys.argv[1:]), ensure_ascii=False, separators=(",", ":")))
