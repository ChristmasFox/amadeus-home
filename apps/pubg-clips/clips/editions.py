"""Compile a cut once, then render its original or request a separate narration."""

import hashlib
import json
import os
import shutil
import sqlite3
from contextlib import closing
import tempfile
from pathlib import Path

from . import composer, director, ingest, jobs, narration, render, score, source
from .home import Home


def _hash(value) -> str:
    return hashlib.sha256(json.dumps(value, sort_keys=True, allow_nan=False).encode()).hexdigest()


def rotate_music(state: Path, key: str) -> str:
    """Reserve one cue per edit so retries, restarts and narration retain the grid."""
    with closing(sqlite3.connect(state / "music.sqlite")) as db, db:
        db.execute("BEGIN IMMEDIATE")
        db.execute("CREATE TABLE IF NOT EXISTS rotation (revision TEXT PRIMARY KEY, track TEXT NOT NULL)")
        previous = db.execute("SELECT track FROM rotation WHERE revision=?", (key,)).fetchone()
        if previous:
            return previous[0]
        last = db.execute("SELECT track FROM rotation ORDER BY rowid DESC LIMIT 1").fetchone()
        index = score.ROTATION.index(last[0]) + 1 if last and last[0] in score.ROTATION else 0
        music = score.ROTATION[index % len(score.ROTATION)]
        db.execute("INSERT INTO rotation VALUES (?, ?)", (key, music))
        return music


def _music(home: Home, key: str) -> str | None:
    if home.music == "rotate":
        return rotate_music(home.state, key)
    if not isinstance(home.music, Path):
        return score.VERSION if home.music else None
    path = home.music
    if not path.is_file() or path.is_symlink() or path.resolve().is_relative_to(home.inbox.resolve()):
        raise ValueError("private_music_required")
    if not 0 < path.stat().st_size <= 256 << 20:
        raise ValueError("invalid_music_size")
    digest = source.digest(path)
    cache = home.state / "scores"
    cache.mkdir(mode=0o700, exist_ok=True)
    copy = cache / digest
    if not copy.exists():
        with tempfile.TemporaryDirectory(dir=cache) as directory:
            incoming = Path(directory) / "score"
            shutil.copyfile(path, incoming)
            if source.digest(incoming) != digest:
                raise ValueError("score_changed")
            incoming.replace(copy)
    return digest


def _music_path(home: Home, music: str | None, edit: dict, folder: Path) -> Path | None:
    if music is None:
        return None
    if music in score.BUILTIN:
        track = folder / "rejoin.wav"
        climax = next((shot for shot in reversed(edit["shots"])
                       if shot["role"] in ("climax", "payoff")), None)
        frame = None
        if climax:
            frame = climax["accent_frame"] if climax["accent_frame"] is not None else climax["at_frame"]
        if edit.get("template") in ("hype-v1", "hype-v2") and climax and climax["event_frames"]:
            frame = climax["event_frames"][0]
        score.compose(track, edit["frames"], climax_frame=frame or None, track=music)
        return track
    if len(music) != 64 or not all(c in "0123456789abcdef" for c in music):
        raise ValueError("unknown_music_version")
    path = home.state / "scores" / music
    if source.digest(path) != music:
        raise ValueError("score_changed")
    return path


def _render(home, edit, materials, path, settings, voice=(), locked_score=None):
    track = locked_score or _music_path(home, settings["music"], edit, path.parent)
    metrics = render.render(edit, materials, path, voice=voice, score=track,
                            music_db=settings["music_db"], encoder=settings["encoder"],
                            title=settings.get("band", settings["music"].split("-")[0]).upper() if settings.get("style") else None)
    used = {shot["sha256"] for shot in edit["shots"]}
    if any(source.signature(m) != m["signature"] for m in materials if m["sha256"] in used):
        raise ValueError("original_changed")
    return metrics


def _tracks(edit: dict, materials: list[dict]) -> list[dict]:
    index = {tuple(m[k] for k in director.REF): m for m in materials}
    return [index[tuple(shot[k] for k in director.REF)]["tracks"] for shot in edit["shots"]]


def original(home: Home, date: str, edit: dict, materials: list[dict], *,
             report: dict | None, current, automatic: bool = False) -> dict:
    director.validate(edit, materials)
    daily = bool(report and edit["template"] == "hype-v2" and composer.enabled(home, date))
    plan = composer.arrangement(home, report, edit, False) if daily else None
    if plan and plan["bpm"] != edit["bpm"]:
        plan = None
    music = _music(home, _hash([date, "daily" if daily else edit["revision"]]))
    settings = {"version": 1, "music": music, "music_db": home.music_db if music else 0,
                "encoder": home.encoder, "tracks": _tracks(edit, materials)}

    if edit["template"] in ("hype-v1", "hype-v2"):
        settings.update(style=edit["template"], music_db=-1)

    if plan:
        settings.update(arrangement=_hash(plan), band=plan["band"], music="daily-"+plan["band"],
                        backup=music)

    def create(path: Path) -> dict:
        if report:
            ids = {i for shot in edit["shots"] for i in shot["evidence"]}
            evidence = [{"start": match["start"], "events": [
                event for event in match["events"] if event["id"] in ids
            ]} for match in report["matches"]]
            facts = {"status": "ready", "day": date, "matches": evidence}
            (path.parent / "evidence.json").write_text(json.dumps(facts))
        track = None
        if plan:
            pin = home.state / "arrangements" / (date + ".wav")
            track, used = composer.soundtrack(path.parent, plan, edit, music, pin)
        metrics = _render(home, edit, materials, path, settings, locked_score=track)
        if plan:
            metrics["performance"] = used
        if report and edit["template"] == "hype-v2":
            audit = director.coverage(edit, report)
            (path.parent / "coverage.json").write_text(json.dumps(audit))
        return metrics

    return jobs.publish(home.state, home.exports, date, edit, mix=settings, render=create,
                        current=current, kind="original" if report else "draft", automatic=automatic)


def draft(home: Home, date: str, overrides: dict) -> dict:
    home.check_storage()
    if not isinstance(overrides, dict) or "shots" not in overrides:
        raise ValueError("manual_shots_required")
    catalog = ingest.catalog(home.state, home.library)
    requested = {row["sha256"] for row in overrides["shots"]}
    materials = [source.analyse(home.state, m) for m in catalog if m["sha256"] in requested]
    edit = director.plan(materials, overrides=overrides, bpm=home.bpm, beat_offset=home.beat_offset)
    return original(home, date, edit, materials, report=None, current=lambda: _mounted(home))


def _mounted(home: Home) -> bool:
    home.check_storage()
    return True


def _approved(home: Home, day: str, parent: str):
    home.check_storage()
    version = jobs.latest(home.exports, day)
    if not version or version["id"] != parent:
        raise ValueError("stale_approval")
    edit = version["edit"]
    ids = {row["sha256"] for row in edit["shots"]}
    materials = [source.analyse(home.state, m) for m in ingest.catalog(home.state, home.library)
                 if m["sha256"] in ids]
    director.validate(edit, materials)
    if _tracks(edit, materials) != version["mix"]["tracks"]:
        raise ValueError("changed_tracks")
    evidence = Path(version["path"]).parent / "evidence.json"
    if "evidence.json" not in version["files"]:
        raise ValueError("missing_evidence")
    return version, materials, json.loads(evidence.read_bytes())


def script(home: Home, day: str, parent: str) -> list[dict]:
    version, materials, report = _approved(home, day, parent)
    return director.cues(version["edit"], report, materials)


def voice(home: Home, day: str, parent: str, requests: list[dict] | None = None,
          *, synth=None, voice_id: str | None = None) -> dict:
    version, materials, report = _approved(home, day, parent)
    edit, settings = version["edit"], version["mix"]
    if requests is None:
        requests = director.cues(edit, report, materials)
    director.validate_cues(edit, report, materials, requests)
    identity = [voice_id, os.getenv("CLIPS_TTS_BASE_URL"), os.getenv("CLIPS_TTS_REVISION")]
    mix = {**settings, "narration": _hash([identity, requests])}

    def generate(path: Path):
        cues = narration.prepare(home.state, requests, synth=synth, voice_id=voice_id)
        text = [{k: v for k, v in cue.items() if k != "audio_path"} for cue in cues]
        (path.parent / "script.json").write_text(json.dumps(text, ensure_ascii=False))
        track = Path(version["path"]).with_name("rejoin.wav") if "rejoin.wav" in version["files"] else None
        return _render(home, edit, materials, path, settings, cues, locked_score=track)

    return jobs.publish(home.state, home.exports, day, edit, kind="voice", mix=mix,
                        parent=parent, render=generate, current=lambda: _mounted(home))
