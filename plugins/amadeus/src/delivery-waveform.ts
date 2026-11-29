import { spawn } from 'node:child_process';

/** Decode locally, then summarize audio into the 64 amplitude bins used by WhatsApp. */
export async function opusWaveform(audio: Buffer): Promise<Uint8Array | undefined> {
  return await new Promise((resolve) => {
    const child = spawn('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-nostdin', '-i', 'pipe:0', '-ac', '1', '-ar', '8000', '-f', 's16le', 'pipe:1'], { stdio: ['pipe', 'pipe', 'ignore'] });
    const chunks: Buffer[] = [];
    let bytes = 0;
    let settled = false;
    const finish = (value?: Uint8Array) => { if (settled) return; settled = true; clearTimeout(timer); resolve(value); };
    const timer = setTimeout(() => { child.kill('SIGKILL'); finish(); }, 10_000);
    child.on('error', () => finish());
    child.stdin.on('error', () => {});
    child.stdout.on('data', (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes > 8 * 1024 * 1024) { child.kill('SIGKILL'); finish(); return; }
      chunks.push(chunk);
    });
    child.on('close', (code) => {
      if (code !== 0 || bytes < 128) return finish();
      const pcm = Buffer.concat(chunks); const count = Math.floor(pcm.length / 2);
      const bins = Array.from({ length: 64 }, (_, i) => {
        const start = Math.floor(i * count / 64), end = Math.floor((i + 1) * count / 64);
        let sum = 0; for (let j = start; j < end; j++) sum += Math.abs(pcm.readInt16LE(j * 2));
        return sum / Math.max(1, end - start);
      });
      const peak = Math.max(...bins);
      finish(Uint8Array.from(bins, value => peak ? Math.round(value * 100 / peak) : 0));
    });
    child.stdin.end(audio);
  });
}
