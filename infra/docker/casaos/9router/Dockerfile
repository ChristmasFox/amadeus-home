# Pin the matching upstream runtime and package release. The manifest digest is
# immutable; build locally on the Gate-Local machine for its native platform.
FROM decolua/9router:0.6.2@sha256:375ee77213cd93806d7cd9cf85eb985868ebb45b8997a82180f0674366a86633

ARG SOURCE_SHA=unknown
LABEL org.opencontainers.image.version="0.6.2" \
      org.opencontainers.image.revision="${SOURCE_SHA}"
RUN if [ "$SOURCE_SHA" != unknown ]; then \
      test "$(printf '%s' "$SOURCE_SHA" | wc -c | tr -d ' ')" = 40 \
      && printf '%s' "$SOURCE_SHA" | grep -Eq '^[0-9a-f]{40}$'; \
    fi

RUN npm install --global 9router@0.6.2 --prefer-online \
    && test "$(node -p 'require("/usr/local/lib/node_modules/9router/package.json").version')" = "0.6.2" \
    && npm cache clean --force

# Qwen-Audio-3.1-ASR-Flash exposes DashScope multimodal-generation rather than
# standard multipart STT. Keep only a bounded protocol adapter next to 9Router;
# the model alias, provider selection and credentials remain 9Router-owned.
RUN apk add --no-cache ffmpeg
COPY infra/docker/casaos/9router/asr-bridge.mjs /opt/amadeus/asr-bridge.mjs
COPY infra/docker/casaos/9router/tts-bridge.mjs /opt/amadeus/tts-bridge.mjs
COPY apps/qwen3-tts-service/kurisu_style.json /opt/amadeus/kurisu_style.json
COPY infra/docker/casaos/9router/start-9router.mjs /opt/amadeus/start-9router.mjs
COPY infra/docker/casaos/9router/patch-helpers.mjs /opt/amadeus/patch-helpers.mjs
COPY infra/docker/casaos/9router/patch-selfhosted-tts-style.mjs /opt/amadeus/patch-selfhosted-tts-style.mjs
RUN node /opt/amadeus/patch-selfhosted-tts-style.mjs --root /usr/local/lib/node_modules/9router
COPY infra/docker/casaos/9router/patch-fish-audio-opus.mjs /opt/amadeus/patch-fish-audio-opus.mjs
RUN node /opt/amadeus/patch-fish-audio-opus.mjs --root /usr/local/lib/node_modules/9router
# 9Router has no strict per-model account allowlist and the published CLI is
# already compiled. Pin/check the exact bundle shape, fail the build on drift.
# The protected account policy is injected into an external temporary build
# context and never committed. A build without it must fail closed.
COPY infra/9router/runtime-policy.json /opt/amadeus/runtime-policy.json
COPY infra/docker/casaos/9router/patch-runtime-policy.mjs /opt/amadeus/patch-runtime-policy.mjs
RUN node /opt/amadeus/patch-runtime-policy.mjs --root /usr/local/lib/node_modules/9router --policy /opt/amadeus/runtime-policy.json --apply
COPY infra/docker/casaos/9router/patch-image-upstream-diagnostics.mjs /opt/amadeus/patch-image-upstream-diagnostics.mjs
RUN node /opt/amadeus/patch-image-upstream-diagnostics.mjs --root /usr/local/lib/node_modules/9router --apply
COPY infra/docker/casaos/9router/patch-image-combo-safety.mjs /opt/amadeus/patch-image-combo-safety.mjs
RUN node /opt/amadeus/patch-image-combo-safety.mjs --root /usr/local/lib/node_modules/9router --apply
COPY infra/docker/casaos/9router/patch-combo-runtime-model.mjs /opt/amadeus/patch-combo-runtime-model.mjs
RUN node /opt/amadeus/patch-combo-runtime-model.mjs --root /usr/local/lib/node_modules/9router --apply
COPY infra/docker/casaos/9router/patch-combo-location-fallback.mjs /opt/amadeus/patch-combo-location-fallback.mjs
RUN node /opt/amadeus/patch-combo-location-fallback.mjs --root /usr/local/lib/node_modules/9router --apply
# 0.6.2's own fetch wrapper may not recognise the global FormData, so build multipart bytes directly.
COPY infra/docker/casaos/9router/patch-stt-multipart-body.mjs /opt/amadeus/patch-stt-multipart-body.mjs
RUN node /opt/amadeus/patch-stt-multipart-body.mjs --root /usr/local/lib/node_modules/9router --apply
COPY infra/docker/casaos/9router/patch-grok-strip-external-web-access.mjs /opt/amadeus/patch-grok-strip-external-web-access.mjs
RUN node /opt/amadeus/patch-grok-strip-external-web-access.mjs --root /usr/local/lib/node_modules/9router --apply
# The pinned upstream image also keeps a standalone bundle at /app. Keep its
# Combo safety behavior identical and require the same exact 0.6.2 version.
RUN node /opt/amadeus/patch-image-combo-safety.mjs --root /app --apply
RUN node /opt/amadeus/patch-combo-runtime-model.mjs --root /app --apply

COPY infra/docker/casaos/9router/patch-codex-video.mjs /opt/amadeus/patch-codex-video.mjs
RUN node /opt/amadeus/patch-codex-video.mjs /usr/local/lib/node_modules/9router

COPY infra/docker/casaos/9router/patch-openai-stream.mjs /opt/amadeus/patch-openai-stream.mjs
RUN node /opt/amadeus/patch-openai-stream.mjs /usr/local/lib/node_modules/9router
COPY infra/docker/casaos/9router/patch-speech-turn.mjs /opt/amadeus/patch-speech-turn.mjs
RUN node /opt/amadeus/patch-speech-turn.mjs /usr/local/lib/node_modules/9router \
    && node --check /usr/local/lib/node_modules/9router/app/.next-cli-build/server/chunks/5330.js

COPY infra/docker/casaos/9router/patch-openai-edits.mjs /opt/amadeus/patch-openai-edits.mjs
RUN node /opt/amadeus/patch-openai-edits.mjs /usr/local/lib/node_modules/9router
COPY infra/docker/casaos/9router/patch-native-gif.mjs /opt/amadeus/patch-native-gif.mjs
RUN node /opt/amadeus/patch-native-gif.mjs /usr/local/lib/node_modules/9router

COPY infra/docker/casaos/9router/speech-menu.mjs /opt/amadeus/speech-menu.mjs
COPY infra/docker/casaos/9router/patch-image-combo-menu.mjs /opt/amadeus/patch-image-combo-menu.mjs
RUN node /opt/amadeus/patch-image-combo-menu.mjs /usr/local/lib/node_modules/9router

# The upstream Docker image runs the packaged server directly. The npm CLI is
# desktop-oriented and can exit after launching its tray/server child in a
# headless container.
CMD ["node", "/opt/amadeus/start-9router.mjs"]
