"""Decode only still raster input. Split one nine-pose sheet for local encoding."""
from pathlib import Path

from PIL import Image

with Image.open("sheet.img", formats=["PNG", "JPEG"]) as sheet:
    w, h = sheet.size
    if not 512 <= w <= 4096 or h != w or getattr(sheet, "is_animated", False):
        raise ValueError("expected a square storyboard")
    # Composite transparency before encoding so clear pixels never become black.
    rgba = sheet.convert("RGBA")
    background = Image.new("RGB", sheet.size, "white")
    background.paste(rgba, mask=rgba.getchannel("A"))
    edges = [round(i * w / 3) for i in range(4)]
    for i in range(9):
        row, col = divmod(i, 3)
        region = (edges[col], edges[row], edges[col + 1], edges[row + 1])
        panel = background.crop(region).resize((512, 512), Image.Resampling.LANCZOS)
        panel.save(Path("scene/assets") / f"{i}.png")
