# Irodori TTS evaluation — 2026-12-02

Lab's Japanese reference is K01: three short, medium and long Japanese prompts
with the existing Kurisu voice profile. Fish S2 Pro remains the production model.

## v4.1-Small-MF FP16

Tested locally with mlx-audio 0.6.9, the Kurisu reference, default four-step
sampling and three runs per K01 prompt. Warm generation took approximately
2.4 s, 2.9 s and 5.2 s respectively. The long sample approached the default
30 s output limit, so completeness was not established.

Arthur listened to the WhatsApp samples and reported noise and unstable
quality. Decision: reject this candidate. Its Hugging Face model cache was
deleted on request. The original local listening samples and measurements are
retained outside the repository.

## v2 FP16

Initial local test used mlx-audio 0.6.9, the same Kurisu reference and the
K01 prompts with default 40-step sampling. V2 has no duration predictor, so
the test requested 5, 11 and 30 seconds for short, medium and long prompts.
One run each took 4.42, 5.46 and 11.04 seconds, producing 5.00, 9.80 and
30.00 seconds of audio. The first measurement includes cold initialization.
The long result reached the requested duration, so full text coverage needs
listening verification. MLX reported approximately 4.03 GiB peak allocation,
not process or system peak memory. Voice fidelity and noise remain unreviewed.

Arthur listened to the v2 samples and reported that the voice did not match
Kurisu. Decision: reject v2. Its Hugging Face model cache was deleted on
request; the test samples and measurements remain outside the repository.
