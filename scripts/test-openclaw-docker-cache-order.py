from pathlib import Path

source = Path('infra/docker/casaos/openclaw/Dockerfile').read_text()
markers = [
    'FROM openclaw-base AS lab-deps',
    'RUN apt-get update',
    'ARG TARGETARCH',
    'busybox-static python3-pil',
    'FROM lab-deps AS lab-runtime',
    'COPY infra/docker/casaos/openclaw/ffmpeg-clean-env.sh',
    'COPY VERSION',
    'COPY plugins/amadeus/package.json',
    'npm install --omit=dev',
    'COPY plugins/amadeus/dist/index.js',
    'COPY scripts/openclaw-voice-*.mjs',
    'RUN node /tmp/patch-openclaw-channel-identity.mjs',
]
positions = [source.index(marker) for marker in markers]
assert positions == sorted(positions), 'keep OS layers before version, plugin and patch inputs'
assert source.count('COPY plugins/amadeus/package.json') == 1
assert source.count('RUN apt-get update') == 1
for forbidden in ('isnet', 'onnxruntime', 'fonts-wqy', 'fonts-arphic', 'python3-venv', 'openclaw/stickers'):
    assert forbidden not in source.lower(), f'sticker service dependency in Lab image: {forbidden}'
print('OPENCLAW_CACHE_ORDER=passed')
