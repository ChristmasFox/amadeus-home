"""Decode only still raster input. Never serve provider bytes to Chromium."""
from pathlib import Path

from PIL import Image

with Image.open("sheet.img", formats=["PNG", "JPEG"]) as sheet:
    w, h = sheet.size
    if not 512 <= w <= 4096 or h != w or getattr(sheet, "is_animated", False):
        raise ValueError("expected a square storyboard")
    side = w // 2
    # Leave any thin comic borders or dividers outside the camera.
    margin = side // 40
    for i in range(4):
        x, y = i % 2 * side, i // 2 * side
        region = (x + margin, y + margin, x + side - margin, y + side - margin)
        panel = sheet.crop(region).convert("RGB").resize((576, 576), Image.Resampling.LANCZOS)
        panel.save(Path("scene/assets") / f"{i}.png")
