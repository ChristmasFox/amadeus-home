import json
import subprocess
import tempfile
import unittest
import wave
from pathlib import Path

import numpy as np

from clips import sound

RATE = 48000


def tone(freq, duration, level=.1):
    return (np.sin(np.arange(round(duration * RATE)) * (2 * np.pi * freq / RATE)) * level).astype("f4")


def level(audio, freq, start, duration=.2):
    segment = audio[round(start * RATE):round((start + duration) * RATE)]
    phase = np.arange(len(segment)) * (2 * np.pi * freq / RATE)
    return abs(np.mean(segment * np.exp(1j * phase))) * 2


def write(path, samples, rate=RATE):
    with wave.open(str(path), "wb") as track:
        track.setparams((1, 2, rate, 0, "NONE", ""))
        track.writeframes((samples * 32767).astype("<i2").tobytes())
    return path


def timeline(*cuts):
    at = 0
    shots = []
    for start, stop in cuts:
        shots.append({"device_id": "dev", "capture_id": "one", "sha256": "abc", "at_frame": at,
                          "in_frame": start, "out_frame": stop})
        at += stop - start
    return {"frames": at, "shots": shots, "fps": 60}


class SoundTest(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name)
        self.output = self.root / "output.wav"
        self.material = {"device_id": "dev", "capture_id": "one", "sha256": "abc",
                             "path": str(self.root / "record.mkv"),
                             "tracks": {"mix": 0, "game": 1, "chat": 2, "mic": 3}, "duration": 4}

    def capture(self, game=None, *, delay=0, chat=None, mic=None):
        if game is None:
            game = tone(350, 4 - delay)
        if chat is None:
            chat = tone(730, 4)
            chat[:RATE] = 0
            chat[2 * RATE:] = 0
        if mic is None:
            mic = tone(970, 4)
            mic[:int(1.5 * RATE)] = 0
            mic[int(2.5 * RATE):] = 0
        args = ["ffmpeg", "-nostdin", "-v", "error", "-y"]
        for i, samples in enumerate((tone(130, 4), game, chat, mic)):
            if delay and i == 1:
                args.extend(["-itsoffset", str(delay)])
            args.extend(["-i", str(write(self.root / f"{i}.wav", samples))])
        for i in range(4):
            args.extend(["-map", f"{i}:a"])
        subprocess.run([*args, "-c:a", "pcm_s16le", self.material["path"]], check=True)

    def export(self, edit, **settings):
        result = sound.mix(edit, [self.material], self.output, **settings)
        json.dumps(result, allow_nan=False)
        with wave.open(str(self.output), "rb") as wav:
            self.assertEqual((wav.getframerate(), wav.getnchannels(), wav.getsampwidth()), (RATE, 2, 2))
            self.assertEqual(wav.getnframes(), edit["frames"] * 800)
            pcm = np.frombuffer(wav.readframes(wav.getnframes()), dtype="<i2").reshape(-1, 2)
        self.assertEqual(result["duration"], edit["frames"] / 60)
        self.assertLessEqual(result["true_peak_db"], -2)
        self.assertAlmostEqual(result["lufs"], -16, delta=2)
        return pcm.astype(float).mean(axis=1) / 32768

    def test_activity_distinguishes_gaps_silence_and_no_separate_tracks(self):
        self.capture()
        intervals = sound.activity(self.material)
        self.assertEqual(len(intervals), 1)
        self.assertLessEqual(intervals[0][0], 60)
        self.assertGreater(intervals[0][0], 45)
        self.assertGreaterEqual(intervals[0][1], 150)
        self.assertLess(intervals[0][1], 170)
        self.capture(chat=np.zeros(4 * RATE), mic=np.zeros(4 * RATE))
        self.assertEqual(sound.activity(self.material), [])
        del self.material["tracks"]["chat"]
        self.assertIsNone(sound.activity(self.material))

    def test_split_tracks_replace_mix_and_duck_under_both_voices(self):
        self.capture()
        score = write(self.root / "score.wav", tone(500, 4))
        audio = self.export(timeline((0, 240)), score=score)
        self.assertLess(level(audio, 130, 1.6), .001)
        for freq in (350, 730, 970):
            self.assertGreater(level(audio, freq, 1.6), .02)
        for time in (1.15, 2.15):
            self.assertLess(level(audio, 500, time), level(audio, 500, .3) * .45)
            self.assertLess(level(audio, 350, time), level(audio, 350, .3) * .8)
        self.assertGreater(level(audio, 500, 3.3), level(audio, 500, .3) * .9)

    def test_fallback_never_combines_mix_with_a_partial_stem_set(self):
        self.capture()
        del self.material["tracks"]["mic"]
        audio = self.export(timeline((0, 240)))
        self.assertGreater(level(audio, 130, 1.6), .1)
        for freq in (350, 730, 970):
            self.assertLess(level(audio, freq, 1.6), .001)

    def test_late_audio_and_video_origin_survive_seek_and_reordered_cuts(self):
        self.capture(delay=.8, chat=np.zeros(4 * RATE), mic=np.zeros(4 * RATE))
        self.material["video_offset"] = .1
        audio = self.export(timeline((90, 150), (15, 105)))
        self.assertGreater(level(audio, 350, .2), .1)
        self.assertLess(level(audio, 350, 1.1), .001)
        first = np.flatnonzero(abs(audio[RATE:]) > .002)[0]
        self.assertAlmostEqual(first / RATE, .45, delta=.002)

    def test_narration_is_audible_only_in_confirmed_gaps(self):
        self.capture()
        path = write(self.root / "voice.wav", tone(1170, .5))
        cue = {"start": 3, "end": 3.5, "audio_path": str(path)}
        audio = self.export(timeline((0, 240)), voice=[cue])
        self.assertGreater(level(audio, 1170, 3.1), .08)
        self.assertLess(level(audio, 1170, .3), .001)
        self.assertLess(level(audio, 350, 3.1), level(audio, 350, .3) * .8)
        for invalid in ([cue, cue], [{**cue, "start": 1, "end": 1.5}],
                        [{**cue, "end": 3.1}], [{**cue, "start": 3.9, "end": 4.4}]):
            with self.assertRaises(ValueError):
                sound.mix(timeline((0, 240)), [self.material], self.output, voice=invalid)

    def test_narration_samples_do_not_round_up_to_whole_frames(self):
        self.capture()
        samples = tone(1190, .45271)
        cue = {"start": 3, "end": 3 + len(samples) / RATE,
                   "audio_path": str(write(self.root / "voice.wav", samples))}
        audio = self.export(timeline((0, 240)), voice=[cue])
        self.assertGreater(level(audio, 1190, 3.1), .06)
        self.assertLess(level(audio, 1190, 3.5), .001)
        del self.material["tracks"]["chat"]
        with self.assertRaises(ValueError):
            sound.mix(timeline((0, 240)), [self.material], self.output, voice=[cue])

    def test_compressed_source_with_mp3_music_and_gap_detection(self):
        self.capture()
        source = self.root / "source.mkv"
        subprocess.run(["ffmpeg", "-v", "error", "-i", self.material["path"], "-map", "0:a",
                        "-c:a", "aac", str(source)], check=True)
        self.material["path"] = str(source)
        mp3 = self.root / "music.mp3"
        wav = write(self.root / "music.wav", tone(1000, 4), rate=24000)
        subprocess.run(["ffmpeg", "-v", "error", "-i", str(wav), "-c:a", "libmp3lame", str(mp3)],
                       check=True)
        self.assertEqual(len(sound.activity(self.material)), 1)
        audio = self.export(timeline((0, 240)), score=mp3, music_db=3)
        self.assertGreater(level(audio, 500, .25), .035)
        self.assertLess(level(audio, 500, 1.2), level(audio, 500, .25) * .5)

    def test_music_recovers_smoothly_after_dialogue(self):
        self.capture()
        score = write(self.root / "song.wav", tone(510, 4))
        audio = self.export(timeline((0, 240)), score=score)
        before, during, midway, after = (level(audio, 510, t, .1) for t in (.2, 2.1, 2.8, 3.4))
        self.assertLess(during, midway)
        self.assertLess(midway, after)
        self.assertAlmostEqual(before, after, delta=.002)

    def test_consumer_cannot_replace_an_original(self):
        self.capture()
        path = Path(self.material["path"])
        original = path.read_bytes()
        with self.assertRaises(ValueError):
            sound.mix(timeline((0, 240)), [self.material], path)
        self.assertEqual(path.read_bytes(), original)

    def test_same_dialogue_on_two_separate_channels_requires_review(self):
        duplicate = tone(400, 4)
        self.capture(chat=duplicate, mic=duplicate)
        with self.assertRaises(ValueError):
            sound.mix(timeline((0, 240)), [self.material], self.output)

    def test_peak_limited_without_delaying_transient(self):
        samples = tone(350, 4, .03)
        samples[RATE * 3] = .99
        self.capture(samples, chat=np.zeros(4 * RATE), mic=np.zeros(4 * RATE))
        audio = self.export(timeline((0, 240)))
        self.assertAlmostEqual(np.argmax(abs(audio)), RATE * 3, delta=2)
        self.assertLess(np.max(abs(audio)), .8)

    def test_invalid_or_silent_audio_cannot_be_hidden_by_music(self):
        self.capture(np.zeros(RATE * 4))
        score = write(self.root / "score.wav", tone(400, 4))
        for tracks in (self.material["tracks"], {}, {"mix": 9}, {"game": 3, "chat": 2, "mic": 3}):
            with self.subTest(tracks=tracks), self.assertRaises(ValueError):
                sound.mix(timeline((0, 240)), [{**self.material, "tracks": tracks}], self.output,
                          score=score)
            self.assertFalse(self.output.exists())

    def test_incomplete_score_and_invalid_gain_refuse_export(self):
        self.capture()
        short = write(self.root / "short.wav", tone(400, 1))
        for kwargs in ({"score": short}, {"music_db": 8}, {"music_db": float("nan")}):
            with self.assertRaises(ValueError):
                sound.mix(timeline((0, 240)), [self.material], self.output, **kwargs)
        self.assertFalse(self.output.exists())

    def test_short_loud_impacts_do_not_turn_down_the_entire_movie(self):
        material = tone(350, 4, .036)
        for i in range(4):
            at = i * RATE + 2000
            material[at:at + 150] += tone(1300, 150 / RATE, .44)
        levels = sound._master(np.repeat(material[:, None], 2, axis=1), self.output)
        self.assertAlmostEqual(levels["lufs"], -16, delta=.65)
        self.assertLessEqual(levels["true_peak_db"], -2)
