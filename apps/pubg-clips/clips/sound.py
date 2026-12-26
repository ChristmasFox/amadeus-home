"""Mix verified, frame-locked OBS cuts and optional music or narration."""

import hashlib
import math
import re
import subprocess
import tempfile
import wave
from operator import itemgetter
from pathlib import Path

import numpy as np

_RATE = 48_000
_FRAME = _RATE // 60
_STEMS = ("game", "chat", "mic")
_FFMPEG = ["ffmpeg", "-nostdin", "-nostats", "-hide_banner", "-xerror"]
_ACTIVE = 10 ** (-50 / 20)
_TARGET_DB = {"game": -23, "mix": -23, "mic": -19, "chat": -19, "voice": -17, "music": -23}
_identity = itemgetter("device_id", "capture_id", "sha256")


def _read(path: Path, track: int, start: float, samples: int) -> np.ndarray:
    if not path.is_absolute() or not path.is_file() or type(track) is not int or track < 0:
        raise ValueError("invalid_audio_source")
    args = [*_FFMPEG, "-v", "error", "-protocol_whitelist", "file",
            "-format_whitelist", "matroska,webm,mov,mp4,m4a,3gp,3g2,mj2,wav,mp3,flac,ogg,aac",
            "-ss", f"{start:.9f}", "-i", str(path), "-map", f"0:a:{track}",
            "-t", f"{samples / _RATE:.9f}", "-af", f"aresample={_RATE}:async=1:first_pts=0",
            "-ac", "2", "-f", "f32le", "pipe:1"]
    with tempfile.TemporaryFile() as raw:
        try:
            subprocess.run(args, stdout=raw, stderr=subprocess.DEVNULL, check=True, timeout=120)
        except subprocess.SubprocessError as error:
            raise ValueError("audio_decode_failed") from error
        raw.seek(0)
        audio = np.fromfile(raw, dtype="<f4", count=samples * 2).reshape(-1, 2)
    if not len(audio) or samples - len(audio) > 4 * _FRAME or not np.isfinite(audio).all():
        raise ValueError("audio_incomplete")
    if len(audio) < samples:
        audio = np.pad(audio, ((0, samples - len(audio)), (0, 0)))
    return audio


def _rms(audio):
    if len(audio) % _FRAME:
        audio = np.pad(audio, ((0, -len(audio) % _FRAME), (0, 0)))
    frames = audio.reshape(-1, 2 * _FRAME)
    return np.sqrt(np.einsum("ij,ij->i", frames, frames) / (2 * _FRAME))


def _intervals(mask):
    edges = np.flatnonzero(np.diff(mask, prepend=False, append=False))
    result = []
    for first, last in edges.reshape(-1, 2).tolist():
        start, end = max(0, first - 4), min(len(mask), last + 12)
        if result and result[-1][1] >= start:
            result[-1][1] = end
        else:
            result.append([start, end])
    return result


def _roles(material):
    tracks = material["tracks"]
    if len(set(tracks.values())) != len(tracks):
        raise ValueError("duplicate_audio_channel")
    if all(name in tracks for name in _STEMS):
        return _STEMS
    return ("mix",) if "mix" in tracks else ()


def activity(material: dict) -> list[list[int]] | None:
    """Return protected frame ranges, or None for an unmeasurable dialogue track."""
    if _roles(material) != _STEMS:
        return None
    total = math.floor(material["duration"] * 60)
    mask = np.zeros(total, dtype=bool)
    for name in ("chat", "mic"):
        for first in range(0, total, 60 * 60):
            chunk = mask[first:first + 60 * 60]
            start = material.get("video_offset", 0) + first / 60
            audio = _read(Path(material["path"]), material["tracks"][name], start, len(chunk) * _FRAME)
            chunk |= _rms(audio) >= _ACTIVE
    return _intervals(mask)


def _balance(audio, role):
    levels = _rms(audio)
    active = levels >= _ACTIVE
    if not active.any():
        if role in ("chat", "mic"):
            return active
        if np.max(np.abs(audio)) < 10 ** (-72 / 20):
            raise ValueError(f"silent_{role}")
    typical = np.quantile(levels[active], .70) if active.any() else np.max(levels)
    audio *= min(4, 10 ** (_TARGET_DB[role] / 20) / typical)
    return active


def _duck(audio, active, db):
    if not active.any():
        return
    gain = np.ones(len(active) + 1, dtype="f4")
    floor = 10 ** (db / 20)
    attack = np.linspace(1, floor, 6)[:-1]
    release = np.linspace(floor, 1, 19)[1:]
    for start, end in _intervals(active):
        gain[start:end + 1] = floor
        pre = gain[max(0, start - 5):start]
        post = gain[end + 1:end + 19]
        np.minimum(pre, attack[len(attack) - len(pre):], out=pre)
        np.minimum(post, release[:len(post)], out=post)
    phase = np.arange(_FRAME, dtype="f4") / _FRAME
    blocks = audio.reshape(-1, _FRAME, 2)
    for first in range(0, len(active), 60):
        curve = gain[first:first + 61]
        block = curve[:-1, None] + np.diff(curve)[:, None] * phase
        blocks[first:first + 60] *= block[:, :, None]


def _fade(audio, start, end):
    a, b = min(start, len(audio) // 2), min(end, len(audio) // 2)
    if len(audio) < 2:
        raise ValueError("audio_too_short")
    audio[:a] *= np.linspace(0, 1, a, dtype="f4")[:, None]
    audio[-b:] *= np.linspace(1, 0, b, dtype="f4")[:, None]


def _add_voice(program, voice, protected, dialogue):
    previous = 0
    for cue in voice:
        first = round(cue["start"] * _RATE)
        with wave.open(str(cue["audio_path"]), "rb") as audio:
            last = first + audio.getnframes()
            region = slice(first // _FRAME, math.ceil(last / _FRAME))
            if not previous <= first < last <= len(program) or protected[region].any():
                raise ValueError("invalid_voice_window")
            if ((audio.getframerate(), audio.getnchannels(), audio.getsampwidth()) != (_RATE, 1, 2)
                    or abs(last - round(cue["end"] * _RATE)) > 1):
                raise ValueError("voice_duration_mismatch")
            raw = audio.readframes(last - first)
        if len(raw) != (last - first) * 2:
            raise ValueError("voice_incomplete")
        narration = np.frombuffer(raw, "<i2").astype("f4") / 32768
        stereo = np.repeat(narration[:, None], 2, axis=1)
        _balance(stereo, "voice")
        _fade(stereo, 100, 200)
        program[first:last] += stereo
        previous = last
        dialogue[region] = True


def _measure(args):
    info = subprocess.run([*_FFMPEG, *args, "-af", "ebur128=peak=true:framelog=verbose",
                           "-f", "null", "-"], stderr=subprocess.PIPE, check=True, timeout=120)
    values = re.findall(rb"(?:I:|Peak:)\s+(-?[\d.]+) (?:LUFS|dBFS)", info.stderr)
    if len(values) != 2 or float(values[0]) <= -70:
        raise ValueError("unmeasurable_audio")
    return tuple(map(float, values))


def _master(program, output):
    with tempfile.TemporaryDirectory(dir=output.parent) as tmp:
        raw = Path(tmp) / "program.f32"
        wav = Path(tmp) / "master.wav"
        program.tofile(raw)
        args = ["-f", "f32le", "-ar", str(_RATE), "-ac", "2", "-i", str(raw)]
        lufs, peak = _measure(args)
        gain = -16 - lufs
        limiting = peak + gain > -4
        for attempt in range(4):
            filters = f"volume={gain:.2f}dB"
            if limiting:
                filters += (",aresample=192000,alimiter=limit=0.60:attack=5:release=80:"
                            "level=false:latency=true,aresample=48000")
            subprocess.run([*_FFMPEG, "-y", "-v", "error", *args, "-af", filters, "-c:a", "pcm_s16le",
                            str(wav)], check=True, timeout=120, stderr=subprocess.DEVNULL)
            with wave.open(str(wav), "rb") as check:
                if check.getnframes() != len(program):
                    raise ValueError("master_duration_mismatch")
            lufs, peak = _measure(["-i", str(wav)])
            if attempt == 3 or not limiting or lufs >= -16.6:
                break
            gain += min(3, -16 - lufs)
        if abs(lufs + 16) > 2 or peak > -2:
            raise ValueError("master_out_of_range")
        wav.replace(output)
        return {"lufs": lufs, "true_peak_db": peak}


def mix(edit: dict, materials: list[dict], output: Path, *, voice=(), score: Path | None = None,
        music_db: float = -7.0) -> dict:
    """Write a stereo WAV for a validated 60 fps edit and return measured levels."""
    frames = edit["frames"]
    if edit["fps"] != 60 or not 0 < frames <= 240 * 60 or not -24 <= music_db <= 6:
        raise ValueError("invalid_mix_settings")
    voice = tuple(voice)
    sources = {_identity(item): item for item in materials}
    inputs = [Path(item["path"]) for item in materials] + [Path(cue["audio_path"]) for cue in voice]
    if score is not None:
        inputs.append(score)
    if output.resolve() in {path.resolve() for path in inputs}:
        raise ValueError("cannot_replace_input")
    program = np.zeros((frames * _FRAME, 2), dtype="f4")
    background = np.zeros_like(program)
    dialogue = np.zeros(frames, dtype=bool)
    unknown = np.zeros_like(dialogue)
    combat = np.zeros_like(dialogue)
    tracks = []
    cursor = 0
    for shot in edit["shots"]:
        item = sources[_identity(shot)]
        start = item.get("video_offset", 0) + shot["in_frame"] / 60
        stop = cursor + shot["out_frame"] - shot["in_frame"]
        if cursor != shot["at_frame"] or not cursor < stop <= frames:
            raise ValueError("invalid_audio_cut")
        if "combat" in item:
            for uid, point in zip(shot["evidence"], shot["event_frames"]):
                for ms in [0, *item["combat"].get(uid, [])]:
                    t = point - round(ms * 60 / 1000)
                    if cursor <= t < stop:
                        combat[max(cursor, t-22):min(stop, t+26)] = True
        roles = _roles(item)
        if not roles:
            raise ValueError("missing_audio")
        tracks.append(list(roles))
        if roles == ("mix",):
            unknown[cursor:stop] = True

        section = slice(cursor * _FRAME, stop * _FRAME)
        digests = set()
        for role in roles:
            signal = _read(Path(item["path"]), item["tracks"][role], start, (stop - cursor) * _FRAME)
            digest = hashlib.sha256(signal).digest()
            active = _balance(signal, role)
            if active.any():
                if digest in digests:
                    raise ValueError("duplicate_audio_content")
                digests.add(digest)
            _fade(signal, 200, 300)
            if role in ("chat", "mic"):
                dialogue[cursor:stop] |= active
                program[section] += signal
            else:
                background[section] = signal
            del signal
        cursor = stop
    if cursor != frames:
        raise ValueError("incomplete_audio_cut")
    protected = unknown.copy()
    for start, end in _intervals(dialogue):
        protected[start:end] = True
    _add_voice(program, voice, protected, dialogue)
    _duck(background, dialogue, -3.75)
    program += background
    del background
    if score is not None:
        music = _read(score, 0, 0, len(program))
        _balance(music, "music")
        music *= 10 ** (music_db / 20)
        _duck(music, combat, -5)
        _duck(music, dialogue | unknown, -10)
        _fade(music, 960, 12000)
        program += music
    _fade(program, 240, 720)
    levels = _master(program, output)
    notes = ["mix_only"] if unknown.any() else []
    return dict(duration=frames / 60, tracks=tracks, notes=notes, **levels)
