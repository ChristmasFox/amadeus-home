import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from clips import source


class SourceClock(unittest.TestCase):
    def test_container_padding_and_video_delay(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            for delay in (0, .25):
                clip = root / f"sample-{delay}.mkv"
                subprocess.run([
                    "ffmpeg", "-v", "error", "-nostdin", "-itsoffset", str(delay), "-f", "lavfi",
                    "-i", "color=blue:s=96x64:r=60:d=1.5", "-f", "lavfi", "-i", "sine=duration=2",
                    "-c:v", "libx264", "-threads", "1", "-c:a", "aac", str(clip)
                ], check=True)
                item = {"path": str(clip), "sha256": source.digest(clip), "bytes": clip.stat().st_size,
                        "tracks": {"mix": 0}, "duration": 2}
                actual = source.analyse(root, item)
                self.assertEqual(actual["duration"], 1.5)
                self.assertAlmostEqual(actual["video_offset"], delay, delta=.03)
                self.assertIsNone(actual["speech"])
                with patch.object(source, "picture", side_effect=AssertionError):
                    self.assertEqual(actual, source.analyse(root, item))
                with clip.open("r+b") as f:
                    f.write(b"no")
                with self.assertRaisesRegex(ValueError, "checksum_mismatch"):
                    source.analyse(root, item)
