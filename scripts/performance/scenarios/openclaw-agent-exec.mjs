import { spawn } from 'node:child_process';

const configPath = process.env.AMADEUS_PERFORMANCE_OPENCLAW_CONFIG_PATH;
const stateDir = process.env.AMADEUS_PERFORMANCE_OPENCLAW_STATE_DIR;
const workspacePath = process.env.AMADEUS_PERFORMANCE_OPENCLAW_WORKSPACE;
const cliPath = process.env.AMADEUS_PERFORMANCE_OPENCLAW_CLI;
const modelRef = process.env.AMADEUS_PERFORMANCE_OPENCLAW_MODEL_REF ?? 'openai/gpt-6.1-terra';
const MODEL_TIMEOUT_SECONDS = 90;
const PROCESS_TIMEOUT_MS = 95_000;
const warmupIterations = Number(process.env.AMADEUS_PERFORMANCE_WARMUP_ITERATIONS ?? '0');
const measurementIterations = Number(process.env.AMADEUS_PERFORMANCE_MEASUREMENT_ITERATIONS ?? '1');
if (!Number.isSafeInteger(warmupIterations) || warmupIterations < 0 || warmupIterations > 20
  || !Number.isSafeInteger(measurementIterations) || measurementIterations < 1 || measurementIterations > 100) {
  throw new Error('performance_openclaw_iterations_invalid');
}
if (!configPath || !stateDir || !workspacePath || !cliPath || !process.env.OPENAI_API_KEY) {
  throw new Error('performance_openclaw_profile_unavailable');
}

function runOpenClaw() {
  return new Promise((resolve, reject) => {
    const child = spawn(cliPath, [
      'agent', 'exec',
      '--config', configPath,
      '--state-dir', stateDir,
      '--cwd', workspacePath,
      '--model', modelRef,
      '--thinking', 'low',
      '--code-mode', 'direct',
      '--timeout', String(MODEL_TIMEOUT_SECONDS),
      '--json',
      'Reply with the single word OK.',
    ], { cwd: workspacePath, env: process.env, stdio: ['ignore', 'pipe', 'ignore'] });
    const chunks = [];
    let bytes = 0;
    let settled = false;
    const finish = (error, result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) reject(error);
      else resolve(result);
    };
    const timer = setTimeout(() => {
      child.kill('SIGTERM');
      finish(new Error('performance_openclaw_exec_timeout'));
    }, PROCESS_TIMEOUT_MS);
    child.stdout.on('data', chunk => {
      bytes += chunk.byteLength;
      if (bytes > 2 * 1024 * 1024) {
        child.kill('SIGTERM');
        finish(new Error('performance_openclaw_exec_output_too_large'));
        return;
      }
      chunks.push(Buffer.from(chunk));
    });
    child.once('error', () => finish(new Error('performance_openclaw_exec_failed')));
    child.once('close', code => {
      if (settled) return;
      if (code !== 0) return finish(new Error('performance_openclaw_exec_failed'));
      let envelope;
      try { envelope = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch {
        return finish(new Error('performance_openclaw_exec_result_invalid'));
      }
      if (envelope?.ok !== true || envelope?.status !== 'ok' || typeof envelope.final !== 'string') {
        return finish(new Error('performance_openclaw_exec_result_invalid'));
      }
      finish(undefined, { resultBytes: Buffer.byteLength(envelope.final) });
    });
  });
}

export default {
  profile: 'fixed-model',
  warmupIterations,
  measurementIterations,
  environment: {
    fixtureId: 'openclaw-2026.9.4-agent-exec-synthetic-v2-timeout-90s',
    concurrency: 1,
    coldWarm: 'cold',
    networkProfile: 'darwin-seatbelt-proxy-only',
  },
  sourceFiles: ['scripts/performance/scenarios/openclaw-agent-exec.mjs'],
  scenarios: [{
    name: 'openclaw.fixed_profile_agent_exec',
    expectedModelRequests: 1,
    run: runOpenClaw,
  }],
};
