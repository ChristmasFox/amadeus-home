"""Compile source-relative cuts into a contiguous 60 fps timeline."""

import hashlib
import json
import math
import re
from dataclasses import dataclass

FPS = 60
MAX_FRAMES = 240 * FPS
ROLES = {"manual", "hook", "setup", "rise", "pause", "climax", "payoff", "outro"}
REF = ("sha256", "device_id", "capture_id")


@dataclass(frozen=True)
class Mark:
    uid: str
    frame: int
    kind: str


@dataclass(frozen=True)
class Cut:
    source: dict
    first: int
    stop: int
    role: str
    accent: int | None = None
    marks: tuple[Mark, ...] = ()
    correction: int | None = None

    def shot(self, at: int) -> dict:
        shift = at - self.first
        return {
            **{k: self.source[k] for k in REF},
            "in_frame": self.first, "out_frame": self.stop, "at_frame": at, "role": self.role,
            "accent_frame": None if self.accent is None else self.accent + shift,
            "evidence": [m.uid for m in self.marks],
            "event_frames": [m.frame + shift for m in self.marks],
            "source_offset_frames": self.correction,
            "confidence": "anchored" if self.correction is not None else "clock" if self.marks else "manual",
        }


def _frames(source: dict) -> int:
    return math.floor(source["duration"] * FPS + 1e-7)


def _range(source: dict, start: int, end: int, role: str, accent: int | None) -> None:
    if (type(start) is not int or type(end) is not int or not 0 <= start < end <= _frames(source)
            or not isinstance(role, str) or role not in ROLES):
        raise ValueError("invalid_cut")
    if accent is not None and (type(accent) is not int or not start <= accent < end):
        raise ValueError("invalid_accent")


def _manual(catalog: dict, row: dict) -> Cut:
    if not isinstance(row, dict) or row.keys() - {"sha256", "in_frame", "out_frame", "role", "accent_frame"}:
        raise ValueError("invalid_shot")
    digest = row.get("sha256")
    if not isinstance(digest, str) or digest not in catalog:
        raise ValueError("missing_capture")
    source = catalog[digest]
    start, end = row.get("in_frame"), row.get("out_frame")
    role, accent = row.get("role", "manual"), row.get("accent_frame")
    _range(source, start, end, role, accent)
    return Cut(source, start, end, role, accent)


def _revision(edit: dict) -> str:
    decision = {k: edit[k] for k in ("version", "fps", "bpm", "beat_offset", "frames", "shots")}
    return hashlib.sha256(json.dumps(decision, sort_keys=True, allow_nan=False).encode()).hexdigest()


def _grid(bpm: float, offset: float) -> None:
    if (type(bpm) not in (int, float) or not 40 <= bpm <= 300
            or type(offset) not in (int, float) or not -240 <= offset <= 240):
        raise ValueError("invalid_beat_grid")


def validate(edit: dict, materials: list[dict]) -> None:
    if (not isinstance(edit, dict) or edit.keys() != {
        "version", "fps", "bpm", "beat_offset", "shots", "frames", "rejected", "revision", "template"
    } or edit["version"] != 1 or edit["fps"] != FPS or not isinstance(edit["shots"], list)
            or type(edit["frames"]) is not int or edit["revision"] != _revision(edit)):
        raise ValueError("invalid_timeline")
    _grid(edit["bpm"], edit["beat_offset"])
    index = {tuple(source[k] for k in REF): source for source in materials}
    at, used, seen = 0, {}, set()
    for shot in edit["shots"]:
        if not isinstance(shot, dict) or shot.keys() != {
            *REF, "in_frame", "out_frame", "at_frame", "role", "accent_frame",
            "evidence", "event_frames", "source_offset_frames", "confidence"
        } or not all(isinstance(shot[k], str) for k in REF):
            raise ValueError("invalid_shot")
        source = index.get(tuple(shot[k] for k in REF))
        if source is None or not re.fullmatch("[a-f0-9]{64}", shot["sha256"]):
            raise ValueError("missing_capture")
        start, end = shot["in_frame"], shot["out_frame"]
        accent = shot["accent_frame"]
        if type(shot["at_frame"]) is not int or shot["at_frame"] != at:
            raise ValueError("non_contiguous")
        if accent is not None and type(accent) is not int:
            raise ValueError("invalid_accent")
        _range(source, start, end, shot["role"], None if accent is None else accent - at + start)
        spans = used.setdefault(shot["sha256"], [])
        if any(start < right and end > left for left, right in spans):
            raise ValueError("repeated_footage")
        spans.append((start, end))
        stop = at + end - start
        ids, frames = shot["evidence"], shot["event_frames"]
        if (not isinstance(ids, list) or not isinstance(frames, list) or len(ids) != len(frames)
                or not all(isinstance(uid, str) and uid for uid in ids)
                or seen.intersection(ids) or len(set(ids)) != len(ids)
                or not all(type(f) is int and at <= f < stop for f in frames)):
            raise ValueError("invalid_evidence")
        seen.update(ids)
        at = stop
    if at != edit["frames"] or at > MAX_FRAMES:
        raise ValueError("invalid_length")


def plan(materials: list[dict], report: dict | None = None, *, overrides: dict | None = None,
         bpm: float = 144, beat_offset: float = 0.0, player_id: str | None = None) -> dict:
    _grid(bpm, beat_offset)
    catalog = {}
    for source in sorted(materials, key=lambda s: (not s.get("timing_trusted"), s["device_id"], s["capture_id"])):
        catalog.setdefault(source["sha256"], source)
    if (not isinstance(overrides, dict) or overrides.keys() != {"shots"}
            or not isinstance(overrides["shots"], list) or not overrides["shots"]):
        raise ValueError("invalid_edits")
    cuts = [_manual(catalog, row) for row in overrides["shots"]]
    shots, at = [], 0
    for cut in cuts:
        shots.append(cut.shot(at))
        at += cut.stop - cut.first
    edit = {"version": 1, "fps": FPS, "bpm": float(bpm), "beat_offset": float(beat_offset),
            "shots": shots, "frames": at, "rejected": [], "template": "manual"}
    edit["revision"] = _revision(edit)
    validate(edit, materials)
    return edit
