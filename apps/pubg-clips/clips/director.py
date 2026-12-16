"""Compile source-relative cuts into a contiguous 60 fps timeline."""

import hashlib
import json
import math
import re
from dataclasses import dataclass, replace
from datetime import datetime
from statistics import median
from typing import Literal
from zoneinfo import ZoneInfo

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
    confidence: str = "manual"

    def shot(self, at: int) -> dict:
        shift = at - self.first
        return {
            **{k: self.source[k] for k in REF},
            "in_frame": self.first, "out_frame": self.stop, "at_frame": at, "role": self.role,
            "accent_frame": None if self.accent is None else self.accent + shift,
            "evidence": [m.uid for m in self.marks],
            "event_frames": [m.frame + shift for m in self.marks],
            "source_offset_frames": self.correction,
            "confidence": self.confidence,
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
    decision = {k: edit[k] for k in ("version", "fps", "bpm", "beat_offset", "frames", "shots", "template")}
    return hashlib.sha256(json.dumps(decision, sort_keys=True, allow_nan=False).encode()).hexdigest()


def _grid(bpm: float, offset: float) -> None:
    if (type(bpm) not in (int, float) or not 40 <= bpm <= 300
            or type(offset) not in (int, float) or not -240 <= offset <= 240):
        raise ValueError("invalid_beat_grid")


def validate(edit: dict, materials: list[dict]) -> None:
    keys = {"version", "fps", "bpm", "beat_offset", "shots", "frames", "rejected", "revision", "template"}
    if (not isinstance(edit, dict) or edit.keys() != keys or edit["version"] != 1 or edit["fps"] != FPS
            or not isinstance(edit["shots"], list) or type(edit["frames"]) is not int
            or edit["revision"] != _revision(edit)):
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
        correction = shot["source_offset_frames"]
        if shot["confidence"] == "anchored":
            if type(correction) is not int or abs(correction) > 2 * FPS:
                raise ValueError("invalid_anchor")
        elif correction is not None or shot["confidence"] not in ("clock", "manual"):
            raise ValueError("invalid_timing")
        seen.update(ids)
        at = stop
    if at != edit["frames"] or at > MAX_FRAMES:
        raise ValueError("invalid_length")


def plan(materials: list[dict], report: dict | None = None, *, overrides: dict | None = None,
         bpm: float = 144, beat_offset: float = 0.0, player_id: str | None = None, hype: bool = False) -> dict:
    _grid(bpm, beat_offset)
    catalog = {}
    for source in sorted(materials, key=lambda s: (not s.get("timing_trusted"), s["device_id"], s["capture_id"])):
        catalog.setdefault(source["sha256"], source)
    options = {} if overrides is None else overrides
    if not isinstance(options, dict):
        raise TypeError("invalid_edits")
    if "shots" in options:
        rows = options["shots"]
        if options.keys() != {"shots"} or not isinstance(rows, list) or not rows:
            raise ValueError("invalid_edits")
        cuts = [_manual(catalog, row) for row in rows]
        template, rejected = "manual", []
    else:
        cuts, template, rejected = _story(catalog, report, options, bpm, beat_offset, player_id, hype)
    shots, at = [], 0
    for cut in cuts:
        shots.append(cut.shot(at))
        at += cut.stop - cut.first
    edit = {"version": 1, "fps": FPS, "bpm": float(bpm), "beat_offset": float(beat_offset),
            "shots": shots, "frames": at, "rejected": rejected, "template": template}
    edit["revision"] = _revision(edit)
    validate(edit, materials)
    return edit


@dataclass(frozen=True)
class Candidate:
    origin: int
    match_id: str
    cut: Cut

    def rank(self) -> tuple:
        c = self.cut
        context = min(8 * FPS, c.marks[0].frame - c.first) + min(5 * FPS, c.stop - c.marks[-1].frame)
        return (c.confidence == "anchored", len(c.marks), context, self.origin, c.source["sha256"])


def _time(iso: str) -> int:
    stamp = datetime.fromisoformat(iso)
    if stamp.tzinfo is None:
        raise ValueError("missing_zone")
    return round(stamp.timestamp() * FPS)


def _origin(source: dict, *, wide=False) -> int | None:
    offset, error = source.get("clock_offset_ms"), source.get("clock_uncertainty_ms")
    if (source.get("timing_trusted") is not True or type(offset) not in (int, float)
            or type(error) not in (int, float) or not 0 <= error <= (2000 if wide else 1000) or not abs(offset) + error <= 3000):
        return None
    try:
        return _time(source["requested_at"]) + round(offset * FPS / 1000) - _frames(source)
    except (TypeError, ValueError, KeyError):
        return None


def _speech(source: dict) -> list[tuple[int, int]]:
    spans = []
    for first, stop in sorted(source.get("speech") or []):
        if type(first) is not int or type(stop) is not int or not 0 <= first < stop:
            raise ValueError("invalid_speech")
        left, right = max(0, first - 12), min(_frames(source), stop + 12)
        if spans and left <= spans[-1][1]:
            start, end = spans[-1]
            spans[-1] = (start, max(right, end))
        else:
            spans.append((left, right))
    return spans


def _action(event: dict) -> str | None:
    if event["kind"] == "revive":
        return {("squad", "self"): "rescued", ("self", "squad"): "revive"}.get(
            (event["actor"], event.get("target")))
    if event["actor"] == "self" and event["kind"] in {"knock", "kill", "down", "death"}:
        return event["kind"]
    return None


def _aligned(marks: list[Mark], anchors: list[dict], frames: int) -> int | None | Literal["timing_drift"]:
    options = {m.uid: m.frame for m in marks if m.kind != "win"}
    measured = {}
    for row in anchors:
        if (not isinstance(row, dict) or row.keys() != {"event_id", "frame"}
                or not isinstance(row["event_id"], str) or row["event_id"] not in options
                or row["event_id"] in measured or type(row["frame"]) is not int
                or not 0 <= row["frame"] < frames):
            raise ValueError("invalid_anchor")
        measured[row["event_id"]] = row["frame"]
    observed = list(measured.values())
    offsets = [f - options[uid] for uid, f in measured.items()]
    if max(map(abs, offsets)) > 2 * FPS or max(offsets) - min(offsets) > 12:
        return "timing_drift"
    return round(median(offsets)) if max(observed) - min(observed) >= FPS else None


def _candidate(source: dict, matches: list[dict], player: str | None,
               anchors: list[dict]) -> Candidate | str:
    if source.get("spectator"):
        return "spectator"
    if player and source.get("player_id") and source["player_id"] != player:
        return "wrong_player"
    origin = _origin(source, wide=True)
    if origin is None:
        return "untrusted_time"
    frames = _frames(source)
    # Slow SMB acknowledgements can still locate a whole sequence, never an exact beat.
    uncertainty = source["clock_uncertainty_ms"]
    margin = math.ceil(uncertainty * FPS / 1000) if uncertainty > 1000 else 0
    if margin and anchors:
        return "untrusted_time"
    hits = [m for m in matches if origin - margin < _time(m["end"])
            and _time(m["start"]) < origin + frames + margin]
    if len(hits) != 1:
        return "ambiguous_match" if hits else "no_match"
    match, = hits
    mid = match["match_id"]
    if source.get("match_id") and source["match_id"] != mid:
        return "wrong_match"
    marks = []
    for event in sorted(match["events"], key=lambda e: _time(e["at"])):
        kind = _action(event)
        if event["kind"] == "win" and event["actor"] == "squad" and marks:
            kind = "win"
        if kind:
            marks.append(Mark(event["id"], _time(event["at"]) - origin, kind))
            if kind == "death":
                break
    correction = _aligned(marks, anchors, frames) if anchors else None
    if correction == "timing_drift":
        return correction
    origin -= correction or 0
    groups = []
    for mark in marks:
        point = replace(mark, frame=mark.frame + (correction or 0))
        if not 0 <= point.frame < frames:
            continue
        if (not groups or point.frame - groups[-1][-1].frame > 12 * FPS
                or point.frame - groups[-1][0].frame > 30 * FPS):
            groups.append([])
        groups[-1].append(point)
    groups = [group for group in groups if group[0].kind != "win"]
    if margin:
        groups = [g for g in groups if any(m.kind in ("kill", "knock", "revive", "rescued") for m in g)
                  and g[0].frame >= margin + 2 * FPS and g[-1].frame + margin + 2 * FPS < frames
                  and _time(match["start"]) <= origin + g[0].frame - margin
                  and origin + g[-1].frame + margin < _time(match["end"])]
    if not groups:
        return "no_personal_event"
    group = max(groups, key=lambda g: (len(g), g[-1].frame))
    first = max(0, _time(match["start"]) - origin, group[0].frame - 8 * FPS - margin)
    stop = min(frames, group[-1].frame + 5 * FPS + margin)
    for left, right in _speech(source):
        if left < first < right:
            first = left
        if left < stop < right:
            stop = right
    if stop - first < 2 * FPS:
        return "too_short"
    accent = group[-1].frame if correction is not None else None
    cut = Cut(source, first, stop, "climax", accent, tuple(group), correction,
              "anchored" if correction is not None else "clock")
    return Candidate(origin, mid, cut)


def _overlap(a: Candidate, b: Candidate) -> bool:
    return (a.origin + a.cut.first < b.origin + b.cut.stop
            and b.origin + b.cut.first < a.origin + a.cut.stop)


def _quiet(cut: Cut, start: int, stop: int) -> bool:
    return not any(a < stop and b > start for a, b in _speech(cut.source))


def _order(chosen: list[Candidate], hook_frames: int) -> tuple[list[Cut], str]:
    if not chosen:
        return [], "empty"
    if len(chosen) == 1:
        return [chosen[0].cut], "single"
    cuts = [item.cut for item in chosen]
    cuts[0] = replace(cuts[0], role="setup")
    if len(cuts) == 2 and chosen[0].match_id != chosen[1].match_id:
        first, last = cuts
        split = last.first + hook_frames
        if ({"down", "death"} <= {m.kind for m in first.marks}
                and {"down", "rescued"} <= {m.kind for m in last.marks}
                and split <= last.marks[0].frame - 2 * FPS and _quiet(last, split, split)):
            return [replace(last, stop=split, role="hook", marks=(), accent=None),
                    first, replace(last, first=split, role="payoff")], "callback"
    for i in range(1, len(cuts) - 1):
        role = "pause" if cuts[i].marks[-1].kind in {"death", "down"} else "rise"
        cuts[i] = replace(cuts[i], role=role)
    return cuts, "build"


def _hype(chosen: list[Candidate], bpm: float, offset: float) -> list[Cut]:
    """Keep each encounter intact. Move the strongest match to the closing act."""
    def weight(c):
        return sum({"win": 6, "kill": 3, "knock": 2, "revive": 2}.get(m.kind, 0) for m in c.cut.marks)

    final = max(chosen, key=lambda c: (weight(c), c.origin)).match_id
    order = sorted(chosen, key=lambda c: c.match_id == final)
    cuts, at = [], 0
    beat = FPS * 60 / bpm
    for i, item in enumerate(order):
        cut = item.cut
        last = i == len(order) - 1
        role = "climax" if last else "hook" if not i else "rise"
        margin = math.ceil((cut.source.get("clock_uncertainty_ms") or 0) * FPS / 1000)
        lead = (3 if not last else 4) * FPS + margin
        tail = max(round(1.5 * FPS), margin + 3) if last else FPS + margin
        start = max(cut.first, cut.marks[0].frame - lead)
        stop = min(cut.stop, cut.marks[-1].frame + round(tail))
        # Spend up to two additional beats on context to land the cut on a beat.
        length = stop - start
        phase = offset * FPS
        next_beat = math.ceil((at + length - phase) / beat)
        options = []
        speech = _speech(cut.source)
        for n in (next_beat, next_beat + 1):
            extra = round(phase + n * beat) - at - length
            minimum = extra if last else max(0, stop + extra - cut.stop)
            for left in range(minimum, min(extra, start - cut.first) + 1):
                a, b = start - left, stop + extra - left
                clipped = sum(x < a < y or x < b < y for x, y in speech)
                options.append((clipped, extra, abs(left - extra * .7), a, b))
        if options:
            start, stop = min(options)[-2:]
        cuts.append(replace(cut, first=start, stop=stop, role=role))
        at += stop - start
    return cuts


def _sequence(chosen: list[Candidate], bpm: float, offset: float) -> tuple[list[Cut], str]:
    step = FPS * 60 / bpm
    phase = offset * FPS

    def before(frame: int) -> int:
        return round(phase + math.floor((frame - phase + 0.49) / step) * step)

    order, template = _order(chosen, before(5 * FPS))
    cuts, at = [], 0
    for cut in order:
        start, stop = cut.first, cut.stop
        if cut.accent is not None and cut.role != "payoff":
            beat = before(at + cut.accent - start)
            proposed = at + cut.accent - beat
            if proposed <= cut.marks[0].frame - 2 * FPS and _quiet(cut, start, proposed):
                start = proposed
        proposed = before(at + stop - start) - at + start
        if cut.marks and proposed >= cut.marks[-1].frame + 2 * FPS and _quiet(cut, proposed, stop):
            stop = proposed
        cuts.append(replace(cut, first=start, stop=stop))
        at += stop - start
    return cuts, template


def _matches(report: dict | None) -> list[dict]:
    if (not report or report["status"] != "ready" or report.get("expected") != report.get("verified")
            or report.get("gaps") or report.get("expected", len(report["matches"])) != len(report["matches"])):
        return []
    zone = ZoneInfo("Asia/Shanghai")
    if any(datetime.fromisoformat(m["start"]).astimezone(zone).date().isoformat() != report["day"]
           for m in report["matches"]):
        return []
    return report["matches"]


def _story(catalog: dict, report: dict | None, options: dict, bpm: float, offset: float,
           player: str | None, hype: bool) -> tuple[list[Cut], str, list[dict]]:
    exclude, anchors = options.get("exclude", []), options.get("anchors", {})
    if (options.keys() - {"exclude", "anchors", "outro"} or not isinstance(exclude, list)
            or not isinstance(anchors, dict) or not all(isinstance(k, str) and k in catalog for k in exclude)
            or not all(k in catalog and isinstance(v, list) and v for k, v in anchors.items())
            or any(key in anchors for key in exclude)):
        raise ValueError("invalid_directives")
    matches = _matches(report)
    if not matches:
        return [], "empty", [{"sha256": key, "reason": "awaiting_telemetry"} for key in catalog]
    outro = None
    if "outro" in options:
        outro = replace(_manual(catalog, options["outro"]), role="outro")
        if outro.source["sha256"] in exclude or outro.source["sha256"] in anchors:
            raise ValueError("conflicting_edits")
    pool, rejected = [], []
    for key, source in catalog.items():
        if outro and key == outro.source["sha256"]:
            continue
        result = "excluded" if key in exclude else _candidate(source, matches, player, anchors.get(key, []))
        if isinstance(result, str):
            rejected.append({"sha256": key, "reason": result})
        else:
            pool.append(result)
    budget = min(150 * FPS, MAX_FRAMES - (outro.stop - outro.first if outro else 0))
    chosen = []
    for candidate in sorted(pool, key=Candidate.rank, reverse=True):
        length = candidate.cut.stop - candidate.cut.first
        if any(_overlap(candidate, other) for other in chosen):
            reason = "overlap"
        elif len(chosen) >= 6 or length > budget:
            reason = "time_budget"
        else:
            chosen.append(candidate)
            budget -= length
            continue
        rejected.append({"sha256": candidate.cut.source["sha256"], "reason": reason})
    chosen.sort(key=lambda item: item.origin + item.cut.first)
    if hype and chosen and not outro:
        cuts, template = _hype(chosen, bpm, offset), "hype-v1"
    else:
        cuts, template = _sequence(chosen, bpm, offset)
    if outro:
        cuts.append(outro)
        if len(cuts) == 1:
            template = "outro"
    return cuts, template, rejected


_LINES = {
    "knock": ("ひとり、ダウン。", "击倒一人。"),
    "kill": ("ひとり、仕留めたね。", "淘汰了一人。"),
    "revive": ("仲間が立ち上がった。", "队友重新站了起来。"),
    "rescued": ("仲間が助けてくれたね。", "队友把你扶起来了。"),
    "down": ("ここでダウン。", "这里倒地了。"),
    "death": ("ここで脱落だね。", "这次出局了。"),
    "win": ("一位、取ったね。", "拿下第一。"),
}


def _gap(source: dict, first: int, stop: int) -> tuple[int, int] | None:
    spans = _speech(source) + [(stop, stop)]
    cursor = first
    for left, right in spans:
        if cursor + 90 <= min(left, stop):
            return cursor, min(cursor + 4 * FPS, left, stop)
        cursor = max(right, cursor)
    return None


def cues(edit: dict, report: dict | None, materials: list[dict]) -> list[dict]:
    """Reserve an optional line after an event, outside recorded dialogue."""
    validate(edit, materials)
    index = {tuple(source[k] for k in REF): source for source in materials}
    events = {e["id"]: e for match in _matches(report) for e in match["events"]}
    result = []
    for shot in edit["shots"]:
        if not shot["evidence"] or shot["confidence"] == "manual":
            continue
        source = index[tuple(shot[k] for k in REF)]
        origin = _origin(source)
        tracks = source.get("tracks", {})
        if (origin is None or source.get("spectator") or not isinstance(source.get("speech"), list)
                or not {"mic", "chat"} <= tracks.keys() or tracks["mic"] == tracks["chat"]):
            continue
        uid = shot["evidence"][-1]
        event = events.get(uid)
        if event is None:
            continue
        kind = "win" if event["kind"] == "win" and event["actor"] == "squad" else _action(event)
        shift = shot["at_frame"] - shot["in_frame"]
        point = shot["event_frames"][-1] - shift
        if kind not in _LINES or point != _time(event["at"]) - origin + (shot["source_offset_frames"] or 0):
            continue
        delay = 18 if shot["confidence"] == "anchored" else FPS
        window = _gap(source, point + delay, shot["out_frame"] - 12)
        if window:
            start, end = ((f + shift) / FPS for f in window)
            ja, zh = _LINES[kind]
            result.append({"start": start, "end": end, "ja": ja, "zh": zh, "evidence": [uid]})
    return result


def validate_cues(edit: dict, report: dict | None, materials: list[dict], requests: list[dict]) -> None:
    """Text may change locally. The recording, reserved gap and event association stay locked."""
    allowed = {c["evidence"][0]: c for c in cues(edit, report, materials)}
    if not isinstance(requests, list):
        raise TypeError("invalid_cues")
    previous = 0
    for cue in requests:
        if not isinstance(cue, dict) or cue.keys() != {"start", "end", "ja", "zh", "evidence"}:
            raise ValueError("invalid_cue")
        refs = cue["evidence"]
        if not isinstance(refs, list) or len(refs) != 1 or not isinstance(refs[0], str):
            raise ValueError("invalid_evidence")
        window = allowed.pop(refs[0], None)
        start, end = cue["start"], cue["end"]
        if (not window or type(start) not in (int, float) or type(end) not in (int, float)
                or not max(previous, window["start"]) <= start < end <= window["end"]):
            raise ValueError("invalid_voice_window")
        previous = end
