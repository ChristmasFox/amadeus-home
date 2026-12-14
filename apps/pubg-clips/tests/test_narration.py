import json
import socket
import subprocess
import tempfile
import unittest
import wave
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from unittest.mock import Mock, patch

from clips.narration import prepare

CUE = {"ja": "間に合ったね。", "zh": "赶上了。", "evidence": ["event-1"],
       "start": 1.25, "end": 2.5}
CONFIG = {"CLIPS_TTS_BASE_URL": "http://localhost:22222/v1",
          "CLIPS_TTS_API_KEY": "fixture", "CLIPS_TTS_REVISION": "r1"}


def sample(source: str, fmt: str) -> bytes:
    return subprocess.check_output(["ffmpeg", "-v", "error", "-f", "lavfi", "-i", source,
                                    "-t", "0.5", "-f", fmt, "pipe:1"])


class NarrationTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tone = sample("sine=frequency=800", "wav")
        cls.opus = sample("sine=frequency=450", "opus")
        cls.silence = sample("anullsrc", "wav")

    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.state = Path(temp.name)
        self.synth = Mock(return_value=self.tone)

    def render(self, *cues, voice="fixture-r1"):
        return prepare(self.state, list(cues), synth=self.synth, voice_id=voice)

    def test_caption_end_follows_decoded_audio_and_not_window_end(self):
        result, = self.render(CUE)
        path = Path(result["audio_path"])
        self.assertTrue(path.is_absolute())
        with wave.open(str(path), "rb") as audio:
            self.assertEqual(audio.getnchannels(), 1)
            self.assertEqual(audio.getframerate(), 48000)
            self.assertEqual(audio.getnframes(), 24000)
        self.assertEqual(result, dict(CUE, end=1.75, audio_path=str(path)))
        self.synth.assert_called_once_with("間に合ったね。")

    def test_racing_clicks_and_translation_edits_reuse_exact_spoken_audio(self):
        with ThreadPoolExecutor(max_workers=2) as pool:
            a, b = pool.map(self.render, [CUE, CUE])
        self.assertEqual(a, b)
        translated, = self.render(dict(CUE, zh="来得及。", start=1.5))
        self.assertEqual(translated["audio_path"], a[0]["audio_path"])
        self.assertEqual(translated["zh"], "来得及。")
        self.synth.assert_called_once()
        self.render(dict(CUE, ja="間に合った。"))
        self.render(CUE, voice="fixture-r2")
        self.assertEqual(self.synth.call_count, 3)

    def test_corrupt_cache_and_timeout_recover_per_line(self):
        second = dict(CUE, start=3, end=4, ja="ここだよ。", zh="就在这。")
        self.synth.side_effect = [self.tone, TimeoutError("private"), self.opus, self.opus]
        with self.assertRaises(RuntimeError) as error:
            self.render(CUE, second)
        self.assertNotIn("private", str(error.exception))
        first, last = self.render(CUE, second)
        self.assertAlmostEqual(last["end"], 3.5, places=3)
        self.assertEqual(self.synth.call_count, 3)
        path = Path(first["audio_path"])
        path.write_bytes(path.read_bytes()[:-64])
        self.render(CUE, second)
        self.assertEqual(self.synth.call_count, 4)

    def test_no_truncation_or_empty_success(self):
        late = dict(CUE, start=5, end=5.45)
        fitted, = self.render(CUE, late)
        self.assertEqual(fitted["end"], 1.75)
        with self.assertRaisesRegex(RuntimeError, "no_voice_window"):
            self.render(late)
        with self.assertRaisesRegex(RuntimeError, "no_voice_window"):
            self.render()
        self.synth.assert_called_once()

    @patch("clips.narration.HTTPConnection.connect", autospec=True)
    def test_short_http_body_is_rejected_before_caching(self, connect):
        for extra in (8, 0):
            with self.subTest(extra=extra):
                client, server = socket.socketpair()
                with client, server, patch.dict("os.environ", CONFIG):
                    server.settimeout(2)
                    connect.side_effect = lambda conn, sock=client: setattr(conn, "sock", sock)
                    server.sendall((f"HTTP/1.1 200 OK\r\nContent-Type: audio/ogg\r\n"
                                    f"Content-Length: {len(self.opus) + extra}\r\n\r\n").encode() + self.opus)
                    server.shutdown(socket.SHUT_WR)
                    if extra:
                        with self.assertRaisesRegex(RuntimeError, "tts_failed"):
                            prepare(self.state, [CUE])
                    else:
                        self.assertEqual(len(prepare(self.state, [CUE])), 1)
                    self.assertIn(b"POST /v1/audio/speech", server.recv(4096))

    def test_reject_empty_silent_malformed_and_playlist_audio(self):
        for raw in (b"", self.silence, b"OggS" * 200, b"#EXTM3U\nfile:///not-audio\n"):
            self.synth.return_value = raw
            with self.assertRaisesRegex(RuntimeError, "tts_failed"):
                self.render(CUE)
        self.assertEqual(list(self.state.rglob("*.wav")), [])

    def test_validate_whole_batch_before_speech(self):
        for bad in ({"start": 1.5}, {"end": 3}, {"start": True}, {"end": float("inf")},
                    {"start": float("nan")}, {"evidence": []}, {"evidence": [""]},
                    {"ja": "中文"}, {"ja": "あ" * 1000}, {"zh": " "}, {"zh": "字幕\n换行"},
                    {"ja": "あ[[command]]"}, {"ja": "ここ https://invalid.example"},
                    {"audio_path": "/untrusted"}):
            line = dict(CUE, start=3, end=4)
            with self.subTest(bad=bad), self.assertRaises(ValueError):
                self.render(CUE, dict(line, **bad))
        self.synth.assert_not_called()

    @patch("clips.narration.HTTPConnection")
    def test_no_implicit_network_or_remote_routes(self, http):
        for overrides in ({"CLIPS_TTS_API_KEY": ""}, {"CLIPS_TTS_REVISION": ""},
                          {"CLIPS_TTS_BASE_URL": "http://untrusted.invalid/v1"},
                          {"CLIPS_TTS_BASE_URL": "http://localhost@untrusted.invalid/v1"},
                          {"CLIPS_TTS_BASE_URL": "http://localhost/v1?redirect=1"}):
            with patch.dict("os.environ", {**CONFIG, **overrides}), self.assertRaises(RuntimeError):
                prepare(self.state, [CUE])
        http.assert_not_called()

    @patch("clips.narration.HTTPConnection")
    def test_configured_kurisu_request_and_revision(self, http):
        connection = http.return_value
        response = connection.getresponse.return_value
        response.status = 200
        response.length = len(self.opus)
        response.getheader.return_value = "audio/ogg"
        response.read.return_value = self.opus
        with patch.dict("os.environ", CONFIG):
            prepare(self.state, [CUE])
            prepare(self.state, [dict(CUE, zh="赶得上。")])
        self.assertEqual(connection.request.call_count, 1)
        method, path, payload, headers = connection.request.call_args.args
        self.assertEqual((method, path), ("POST", "/v1/audio/speech"))
        self.assertEqual(headers["Authorization"], "Bearer fixture")
        self.assertEqual(json.loads(payload), {"model": "amadeus-tts", "voice": "kurisu-v1",
                                               "style": "default", "response_format": "opus",
                                               "input": CUE["ja"]})
        with patch.dict("os.environ", dict(CONFIG, CLIPS_TTS_REVISION="r2")):
            prepare(self.state, [CUE])
        self.assertEqual(connection.request.call_count, 2)

    @patch("clips.narration.HTTPConnection")
    def test_provider_redirect_or_error_is_not_audio(self, http):
        response = http.return_value.getresponse.return_value
        response.read.return_value = self.opus
        for status, mime in ((302, "audio/ogg"), (503, "audio/ogg"), (200, "text/html")):
            response.status = status
            response.getheader.return_value = mime
            with patch.dict("os.environ", CONFIG), self.assertRaisesRegex(RuntimeError, "tts_failed"):
                prepare(self.state, [CUE])
        self.assertEqual(http.return_value.request.call_count, 3)
