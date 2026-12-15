import json
import os
import subprocess
import tempfile
import unittest
from pathlib import Path

import animation

# Local development on systems without Debian's font layout.
animation.EMOJI_FONT = os.getenv("TEST_EMOJI_FONT", animation.EMOJI_FONT)
animation.TEXT_FONT = os.getenv("TEST_CJK_FONT", animation.TEXT_FONT)
SPEC = dict(template="bounce", start="原地起跳", end="再来一次！", subject="🐈", prop="🍎")


class AnimationTest(unittest.TestCase):
    def test_storyboard_bounds(self):
        self.assertEqual(animation.validate(SPEC), 5)
        for invalid in [dict(template="file"), dict(start=""), dict(end="字" * 17),
                        dict(subject="\n"), dict(prop="🍔🍔"), dict(seconds=11), dict(seconds=2), dict(seconds=4.5)]:
            with self.subTest(invalid=invalid), self.assertRaises(ValueError):
                animation.validate({**SPEC, **invalid})

    def test_single_symbol_and_missing_glyph(self):
        self.assertEqual(animation.validate(dict(SPEC, prop="❤️")), 5)
        self.assertEqual(animation.sprite("\U0010ffff").tobytes(), animation.sprite("⭐").tobytes())

    def test_all_templates_move_below_the_captions(self):
        for template in ("chicken", "launch", "bounce", "rain", "celebrate", "chase"):
            with self.subTest(template=template):
                spec = dict(SPEC, template=template)
                first, last = [animation.frame(spec, t).crop((64, 145, 448, 400)) for t in (.04, .74)]
                self.assertGreater(sum(a != b for a, b in zip(first.tobytes(), last.tobytes())), 15000)
        self.assertLessEqual(animation.caption("猫" * 16).width, 406)

    def test_playable_faststart_mp4(self):
        with tempfile.TemporaryDirectory() as directory:
            target = Path(directory, "out.mp4")
            animation.render(dict(SPEC, seconds=10), target)
            data = target.read_bytes()
            self.assertLess(data.index(b"moov"), data.index(b"mdat"))
            probe = Path("/usr/libexec/amadeus/ffprobe.real")
            tracks = json.loads(subprocess.check_output([
                str(probe) if probe.exists() else "ffprobe", "-v", "error", "-of", "json",
                "-show_streams", "-count_frames", str(target)]))["streams"]
            self.assertEqual(len(tracks), 1)
            track = tracks[0]
            self.assertEqual((track["codec_name"], track["pix_fmt"]), ("h264", "yuv420p"))
            self.assertEqual((track["width"], track["height"]), (512, 512))
            self.assertEqual(float(track["duration"]), 10)
            self.assertEqual(int(track["nb_read_frames"]), 200)


if __name__ == "__main__":
    unittest.main()
