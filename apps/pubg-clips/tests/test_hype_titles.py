import tempfile
import unittest
from pathlib import Path

from PIL import Image

from clips.render_titles import build


class HypeTitles(unittest.TestCase):
    def test_title_and_both_wipes_without_event_anchors(self):
        shots = [dict(in_frame=0, out_frame=240, at_frame=start, accent_frame=None,
                      event_frames=[start+150]) for start in (0, 240, 480)]
        edit = dict(shots=shots, frames=720)
        with tempfile.TemporaryDirectory() as root:
            folder = Path(root)
            self.assertIsNone(build(folder, edit, (), "movie"))
            manifest = build(folder, edit, (), "movie", title="REDLINE")
            duration = sum(float(line.split()[1]) for line in manifest.read_text().splitlines()
                           if line.startswith("duration "))
            self.assertAlmostEqual(duration, 12)
            for frame in (0, 240, 480):
                with Image.open(folder / f"{frame}.png") as image:
                    self.assertTrue(image.getbbox())
            with Image.open(folder / "95.png") as blank:
                self.assertIsNone(blank.getbbox())
