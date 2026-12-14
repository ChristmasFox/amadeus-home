"""Sparse 60 fps overlay track and editable subtitle files."""

import itertools
import math
from pathlib import Path

from PIL import Image, ImageDraw, ImageFont

from .director import FPS


def _timestamp(seconds: float) -> str:
    seconds, millis = divmod(round(seconds * 1000), 1000)
    minutes, seconds = divmod(seconds, 60)
    hours, minutes = divmod(minutes, 60)
    return f"{hours:02}:{minutes:02}:{seconds:02},{millis:03}"


def _caption(draw, cue):
    for lang, name, index, size, y, color in (
        ("ja", "ヒラギノ角ゴシック W6.ttc", 0, 46, 785, "#fffcf4"),
        ("zh", "Hiragino Sans GB.ttc", 2, 38, 844, "#ffe0a3"),
    ):
        text = cue[lang]
        if not text.strip() or not text.isprintable():
            raise ValueError("invalid_subtitle")
        face = Path("/System/Library/Fonts") / name
        font = ImageFont.truetype(str(face), size, index=index)
        width = font.getlength(text)
        if width > 1200:
            size = math.floor(size * 1200 / width)
            if size < 31:
                raise ValueError("subtitle_too_long")
            font = font.font_variant(size=size)
        draw.text((962, y + 3), text, font=font, fill="#130e20bb", anchor="mm",
                  stroke_fill="#130e20bb", stroke_width=6)
        draw.text((960, y), text, font=font, fill=color, anchor="mm",
                  stroke_fill="#100f1c", stroke_width=4)


def _accent(draw, step):
    opacity = (197, 151, 92, 43)[step]
    for side in (0, 1920):
        sign = 1 if side == 0 else -1
        for i, y in enumerate((248, 286, 306, 366, 474, 570, 630, 664)):
            reach = (173, 71, 223, 104, 77, 182, 130, 82)[i] - step * 17
            edge = y + (540 - y) * reach / 960
            color = (255, 181, 101) if i in (2, 5) else (255, 251, 247)
            draw.polygon([(side, y), (side + sign * reach, edge), (side, y + 7)],
                         fill=(*color, opacity))


def build(folder: Path, edit: dict, voice: tuple, stem: str) -> Path | None:
    total = edit["frames"]
    accents, subtitles = {}, {}
    changes = {0, total}
    for shot in edit["shots"]:
        first = shot["accent_frame"]
        if first is not None:
            end = min(first + 4, shot["at_frame"] + shot["out_frame"] - shot["in_frame"])
            changes.update(range(first, end + 1))
            for frame in range(first, end):
                accents[frame] = frame - first
    if not voice and not accents:
        return None
    for cue in voice:
        first, stop = (round(cue[k] * FPS) for k in ("start", "end"))
        if not 0 <= first < stop <= total:
            raise ValueError("invalid_caption_window")
        changes.update((first, stop))
        subtitles[first], subtitles[stop] = cue, None
    if voice:
        for lang in ("ja", "zh"):
            contents = "".join(f"{idx}\n{_timestamp(c['start'])} --> {_timestamp(c['end'])}\n{c[lang]}\n\n"
                               for idx, c in enumerate(voice, 1))
            (folder / f"{stem}.{lang}.srt").write_text(contents, encoding="utf-8")

    sequence = ["ffconcat version 1.0"]
    cue = None
    images = {}
    times = sorted(changes)
    for first, stop in itertools.pairwise(times):
        cue = subtitles.get(first, cue)
        step = accents.get(first)
        key = (cue["start"] if cue else None, step)
        if key not in images:
            image = Image.new("RGBA", (1920, 1080))
            draw = ImageDraw.Draw(image)
            if cue:
                _caption(draw, cue)
            if step is not None:
                _accent(draw, step)
            images[key] = f"{first}.png"
            image.save(folder / images[key], compress_level=1)
        sequence.extend((f"file {images[key]}", f"option framerate {FPS}",
                         f"duration {(stop - first) / FPS:.9f}"))
    manifest = folder / "titles.ffconcat"
    manifest.write_text("\n".join(sequence) + "\n", encoding="ascii")
    return manifest
