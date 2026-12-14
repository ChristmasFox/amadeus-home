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
