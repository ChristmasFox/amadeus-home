"""Produce a bilingual timeline and one measured PCM clip per spoken line."""

from __future__ import annotations

import fcntl
import hashlib
import ipaddress
import json
import os
import re
import subprocess
import tempfile
import unicodedata
import wave
from array import array
from collections.abc import Callable
from http.client import HTTPConnection, HTTPException
from pathlib import Path
from urllib.parse import urlsplit

Synth = Callable[[str], bytes]
_KURISU = {"model": "amadeus-tts", "voice": "kurisu-v1", "style": "default", "response_format": "opus"}
_MAX_BYTES = 25 * 1024 * 1024
_RATE = 48000


def _kurisu() -> tuple[Synth, str]:
    base = os.environ.get("CLIPS_TTS_BASE_URL", "")
    secret = os.environ.get("CLIPS_TTS_API_KEY", "").strip()
    revision = os.environ.get("CLIPS_TTS_REVISION", "").strip()
    if not secret or not revision or not base:
        raise RuntimeError("tts_unconfigured")
    try:
        endpoint = urlsplit(base)
        host, port = endpoint.hostname, endpoint.port
        if not host or (host != "localhost" and not ipaddress.ip_address(host).is_loopback):
            raise ValueError
    except ValueError:
        raise RuntimeError("tts_unconfigured") from None
    if (endpoint.scheme != "http" or endpoint.username is not None or endpoint.query
            or endpoint.fragment or endpoint.path not in ("/v1", "/v1/")):
        raise RuntimeError("tts_unconfigured")

    def speak(text: str) -> bytes:
        connection = HTTPConnection(host, port, timeout=110)
        try:
            payload = json.dumps({**_KURISU, "input": text}, ensure_ascii=False).encode()
            connection.request("POST", "/v1/audio/speech", payload,
                               {"Authorization": f"Bearer {secret}", "Content-Type": "application/json"})
            response = connection.getresponse()
            if response.status != 200 or not response.getheader("Content-Type", "").startswith("audio/"):
                raise ValueError("invalid_audio_response")
            size = response.length
            raw = response.read(_MAX_BYTES + 1)
            if size is not None and len(raw) != size:
                raise ValueError("truncated_response")
            return raw
        finally:
            connection.close()

    return speak, json.dumps([_KURISU, base, revision])


def _validate(cues: list[dict]) -> None:
    if not isinstance(cues, list):
        raise ValueError("invalid_cues")
    previous = 0
    for cue in cues:
        if not isinstance(cue, dict) or cue.keys() != {"start", "end", "ja", "zh", "evidence"}:
            raise ValueError("invalid_cue_fields")
        start, end = cue["start"], cue["end"]
        if (type(start) not in (float, int) or type(end) not in (float, int)
                or not previous <= start < end <= 86400):
            raise ValueError("invalid_voice_window")
        previous = end
        evidence = cue["evidence"]
        if not isinstance(evidence, list) or not evidence or any(
            not isinstance(ref, str) or not ref.strip() for ref in evidence
        ):
            raise ValueError("missing_evidence")
        for text in (cue["ja"], cue["zh"]):
            if not isinstance(text, str) or not text.strip() or len(text) > 80:
                raise ValueError("invalid_caption")
            if any(unicodedata.category(c)[0] == "C" or c in "[]{}<>\\/@\u2028\u2029" for c in text):
                raise ValueError("unsafe_caption")
        if not re.search(r"[ぁ-ゖァ-ヺ]", cue["ja"]) or not re.search(r"[\u3400-\u9fff]", cue["zh"]):
            raise ValueError("invalid_caption_language")


def _duration(path: Path) -> float:
    with wave.open(str(path), "rb") as audio:
        frames = audio.getnframes()
        if (audio.getframerate(), audio.getsampwidth(), audio.getnchannels()) != (_RATE, 2, 1):
            raise ValueError("invalid_pcm")
        if not 0 < frames <= 60 * _RATE:
            raise ValueError("invalid_audio_length")
        samples = array("h", audio.readframes(frames))
        if len(samples) != frames or not any(samples):
            raise ValueError("truncated_or_silent_audio")
        return frames / _RATE


def _clip(cache: Path, text: str, identity: str, synth: Synth) -> tuple[Path, float]:
    digest = hashlib.sha256(json.dumps([identity, text]).encode()).hexdigest()
    path = cache / f"{digest}.wav"
    with path.with_suffix(".lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        if path.exists():
            try:
                return path, _duration(path)
            except (EOFError, wave.Error, ValueError):
                pass
        raw = synth(text)
        if not isinstance(raw, bytes) or len(raw) > _MAX_BYTES or not raw.startswith((b"RIFF", b"OggS")):
            raise ValueError("invalid_audio")
        with tempfile.TemporaryDirectory(dir=cache) as temp:
            output = Path(temp) / "speech.wav"
            fmt = "ogg" if raw.startswith(b"OggS") else "wav"
            strict = [] if raw.startswith(b"RIFF\xff\xff\xff\xff") else ["-xerror"]
            subprocess.run(["ffmpeg", "-v", "error", "-nostdin", *strict, "-protocol_whitelist", "pipe",
                            "-f", fmt, "-i", "pipe:0", "-map", "0:a:0", "-t", "61", "-map_metadata", "-1",
                            "-ar", str(_RATE), "-ac", "1", "-c:a", "pcm_s16le", str(output)],
                           input=raw, timeout=20, check=True, stderr=subprocess.DEVNULL,
                           env={"PATH": os.environ.get("PATH", os.defpath)})
            duration = _duration(output)
            output.replace(path)
        return path, duration


def prepare(state: Path, cues: list[dict], *, synth: Synth | None = None,
            voice_id: str | None = None) -> list[dict]:
    """Use only caller-verified gaps. Custom synthesizers return WAV or Ogg bytes."""
    _validate(cues)
    if not cues:
        raise RuntimeError("no_voice_window")
    if synth is None:
        if voice_id is not None:
            raise ValueError("unexpected_voice_id")
        synth, identity = _kurisu()
    elif not isinstance(voice_id, str) or not voice_id.strip():
        raise ValueError("missing_voice_id")
    else:
        identity = "custom:" + voice_id

    cache = state.resolve() / "narration"
    cache.mkdir(parents=True, mode=0o700, exist_ok=True)
    result = []
    for cue in cues:
        try:
            path, duration = _clip(cache, cue["ja"], identity, synth)
        except (OSError, HTTPException, subprocess.SubprocessError, ValueError, EOFError, wave.Error):
            raise RuntimeError("tts_failed") from None
        end = cue["start"] + duration
        if end <= cue["end"] + 1e-9:
            result.append({**cue, "end": min(end, cue["end"]), "audio_path": str(path)})
    if not result:
        raise RuntimeError("no_voice_window")
    return result
