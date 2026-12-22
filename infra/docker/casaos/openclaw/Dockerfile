FROM ghcr.io/openclaw/openclaw:2026.9.4@sha256:cc596b846506a5f4cfcee111394a2725f375f01cca2ebb492a161fd1b747f101 AS openclaw-base

FROM openclaw-base AS lab-deps

WORKDIR /app

# The plugin bundle is self-contained; the OpenClaw SDK remains provided by
# the pinned base image. No source, credentials, media directory, or Docker
# socket is copied into the image.
USER root
# The pinned WhatsApp channel converts OpenAI-compatible MP3 replies to native
# 48 kHz Ogg/Opus voice notes. Without ffmpeg, a healthy TTS response cannot be
# delivered as WhatsApp PTT. Keep this in the immutable OpenClaw image.
RUN apt-get update \
    && apt-get install -y --no-install-recommends ffmpeg \
    && rm -rf /var/lib/apt/lists/* \
    && ffmpeg -hide_banner -encoders 2>/dev/null | grep -q libopus

# The official Longbridge arm64 binding is built against glibc 2.39 while the
# pinned OpenClaw image is Debian 12 (glibc 2.36). Keep the base image intact
# and run Node through a private glibc 2.39 loader so the native SDK binding
# can load without replacing the container's system libc.
# Node's private glibc path must remain in its process environment because
# OpenClaw spawns SQLite workers via process.execPath. Debian media binaries
# get a narrow clean-env wrapper below instead of changing Node's execPath.
ARG TARGETARCH
RUN set -eux; \
    case "$TARGETARCH" in \
      arm64) \
        libc_url='https://ports.ubuntu.com/ubuntu-ports/pool/main/g/glibc/libc6_2.39-0ubuntu8.9_arm64.deb'; \
        libc_sha='ad109797c5f78a5eeb6d4c296bfbaae68b239111a0c9ac0eb97b8d430284ac45'; \
        libc_dir='aarch64-linux-gnu'; \
        ;; \
      amd64) \
        libc_url='https://archive.ubuntu.com/ubuntu/pool/main/g/glibc/libc6_2.39-0ubuntu8.9_amd64.deb'; \
        libc_sha='ff5557d99b51f761c4b7c92368b9cc45565eda17df9bf9eb4b134d09825008be'; \
        libc_dir='x86_64-linux-gnu'; \
        ;; \
      *) echo "unsupported target architecture: $TARGETARCH" >&2; exit 1 ;; \
    esac; \
    mkdir -p /opt/amadeus-glibc; \
    curl --fail --silent --show-error --location "$libc_url" --output /tmp/libc6.deb; \
    echo "$libc_sha  /tmp/libc6.deb" | sha256sum --check --status; \
    dpkg-deb --extract /tmp/libc6.deb /opt/amadeus-glibc; \
    loader_path=$(printf '%s\n' /opt/amadeus-glibc/usr/lib/$libc_dir/ld-linux-*.so.*); \
    cp "$loader_path" /lib/ld-amadeus.so; \
    cp /usr/local/bin/node /usr/local/bin/node.glibc; \
    node -e 'const fs=require("node:fs"); const path="/usr/local/bin/node.glibc"; const data=fs.readFileSync(path); const oldPath=Buffer.from("/lib/ld-linux-aarch64.so.1\0"); const oldX64Path=Buffer.from("/lib64/ld-linux-x86-64.so.2\0"); const newPath=Buffer.from("/lib/ld-amadeus.so\0"); const offset=data.indexOf(oldPath); const x64Offset=data.indexOf(oldX64Path); const start=offset>=0?offset:x64Offset; const old=offset>=0?oldPath:oldX64Path; if(start<0) throw new Error("could not locate Node ELF interpreter"); if(newPath.length>old.length) throw new Error("replacement ELF interpreter path is too long"); newPath.copy(data,start); data.fill(0,start+newPath.length,start+old.length); fs.writeFileSync(path,data);'; \
    printf '%s\n' '#!/bin/sh' 'set -eu' 'case "$(uname -m)" in' '  aarch64) libc_dir=aarch64-linux-gnu ;;' '  x86_64) libc_dir=x86_64-linux-gnu ;;' '  *) echo "unsupported runtime architecture" >&2; exit 1 ;;' 'esac' 'export LD_LIBRARY_PATH="/opt/amadeus-glibc/usr/lib/$libc_dir:/lib/$libc_dir:/usr/lib/$libc_dir${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}"' 'exec /usr/local/bin/node.glibc "$@"' > /usr/local/bin/node; \
    chmod 755 /usr/local/bin/node /usr/local/bin/node.glibc; \
    rm -f /tmp/libc6.deb

# Keep the static launcher independent of the large cached codec layer.
RUN apt-get -o Acquire::Retries=3 update \
    && apt-get -o Acquire::Retries=3 install -y --no-install-recommends busybox-static \
    && rm -rf /var/lib/apt/lists/*

# Cache the pinned model independently of Python requirements and Lab releases.
RUN mkdir -p /opt/amadeus/stickers
RUN curl -fsSL --retry 3 --max-time 240 https://github.com/danielgatis/rembg/releases/download/v0.0.0/isnet-anime.onnx -o /opt/amadeus/stickers/isnet-anime.onnx \
    && echo 'f15622d853e8260172812b657053460e20806f04b9e05147d49af7bed31a6e99  /opt/amadeus/stickers/isnet-anime.onnx' | sha256sum -c -

# Validate and transcode native GIFs offline using stock Debian libraries.
RUN set -eu; \
    apt-get -o Acquire::Retries=3 update; \
    for attempt in 1 2 3; do \
        apt-get install -y --no-install-recommends python3-pil python3-venv fonts-wqy-zenhei fonts-wqy-microhei fonts-arphic-ukai && break; \
        [ "$attempt" -lt 3 ] || exit 1; \
        sleep 3; \
    done; \
    rm -rf /var/lib/apt/lists/*
COPY integrations/openclaw/stickers/requirements.txt /opt/amadeus/stickers/requirements.txt
RUN /usr/bin/python3 -m venv /opt/amadeus/isnet \
    && /opt/amadeus/isnet/bin/pip install --disable-pip-version-check --no-cache-dir --only-binary=:all: --require-hashes -r /opt/amadeus/stickers/requirements.txt

FROM lab-deps AS lab-runtime
COPY infra/docker/casaos/openclaw/ffmpeg-clean-env.sh /opt/amadeus/ffmpeg-clean-env.sh
# Bake the canonical product identity into the immutable runtime for direct post-switch verification.
COPY VERSION /opt/amadeus/VERSION
RUN chmod 0644 /opt/amadeus/VERSION
RUN set -eux; \
    mkdir -p /usr/libexec/amadeus; \
    mv /usr/bin/ffmpeg /usr/libexec/amadeus/ffmpeg.real; \
    mv /usr/bin/ffprobe /usr/libexec/amadeus/ffprobe.real; \
    cp /opt/amadeus/ffmpeg-clean-env.sh /usr/bin/ffmpeg; \
    cp /opt/amadeus/ffmpeg-clean-env.sh /usr/bin/ffprobe; \
    chmod 755 /usr/bin/ffmpeg /usr/bin/ffprobe; \
    /usr/bin/ffmpeg -version >/dev/null; /usr/bin/ffprobe -version >/dev/null; \
    node -e 'const {spawnSync}=require("node:child_process"); const p=spawnSync("/usr/bin/ffmpeg",["-hide_banner","-version"],{encoding:"utf8"}); if(p.status!==0) process.exit(1);'

# The official Longbridge SDK ships a platform-native quote transport. Keep it
# external to esbuild and install the linux/arm64 optional binary in the
# extension's dependency boundary.
COPY plugins/amadeus/package.json /app/dist/extensions/amadeus/package.json
RUN cd /app/dist/extensions/amadeus \
    && node -e 'const fs=require("fs"); const path="package.json"; const pkg=JSON.parse(fs.readFileSync(path,"utf8")); delete pkg.devDependencies; fs.writeFileSync(path, JSON.stringify(pkg)+"\n");' \
    && npm install --omit=dev --legacy-peer-deps --ignore-scripts=false

# Install our business plugins in OpenClaw's bundled-extension tree. This keeps
# the plugin runtime trusted for narrow host-owned capabilities such as the
# in-process WhatsApp owner notifier; load.paths would classify them as local
# external plugins and deny Gateway runtime requests.
COPY plugins/pubg/dist/index.js /app/dist/extensions/pubg/dist/index.js
COPY plugins/pubg/dist/index.js.map /app/dist/extensions/pubg/dist/index.js.map
COPY plugins/pubg/dist/migrate.js /app/dist/extensions/pubg/dist/migrate.js
COPY plugins/pubg/dist/migrate.js.map /app/dist/extensions/pubg/dist/migrate.js.map
COPY plugins/pubg/dist/session-review.js /app/dist/extensions/pubg/dist/session-review.js
COPY plugins/pubg/openclaw.plugin.json /app/dist/extensions/pubg/openclaw.plugin.json
COPY plugins/pubg/package.json /app/dist/extensions/pubg/package.json
COPY plugins/pubg/README.md /app/dist/extensions/pubg/README.md
COPY plugins/pubg/skills /app/dist/extensions/pubg/skills
COPY plugins/amadeus/dist/index.js /app/dist/extensions/amadeus/dist/index.js
COPY plugins/amadeus/dist/index.js.map /app/dist/extensions/amadeus/dist/index.js.map
# A private control-host umask must not make the bundled plugin unreadable
# by the non-root OpenClaw process. No secrets are part of these code artifacts.
RUN chmod 0644 /app/dist/extensions/amadeus/dist/index.js /app/dist/extensions/amadeus/dist/index.js.map
COPY plugins/amadeus/openclaw.plugin.json /app/dist/extensions/amadeus/openclaw.plugin.json
COPY plugins/amadeus/README.md /app/dist/extensions/amadeus/README.md
COPY plugins/amadeus/skills /app/dist/extensions/amadeus/skills

# Patch only after stable OS/runtime, dependency install, and plugin payload.
# The volume-installed WhatsApp package is patched from the same Git modules
# during explicit CasaOS apply; no compiled patch source enters runtime image.
COPY scripts/patch-openclaw-channel-identity.mjs /tmp/patch-openclaw-channel-identity.mjs
COPY scripts/patch-openclaw-whatsapp-voice-lifecycle.mjs /tmp/patch-openclaw-whatsapp-voice-lifecycle.mjs
COPY scripts/patch-openclaw-group-image-policy.mjs /tmp/patch-openclaw-group-image-policy.mjs
COPY scripts/patch-openclaw-heartbeat-silence.mjs /tmp/patch-openclaw-heartbeat-silence.mjs
COPY scripts/patch-openclaw-direct-tools.mjs /tmp/patch-openclaw-direct-tools.mjs
COPY scripts/patch-openclaw-memory-core.mjs /tmp/patch-openclaw-memory-core.mjs
COPY scripts/patch-openclaw-memory-provenance.mjs /tmp/patch-openclaw-memory-provenance.mjs
COPY scripts/patch-openclaw-memory-corpus.mjs /tmp/patch-openclaw-memory-corpus.mjs
COPY scripts/patch-openclaw-session-history-projection.mjs /tmp/patch-openclaw-session-history-projection.mjs
COPY scripts/patch-openclaw-whatsapp-account-session.mjs /tmp/patch-openclaw-whatsapp-account-session.mjs
COPY scripts/openclaw-voice-*.mjs /tmp/
RUN node /tmp/patch-openclaw-channel-identity.mjs --core-root /app/dist \
    && node /tmp/patch-openclaw-whatsapp-voice-lifecycle.mjs --core-root /app/dist \
    && node /tmp/patch-openclaw-group-image-policy.mjs --core-root /app/dist --apply \
    && node /tmp/patch-openclaw-heartbeat-silence.mjs --core-root /app/dist --apply \
    && node /tmp/patch-openclaw-direct-tools.mjs --core-root /app/dist --apply \
    && node --check /app/dist/local-model-lean-Ct7p3GNL.mjs \
    && node /tmp/patch-openclaw-memory-core.mjs --core-root /app/dist --apply \
    && node /tmp/patch-openclaw-memory-provenance.mjs --core-root /app/dist --apply \
    && node /tmp/patch-openclaw-memory-corpus.mjs --core-root /app/dist --apply \
    && node /tmp/patch-openclaw-session-history-projection.mjs --core-root /app/dist --apply \
    && node /tmp/patch-openclaw-whatsapp-account-session.mjs --core-root /app/dist --apply \
    && node --check /app/dist/memory-tool-contract-Bockpo-h.mjs \
    && grep -q 'amadeus-memory-corpus-memory-only-v2' /app/dist/memory-tool-contract-Bockpo-h.mjs \
    && node --check /app/dist/memory-artifact-provenance-DfnnFfMY.mjs \
    && node --check /app/dist/session-key-PQkfotIJ.mjs \
    && node --check /app/dist/plugin-sdk/memory-core-host-runtime-core.js \
    && node --check /app/dist/worker/worker.mjs \
    && node --check /app/dist/session-transcript-readers-BZjuw2hz.mjs \
    && node --check /app/dist/extensions/memory-core/manager-runtime.js \
    && search_tools_bundle="$(grep -l 'amadeus-memory-search-fts-status-v1' /app/dist/tools-*.mjs)" \
    && test -n "$search_tools_bundle" \
    && node --check "$search_tools_bundle" \
    && session_bundle="$(find /app/dist -maxdepth 1 -name 'session-ingestion-*.mjs' -print -quit)" \
    && test -n "$session_bundle" \
    && node --check "$session_bundle" \
    && for backfill_bundle in /app/dist/session-backfill-*.mjs; do [ -f "$backfill_bundle" ] || continue; node --check "$backfill_bundle"; done \
    && rm /tmp/patch-openclaw-channel-identity.mjs /tmp/patch-openclaw-whatsapp-voice-lifecycle.mjs /tmp/patch-openclaw-group-image-policy.mjs /tmp/patch-openclaw-heartbeat-silence.mjs /tmp/patch-openclaw-direct-tools.mjs /tmp/patch-openclaw-memory-core.mjs /tmp/patch-openclaw-memory-provenance.mjs /tmp/patch-openclaw-memory-corpus.mjs /tmp/patch-openclaw-session-history-projection.mjs /tmp/patch-openclaw-whatsapp-account-session.mjs /tmp/openclaw-voice-*.mjs

COPY --from=openclaw-base /usr/local/bin/node /opt/amadeus/hyperframes/bin/node
RUN cd /opt/amadeus/hyperframes \
    && ln -s /usr/libexec/amadeus/ffmpeg.real bin/ffmpeg \
    && ln -s /usr/libexec/amadeus/ffprobe.real bin/ffprobe
COPY integrations/openclaw/hyperframes/render.mjs integrations/openclaw/hyperframes/validate-gif.py integrations/openclaw/hyperframes/loop.test.mjs /opt/amadeus/hyperframes/
COPY integrations/openclaw/stickers /opt/amadeus/stickers
USER node
RUN --network=none /opt/amadeus/isnet/bin/python -I -c 'import onnxruntime as ort; ort.InferenceSession("/opt/amadeus/stickers/isnet-anime.onnx", providers=["CPUExecutionProvider"])'
RUN --network=none /usr/bin/python3 -E /opt/amadeus/stickers/test_render.py
RUN --network=none /opt/amadeus/hyperframes/bin/node /opt/amadeus/hyperframes/loop.test.mjs
USER root

COPY integrations/openclaw/video.mjs /opt/amadeus/video.mjs
COPY integrations/openclaw/video-main.mjs integrations/openclaw/patch-video.mjs /opt/amadeus/
RUN node /opt/amadeus/patch-video.mjs /app/dist \
    && node --check /app/dist/apply-z-ys1ST6.mjs \
    && node --check /app/dist/get-reply-DlAuUdnm.mjs
COPY integrations/openclaw/delivery-boundary /opt/amadeus/delivery-boundary
RUN node /opt/amadeus/delivery-boundary/compaction-status.mjs \
    && node --check /app/dist/agent-runner.runtime-BVB4SNqA.mjs \
    && node --check /app/dist/commands-handlers.runtime-D9Kkm_k0.mjs
RUN node /opt/amadeus/delivery-boundary/restart-core.mjs && node --check /app/dist/lifecycle-Cs7SsTjA.mjs
RUN node /opt/amadeus/delivery-boundary/core-completion.mjs --host-root /app --apply \
    && node --check /app/dist/server-plugins-BgRb-rux.mjs \
    && node --check /app/dist/openclaw-tools-Bo9W_tg_.mjs \
    && node --check /app/dist/runtime-DlMtF4kc.mjs \
    && node --check /app/dist/image-generation-provider-Dq32DoC6.mjs \
    && node --check /app/dist/subagent-announce-delivery-Dcn7g21F.mjs

# The image completion installer verifies the original tool bundle digest.
# Habitat adds trusted turn metadata after that installer succeeds.
COPY scripts/patch-openclaw-habitat-context.mjs /tmp/patch-openclaw-habitat-context.mjs
RUN node /tmp/patch-openclaw-habitat-context.mjs --core-root /app/dist --apply \
    && node --check /app/dist/server-plugins-BgRb-rux.mjs \
    && node --check /app/dist/openclaw-tools-Bo9W_tg_.mjs \
    && node --check /app/dist/agent-tools-DXxcrXNI.mjs \
    && node --check /app/dist/dispatch-from-config-CmAXENud.mjs \
    && node --check /app/dist/get-reply-DlAuUdnm.mjs \
    && rm /tmp/patch-openclaw-habitat-context.mjs

ARG AMADEUS_SELF
RUN test -n "$AMADEUS_SELF" && printf '%s\n' "$AMADEUS_SELF" > /opt/amadeus/self.json && chmod 0644 /opt/amadeus/self.json
ARG OCI_SOURCE_REVISION=unknown
ARG OCI_PRODUCT_VERSION=unknown
ARG OCI_BUILD_TIMESTAMP=unknown
LABEL org.opencontainers.image.title="OpenClaw Amadeus agent" \
      org.opencontainers.image.description="OpenClaw runtime with the Amadeus and PUBG plugins" \
      org.opencontainers.image.source="agent-monorepo" \
      org.opencontainers.image.version="${OCI_PRODUCT_VERSION}" \
      org.opencontainers.image.revision="${OCI_SOURCE_REVISION}" \
      org.opencontainers.image.created="${OCI_BUILD_TIMESTAMP}" \
      com.amadeus.release.provenance="amadeus-product-release-v1"

USER node
