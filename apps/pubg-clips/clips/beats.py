"""Estimate one constant beat grid for a local music file."""

import subprocess
from pathlib import Path

import numpy as np
from numpy.lib.stride_tricks import sliding_window_view

_RATE = 8000
_HOP = 40
_WINDOW = 192
_SLOTS = 32


def _onsets(audio):
    frames = sliding_window_view(audio, _WINDOW)[::_HOP]
    window = np.hanning(_WINDOW).astype("f4")
    flux = []
    for first in range(0, len(frames) - 1, 2048):
        spectrum = np.abs(np.fft.rfft(frames[first:first + 2049] * window))
        flux.append(np.maximum(np.diff(spectrum, axis=0), 0).sum(axis=1))
    energy = np.concatenate(flux)
    threshold = max(np.percentile(energy, 99) * .07, np.median(energy) * 1.8)
    peaks = sliding_window_view(np.pad(energy, 6), 13).max(axis=1)
    keep = np.flatnonzero((energy == peaks) & (energy > threshold))
    return ((keep + 1) * _HOP + _WINDOW / 2) / _RATE, energy[keep]


def _grid(times, strength):
    candidates = np.linspace(80, 180, 4001)
    scores = np.empty((len(candidates), _SLOTS))
    for first in range(0, len(candidates), 128):
        rates = candidates[first:first + 128]
        slots = np.outer(rates / 60, times) * _SLOTS
        bins = slots.astype(int) % _SLOTS + np.arange(len(rates))[:, None] * _SLOTS
        votes = np.bincount(bins.ravel(), weights=np.tile(strength, len(rates)),
                            minlength=len(rates) * _SLOTS).reshape(-1, _SLOTS)
        center = votes + np.roll(votes, 1, 1)
        sides = np.roll(votes, -1, 1) + np.roll(votes, 2, 1)
        scores[first:first + len(rates)] = center + .5 * sides

    ranking = scores.max(axis=1) / np.sqrt(candidates)
    best = ranking.argmax()
    bpm = candidates[best]
    period = 60 / bpm
    phase = scores[best].argmax() / _SLOTS
    other = abs(candidates - bpm) > 2
    alias = (abs(candidates - bpm / 2) <= 2) | (abs(candidates - bpm * 2) <= 2)
    if np.any(other & (ranking >= np.where(alias, .90, .76) * ranking[best])):
        raise ValueError("uncertain_beat")

    index = np.rint(times / period - phase)
    hits = np.abs(times - (index + phase) * period) < .030
    coverage = len(np.unique(index[hits])) / (np.ptp(index) + 1)
    precision = strength[hits].sum() / strength.sum()
    if coverage < .60 or precision < .25:
        raise ValueError("uncertain_beat")
    period, offset = np.polyfit(index[hits], times[hits], 1, w=np.sqrt(strength[hits]))
    return {"bpm": float(60 / period), "beat_offset": float(offset % period),
            "confidence": float(np.sqrt(precision * coverage))}


def detect(path: Path) -> dict:
    if not path.is_file():
        raise ValueError("invalid_audio_source")
    try:
        raw = subprocess.check_output([
            "ffmpeg", "-nostdin", "-v", "error", "-xerror", "-protocol_whitelist", "file",
            "-format_whitelist", "wav,mp3,flac,aac,mov,mp4,m4a,3gp,3g2,mj2",
            "-ss", "0", "-i", str(path.resolve()), "-map", "0:a:0", "-t", "240", "-ac", "1",
            "-af", f"aresample={_RATE}:async=1:first_pts=0", "-f", "f32le", "pipe:1"
        ], stderr=subprocess.DEVNULL, timeout=60)
    except subprocess.SubprocessError as error:
        raise ValueError("audio_decode_failed") from error
    audio = np.frombuffer(raw, "<f4")
    if len(audio) < 8 * _RATE or not np.isfinite(audio).all() or np.max(np.abs(audio)) < .001:
        raise ValueError("uncertain_beat")
    times, strength = _onsets(audio)
    if len(times) < 10 or np.ptp(times) < 6:
        raise ValueError("uncertain_beat")
    return _grid(times, strength)
