"""Bound the decoder work and reject static results before WhatsApp delivery."""
from PIL import Image, ImageSequence

with Image.open("input.gif", formats=["GIF"]) as gif:
    width, height = gif.size
    if min(width, height) < 2 or max(width, height) > 4096:
        raise ValueError("invalid dimensions")
    duration = 0
    changed = False
    for count, frame in enumerate(ImageSequence.Iterator(gif), 1):
        if count > 16 or frame.size != (width, height) or width * height * count > 32_000_000:
            raise ValueError("invalid frame budget")
        delay = frame.info.get("duration", 0)
        if not 20 <= delay <= 2000:
            raise ValueError("invalid timing")
        duration += delay
        pixels = frame.convert("RGBA").tobytes()
        if count == 1:
            first = pixels
        elif pixels != first:
            changed = True
    if not changed:
        raise ValueError("static GIF")
    print(duration)
