"""Bounded OpenAI-compatible speech endpoint; no conversational state or routing."""
from __future__ import annotations

import hmac
import io
import json
import logging
from logging.handlers import RotatingFileHandler
import math
import os
from pathlib import Path
import secrets
import stat
import subprocess
import threading
import time
import wave
from collections.abc import Mapping
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from dataclasses import dataclass, replace
from concurrent.futures import CancelledError, Future
import queue
from engine_contract import SpeechEngine, SynthesisTiming

MODEL_ID = "qwen3-tts-1.7b"
FISH_MODEL_ID = "fish-audio-s2-pro"
MODEL_ALIASES = frozenset((MODEL_ID, FISH_MODEL_ID, "amadeus-tts"))
VOICE_ID = "kurisu-v1"
OKABE_VOICE_ID = "Okabe-v1"
MAYURI_VOICE_ID = "Mayuri-v1"
MAYURI_V2_VOICE_ID = "Mayuri-v2"
SUPPORTED_VOICE_IDS = frozenset((VOICE_ID, OKABE_VOICE_ID, MAYURI_VOICE_ID, MAYURI_V2_VOICE_ID))
UPSTREAM_MODEL = "Qwen/Qwen3-TTS-12Hz-1.7B-Base"
MAX_TEXT = 1200
MAX_BODY = 8192
MAX_AUDIO = 12 * 1024 * 1024
LOG = logging.getLogger("amadeus.speech")
MAX_PENDING_INFERENCES = 2
QUEUE_START_TIMEOUT_S = 5  # fail closed before the upstream 120s TTS window

_QUEUE_WAIT_BUCKETS = (0.01, 0.05, 0.1, 0.25, 0.5, 1.0, 2.5, 5.0, 10.0, 30.0)
_INFERENCE_BUCKETS = (0.1, 0.25, 0.5, 1.0, 2.0, 4.0, 8.0, 15.0, 30.0, 60.0)
_ENCODE_BUCKETS = (0.01, 0.05, 0.1, 0.25, 0.5, 1.0, 2.5, 5.0)
_TOTAL_BUCKETS = (0.1, 0.25, 0.5, 1.0, 2.0, 4.0, 8.0, 15.0, 30.0, 60.0)
_RTF_BUCKETS = (0.1, 0.25, 0.5, 0.75, 1.0, 1.5, 2.0, 3.0, 5.0)


def _escape_prom_label(value: str) -> str:
    return value.replace("\\", "\\\\").replace("\n", "\\n").replace('"', '\\"')


def _format_prom_labels(items: tuple[tuple[str, str], ...]) -> str:
    return ",".join(f'{key}="{_escape_prom_label(val)}"' for key, val in items)


def _format_prom_float(value: float) -> str:
    if value == 0.0:
        return "0"
    return f"{value:.9g}"


class _HistogramSeries:
    __slots__ = ("bucket_counts", "total_count", "total_sum")

    def __init__(self, bucket_len: int):
        self.bucket_counts = [0] * bucket_len
        self.total_count = 0
        self.total_sum = 0.0


class TtsMetricsRegistry:
    """Thread-safe in-process Prometheus metrics with bounded low-cardinality labels."""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._in_flight: dict[str, int] = {}
        self._requests_total: dict[tuple[str, str, str, str], int] = {}
        self._audio_duration_sum: dict[tuple[str, str], float] = {}
        self._histograms: dict[str, tuple[tuple[str, ...], tuple[float, ...], dict[tuple[str, ...], _HistogramSeries]]] = {
            "tts_queue_wait_seconds": (("engine",), _QUEUE_WAIT_BUCKETS, {}),
            "tts_inference_seconds": (("engine",), _INFERENCE_BUCKETS, {}),
            "tts_encode_seconds": (("engine",), _ENCODE_BUCKETS, {}),
            "tts_total_seconds": (("engine",), _TOTAL_BUCKETS, {}),
            "tts_rtf": (("engine", "input_bucket"), _RTF_BUCKETS, {}),
        }

    def inc_in_flight(self, engine: str) -> None:
        with self._lock:
            self._in_flight[engine] = self._in_flight.get(engine, 0) + 1

    def dec_in_flight(self, engine: str) -> None:
        with self._lock:
            self._in_flight[engine] = max(0, self._in_flight.get(engine, 0) - 1)

    def record_request(self, engine: str, voice: str, fmt: str, status: str) -> None:
        key = (engine, voice, fmt, status)
        with self._lock:
            self._requests_total[key] = self._requests_total.get(key, 0) + 1

    def _observe_unlocked(self, name: str, label_values: tuple[str, ...], value: float) -> None:
        if not math.isfinite(value) or value < 0.0:
            return
        _, bounds, series_map = self._histograms[name]
        series = series_map.get(label_values)
        if series is None:
            series = _HistogramSeries(len(bounds))
            series_map[label_values] = series
        for idx, bound in enumerate(bounds):
            if value <= bound:
                series.bucket_counts[idx] += 1
        series.total_count += 1
        series.total_sum += value

    def observe_synthesis(
        self,
        *,
        engine: str,
        voice: str,
        fmt: str,
        input_bucket: str,
        queue_wait_seconds: float,
        inference_seconds: float,
        encode_seconds: float,
        total_seconds: float,
        audio_duration_seconds: float,
        rtf: float,
    ) -> None:
        req_key = (engine, voice, fmt, "ok")
        audio_key = (engine, voice)
        with self._lock:
            self._requests_total[req_key] = self._requests_total.get(req_key, 0) + 1
            self._observe_unlocked("tts_queue_wait_seconds", (engine,), queue_wait_seconds)
            self._observe_unlocked("tts_inference_seconds", (engine,), inference_seconds)
            self._observe_unlocked("tts_encode_seconds", (engine,), encode_seconds)
            self._observe_unlocked("tts_total_seconds", (engine,), total_seconds)
            self._observe_unlocked("tts_rtf", (engine, input_bucket), rtf)
            if math.isfinite(audio_duration_seconds) and audio_duration_seconds >= 0.0:
                self._audio_duration_sum[audio_key] = self._audio_duration_sum.get(audio_key, 0.0) + audio_duration_seconds

    def render(self, engine: str, state: str) -> str:
        ready = 1 if state == "ready" else 0
        lines: list[str] = []
        with self._lock:
            lines.append("# HELP tts_engine_ready Whether the TTS engine is ready to serve synthesis requests (1=ready, 0=not ready).")
            lines.append("# TYPE tts_engine_ready gauge")
            lines.append(f'tts_engine_ready{{{_format_prom_labels((("engine", engine),))}}} {ready}')

            lines.append("# HELP tts_in_flight_requests Number of TTS synthesis requests currently in flight.")
            lines.append("# TYPE tts_in_flight_requests gauge")
            in_flight_engines = sorted(set(self._in_flight) | {engine})
            for eng in in_flight_engines:
                lines.append(f'tts_in_flight_requests{{{_format_prom_labels((("engine", eng),))}}} {self._in_flight.get(eng, 0)}')

            lines.append("# HELP tts_requests_total Total number of TTS synthesis requests by outcome.")
            lines.append("# TYPE tts_requests_total counter")
            for (eng, voice, fmt, status), count in sorted(self._requests_total.items()):
                labels = _format_prom_labels((("engine", eng), ("voice", voice), ("format", fmt), ("status", status)))
                lines.append(f"tts_requests_total{{{labels}}} {count}")

            histogram_helps = (
                ("tts_queue_wait_seconds", "Time spent waiting in the TTS inference queue in seconds."),
                ("tts_inference_seconds", "Time spent inside the TTS inference engine in seconds."),
                ("tts_encode_seconds", "Time spent encoding synthesized audio in seconds."),
                ("tts_total_seconds", "End-to-end TTS synthesis request latency in seconds."),
                ("tts_rtf", "Real-time factor (inference time divided by synthesized audio duration)."),
            )
            for name, help_text in histogram_helps:
                label_names, bounds, series_map = self._histograms[name]
                lines.append(f"# HELP {name} {help_text}")
                lines.append(f"# TYPE {name} histogram")
                for label_values, series in sorted(series_map.items()):
                    base_pairs = tuple(zip(label_names, label_values))
                    base_labels = _format_prom_labels(base_pairs)
                    for idx, bound in enumerate(bounds):
                        bucket_labels = _format_prom_labels(base_pairs + (("le", _format_prom_float(bound)),))
                        lines.append(f"{name}_bucket{{{bucket_labels}}} {series.bucket_counts[idx]}")
                    inf_labels = _format_prom_labels(base_pairs + (("le", "+Inf"),))
                    lines.append(f"{name}_bucket{{{inf_labels}}} {series.total_count}")
                    lines.append(f"{name}_sum{{{base_labels}}} {_format_prom_float(series.total_sum)}")
                    lines.append(f"{name}_count{{{base_labels}}} {series.total_count}")

            lines.append("# HELP tts_audio_duration_seconds_sum Total seconds of synthesized audio generated.")
            lines.append("# TYPE tts_audio_duration_seconds_sum counter")
            for (eng, voice), total_audio_s in sorted(self._audio_duration_sum.items()):
                labels = _format_prom_labels((("engine", eng), ("voice", voice)))
                lines.append(f"tts_audio_duration_seconds_sum{{{labels}}} {_format_prom_float(total_audio_s)}")

        return "\n".join(lines) + "\n"


def _voice_profile_ready(profile: Path, *, require_private: bool = False) -> bool:
    if profile.is_symlink() or not profile.is_dir():
        return False
    try:
        directory = profile.stat()
        audio = (profile / "reference.wav").lstat()
        transcript = (profile / "reference.txt").lstat()
        if not stat.S_ISREG(audio.st_mode) or not stat.S_ISREG(transcript.st_mode):
            return False
        if require_private and (
            stat.S_IMODE(directory.st_mode) & 0o077
            or stat.S_IMODE(audio.st_mode) & 0o077
            or stat.S_IMODE(transcript.st_mode) & 0o077
        ):
            return False
        return bool((profile / "reference.txt").read_text(encoding="utf-8").strip())
    except (OSError, UnicodeError):
        return False


class QwenEngine:
    """Emergency source-level PyTorch MPS recovery engine; not production selected."""

    def __init__(self, profile: Path, model_path: str = UPSTREAM_MODEL, on_warmup=None,
                 voice_profiles: Mapping[str, Path] | None = None,
                 *, language: str = "Auto", x_vector_only_mode: bool = False,
                 shared_model=None, warmup: bool = True):
        profiles = {VOICE_ID: profile, **dict(voice_profiles or {})}
        profile_texts: dict[str, tuple[str, str]] = {}
        for voice_id, voice_profile in profiles.items():
            audio_path = voice_profile / "reference.wav"
            transcript_path = voice_profile / "reference.txt"
            if not voice_profile.is_dir() or not audio_path.is_file() or not transcript_path.is_file():
                raise ValueError("voice_profile_unavailable")
            reference_text = transcript_path.read_text(encoding="utf-8").strip()
            if not reference_text:
                raise ValueError("voice_profile_unavailable")
            profile_texts[voice_id] = (str(audio_path), reference_text)
        import torch
        import soundfile as sf
        from qwen_tts import Qwen3TTSModel

        if not torch.backends.mps.is_available():
            raise RuntimeError("mps_unavailable")
        self._sf = sf
        self._model = shared_model if shared_model is not None else Qwen3TTSModel.from_pretrained(
            model_path, device_map="mps", dtype=torch.float16
        )
        self._prompts = {
            voice_id: self._model.create_voice_clone_prompt(
                ref_audio=audio_path, ref_text=reference_text,
                x_vector_only_mode=x_vector_only_mode
            )
            for voice_id, (audio_path, reference_text) in profile_texts.items()
        }
        self._language = language
        self._lock = threading.Lock()
        if warmup:
            if on_warmup is not None:
                on_warmup()
            # Real synthesis before production readiness; benchmark opts out to measure first call.
            self.synthesize("你好，我已经准备好了。")

    def synthesize(self, text: str, voice_id: str = VOICE_ID) -> tuple[bytes, int]:
        wav, rate, _ = self.synthesize_timed(text, voice_id)
        return wav, rate

    def synthesize_timed(self, text: str, voice_id: str = VOICE_ID) -> tuple[bytes, int, SynthesisTiming]:
        prompt = self._prompts.get(voice_id)
        if prompt is None:
            raise ValueError("voice_profile_unavailable")
        queued_at = time.monotonic_ns()
        with self._lock:
            locked_at = time.monotonic_ns()
            samples, rate = self._model.generate_voice_clone(
                text=text, language=self._language, voice_clone_prompt=prompt
            )
            generated_at = time.monotonic_ns()
            output = io.BytesIO()
            self._sf.write(output, samples[0], rate, format="WAV")
            wav = output.getvalue()
            serialized_at = time.monotonic_ns()
        return wav, rate, SynthesisTiming(
            queue_wait_ms=(locked_at - queued_at) / 1_000_000,
            generate_or_model_ms=(generated_at - locked_at) / 1_000_000,
            wav_serialize_ms=(serialized_at - generated_at) / 1_000_000,
            engine_inside_lock_ms=(serialized_at - locked_at) / 1_000_000,
        )


def encode(wav: bytes, fmt: str) -> tuple[bytes, str]:
    if fmt == "wav":
        return wav, "audio/wav"
    if fmt not in ("mp3", "opus"):
        raise ValueError("unsupported_format")
    import imageio_ffmpeg
    args = [imageio_ffmpeg.get_ffmpeg_exe(), "-hide_banner", "-loglevel", "error", "-nostdin", "-f", "wav", "-i", "pipe:0", "-ac", "1"]
    if fmt == "opus":
        args += ["-ar", "48000", "-c:a", "libopus", "-b:a", "64k", "-f", "ogg", "pipe:1"]
    else:
        args += ["-c:a", "libmp3lame", "-b:a", "96k", "-f", "mp3", "pipe:1"]
    result = subprocess.run(args, input=wav, capture_output=True, timeout=30, check=False)
    if result.returncode or not result.stdout or len(result.stdout) > MAX_AUDIO:
        raise RuntimeError("audio_encoding_failed")
    return result.stdout, "audio/ogg" if fmt == "opus" else "audio/mpeg"


class TtsBusyError(Exception):
    pass

@dataclass
class InferenceJob:
    text: str
    admitted_ns: int
    started: threading.Event
    result: Future[tuple[bytes, int, SynthesisTiming]]
    voice_id: str = VOICE_ID

class InferenceWorker:
    """One MLX model worker with a bounded FIFO queue."""

    def __init__(self, server: SpeechServer):
        self.server = server
        self.pending: queue.PriorityQueue[tuple[int, InferenceJob]] = queue.PriorityQueue(maxsize=MAX_PENDING_INFERENCES)
        self.closed = threading.Event()
        self.admission_lock = threading.Lock()
        self.sequence = 0
        self.thread = threading.Thread(target=self._run, name="qwen-inference", daemon=True)
        self.thread.start()

    def submit(self, text: str, voice_id: str = VOICE_ID) -> tuple[bytes, int, SynthesisTiming]:
        with self.admission_lock:
            if self.closed.is_set():
                raise TtsBusyError()
            self.sequence += 1
            job = InferenceJob(text, time.monotonic_ns(), threading.Event(), Future(), voice_id)
            try:
                self.pending.put_nowait((self.sequence, job))
            except queue.Full as exc:
                raise TtsBusyError() from exc
        if not job.started.wait(QUEUE_START_TIMEOUT_S):
            if job.result.cancel():
                raise TtsBusyError()
            # Worker claimed the job at the deadline; wait only for that inference.
        try:
            return job.result.result()
        except CancelledError as exc:
            raise TtsBusyError() from exc

    def _run(self) -> None:
        while not self.closed.is_set():
            try:
                _, job = self.pending.get(timeout=0.1)
            except queue.Empty:
                continue
            try:
                if not job.result.set_running_or_notify_cancel():
                    continue
                begun_ns = time.monotonic_ns()
                job.started.set()
                engine = self.server.engine
                if engine is None or self.server.state != "ready":
                    raise TtsBusyError()
                if job.voice_id == VOICE_ID:
                    wav, rate, timing = engine.synthesize_timed(job.text)
                else:
                    wav, rate, timing = engine.synthesize_timed(job.text, job.voice_id)
                wait_ms = (begun_ns - job.admitted_ns) / 1_000_000
                job.result.set_result((wav, rate, replace(timing, queue_wait_ms=wait_ms + timing.queue_wait_ms)))
                LOG.info("inference_completed")
            except Exception as exc:
                job.result.set_exception(exc)
            finally:
                self.pending.task_done()

    def close(self) -> None:
        with self.admission_lock:
            self.closed.set()
            while True:
                try:
                    _, job = self.pending.get_nowait()
                except queue.Empty:
                    break
                job.result.cancel()
                job.started.set()  # unblock the HTTP waiter during shutdown
                self.pending.task_done()
        # An in-flight model call cannot safely be interrupted; the worker is daemonized.
        self.thread.join(timeout=0.5)

def create_engine(profile: Path, model_path: str, on_warmup=None,
                  voice_profiles: Mapping[str, Path] | None = None) -> SpeechEngine:
    backend = os.environ.get("AMADEUS_TTS_ENGINE", "mlx")
    if backend == "mps":
        return QwenEngine(profile, model_path, on_warmup=on_warmup, voice_profiles=voice_profiles)
    if backend == "fish":
        model_id = os.environ.get("AMADEUS_TTS_FISH_MODEL")
        if not model_id:
            raise ValueError("fish_model_required")
        from fish_engine import FishMlxEngine
        return FishMlxEngine(profile, model_id, on_warmup=on_warmup, voice_profiles=voice_profiles)
    if backend == "mlx":
        explicit_path = os.environ.get("AMADEUS_TTS_MLX_MODEL_PATH")
        if not explicit_path:
            raise ValueError("mlx_model_path_required")
        from mlx_engine import QwenMlxEngine
        return QwenMlxEngine(profile, Path(explicit_path), on_warmup=on_warmup, voice_profiles=voice_profiles)
    raise ValueError("unsupported_speech_engine")

class SpeechServer(ThreadingHTTPServer):
    daemon_threads = True

    def __init__(self, address: tuple[str, int], token: str):
        super().__init__(address, SpeechHandler)
        self.token = token
        backend = os.environ.get("AMADEUS_TTS_ENGINE", "mlx")
        self.engine_name = "fish-s2-pro-mlx" if backend == "fish" else "qwen3-tts-mlx" if backend == "mlx" else "qwen3-tts-mps"
        self.model_id = FISH_MODEL_ID if backend == "fish" else MODEL_ID
        self.model_revision = os.environ.get("AMADEUS_TTS_MODEL_REVISION", "e7dd0585652209fa0d7783659aad4e8a324de11c")
        self.engine: SpeechEngine | None = None
        self.voice_profiles: dict[str, Path] = {}
        self.state = "starting"
        self.started = time.monotonic()
        self.metrics = TtsMetricsRegistry()
        self.inference = InferenceWorker(self)

    def server_close(self) -> None:
        self.inference.close()
        engine = self.engine
        close = getattr(engine, "close", None)
        if callable(close):
            close()
        super().server_close()

    def load(self, profile: Path, model_path: str = UPSTREAM_MODEL,
             voice_profiles: Mapping[str, Path] | None = None) -> None:
        self.state = "loading_model"
        def expired() -> None:
            self.state = "failed"
            LOG.error("speech_startup_failed category=warmup_timeout")

        watchdog = threading.Timer(900, expired)
        watchdog.daemon = True
        watchdog.start()
        try:
            profiles = {VOICE_ID: profile}
            for voice_id, voice_profile in (voice_profiles or {}).items():
                if voice_id in SUPPORTED_VOICE_IDS and voice_id != VOICE_ID:
                    if _voice_profile_ready(voice_profile, require_private=True):
                        profiles[voice_id] = voice_profile
            self.voice_profiles = profiles
            # The selected Qwen engine performs real synthesis before readiness.
            warmup = lambda: setattr(self, "state", "warming_up") if self.state != "failed" else None
            if len(profiles) > 1:
                self.engine = create_engine(profile, model_path, on_warmup=warmup, voice_profiles=profiles)
            else:
                self.engine = create_engine(profile, model_path, on_warmup=warmup)
            if self.state != "failed":
                self.state = "ready"
        except Exception as exc:
            self.state = "failed"
            LOG.error("speech_startup_failed category=%s", type(exc).__name__)
        finally:
            watchdog.cancel()


class SpeechHandler(BaseHTTPRequestHandler):
    server: SpeechServer

    def log_message(self, format: str, *args: object) -> None:
        # HTTP request lines can contain sensitive query strings; log only status by route.
        pass

    def _json(self, code: int, body: dict) -> None:
        payload = json.dumps(body, ensure_ascii=False).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(payload)))
        self.end_headers()
        self.wfile.write(payload)

    def _error(self, code: int, category: str) -> None:
        self._json(code, {"error": {"type": category, "message": category}})

    def _authorized(self) -> bool:
        expected = "Bearer " + self.server.token
        if hmac.compare_digest(self.headers.get("Authorization", ""), expected):
            return True
        self._error(401, "auth_unavailable")
        return False

    def do_GET(self) -> None:
        if self.path == "/healthz":
            state = self.server.state
            self._json(200 if state == "ready" else 503, {"status": state, "provider": self.server.engine_name, "engine": "mlx" if self.server.engine_name.endswith("-mlx") else "mps", "model": os.environ.get("AMADEUS_TTS_FISH_MODEL", "Fish-Audio-S2-Pro") if self.server.engine_name.startswith("fish") else "Qwen3-TTS-12Hz-1.7B-Base-8bit" if self.server.engine_name.endswith("-mlx") else MODEL_ID, "voice": VOICE_ID, "availableVoices": list(self.server.voice_profiles), "language": "auto"})
        elif self.path == "/v1/voices":
            if self._authorized():
                self._json(200, {"object": "list", "data": [{"id": voice_id, "model": self.server.model_id} for voice_id in self.server.voice_profiles]})
        elif self.path == "/metrics":
            if self._authorized():
                payload = self.server.metrics.render(self.server.engine_name, self.server.state).encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "text/plain; version=0.0.4; charset=utf-8")
                self.send_header("Content-Length", str(len(payload)))
                self.end_headers()
                self.wfile.write(payload)
        else:
            self._error(404, "not_found")

    def do_POST(self) -> None:
        if self.path != "/v1/audio/speech":
            self._error(404, "not_found")
            return
        if not self._authorized():
            return
        engine_name = self.server.engine_name
        if self.server.state != "ready" or self.server.engine is None:
            self.server.metrics.record_request(engine_name, "unknown", "unknown", "provider_unavailable")
            self._error(503, "provider_unavailable")
            return
        try:
            size = int(self.headers.get("Content-Length", "0"))
        except ValueError:
            size = 0
        if not 0 < size <= MAX_BODY or "application/json" not in self.headers.get("Content-Type", ""):
            self.server.metrics.record_request(engine_name, "unknown", "unknown", "client_error")
            self._error(413, "invalid_request")
            return
        try:
            data = json.loads(self.rfile.read(size))
        except (UnicodeDecodeError, json.JSONDecodeError):
            self.server.metrics.record_request(engine_name, "unknown", "unknown", "client_error")
            self._error(400, "invalid_request")
            return
        if not isinstance(data, dict) or data.get("model") not in MODEL_ALIASES:
            self.server.metrics.record_request(engine_name, "unknown", "unknown", "client_error")
            self._error(400, "unknown_model")
            return
        if set(data) & {"baseline", "emotion_delta", "instruct", "generation_options", "options", "seed", "temperature", "top_k", "top_p", "max_new_tokens", "speed_factor", "repetition_penalty"}:
            self.server.metrics.record_request(engine_name, "unknown", "unknown", "client_error")
            self._error(400, "unsupported_production_field")
            return
        voice_id = data.get("voice")
        if voice_id not in SUPPORTED_VOICE_IDS:
            self.server.metrics.record_request(engine_name, "unknown", "unknown", "client_error")
            self._error(400, "unknown_voice")
            return
        if voice_id not in self.server.voice_profiles:
            self.server.metrics.record_request(engine_name, voice_id, "unknown", "provider_unavailable")
            self._error(503, "voice_profile_unavailable")
            return
        text = data.get("input")
        if not isinstance(text, str) or not text.strip() or len(text) > MAX_TEXT:
            self.server.metrics.record_request(engine_name, voice_id, "unknown", "client_error")
            self._error(400, "invalid_input")
            return
        style = data.get("style") or "default"
        effective_tags: list[str] = []
        if self.server.engine_name.startswith("fish"):
            # Fish takes the emotion as a bracket tag in the text; sanitize drops
            # every non-allowlisted tag/control token so none is ever read aloud.
            from fish_emotion import prepare
            try:
                text, effective_tags = prepare(text, style)
            except ValueError as exc:
                self.server.metrics.record_request(engine_name, voice_id, "unknown", "client_error")
                self._error(400, str(exc))
                return
        elif style != "default":
            self.server.metrics.record_request(engine_name, voice_id, "unknown", "client_error")
            self._error(400, "unsupported_style")
            return
        fmt = data.get("response_format", "opus")
        if fmt not in ("wav", "mp3", "opus"):
            self.server.metrics.record_request(engine_name, voice_id, "unknown", "client_error")
            self._error(400, "unsupported_format")
            return
        started = time.monotonic()
        self.server.metrics.inc_in_flight(engine_name)
        try:
            wav, _, timing = self.server.inference.submit(text, voice_id)
            if not wav or len(wav) > MAX_AUDIO:
                raise RuntimeError("invalid_audio")
            with wave.open(io.BytesIO(wav), "rb") as reader:
                audio_duration_ms = int(reader.getnframes() * 1000 / reader.getframerate())
            encode_started = time.monotonic()
            audio, mime = encode(wav, fmt)
            encode_elapsed_s = time.monotonic() - encode_started
            encode_ms = int(encode_elapsed_s * 1000)
            if not audio:
                raise RuntimeError("invalid_audio")
        except TtsBusyError:
            self.server.metrics.record_request(engine_name, voice_id, fmt, "tts_busy")
            LOG.warning("speech_synthesis_rejected category=tts_busy")
            self._error(503, "tts_busy")
            return
        except Exception as exc:
            self.server.metrics.record_request(engine_name, voice_id, fmt, "synthesis_failed")
            LOG.error("speech_synthesis_failed category=%s", type(exc).__name__)
            self._error(503, "synthesis_failed")
            return
        finally:
            self.server.metrics.dec_in_flight(engine_name)
        input_bucket = "<=40" if len(text) <= 40 else "<=80" if len(text) <= 80 else "<=160" if len(text) <= 160 else "<=320" if len(text) <= 320 else ">320"
        total_elapsed_s = time.monotonic() - started
        total_ms = int(total_elapsed_s * 1000)
        rtf = timing.engine_inside_lock_ms / audio_duration_ms if audio_duration_ms > 0 else float("nan")
        self.server.metrics.observe_synthesis(
            engine=engine_name,
            voice=voice_id,
            fmt=fmt,
            input_bucket=input_bucket,
            queue_wait_seconds=timing.queue_wait_ms / 1000.0,
            inference_seconds=timing.engine_inside_lock_ms / 1000.0,
            encode_seconds=encode_elapsed_s,
            total_seconds=total_elapsed_s,
            audio_duration_seconds=audio_duration_ms / 1000.0,
            rtf=rtf,
        )
        LOG.info(
            "speech_synthesis_ok model=%s voice=%s format=%s input_chars=%s "
            "audio_ms=%d queue_wait_ms=%.1f generate_or_model_ms=%.1f "
            "decode_stage=inside_model_api wav_serialize_ms=%.1f engine_inside_lock_ms=%.1f "
            "encode_ms=%d total_ms=%d rtf=%.3f emotion=%s tags=%s",
            self.server.model_id, voice_id, fmt, input_bucket, audio_duration_ms,
            timing.queue_wait_ms, timing.generate_or_model_ms, timing.wav_serialize_ms,
            timing.engine_inside_lock_ms, encode_ms, total_ms, rtf, style, ','.join(effective_tags) or '-',
        )
        self.send_response(200)
        self.send_header("Content-Type", mime)
        self.send_header("Content-Length", str(len(audio)))
        self.end_headers()
        self.wfile.write(audio)


def main() -> None:
    log_dir = Path(os.environ["AMADEUS_TTS_LOG_DIR"])
    log_dir.mkdir(parents=True, exist_ok=True)
    handler = RotatingFileHandler(log_dir / os.environ.get("AMADEUS_TTS_LOG_NAME", "qwen3-tts.log"), maxBytes=2_000_000, backupCount=3)
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s", handlers=[handler])
    token_file = Path(os.environ["AMADEUS_TTS_TOKEN_FILE"])
    token = token_file.read_text().strip()
    if len(token) < 32 or token_file.stat().st_mode & 0o077:
        raise ValueError("protected_tts_token_required")
    profile = Path(os.environ["AMADEUS_TTS_VOICE_DIR"])
    voice_profiles = {VOICE_ID: profile}
    okabe_profile = profile.parent / OKABE_VOICE_ID
    if _voice_profile_ready(okabe_profile, require_private=True):
        voice_profiles[OKABE_VOICE_ID] = okabe_profile
    mayuri_profile = profile.parent / MAYURI_VOICE_ID
    if _voice_profile_ready(mayuri_profile, require_private=True):
        voice_profiles[MAYURI_VOICE_ID] = mayuri_profile
    mayuri_v2_profile = profile.parent / MAYURI_V2_VOICE_ID
    if _voice_profile_ready(mayuri_v2_profile, require_private=True):
        voice_profiles[MAYURI_V2_VOICE_ID] = mayuri_v2_profile
    elif MAYURI_VOICE_ID in voice_profiles:
        voice_profiles[MAYURI_V2_VOICE_ID] = voice_profiles[MAYURI_VOICE_ID]
    server = SpeechServer((os.environ.get("AMADEUS_TTS_BIND", "127.0.0.1"), int(os.environ.get("AMADEUS_TTS_PORT", "18794"))), token)
    threading.Thread(target=server.load, args=(profile, os.environ.get("AMADEUS_TTS_MODEL_PATH", UPSTREAM_MODEL), voice_profiles), daemon=True).start()
    try:
        server.serve_forever(poll_interval=0.5)
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
