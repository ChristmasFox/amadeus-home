import subprocess
import tempfile
import unittest
import wave
from pathlib import Path

import numpy as np

from clips import beats, score


RATE = 24000


def clicks(bpm, offset=.173, seconds=18, noise=.0, offbeat=False):
    rng = np.random.default_rng(5)
    y = rng.normal(0, noise, RATE * seconds)
    clock = np.arange(RATE // 12) / RATE
    kick = np.exp(-48 * clock) * np.sin(2 * np.pi * (124 - 370 * clock) * clock)
    for i, t in enumerate(np.arange(offset, seconds - .1, 60 / bpm)):
        first = round(t * RATE)
        y[first:first + len(kick)] += (.5 + .3 * (i % 2)) * kick
        hat = first + round(30 / bpm * RATE)
        if offbeat and hat + len(kick) <= len(y):
            y[hat:hat + len(kick)] += .08 * kick
    return y


class MusicGrid(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.track = Path(temp.name) / "music sample.wav"

    def write(self, samples):
        with wave.open(str(self.track), "wb") as wav:
            wav.setparams((1, 2, RATE, 0, "NONE", ""))
            wav.writeframes((samples.clip(-1, 1) * 32767).astype("<i2").tobytes())

    def assert_grid(self, path, bpm, phase, seconds):
        grid = beats.detect(path)
        self.assertEqual(set(grid), {"bpm", "beat_offset", "confidence"})
        self.assertTrue(0 < grid["confidence"] <= 1)
        self.assertTrue(0 <= grid["beat_offset"] < 60 / grid["bpm"])
        self.assertAlmostEqual(grid["bpm"], bpm, delta=.13)
        reference = np.arange(phase, seconds, 60 / bpm)
        residuals = (reference - grid["beat_offset"]) / (60 / grid["bpm"])
        self.assertLess(np.max(abs(residuals - np.rint(residuals))) * 60 / bpm, 1 / 60)

    def test_range_noise_and_tempo_alias(self):
        for bpm in (90, 112.5, 144, 165):
            with self.subTest(bpm=bpm):
                self.write(clicks(bpm, noise=.009, offbeat=True))
                self.assert_grid(self.track, bpm, .173, 18)

    def test_short_and_long_tracks_with_subdivisions(self):
        for bpm, seconds in ((84, 9), (160.1, 120), (169, 120)):
            with self.subTest(bpm=bpm):
                self.write(clicks(bpm, .218, seconds, .003, True))
                self.assert_grid(self.track, bpm, .218, seconds)

    def test_builtin_arrangement(self):
        score.compose(self.track, 1800)
        self.assert_grid(self.track, 144, 0, 30)
        self.assertEqual(beats.detect(self.track), beats.detect(self.track))

    def test_local_formats(self):
        self.write(clicks(138))
        for extension in ("flac", "mp3", "m4a", "aac"):
            with self.subTest(extension=extension):
                path = self.track.with_suffix("." + extension)
                subprocess.run(["ffmpeg", "-nostdin", "-loglevel", "error",
                                "-i", str(self.track), str(path)], check=True)
                delay = 1024 / RATE if extension == "aac" else 0
                self.assert_grid(path, 138, .173 + delay, 18)

    def test_cannot_confirm_a_grid(self):
        samples = (
            np.zeros(RATE * 20), clicks(150, seconds=3),
            np.random.default_rng(19).standard_normal(RATE * 14) * .05,
            np.sin(np.arange(RATE * 20) / RATE * 2 * np.pi * 440) * .2,
            np.concatenate((clicks(105, seconds=10), clicks(168, seconds=10))),
            .5 * (clicks(100) + clicks(158)),
        )
        for i, sample in enumerate(samples):
            with self.subTest(case=i):
                self.write(sample)
                with self.assertRaisesRegex(ValueError, "uncertain_beat"):
                    beats.detect(self.track)

    def test_corrupt_or_missing_audio(self):
        with self.assertRaises(ValueError):
            beats.detect(self.track)
        self.track.write_bytes(b"bad file")
        with self.assertRaises(ValueError):
            beats.detect(self.track)
