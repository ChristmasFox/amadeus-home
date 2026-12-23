"""Bound the decoder work and reject static results before WhatsApp delivery."""
from PIL import Image, ImageSequence

# Bound total decoder work at about 300 full 1024-square frames. A duration
# budget also bounds the frame count for very small images at the minimum delay.
MAX_DECODED_PIXELS = 320_000_000
MAX_DURATION_MS = 60_000

with Image.open("input.gif", formats=["GIF"]) as gif:
    width, height = gif.size
    if min(width, height) < 2 or max(width, height) > 4096:
        raise ValueError("invalid dimensions")
    duration = 0
    changed = False
    for count, frame in enumerate(ImageSequence.Iterator(gif), 1):
        if frame.size != (width, height) or width * height * count > MAX_DECODED_PIXELS:
            raise ValueError("invalid frame budget")
        delay = frame.info.get("duration", 0)
        if not 20 <= delay <= 2000:
            raise ValueError("invalid timing")
        duration += delay
        if duration > MAX_DURATION_MS:
            raise ValueError("invalid duration budget")
        pixels = frame.convert("RGBA").tobytes()
        if count == 1:
            first = pixels
        elif pixels != first:
            changed = True
    if not changed:
        raise ValueError("static GIF")
    print(duration)
