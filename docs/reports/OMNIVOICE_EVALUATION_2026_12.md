# OmniVoice evaluation — 2026-12-02

Tested mlx-community/OmniVoice-bfloat16 revision 6119f7072580cc30c3cbdf496269216b03ad9742
with mlx-audio 0.6.9 on M204. The K01 Japanese short, medium and long prompts
used the Kurisu reference and the implementation's default reference preprocessing,
duration estimator and 32-step sampling. One run per prompt produced:

| Prompt | Generation | Audio duration | MLX peak |
| --- | ---: | ---: | ---: |
| Short (19 characters) | 2.59 s | 3.04 s | 2.82 GiB |
| Medium (59 characters) | 2.46 s | 11.12 s | 4.03 GiB |
| Long (169 characters) | 5.77 s | 32.12 s | 4.94 GiB |

The first run includes cold initialization and reference encoding is included
in all timings. MLX peak is not process or system memory. These timings are
single observations, and audible completeness and voice quality are pending
Arthur's review of the WhatsApp voice samples.

Arthur listened to the samples and found the result unacceptable. Decision:
reject OmniVoice. Its Hugging Face model cache was deleted on request. Fish
S2 Pro remains the active Lab speech backend.
