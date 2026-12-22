from pathlib import Path

source = Path('infra/docker/casaos/openclaw/Dockerfile').read_text()
markers = [
    'FROM openclaw-base AS lab-deps',
    'RUN apt-get update',
    'ARG TARGETARCH',
    'https://github.com/danielgatis/rembg/releases/download/',
    "isnet-anime.onnx' | sha256sum -c -",
    'python3-pil python3-venv fonts-wqy-zenhei',
    'COPY integrations/openclaw/stickers/requirements.txt',
    '/opt/amadeus/isnet/bin/pip install',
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
assert positions == sorted(positions), 'keep model, OS and Python layers before version, plugin and patch inputs'
assert source.count('COPY plugins/amadeus/package.json') == 1
assert source.count('RUN apt-get update') == 1
print('OPENCLAW_CACHE_ORDER=passed')
