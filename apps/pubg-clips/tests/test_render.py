import hashlib
import json
import subprocess
import tempfile
import unittest
import wave
from pathlib import Path

import numpy as np

from clips import director, render


def recording(root):
    path = root / "test's footage.mkv"
    samples = np.arange(156000) / 48000
    waveforms = .012 * np.sin(2 * np.pi * 322 * samples)
    for frame in (79, 129, 44):
        start = (15 + frame) * 800
        waveforms[start:start + 2400] *= 12
    with wave.open(str(root / "track.wav"), "wb") as track:
        track.setparams((1, 2, 48000, 0, "NONE", ""))
        track.writeframes((waveforms * 32767).astype("<i2").tobytes())
    subprocess.run([
        "ffmpeg", "-nostdin", "-v", "error", "-f", "lavfi", "-i",
        "nullsrc=size=160x90:rate=60:duration=3,geq=lum='25+mod(N,8)*23':cb=128:cr=128",
        "-i", str(root / "track.wav"), "-f", "lavfi", "-i", "anullsrc=r=48000:d=3.25",
        "-map", "0:v", "-map", "1:a", "-map", "2:a", "-map", "2:a", "-vf", "setpts=PTS+0.25/TB",
        "-c:v", "libx264", "-threads", "2", "-qp", "0", "-g", "180", "-fps_mode", "passthrough",
        "-c:a", "pcm_s16le", str(path)], check=True)
    return {"device_id": "dev", "capture_id": "clip", "sha256": hashlib.sha256(path.read_bytes()).hexdigest(),
                "path": str(path), "tracks": {"game": 0, "chat": 1, "mic": 2}, "video_offset": .25, "duration": 3}


def pixels(movie):
    raw = subprocess.check_output(["ffmpeg", "-nostdin", "-v", "error", "-i", str(movie),
                                   "-vf", "scale=480:270:flags=area", "-pix_fmt", "yuv420p",
                                   "-f", "rawvideo", "-"])
    return np.frombuffer(raw, dtype="u1").reshape(-1, 405, 480)[:, :270, :].astype(int)


def voice(root: Path):
    speech = root / "voice.wav"
    subprocess.run(["ffmpeg", "-nostdin", "-v", "error", "-f", "lavfi", "-i",
                    "sine=f=600:d=0.6:r=48000", str(speech)], check=True)
    return [{"start": .2, "end": .8, "ja": "仲間が助けてくれたね。", "zh": "队友把你扶起来了。",
                 "audio_path": str(speech), "evidence": ["event"]}]


class RenderTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.source = recording(self.root)
        self.movie = self.root / "daily.mp4"
        first = {"sha256": self.source["sha256"], "in_frame": 75, "out_frame": 132, "accent_frame": 90}
        second = {"sha256": self.source["sha256"], "in_frame": 8, "out_frame": 58}
        self.edit = director.plan([self.source], overrides={"shots": [first, second]})

    def test_subframe_seek_preserves_reordered_frames_and_audio_markers(self):
        metadata = render.render(self.edit, [self.source], self.movie)
        json.dumps(metadata, allow_nan=False)
        self.assertEqual(metadata["frames"], 107)
        self.assertAlmostEqual(metadata["duration"], 107 / 60)
        self.assertAlmostEqual(metadata["lufs"], -16, delta=2)
        self.assertLessEqual(metadata["true_peak_db"], -1)
        visual = pixels(self.movie)
        expected = [25 + (f % 8) * 23 for f in (*range(75, 132), *range(8, 58))]
        np.testing.assert_allclose(visual[:, 135, 240], expected, atol=4)
        accents = np.where(np.ptp(visual, axis=(1, 2)) > 15)[0]
        np.testing.assert_equal(accents, [15, 16, 17, 18])
        pcm = subprocess.check_output(["ffmpeg", "-nostdin", "-v", "error", "-i", str(self.movie),
                                       "-ac", "1", "-f", "f32le", "-"])
        audio = np.frombuffer(pcm, dtype="<f4")[:107 * 800].reshape(107, 800)
        envelope = np.sqrt(np.mean(audio ** 2, axis=1))
        peaks = np.where(envelope > np.median(envelope) * 5)[0]
        np.testing.assert_equal(peaks, [4, 5, 6, 54, 55, 56, 93, 94, 95])
        self.assertFalse(self.movie.with_suffix(".ja.srt").exists())

    @unittest.skipUnless(Path("/System/Library/Fonts/Hiragino Sans GB.ttc").exists(), "M204 fonts")
    def test_measured_voice_adds_both_rows_and_editable_srt(self):
        lines = voice(self.root)
        result = render.render(self.edit, [self.source], self.movie, voice=lines, encoder="libx264")
        self.assertEqual(result["frames"], 107)
        visual = pixels(self.movie)
        for lang, y in (("ja", 196), ("zh", 211)):
            subtitle = self.movie.with_suffix(f".{lang}.srt").read_text(encoding="utf-8")
            self.assertIn("00:00:00,200 --> 00:00:00,800", subtitle)
            self.assertIn(lines[0][lang], subtitle)
            active = np.ptp(visual[:, y-5:y+5, 130:350], axis=(1, 2)) > 48
            np.testing.assert_equal(np.where(active)[0], np.arange(12, 48))
        self.assertLess(np.ptp(visual[24, 80:130, 130:350]), 8)

    def test_rejects_incomplete_footage_and_stale_edits(self):
        self.source["duration"] = 4
        edl = director.plan([self.source], overrides={"shots": [
            {"sha256": self.source["sha256"], "in_frame": 120, "out_frame": 230}]})
        with self.assertRaises(ValueError):
            render.render(edl, [self.source], self.movie)
        self.edit["shots"][0]["in_frame"] = 70
        with self.assertRaises(ValueError):
            render.render(self.edit, [self.source], self.movie)
        self.assertFalse(self.movie.exists())

    def test_rejects_short_video_even_when_audio_covers_the_cut(self):
        path = self.root / "truncated.mkv"
        subprocess.run(["ffmpeg", "-nostdin", "-v", "error", "-i", self.source["path"],
                        "-map", "0:v", "-map", "0:a", "-vf", "trim=end=1", "-c:a", "copy",
                        "-c:v", "libx264", "-threads", "2", str(path)], check=True)
        self.source["path"] = str(path)
        self.source["sha256"] = hashlib.sha256(path.read_bytes()).hexdigest()
        edit = director.plan([self.source], overrides={"shots": [
            {"sha256": self.source["sha256"], "in_frame": 0, "out_frame": 80}]})
        with self.assertRaises(ValueError):
            render.render(edit, [self.source], self.movie)
        self.assertFalse(self.movie.exists())

    def test_no_overwrite_and_incorrect_duration(self):
        self.movie.write_bytes(b"private")
        with self.assertRaises(FileExistsError):
            render.render(self.edit, [self.source], self.movie)
        self.assertEqual(self.movie.read_bytes(), b"private")
        real = self.root / "other.mp4"
        render.render(self.edit, [self.source], real)
        with self.assertRaises(ValueError):
            render.check(real, 106)
