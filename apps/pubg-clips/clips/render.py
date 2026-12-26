"""Encode a validated edit and inspect the decoded MP4 before publication."""

import json
import math
import platform
import re
import subprocess
import tempfile
from fractions import Fraction
from operator import itemgetter
from pathlib import Path

from . import director, render_titles, sound

_FFMPEG = ["ffmpeg", "-hide_banner", "-nostdin", "-nostats", "-xerror"]
_SIZE = "1920x1080"
_ENCODERS = {
    "h264_videotoolbox": ["-allow_sw", "0", "-b:v", "30M", "-profile:v", "high"],
    "libx264": ["-threads", "4", "-crf", "17", "-preset", "fast", "-profile:v", "high"],
}
_identity = itemgetter(*director.REF)


def _decoded_frames(progress: bytes) -> int:
    counts = re.findall(rb"^frame=\s*(\d+)$", progress, re.MULTILINE)
    if not counts or b"progress=end" not in progress:
        raise ValueError("missing_frame_count")
    return int(counts[-1])


def check(path: Path, frames: int, *, size: tuple[int, int] = (1920, 1080)) -> dict:
    """Decode both streams and verify frame count, stream clocks and AAC loudness."""
    source = ["-protocol_whitelist", "file", "-f", "mov", "-i", str(path.resolve())]
    info = subprocess.check_output(["ffprobe", "-v", "error", *source, "-show_streams", "-of", "json"],
                                   timeout=30, stderr=subprocess.DEVNULL)
    video, audio = json.loads(info)["streams"]
    if (video["codec_name"] != "h264" or audio["codec_name"] != "aac"
            or (video["width"], video["height"]) != size or video["pix_fmt"] != "yuv420p"
            or video.get("color_space") != "bt709" or Fraction(video["avg_frame_rate"]) != director.FPS
            or audio["channels"] != 2 or audio["sample_rate"] != "48000"):
        raise ValueError("invalid_streams")
    duration = frames / director.FPS
    for stream in (video, audio):
        first = float(stream["start_time"])
        if not (abs(first) <= .05 and abs(first + float(stream["duration"]) - duration) <= .05):
            raise ValueError("duration_mismatch")
    decode = subprocess.run([*_FFMPEG, "-progress", "pipe:1", "-threads", "3", *source, "-map", "0:v:0",
                             "-map", "0:a:0", "-fps_mode", "passthrough", "-af",
                             "ebur128=peak=true:framelog=verbose", "-f", "null", "-"],
                            check=True, timeout=600, capture_output=True)
    if _decoded_frames(decode.stdout) != frames:
        raise ValueError("frame_count_mismatch")
    values = re.findall(rb"(?:I:|Peak:)\s+(-?[\d.]+) (?:LUFS|dBFS)", decode.stderr)
    if len(values) != 2:
        raise ValueError("missing_audio_metrics")
    lufs, peak = map(float, values)
    if abs(lufs + 16) > 2 or peak > -1:
        raise ValueError("aac_out_of_range")
    return {"frames": frames, "duration": duration, "lufs": lufs, "true_peak_db": peak}


def _feed(shot: dict, source: dict, pipe) -> None:
    first = source.get("video_offset", 0) + shot["in_frame"] / director.FPS
    count = shot["out_frame"] - shot["in_frame"]
    path = Path(source["path"])
    if not math.isfinite(first) or first < 0 or not path.is_absolute() or not path.is_file():
        raise ValueError("invalid_source")
    filters = (f"fps={director.FPS}:start_time=0:round=near,"
               "scale=1920:1080:force_original_aspect_ratio=decrease:force_divisible_by=2:"
               "out_color_matrix=bt709:out_range=tv:flags=lanczos,pad=1920:1080:(ow-iw)/2:(oh-ih)/2,setsar=1")
    if shot.get("transition"):
        filters += (f",boxblur=12:1:6:1:enable='lt(n,5)+gte(n,{count-5})'"
                    f",boxblur=5:1:3:1:enable='lt(n,9)+gte(n,{count-9})'")
        if shot.get("closing"):
            filters += f",fade=t=out:s={max(0, count-15)}:n=14"
    args = [*_FFMPEG, "-v", "error", "-progress", "pipe:2", "-protocol_whitelist", "file",
            "-format_whitelist", "matroska,webm,mov,mp4,m4a,3gp,3g2,mj2",
            "-threads", "3", "-ss", f"{first:.9f}", "-noaccurate_seek", "-i", str(path),
            "-map", "0:v:0", "-filter_threads", "3", "-vf", filters, "-frames:v", str(count),
            "-pix_fmt", "yuv420p", "-threads", "1", "-f", "rawvideo", "pipe:1"]
    result = subprocess.run(args, stdout=pipe, stderr=subprocess.PIPE, check=True, timeout=600)
    if _decoded_frames(result.stderr) != count:
        raise ValueError("incomplete_shot")


def _encode(edit, sources, audio, overlay, movie, encoder):
    args = [*_FFMPEG, "-v", "error", "-f", "rawvideo", "-pixel_format", "yuv420p",
            "-video_size", _SIZE, "-framerate", str(director.FPS), "-i", "pipe:0", "-i", str(audio)]
    video = "0:v:0"
    if overlay:
        args += ["-protocol_whitelist", "file", "-f", "concat", "-safe", "0", "-i", str(overlay),
                 "-filter_complex_threads", "3", "-filter_complex", "[0:v][2:v]overlay=eof_action=repeat[v]"]
        video = "[v]"
    args += ["-map", video, "-map", "1:a:0", "-map_metadata", "-1", "-map_chapters", "-1",
             "-c:v", encoder, *_ENCODERS[encoder], "-pix_fmt", "yuv420p", "-colorspace", "bt709",
             "-color_primaries", "bt709", "-color_trc", "bt709", "-color_range", "tv", "-g", "120",
             "-c:a", "aac", "-b:a", "224k", "-movflags", "+faststart", str(movie)]
    with subprocess.Popen(args, stdin=subprocess.PIPE, stderr=subprocess.DEVNULL) as process:
        try:
            for shot in edit["shots"]:
                if edit["template"] in ("hype-v1", "hype-v2"):
                    closing = shot is edit["shots"][-1]
                    shot = dict(shot, transition=closing or edit["template"] == "hype-v1", closing=closing)
                _feed(shot, sources[_identity(shot)], process.stdin)
            process.stdin.close()
            if process.wait(timeout=120):
                raise ValueError("encode_failed")
        finally:
            if process.poll() is None:
                process.kill()


def render(edit: dict, materials: list[dict], destination: Path, *, voice=(),
           score: Path | None = None, music_db: float = -7.0, encoder: str = "auto", title: str | None = None) -> dict:
    """Write a new H.264/AAC movie and optional sibling subtitle tracks."""
    director.validate(edit, materials)
    if encoder == "auto":
        encoder = "h264_videotoolbox" if platform.system() == "Darwin" else "libx264"
    if encoder not in _ENCODERS or not edit["frames"] or destination.suffix != ".mp4":
        raise ValueError("invalid_export")
    voice = tuple(voice)
    paths = [destination.with_suffix(f".{lang}.srt") for lang in ("ja", "zh")] if voice else []
    for path in [destination, *paths]:
        if path.exists() or path.is_symlink():
            raise FileExistsError("export_already_exists")
    sources = {_identity(source): source for source in materials}
    with tempfile.TemporaryDirectory(dir=destination.parent.resolve()) as folder:
        tmp = Path(folder)
        audio, movie = tmp / "sound.wav", tmp / "movie.mp4"
        mix = sound.mix(edit, materials, audio, voice=voice, score=score, music_db=music_db)
        overlay = render_titles.build(tmp, edit, voice, destination.stem, title=title)
        _encode(edit, sources, audio, overlay, movie, encoder)
        result = check(movie, edit["frames"])
        for path in paths:
            (tmp / path.name).rename(path)
        movie.rename(destination)
    return {**mix, **result, "encoder": encoder}
