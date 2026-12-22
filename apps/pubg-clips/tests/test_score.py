import tempfile
import unittest
import wave
from pathlib import Path

import numpy as np

from clips import score


class OriginalMusic(unittest.TestCase):
    def test_reproducible_with_room_for_the_break(self):
        with tempfile.TemporaryDirectory() as tmp:
            track = Path(tmp) / "cue.wav"
            score.compose(track, 1800)
            first = track.read_bytes()
            score.compose(track, 1800)
            self.assertEqual(track.read_bytes(), first)
            with wave.open(str(track)) as source:
                self.assertEqual((source.getnchannels(), source.getframerate()), (2, score.RATE))
                self.assertEqual(source.getnframes(), 30 * score.RATE)
                samples = np.frombuffer(source.readframes(source.getnframes()), "<i2").astype("float32")
            bars = samples.reshape(18, -1)
            rms = np.sqrt(np.mean(bars**2, axis=1))
            self.assertLess(rms[9], rms[10] / 2)
            self.assertLess(rms[-1], rms[10] / 2)
            self.assertLess(np.abs(samples).max(), 24000)
            self.assertEqual(samples[-1], 0)

    def test_one_frame_and_incomplete_bars(self):
        with tempfile.TemporaryDirectory() as tmp:
            track = Path(tmp) / "short.wav"
            for n in (1, 77, 552, 795, 1391):
                score.compose(track, n)
                with wave.open(str(track)) as source:
                    self.assertEqual(source.getnframes(), n * score.RATE // 60)
            for n in (-1, 0, 14401, True):
                with self.assertRaises(ValueError):
                    score.compose(track, n)

    def test_long_cut_break_follows_the_final_payoff(self):
        with tempfile.TemporaryDirectory() as tmp:
            track = Path(tmp) / "long.wav"
            for climax in (2480, 4220):
                score.compose(track, 5400, climax_frame=climax)
                with wave.open(str(track)) as source:
                    pcm = np.frombuffer(source.readframes(source.getnframes()), "<i2").astype("f4")
                bars = pcm.reshape(54, -1)
                rms = np.sqrt(np.mean(bars**2, axis=1))
                drop = round(climax / 100)
                self.assertLess(rms[drop - 1], rms[drop] / 2)
                self.assertLess(rms[drop - 2], rms[drop] / 2)
                self.assertLess(rms[-1], rms[drop] / 2)
                self.assertLess(rms[16], rms[12] * .7)

    def test_rotation_persists_per_edit_and_changes_pcm(self):
        from clips.editions import rotate_music

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            tracks = []
            for i in range(5):
                key = f"cut-{i}"
                tracks.append(rotate_music(root, key))
                self.assertEqual(rotate_music(root, key), tracks[-1])
            self.assertEqual(len(set(tracks[:4])), 4)
            self.assertEqual(tracks[0], tracks[4])
            renders = set()
            for name in tracks[:4]:
                path = root / "track.wav"
                score.compose(path, 1200, track=name)
                with wave.open(str(path)) as wav:
                    self.assertEqual(wav.getnframes(), 20 * score.RATE)
                    samples = np.frombuffer(wav.readframes(wav.getnframes()), dtype="<i2")
                self.assertGreater(np.std(samples), 500)
                renders.add(samples.tobytes())
            self.assertEqual(len(renders), 4)

    def test_old_reservations_and_new_grooves(self):
        import sqlite3
        from clips.editions import rotate_music

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            with sqlite3.connect(root / "music.sqlite") as db:
                db.execute("CREATE TABLE rotation (revision TEXT PRIMARY KEY, track TEXT NOT NULL)")
                db.execute("INSERT INTO rotation VALUES ('old', 'rejoin-2')")
            self.assertEqual(rotate_music(root, "old"), "rejoin-2")
            self.assertEqual(rotate_music(root, "next"), score.ROTATION[0])
            for track in score.ROTATION:
                path = root / "preview.wav"
                score.compose(path, 5400, climax_frame=4000, track=track)
                first = path.read_bytes()
                score.compose(path, 5400, climax_frame=4000, track=track)
                self.assertEqual(first, path.read_bytes())
                with wave.open(str(path)) as wav:
                    pcm = np.frombuffer(wav.readframes(wav.getnframes()), "<i2").astype("f4")
                bars = pcm.reshape(54, -1)
                self.assertLess(np.std(bars[39]), np.std(bars[40]) * .6)
                self.assertLess(np.std(bars[8]), np.std(bars[7]))
                self.assertLess(np.abs(pcm).max(), 24000)
                self.assertEqual(pcm[-1], 0)
