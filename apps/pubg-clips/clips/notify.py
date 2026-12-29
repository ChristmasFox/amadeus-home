"""Private, ordered owner notifications. Only flush writes to an outbox."""

from __future__ import annotations

import fcntl
import hashlib
import json
import re
import sqlite3
import subprocess
from contextlib import closing
from datetime import date
from pathlib import Path

_SCRIPT = Path(__file__).resolve().parents[3] / "scripts" / "notify-owner.sh"
_MESSAGES = {
    "cleanup_failed": ("录像清理失败", "部分文件未能清理，将自动重试。"),
    "upload_recovered": ("录像已恢复入库", "此前告警的录像已校验通过并存入 Avalon。"),
    "upload_ok": ("录像已入库", "这一段原片已存入 Avalon。"),
    "upload_failed": ("录像入库失败", "尚未确认这一段原片可用。"),
    "day_waiting": ("对局数据待核验", "自动剪辑仍在等待。"),
    "uploads_waiting": ("还有录像在上传", "对局数据已齐，等待录像回执后再剪。"),
    "day_ready": ("对局数据已核齐", "当日比赛和事件记录已通过核验。"),
    "day_corrected": ("对局数据已更正", "已重新核齐当日比赛和事件记录。"),
    "day_empty": ("当日没有对局", "已核实当日没有比赛。"),
    "edit_started": ("原声精选开始剪辑", "正在剪辑已选片段。"),
    "edit_ready": ("原声精选已就绪", "可在本地查看，或按需生成日语解说版。"),
    "edit_failed": ("原声精选剪辑失败", "本次未生成可用的新版本。"),
    "edit_skipped": ("本次跳过剪辑", "没有可用于自动剪辑的片段。"),
    "voice_started": ("日语解说开始制作", "正在制作旁白和中日字幕。"),
    "voice_ready": ("日语解说版已就绪", "已保留原声版。"),
    "delivery_failed": ("每日精选投递失败", "尚未确认视频送达，请核对私聊回执。"),
    "voice_failed": ("日语解说版制作失败", "原声版仍可查看。"),
}
_REASONS = {
    "obs_failed": "OBS 未确认保存成功。",
    "source_invalid": "本地原片缺失或已变化，请核对。",
    "upload_stalled": "连续 5 分钟没有上传进展，仍在等待重试。",
    "upload_interrupted": "上传中断。",
    "checksum_mismatch": "文件校验失败。",
    "volume_unavailable": "存储卷不可用。",
    "insufficient_space": "存储空间不足。",
    "upload_invalid": "分块或媒体文件未通过校验。",
    "low_space": "存储空间不足。",
    "id_conflict": "同一采集编号对应了不同文件。",
    "storage_error": "请检查存储卷和文件访问权限。",
    "coverage_unknown": "上游还无法确认全天的个人对局。",
    "snapshot_stale": "快照过期。",
    "missing_telemetry": "缺少对局事件记录。",
    "pending_upload": "还有录像待上传。",
    "no_footage": "尚未收到录像。",
    "no_trusted_shots": "无法可靠匹配录像与对局。",
    "render_failed": "导出未通过检查。",
    "no_voice_window": "旁白放不进可用空隙。",
    "tts_failed": "语音合成失败。",
    "tts_unconfigured": "尚未配置语音服务。",
}
_LABELS = {"day": "日期", "expected": "应有局数", "verified": "已核实局数",
           "count": "片段数", "duration": "时长（秒）"}


def _presentation(event: dict) -> tuple[str, str]:
    if not isinstance(event, dict) or event.keys() - _LABELS.keys() - {"key", "kind", "reason"}:
        raise ValueError("invalid_notification_fields")
    kind, key, reason = event.get("kind"), event.get("key"), event.get("reason", "")
    if not isinstance(kind, str) or kind not in _MESSAGES or not isinstance(reason, str):
        raise ValueError("invalid_notification")
    if not isinstance(key, str) or not key.strip() or len(key) > 1024:
        raise ValueError("invalid_notification_key")
    day = event.get("day")
    if "day" in event or not kind.startswith("upload_"):
        if not isinstance(day, str) or not re.fullmatch(r"[0-9]{4}-[0-9]{2}-[0-9]{2}", day):
            raise ValueError("invalid_day")
        date.fromisoformat(day)
    for field in ("expected", "verified", "count"):
        if field in event and (type(event[field]) is not int or not 0 <= event[field] <= 1_000_000):
            raise ValueError("invalid_count")
    expected, verified = event.get("expected"), event.get("verified")
    if (expected is None) != (verified is None) or (expected is not None and verified > expected):
        raise ValueError("invalid_match_counts")
    if kind in {"day_ready", "day_corrected"} and (not expected or expected != verified):
        raise ValueError("incomplete_day")
    if kind == "day_empty" and expected != 0:
        raise ValueError("nonempty_day")
    duration = event.get("duration")
    if ("duration" in event or kind == "upload_ok") and (
            type(duration) not in (int, float) or not 0 < duration <= 86400):
        raise ValueError("invalid_duration")

    headline, summary = _MESSAGES[kind]
    missing = kind == "edit_skipped" and reason == "no_trusted_shots"
    if missing:
        headline, summary = "每日精选剪辑失败", "已有录像，但没有生成成片。"
    if kind.endswith(("_failed", "_waiting", "_skipped")):
        summary += _REASONS.get(reason, "")
    facts = [{"label": label, "value": event[k]} for k, label in _LABELS.items() if k in event]
    daily = kind.startswith("day_")
    args = ["--source", "pubg-sync" if daily else "media",
            "--theme", "dmail" if daily else "worldline_observation",
            "--severity", "warning" if missing or kind.endswith("_failed") else "info",
            "--headline", headline, "--summary", summary,
            "--facts-json", json.dumps(facts, ensure_ascii=False)]
    return "pubg-clips:" + hashlib.sha256(key.encode()).hexdigest(), json.dumps(args)


def _connect(state: Path) -> sqlite3.Connection:
    state.mkdir(mode=0o700, parents=True, exist_ok=True)
    db = sqlite3.connect(state / "notifications.sqlite3")
    db.execute("""CREATE TABLE IF NOT EXISTS events (
        key TEXT UNIQUE NOT NULL, args TEXT NOT NULL, queued INTEGER NOT NULL DEFAULT 0
    )""")
    return db


def record(state: Path, event: dict) -> bool:
    return record_many(state, [event]) == 1


def record_many(state: Path, events: list[dict]) -> int:
    rows = [_presentation(event) for event in events]
    with closing(_connect(state)) as db, db:
        return db.executemany("INSERT OR IGNORE INTO events(key,args) VALUES (?,?)", rows).rowcount


def _enqueue(outbox: Path, machine: str | None, key: str, args: str) -> bool:
    remote = ["--remote-machine", machine] if machine else []
    subprocess.run(["bash", str(_SCRIPT), "--outbox-dir", str(outbox), *remote,
                    "--event-key", key, *json.loads(args)], timeout=20, check=True,
                   stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    digest = hashlib.sha256(key.encode()).hexdigest()[:40]
    for suffix in ("pending", "gateway-owned.pending", "sent"):
        marker = outbox / f"{digest}.{suffix}.json"
        try:
            if machine:
                result = subprocess.run(["orb", "-m", machine, "-u", "root", "cat", str(marker)],
                                        timeout=10, check=False, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
                if result.returncode:
                    continue
                raw = result.stdout
            else:
                raw = marker.read_bytes()
            obj = json.loads(raw)
            if isinstance(obj, dict) and obj.get("eventKey") == key:
                return True
        except (FileNotFoundError, ValueError):
            continue
    return False


def flush(state: Path, *, outbox: Path, machine: str | None = None, failures_only: bool = False) -> dict:
    if not outbox.is_absolute() or ".." in outbox.parts or len(outbox.parts) < 3:
        raise ValueError("unsafe_outbox")
    if machine is not None:
        if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_-]{0,62}", machine) or outbox.name != "notifications":
            raise ValueError("invalid_remote_outbox")
    elif outbox.is_symlink() or (outbox.is_dir() and outbox.stat().st_mode & 0o077):
        raise ValueError("outbox_must_be_private")

    queued = failed = 0
    with closing(_connect(state)) as db, (state / "notify.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        pending = db.execute("SELECT key,args FROM events WHERE queued=0 ORDER BY rowid").fetchall()
        for key, args in pending:
            if failures_only:
                # Preserve failure recovery even when ordinary successes are muted.
                fields = json.loads(args)
                if (fields[fields.index("--severity") + 1] != "warning"
                        and fields[fields.index("--headline") + 1] != _MESSAGES["upload_recovered"][0]):
                    with db:
                        db.execute("UPDATE events SET queued=-1 WHERE key=?", (key,))
                    continue
            try:
                ok = _enqueue(outbox, machine, key, args)
            except (OSError, subprocess.SubprocessError):
                ok = False
            if not ok:
                failed = 1
                break
            with db:
                db.execute("UPDATE events SET queued=1 WHERE key=?", (key,))
            queued += 1
        left, = db.execute("SELECT count(*) FROM events WHERE queued=0").fetchone()
    return {"queued": queued, "pending": left, "failed": failed}
