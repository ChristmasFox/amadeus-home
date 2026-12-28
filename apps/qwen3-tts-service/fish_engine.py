"""Fish Audio S2 Pro MLX backend behind the existing speech-engine contract."""
from __future__ import annotations

import io
from pathlib import Path
import threading
import time
from collections.abc import Mapping

from engine_contract import SynthesisTiming


def _quantize_everything_with_scales(_cls, _path, _module) -> bool:
    # mlx-audio's Fish loader excludes nn.Embedding and ``fast_*`` modules from
    # quantization, but the mlx-community 8-bit checkpoint quantized them too
    # ("Received 48 parameters not in model: embeddings.scales ..."). Returning
    # True defers to the generic rule: quantize a module iff the checkpoint
    # carries ``<path>.scales`` for it, so bf16 checkpoints are unaffected.
    return True


class FishMlxEngine:
    """One Fish Audio S2 Pro model shared by isolated per-agent voice profiles."""

    def __init__(self, profile: Path, model_id: str, on_warmup=None,
                 voice_profiles: Mapping[str, Path] | None = None):
        profiles = {"kurisu-v1": profile, **dict(voice_profiles or {})}
        profile_texts: dict[str, tuple[Path, str]] = {}
        for voice_id, voice_profile in profiles.items():
            if not voice_profile.is_dir() or not (voice_profile / "reference.wav").is_file():
                raise ValueError("voice_profile_unavailable")
            reference_text = (voice_profile / "reference.txt").read_text(encoding="utf-8").strip()
            if not reference_text:
                raise ValueError("voice_profile_unavailable")
            profile_texts[voice_id] = (voice_profile, reference_text)
        import mlx.core as mx
        import numpy as np
        import soundfile as sf
        from mlx_audio.tts.models.fish_qwen3_omni.fish_speech import Model
        from mlx_audio.tts.utils import load_model
        from mlx_audio.utils import load_audio

        self._mx = mx
        self._np = np
        mx.set_cache_limit(512 * 1024 * 1024)  # keep idle footprint near the weights, not the generation peak
        self._sf = sf
        Model.model_quant_predicate = classmethod(_quantize_everything_with_scales)
        self._model = load_model(model_id)
        self._references: dict[str, tuple[object, str]] = {}
        loaded_by_path: dict[Path, tuple[object, str]] = {}
        for voice_id, (voice_profile, reference_text) in profile_texts.items():
            resolved = voice_profile.resolve()
            if resolved not in loaded_by_path:
                reference = load_audio(str(voice_profile / "reference.wav"), sample_rate=self._model.sample_rate)
                loaded_by_path[resolved] = (reference[0] if isinstance(reference, tuple) else reference, reference_text)
            self._references[voice_id] = loaded_by_path[resolved]
        self._cache_reference_prompt()
        self._lock = threading.Lock()
        if on_warmup is not None:
            on_warmup()
        # Real synthesis before readiness, same boundary as the Qwen engines.
        self.synthesize_timed("你好、準備できてるわよ。")

    def _cache_reference_prompt(self) -> None:
        # The 46 s reference is re-encoded by the codec on every generate(); the
        # result only depends on the fixed profile, so compute it once.
        original = self._model._prepare_reference_prompt
        cache: dict[tuple[int, str], tuple] = {}
        reference_audio_ids = {id(audio) for audio, _ in self._references.values()}

        def cached(ref_audio, ref_text):
            if id(ref_audio) in reference_audio_ids:
                key = (id(ref_audio), ref_text or "")
                if key not in cache:
                    cache[key] = original(ref_audio, ref_text)
                return cache[key]
            return original(ref_audio, ref_text)

        self._model._prepare_reference_prompt = cached

    def synthesize_timed(self, text: str, voice_id: str = "kurisu-v1") -> tuple[bytes, int, SynthesisTiming]:
        reference = self._references.get(voice_id)
        if reference is None:
            raise ValueError("voice_profile_unavailable")
        queued_at = time.monotonic_ns()
        with self._lock:
            locked_at = time.monotonic_ns()
            output = list(self._model.generate(text=text, ref_audio=reference[0],
                                               ref_text=reference[1], verbose=False))
            if not output:
                raise RuntimeError("no_audio_segments")
            samples = self._np.concatenate([self._np.asarray(item.audio, dtype="float32").reshape(-1) for item in output])
            rate = output[0].sample_rate
            generated_at = time.monotonic_ns()
            self._mx.clear_cache()
            wav = io.BytesIO()
            self._sf.write(wav, samples, rate, format="WAV")
            serialized_at = time.monotonic_ns()
        return wav.getvalue(), rate, SynthesisTiming(
            queue_wait_ms=(locked_at - queued_at) / 1_000_000,
            generate_or_model_ms=(generated_at - locked_at) / 1_000_000,
            wav_serialize_ms=(serialized_at - generated_at) / 1_000_000,
            engine_inside_lock_ms=(serialized_at - locked_at) / 1_000_000,
        )

    def close(self) -> None:
        self._model = None
