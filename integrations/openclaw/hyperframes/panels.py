"""Decode only still raster input. Never serve provider bytes to Chromium."""
from pathlib import Path
import sys

from PIL import Image

with Image.open("sheet.img", formats=["PNG", "JPEG"]) as sheet:
    w, h = sheet.size
    if not 512 <= w <= 4096 or h != w or getattr(sheet, "is_animated", False):
        raise ValueError("expected a square storyboard")
    grid = {"2": 2, "3": 3}[sys.argv[1]]
    # Round each boundary independently, including for 1024px sprite sheets.
    edges = [round(i * w / grid) for i in range(grid + 1)]
    margin = w // (grid * 40) if grid == 2 else 0
    size = 576 if grid == 2 else 512
    for i in range(grid * grid):
        row, col = divmod(i, grid)
        region = (edges[col] + margin, edges[row] + margin,
                  edges[col + 1] - margin, edges[row + 1] - margin)
        panel = sheet.crop(region).convert("RGB").resize((size, size), Image.Resampling.LANCZOS)
        panel.save(Path("scene/assets") / f"{i}.png")
