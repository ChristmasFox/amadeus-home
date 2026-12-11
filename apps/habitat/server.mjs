import { createHash, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { pathToFileURL } from 'node:url';
import { openCommandJournal } from './command-journal.mjs';
import { habitatControl } from './control.mjs';
import { loadDevices } from './devices.mjs';
import { createHomeAssistant } from './home-assistant.mjs';

const buckets = [0.05, 0.1, 0.25, 0.5, 1, 2, 3, 5, 10];
const results = ['available', 'unavailable', 'confirmed', 'accepted', 'unknown', 'rejected', 'error'];
const maxBodyBytes = 8192;

function payload(response, code, data, content = 'application/json; charset=utf-8') {
  response.writeHead(code, { 'content-type': content, 'cache-control': 'no-store' });
  response.end(content.startsWith('application/json') ? JSON.stringify(data) : data);
}

function digest(value) {
  return createHash('sha256').update(value).digest();
}

async function readBody(request) {
  if (request.headers['content-type']?.split(';', 1)[0] !== 'application/json') return null;
  if (Number(request.headers['content-length']) > maxBodyBytes) return null;
  let length = 0;
  const chunks = [];
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    length += chunk.length;
    if (length > maxBodyBytes) return null;
    chunks.push(chunk);
  }
  try {
    const value = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

function validBody(body, command) {
  if (!body || typeof body.device !== 'string' || !/^[a-z0-9_]{1,64}$/.test(body.device)) return false;
  if (command) {
    return Object.keys(body).every((key) => ['device', 'action', 'value', 'requestId'].includes(key))
      && typeof body.requestId === 'string' && /^[A-Za-z0-9_.:-]{8,160}$/.test(body.requestId)
      && typeof body.action === 'string' && /^[a-z0-9_]{1,32}$/.test(body.action);
  }
  return Object.keys(body).length === 1;
}

function probes(ha) {
  let health = false;
  let lastCheck = 0;
  let probe;
  const cells = new Map(['status', 'command', 'devices'].map((operation) => [
    operation, { counts: new Map(results.map((result) => [result, 0])), buckets: buckets.map(() => 0), seconds: 0 },
  ]));

  return {
    async ready() {
      if (!probe && Date.now() - lastCheck >= 2000) {
        probe = ha.ready().then((value) => { health = value; }).catch(() => { health = false; }).finally(() => {
          lastCheck = Date.now();
          probe = undefined;
        });
      }
      await probe;
      return health;
    },
    record(operation, result, duration) {
      const cell = cells.get(operation);
      cell.counts.set(result, cell.counts.get(result) + 1);
      cell.seconds += duration;
      for (const [index, limit] of buckets.entries()) {
        if (duration <= limit) cell.buckets[index] += 1;
      }
    },
    metrics() {
      const lines = [
        '# TYPE habitat_ha_ready gauge',
        `habitat_ha_ready ${Number(health)}`,
        '# TYPE habitat_requests_total counter',
      ];
      for (const [operation, cell] of cells) {
        for (const [result, count] of cell.counts) {
          lines.push(`habitat_requests_total{operation="${operation}",result="${result}"} ${count}`);
        }
      }
      lines.push('# TYPE habitat_request_duration_seconds histogram');
      for (const [operation, cell] of cells) {
        const metric = 'habitat_request_duration_seconds';
        const count = [...cell.counts.values()].reduce((sum, value) => sum + value, 0);
        for (const [index, limit] of buckets.entries()) {
          lines.push(`${metric}_bucket{operation="${operation}",le="${limit}"} ${cell.buckets[index]}`);
        }
        lines.push(`${metric}_bucket{operation="${operation}",le="+Inf"} ${count}`);
        lines.push(`${metric}_sum{operation="${operation}"} ${cell.seconds}`);
        lines.push(`${metric}_count{operation="${operation}"} ${count}`);
      }
      return `${lines.join('\n')}\n`;
    },
  };
}

export function createHabitatServer({ token, control, ha }) {
  if (!token || /\s/.test(token)) throw new Error('Habitat service bearer file is invalid');
  const authorization = digest(`Bearer ${token}`);
  const monitoring = probes(ha);
  async function handle(request, response) {
    const { method, url } = request;
    if (method === 'GET' && url === '/healthz') {
      const ready = await monitoring.ready();
      payload(response, ready ? 200 : 503, { status: ready ? 'ready' : 'degraded' });
      return;
    }
    if (method === 'GET' && url === '/metrics') {
      await monitoring.ready();
      payload(response, 200, monitoring.metrics(), 'text/plain; version=0.0.4; charset=utf-8');
      return;
    }

    const operation = method === 'GET' && url === '/v1/devices' ? 'devices'
      : method === 'POST' && url === '/v1/status' ? 'status'
        : method === 'POST' && url === '/v1/command' ? 'command' : undefined;
    if (!operation) {
      payload(response, 404, { status: 'rejected', reason: 'unknown_endpoint' });
      return;
    }
    if (!timingSafeEqual(digest(request.headers.authorization ?? ''), authorization)) {
      payload(response, 401, { status: 'rejected', reason: 'unauthorized' });
      return;
    }

    const started = performance.now();
    const receivedAt = Date.now();
    let result = 'error';
    try {
      if (operation === 'devices') {
        result = 'available';
        payload(response, 200, { devices: control.devices() });
        return;
      }
      const body = await readBody(request);
      if (!validBody(body, operation === 'command')) {
        result = 'rejected';
        payload(response, 400, { status: result, reason: 'invalid_request' });
        return;
      }
      const deadline = receivedAt + (body.action === 'set_preset_mode' ? 7000 : 4500);
      const cancellation = new AbortController();
      response.once('close', () => cancellation.abort());
      const output = operation === 'command'
        ? await control.command(body, { signal: cancellation.signal, deadline })
        : await control.status(body.device);
      result = output.status;
      payload(response, 200, output);
    } finally {
      monitoring.record(operation, result, (performance.now() - started) / 1000);
    }
  }

  return createServer({ requestTimeout: 8000, headersTimeout: 5000, maxHeaderSize: 4096 }, (request, response) => {
    handle(request, response).catch(() => {
      if (!response.headersSent) payload(response, 500, { status: 'unknown', reason: 'service_error' });
      else response.destroy();
    });
  });
}

function start() {
  process.umask(0o077);
  const env = process.env;
  const contents = (name) => readFileSync(env[name], 'utf8').trim();
  const token = contents('HABITAT_SERVICE_TOKEN_FILE');
  const haToken = contents('HABITAT_HA_TOKEN_FILE');
  if (token === haToken) throw new Error('HA and Habitat bearer tokens must be distinct');

  const devices = loadDevices(JSON.parse(contents('HABITAT_DEVICES_FILE')));
  const ha = createHomeAssistant({ origin: env.HABITAT_HA_API_ORIGIN, token: haToken });
  const journal = openCommandJournal(env.HABITAT_JOURNAL_FILE);
  const server = createHabitatServer({ token, ha, control: habitatControl({ devices, ha, journal }) });
  server.listen(Number(env.HABITAT_PORT ?? 18812), env.HABITAT_BIND ?? '127.0.0.1');
  server.once('close', () => journal.close());
  process.once('SIGTERM', () => server.close());
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    start();
  } catch {
    // Never emit a configuration file, credential, or target to the service log.
    console.error('Habitat cannot start. Check the mounted configuration, secrets, and journal.');
    process.exitCode = 1;
  }
}
