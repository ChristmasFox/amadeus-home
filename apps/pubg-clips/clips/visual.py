"""Verify overlap of independent OBS saves from the same game clock."""

import subprocess
from datetime import datetime

import numpy as np


def _strip(source, second, count):
    # Compare the play area without the HUD. Never persist frames or upload media.
    cmd = ["ffmpeg", "-nostdin", "-v", "error", "-protocol_whitelist", "file",
           "-threads", "2", "-ss", str(second + source.get("video_offset", 0)),
           "-i", source["path"], "-an", "-vf", "fps=5,crop=iw*0.8:ih*0.7,scale=48:27",
           "-frames:v", str(count), "-pix_fmt", "gray", "-f", "rawvideo", "-"]
    raw = subprocess.check_output(cmd, timeout=25, stderr=subprocess.DEVNULL)
    return np.frombuffer(raw, dtype=np.uint8).reshape(-1, 48 * 27).astype(np.float32)


def _align(reference, window):
    """Match a moving four-second sequence; reject static scenes and ambiguous offsets."""
    if len(reference) != 20 or len(window) != 40:
        return None
    if np.mean(np.abs(reference[0] - reference[-1])) < 10:
        return None
    scores = np.array([np.mean(np.abs(window[i:i+20] - reference)) for i in range(21)])
    best = int(scores.argmin())
    if scores[best] > 7 or min(scores[abs(np.arange(21) - best) >= 3]) < scores[best] * 1.6 + 1:
        return None
    return (best - 10) * 200


def _corroborated(m, trusted):
    """Keep the original uncertainty. Permit slight excess only with independent samples."""
    offset, error = m.get("clock_offset_ms"), m.get("clock_uncertainty_ms")
    if not (type(offset) is int and type(error) is int and 1000 < error <= 2000
            and 3000 < abs(offset) + error <= 3500):
        return False
    at = datetime.fromisoformat(m["requested_at"])
    nearby = [ref for ref in trusted if ref["device_id"] == m["device_id"]
              and ref["sha256"] != m["sha256"] and ref["clock_uncertainty_ms"] <= 2000
              and abs((datetime.fromisoformat(ref["requested_at"]) - at).total_seconds()) <= 1800]
    return (len({ref["sha256"] for ref in nearby}) >= 2
            and all(abs(ref["clock_offset_ms"] - offset) <= 1000 for ref in nearby))


def _bracketed(m, trusted):
    """Recover a borderline SMB sample only inside three compatible error intervals."""
    offset, error = m.get("clock_offset_ms"), m.get("clock_uncertainty_ms")
    if not (type(offset) is int and type(error) is int and 1000 < error <= 2000
            and 3000 < abs(offset) + error <= 3500):
        return m
    at = datetime.fromisoformat(m["requested_at"])
    times = {}
    lo, hi = offset - error, offset + error
    for ref in trusted:
        if ref["device_id"] != m["device_id"] or ref["sha256"] == m["sha256"]:
            continue
        dt = (datetime.fromisoformat(ref["requested_at"]) - at).total_seconds()
        if abs(dt) > 2100:
            continue
        value, radius = ref["clock_offset_ms"], ref["clock_uncertainty_ms"]
        times[ref["sha256"]] = dt
        lo, hi = max(lo, value - radius), min(hi, value + radius)
        error = max(error, radius)
    if (lo <= hi and times and min(times.values()) < 0 < max(times.values())
            and error <= 2000 and abs(round((lo + hi)/2)) + error <= 3000):
        return dict(m, timing_trusted=True, clock_offset_ms=round((lo + hi)/2),
                    clock_uncertainty_ms=error, corroborated_clock=True)
    return m


def recover_clocks(materials):
    """Prefer visual alignment, then corroborate a borderline measured SMB clock."""
    trusted = [m for m in materials if m.get("timing_trusted") and m.get("requested_at")]
    def start(m):
        return datetime.fromisoformat(m["requested_at"]).timestamp() - m["duration"]

    result = []
    for m in materials:
        if not m.get("timing_trusted") and m.get("requested_at"):
            for ref in trusted:
                if m["device_id"] != ref["device_id"] or m["sha256"] == ref["sha256"]:
                    continue
                shift = start(m) - start(ref)
                first = max(0., 2 - shift)
                if first + 4 > min(m["duration"], ref["duration"] - shift - 2):
                    continue
                try:
                    delta = _align(_strip(m, first, 20), _strip(ref, first + shift - 2, 40))
                except (OSError, subprocess.SubprocessError, ValueError):
                    continue
                if delta is None:
                    continue
                offset = ref["clock_offset_ms"] + delta
                error = ref["clock_uncertainty_ms"] + 200
                if error <= 2000 and abs(offset) + error <= 3000:
                    m = dict(m, clock_offset_ms=offset, clock_uncertainty_ms=error,
                             timing_trusted=True, visual_alignment=True)
                    break
            if not m.get("timing_trusted") and _corroborated(m, trusted):
                m = dict(m, timing_trusted=True, corroborated_clock=True)
        if not m.get("timing_trusted") and m.get("requested_at"):
            m = _bracketed(m, trusted)
        result.append(m)
    return result
