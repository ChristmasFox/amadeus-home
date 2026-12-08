import http.client
import io
import json
import math
import re
import sys
import threading
import unittest
import wave
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import service


def _make_wav_bytes(num_frames: int = 2400, rate: int = 24000) -> bytes:
    out = io.BytesIO()
    with wave.open(out, "wb") as writer:
        writer.setnchannels(1)
        writer.setsampwidth(2)
        writer.setframerate(rate)
        writer.writeframes(b"\x00\x00" * num_frames)
    return out.getvalue()


def _parse_metric_samples(text: str) -> list[tuple[str, dict[str, str], float]]:
    samples: list[tuple[str, dict[str, str], float]] = []
    line_re = re.compile(r"^([a-zA-Z_:][a-zA-Z0-9_:]*)(?:\{([^}]*)\})?\s+([^\s]+)$")
    label_re = re.compile(r'([a-zA-Z_][a-zA-Z0-9_]*)="((?:\\.|[^"\\])*)"')
    for raw_line in text.splitlines():
        line = raw_line.strip()
        if not line or line.startswith("#"):
            continue
        match = line_re.match(line)
        if not match:
            raise AssertionError(f"Unparseable Prometheus line: {line!r}")
        name, label_str, value_str = match.groups()
        labels: dict[str, str] = {}
        if label_str:
            for key, val in label_re.findall(label_str):
                labels[key] = val.replace('\\"', '"').replace("\\n", "\n").replace("\\\\", "\\")
        samples.append((name, labels, float(value_str)))
    return samples


class ControllableFakeEngine:
    def __init__(self) -> None:
        self.mode = "ok"
        self.calls = 0

    def synthesize_timed(self, text: str, voice_id: str = service.VOICE_ID):
        self.calls += 1
        if self.mode == "busy":
            raise service.TtsBusyError()
        if self.mode == "error":
            raise RuntimeError("boom")
        return _make_wav_bytes(2400, 24000), 24000, service.SynthesisTiming(15.0, 250.0, 20.0, 270.0)


class TtsMetricsRegistryTests(unittest.TestCase):
    def test_counters_and_ready_state(self):
        registry = service.TtsMetricsRegistry()
        for status in ("client_error", "tts_busy", "synthesis_failed", "provider_unavailable"):
            registry.record_request("qwen3-tts-mlx", "unknown", "unknown", status)
        registry.observe_synthesis(
            engine="qwen3-tts-mlx",
            voice=service.VOICE_ID,
            fmt="wav",
            input_bucket="<=40",
            queue_wait_seconds=0.02,
            inference_seconds=0.4,
            encode_seconds=0.005,
            total_seconds=0.45,
            audio_duration_seconds=1.2,
            rtf=0.33,
        )

        rendered_ready = registry.render("qwen3-tts-mlx", "ready")
        samples = _parse_metric_samples(rendered_ready)
        by_key = {(name, tuple(sorted(labels.items()))): val for name, labels, val in samples}

        self.assertEqual(by_key[("tts_engine_ready", (("engine", "qwen3-tts-mlx"),))], 1.0)
        self.assertEqual(by_key[("tts_in_flight_requests", (("engine", "qwen3-tts-mlx"),))], 0.0)
        self.assertEqual(
            by_key[
                (
                    "tts_requests_total",
                    (("engine", "qwen3-tts-mlx"), ("format", "wav"), ("status", "ok"), ("voice", service.VOICE_ID)),
                )
            ],
            1.0,
        )
        for status in ("client_error", "tts_busy", "synthesis_failed", "provider_unavailable"):
            self.assertEqual(
                by_key[
                    (
                        "tts_requests_total",
                        (("engine", "qwen3-tts-mlx"), ("format", "unknown"), ("status", status), ("voice", "unknown")),
                    )
                ],
                1.0,
            )
        self.assertAlmostEqual(
            by_key[("tts_audio_duration_seconds_sum", (("engine", "qwen3-tts-mlx"), ("voice", service.VOICE_ID)))],
            1.2,
            places=6,
        )

        rendered_warming = registry.render("qwen3-tts-mlx", "warming_up")
        warming_samples = _parse_metric_samples(rendered_warming)
        warming_ready = [val for name, _, val in warming_samples if name == "tts_engine_ready"]
        self.assertEqual(warming_ready, [0.0])

    def test_histogram_monotonicity_and_non_finite_rtf_skipped(self):
        registry = service.TtsMetricsRegistry()
        registry.observe_synthesis(
            engine="qwen3-tts-mlx",
            voice=service.VOICE_ID,
            fmt="wav",
            input_bucket="<=40",
            queue_wait_seconds=0.04,
            inference_seconds=0.3,
            encode_seconds=0.02,
            total_seconds=0.36,
            audio_duration_seconds=1.0,
            rtf=0.3,
        )
        registry.observe_synthesis(
            engine="qwen3-tts-mlx",
            voice=service.VOICE_ID,
            fmt="wav",
            input_bucket="<=40",
            queue_wait_seconds=1.2,
            inference_seconds=3.5,
            encode_seconds=0.2,
            total_seconds=4.9,
            audio_duration_seconds=2.0,
            rtf=float("nan"),
        )
        registry.observe_synthesis(
            engine="qwen3-tts-mlx",
            voice=service.VOICE_ID,
            fmt="wav",
            input_bucket="<=40",
            queue_wait_seconds=0.005,
            inference_seconds=0.2,
            encode_seconds=0.005,
            total_seconds=0.21,
            audio_duration_seconds=0.5,
            rtf=float("inf"),
        )

        samples = _parse_metric_samples(registry.render("qwen3-tts-mlx", "ready"))

        for metric_name, expected_count, expected_sum in (
            ("tts_queue_wait_seconds", 3.0, 0.04 + 1.2 + 0.005),
            ("tts_inference_seconds", 3.0, 0.3 + 3.5 + 0.2),
            ("tts_encode_seconds", 3.0, 0.02 + 0.2 + 0.005),
            ("tts_total_seconds", 3.0, 0.36 + 4.9 + 0.21),
            ("tts_rtf", 1.0, 0.3),
        ):
            buckets = [(labels["le"], val) for name, labels, val in samples if name == f"{metric_name}_bucket"]
            self.assertGreater(len(buckets), 1)
            self.assertEqual(buckets[-1][0], "+Inf")
            numeric_bounds = [float(le) for le, _ in buckets[:-1]]
            self.assertEqual(numeric_bounds, sorted(numeric_bounds))
            bucket_values = [val for _, val in buckets]
            self.assertEqual(bucket_values, sorted(bucket_values))

            counts = [val for name, _, val in samples if name == f"{metric_name}_count"]
            sums = [val for name, _, val in samples if name == f"{metric_name}_sum"]
            self.assertEqual(counts, [expected_count])
            self.assertEqual(buckets[-1][1], expected_count)
            self.assertAlmostEqual(sums[0], expected_sum, places=5)

    def test_label_escaping_and_in_flight_floor(self):
        registry = service.TtsMetricsRegistry()
        registry.dec_in_flight("qwen3-tts-mlx")
        registry.inc_in_flight("qwen3-tts-mlx")
        registry.record_request('eng\\"a\nb', service.VOICE_ID, "wav", "ok")
        rendered = registry.render('eng\\"a\nb', "ready")
        self.assertIn('engine="eng\\\\\\"a\\nb"', rendered)
        samples = _parse_metric_samples(rendered)
        in_flight = {labels["engine"]: val for name, labels, val in samples if name == "tts_in_flight_requests"}
        self.assertEqual(in_flight["qwen3-tts-mlx"], 1.0)
        self.assertEqual(in_flight['eng\\"a\nb'], 0.0)


class SpeechMetricsEndpointTests(unittest.TestCase):
    def setUp(self):
        self.token = "t" * 32
        self.server = service.SpeechServer(("127.0.0.1", 0), self.token)
        self.engine = ControllableFakeEngine()
        self.server.engine = self.engine
        self.server.voice_profiles = {service.VOICE_ID: Path(".")}
        self.server.state = "ready"
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()

    def tearDown(self):
        self.server.shutdown()
        self.server.server_close()

    def request(self, method: str, path: str, data=None, *, token: bool = True, content_type: str = "application/json"):
        conn = http.client.HTTPConnection("127.0.0.1", self.server.server_port)
        headers: dict[str, str] = {}
        if data is not None:
            headers["Content-Type"] = content_type
        if token:
            headers["Authorization"] = f"Bearer {self.token}"
        body = json.dumps(data).encode("utf-8") if isinstance(data, dict) else data
        conn.request(method, path, body, headers)
        resp = conn.getresponse()
        result = resp.status, resp.getheader("Content-Type"), resp.read()
        conn.close()
        return result

    def test_metrics_requires_auth_and_returns_prometheus_format(self):
        code, _, _ = self.request("GET", "/metrics", token=False)
        self.assertEqual(code, 401)

        code, content_type, body = self.request("GET", "/metrics", token=True)
        self.assertEqual(code, 200)
        self.assertEqual(content_type, "text/plain; version=0.0.4; charset=utf-8")
        text = body.decode("utf-8")
        self.assertIn("tts_engine_ready", text)
        self.assertIn("tts_in_flight_requests", text)

    def test_post_requests_update_metrics_for_all_outcomes(self):
        valid_payload = {
            "model": service.MODEL_ID,
            "voice": service.VOICE_ID,
            "input": "PRIVATE_SENTINEL_TEXT",
            "response_format": "wav",
        }

        # 1. Valid 200
        code, mime, audio = self.request("POST", "/v1/audio/speech", valid_payload)
        self.assertEqual((code, mime), (200, "audio/wav"))
        self.assertTrue(audio.startswith(b"RIFF"))

        # 2. Invalid 400 (unknown model -> voice/format unknown)
        code, _, _ = self.request("POST", "/v1/audio/speech", valid_payload | {"model": "unknown-model"})
        self.assertEqual(code, 400)

        # 3. Invalid 400 (unsupported format -> validated voice, format unknown)
        code, _, _ = self.request("POST", "/v1/audio/speech", valid_payload | {"response_format": "flac"})
        self.assertEqual(code, 400)

        # 4. Busy 503
        self.engine.mode = "busy"
        code, _, body = self.request("POST", "/v1/audio/speech", valid_payload)
        self.assertEqual(code, 503)
        self.assertEqual(json.loads(body)["error"]["type"], "tts_busy")

        # 5. Synthesis failure 503
        self.engine.mode = "error"
        code, _, body = self.request("POST", "/v1/audio/speech", valid_payload)
        self.assertEqual(code, 503)
        self.assertEqual(json.loads(body)["error"]["type"], "synthesis_failed")

        # 6. Provider unavailable 503
        self.engine.mode = "ok"
        self.server.state = "loading_model"
        code, _, body = self.request("POST", "/v1/audio/speech", valid_payload)
        self.assertEqual(code, 503)
        self.assertEqual(json.loads(body)["error"]["type"], "provider_unavailable")
        self.server.state = "ready"

        code, _, raw_metrics = self.request("GET", "/metrics")
        self.assertEqual(code, 200)
        text = raw_metrics.decode("utf-8")
        self.assertNotIn("PRIVATE_SENTINEL_TEXT", text)
        self.assertNotIn(self.token, text)

        samples = _parse_metric_samples(text)
        by_key = {(name, tuple(sorted(labels.items()))): val for name, labels, val in samples}
        eng = self.server.engine_name

        self.assertEqual(by_key[("tts_engine_ready", (("engine", eng),))], 1.0)
        self.assertEqual(by_key[("tts_in_flight_requests", (("engine", eng),))], 0.0)
        self.assertEqual(
            by_key[("tts_requests_total", (("engine", eng), ("format", "wav"), ("status", "ok"), ("voice", service.VOICE_ID)))],
            1.0,
        )
        self.assertEqual(
            by_key[("tts_requests_total", (("engine", eng), ("format", "unknown"), ("status", "client_error"), ("voice", "unknown")))],
            1.0,
        )
        self.assertEqual(
            by_key[("tts_requests_total", (("engine", eng), ("format", "unknown"), ("status", "client_error"), ("voice", service.VOICE_ID)))],
            1.0,
        )
        self.assertEqual(
            by_key[("tts_requests_total", (("engine", eng), ("format", "wav"), ("status", "tts_busy"), ("voice", service.VOICE_ID)))],
            1.0,
        )
        self.assertEqual(
            by_key[("tts_requests_total", (("engine", eng), ("format", "wav"), ("status", "synthesis_failed"), ("voice", service.VOICE_ID)))],
            1.0,
        )
        self.assertEqual(
            by_key[("tts_requests_total", (("engine", eng), ("format", "unknown"), ("status", "provider_unavailable"), ("voice", "unknown")))],
            1.0,
        )
        self.assertEqual(by_key[("tts_total_seconds_count", (("engine", eng),))], 1.0)
        self.assertEqual(by_key[("tts_rtf_count", (("engine", eng), ("input_bucket", "<=40")))], 1.0)
        self.assertAlmostEqual(
            by_key[("tts_audio_duration_seconds_sum", (("engine", eng), ("voice", service.VOICE_ID)))],
            0.1,
            places=5,
        )


class TtsDashboardContractTests(unittest.TestCase):
    def test_amadeus_tts_dashboard_json_contract(self):
        repo_root = Path(__file__).resolve().parents[3]
        dashboard_path = repo_root / "infra" / "network-observatory" / "grafana" / "dashboards" / "amadeus-tts.json"
        dashboard = json.loads(dashboard_path.read_text(encoding="utf-8"))

        self.assertEqual(dashboard["schemaVersion"], 39)
        self.assertFalse(dashboard["editable"])
        self.assertEqual(dashboard["uid"], "amadeus-tts")
        self.assertEqual(dashboard["title"], "Amadeus TTS")
        self.assertEqual(dashboard["tags"], ["ANO", "tts", "audio"])

        panels = dashboard["panels"]
        self.assertEqual(len(panels), 6)
        exprs: list[str] = []
        for panel in panels:
            self.assertEqual(panel["datasource"], {"type": "prometheus", "uid": "ano-vm"})
            self.assertGreaterEqual(len(panel["targets"]), 1)
            for target in panel["targets"]:
                self.assertEqual(target["datasource"], {"type": "prometheus", "uid": "ano-vm"})
                exprs.append(target["expr"])

        joined = "\n".join(exprs)
        for expected in (
            "tts_engine_ready",
            "tts_in_flight_requests",
            "tts_requests_total",
            "tts_total_seconds_bucket",
            "tts_queue_wait_seconds_bucket",
            "tts_inference_seconds_bucket",
            "tts_rtf_bucket",
            "tts_audio_duration_seconds_sum",
        ):
            self.assertIn(expected, joined)


if __name__ == "__main__":
    unittest.main()
