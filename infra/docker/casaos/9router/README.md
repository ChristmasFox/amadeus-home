# 9Router Amadeus speech bridges

The Lab TTS bridge listens on `127.0.0.1:20130` and keeps the logical
`amadeus-tts` route. It calls the existing 9Router Fish Audio S3 Pro provider
with the protected cloned voice ID first. Quota, rate limit and operational
failures fall back to the authenticated Mac-local Fish S2 Pro service on
port 18794. Authentication and invalid cloud requests fail closed. Local Fish
continues to apply the requested emotion. Cloud text has inline tags removed.
The router API key and Fish voice ID are protected files outside the repository.
Logs do not contain text, audio, credentials or the voice ID.

## Gate-Local runtime (archived)

[Gate is frozen](../../../../docs/GATE_FREEZE.md). The historical `docker-compose.gate-local.yml` defines the separate `pubg-saas-9router` service. Keep its data and credentials isolated. Do not rebuild, update or deploy it alongside Lab. The source revision, private environment and network configuration remain independent.

## Lab voice configuration

S3 speech text may carry short square-bracket acting directions; the typed
emotion is used as a default cue when no leading direction is supplied. The
local S2 fallback accepts its existing supported set of inline tags and may
omit free-form directions. Voice clip `tuturu-v1` is owner-provided runtime data;
install it using `scripts/install-lab-voice-clip.sh --apply /absolute/path/to/audio.ogg`.

S3 audio is attenuated by 3 dB after synthesis, including when the source and
requested formats match. Local S2 fallback and saved voice clips are unchanged.

Kurisu's cloud clone id remains in its existing protected file. Okabe can use
an independent cloud clone by setting the non-secret
`AMADEUS_TTS_OKABE_FISH_VOICE_ID` value in the protected `9router.env`; each
agent's cloud request uses its own clone id and speech direction. If the Okabe
id is unset, his request stays local-only and still cannot fall back to
Kurisu's voice.

### Speech timings

Join one 9Router `/app/data/tts-metrics.jsonl` row and one Lab
`/data/speech-metrics.jsonl` row by `tts_trace`. The bridge generates a fresh
random UUID for each request. The corresponding WhatsApp `amadeus delivery`
event includes the same value in `speech_timing.tts_trace`. Use the existing
delivery event's run ID to select the conversation. Exclude unpaired rows,
saved clips, smoke requests and failed sends from successful chat percentiles.
Report their counts separately. Missing timings are unknown.

- `bridge_ms` includes queueing and all attempts. Each `attempts[]` entry
  measures one provider attempt. A cooldown skip creates no attempt.
  Terminal errors have `ok: false` and no top-level model.
- `upstream.headers_ms`, `first_byte_ms`, `first_kib_ms`, `last_byte_ms` and
  `end_ms` are offsets from the start of the same fetch. The first nonempty
  body chunk may only contain container headers. Fish reports the optional
  first KiB milestone when reached. Last minus first measures the observed
  receive interval, which can include continuing synthesis. These offsets
  are nested in `request_ms`. Do not add them together.
- `processing_ms` measures the bridge audio step. Split by `audio_path`
  (`opus_gain`, `passthrough` or `ffmpeg`). Lab `synth_ms` covers the full
  router round trip. Lab then measures `waveform_ms`.
- WhatsApp `prepare_ms` includes synthesis and waveform generation.
  `voice_send_ms` and `text_send_ms` time the adapter calls.
  `voice_sent_at_ms` and `text_sent_at_ms` are epoch milliseconds on
  successful adapter returns. They do not measure handset receipt.
  `duration_ms` remains playback length.

### WhatsApp delivery context

Lab marks the current session's speech instructions and receipt with
`amadeus-speech-turn-v1`. The Codex adapter moves that block just before the
last user message after it converts the request to Responses. This keeps the
earlier prompt and history stable across delivery updates. The adapter accepts
only the OpenClaw plugin section in instructions or leading developer messages.
It leaves ambiguous requests unchanged and never writes to chat history.

Run `node infra/docker/casaos/9router/test-speech-turn.mjs` at the repository
root to check the plugin and adapter together. Compare provider cached tokens
on the first model call of each turn. Count tool follow-ups separately.
