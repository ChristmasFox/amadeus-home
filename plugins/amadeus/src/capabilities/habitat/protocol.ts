import { createHash } from 'node:crypto';
import { open } from 'node:fs/promises';
import { Type } from 'typebox';

const power = ['turn_on', 'turn_off'];
const climate = [...power, 'set_temperature', 'set_mode'];
const climateOptions = {
  set_fan_mode: ['silent', 'low', 'medium', 'high', 'full', 'auto'],
  set_swing_mode: ['off', 'both', 'horizontal', 'vertical'],
  set_preset_mode: ['none', 'eco', 'comfort', 'boost'],
};
export const devices = {
  living_room_light: power,
  wall_switch_right: power,
  bedside_lamp: [...power, 'set_brightness'],
  bedroom_ac: [...climate, ...Object.keys(climateOptions)],
  living_room_ac: [...climate, 'temperature_up', 'temperature_down', 'fan_up', 'fan_down'],
  apple_tv: ['wake', 'sleep', 'play', 'pause'],
  speaker_s12: ['play', 'pause', 'set_volume', 'set_muted'],
  speaker_pro: ['wake', 'sleep'],
} as const;

const actions = [...new Set(Object.values(devices).flat())];
const modes = ['cool', 'heat', 'fan_only', 'dry', 'auto'];
const optionValues = [...new Set([...modes, ...Object.values(climateOptions).flat()])];
const deviceSchema = Type.Union(Object.keys(devices).map((device) => Type.Literal(device)));
export const statusSchema = Type.Object({ device: deviceSchema }, { additionalProperties: false });
export const commandSchema = Type.Object({
  device: deviceSchema,
  action: Type.Union(actions.map((action) => Type.Literal(action))),
  value: Type.Optional(Type.Union([Type.Number(), Type.Boolean(), Type.Union(optionValues.map((mode) => Type.Literal(mode)))])),
}, { additionalProperties: false });

export type Device = keyof typeof devices;
type Value = number | boolean | string;
export type HabitatRequest = { device: Device; action?: string; value?: Value };

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined;
}

export function parseRequest(input: unknown, command: boolean): HabitatRequest | undefined {
  const data = record(input);
  if (!data || typeof data.device !== 'string' || !Object.hasOwn(devices, data.device)) return;
  const device = data.device as Device;
  const keys = Object.keys(data);
  if (!command) return keys.length === 1 ? { device } : undefined;
  if (keys.some((key) => key !== 'device' && key !== 'action' && key !== 'value')) return;
  const { action, value } = data;
  if (typeof action !== 'string' || !devices[device].some((allowed) => allowed === action)) return;
  switch (action) {
    case 'turn_on':
    case 'turn_off': {
      const enabled = action === 'turn_on';
      // OpenClaw applies the numeric branch of the argument union first.
      return value === undefined || value === enabled || value === Number(enabled) ? { device, action } : undefined;
    }
    case 'set_brightness':
    case 'set_volume':
      return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 100 ? { device, action, value } : undefined;
    case 'set_temperature':
      return typeof value === 'number' && Number.isInteger(value * (device === 'living_room_ac' ? 1 : 2)) && value >= 10 && value <= 35 ? { device, action, value } : undefined;
    case 'set_mode':
      return typeof value === 'string' && modes.includes(value) ? { device, action, value } : undefined;
    case 'set_fan_mode':
    case 'set_swing_mode':
    case 'set_preset_mode':
      return typeof value === 'string' && climateOptions[action].includes(value) ? { device, action, value } : undefined;
    case 'set_muted':
      if (typeof value === 'boolean') return { device, action, value };
      return value === 0 || value === 1 ? { device, action, value: value === 1 } : undefined;
    default:
      return value === undefined ? { device, action } : undefined;
  }
}

export function requestId(sessionKey: string, messageId: string, request: HabitatRequest): string {
  return createHash('sha256').update(JSON.stringify([sessionKey, messageId, request])).digest('hex');
}

export async function readPrivateToken(path: string): Promise<string | undefined> {
  const file = await open(path).catch(() => undefined);
  if (!file) return;
  try {
    const info = await file.stat();
    if (!info.isFile() || info.size < 32 || info.size > 512 || (info.mode & 0o077) !== 0) return;
    const value = (await file.readFile('utf8')).trim();
    return /^[\w.+/=-]{32,256}$/u.test(value) ? value : undefined;
  } finally {
    await file.close();
  }
}

const readStatuses = ['available', 'unavailable', 'unknown', 'rejected'];
const writeStatuses = ['confirmed', 'accepted', 'unknown', 'rejected'];
const sources = ['home_assistant', 'midea_cloud', 'xiaomi_cloud', 'infrared', 'lan'];
const states = ['on', 'off', 'playing', 'paused', 'idle', 'standby', 'buffering', 'unknown', 'unavailable', ...modes];

function responseFor(input: unknown, request: HabitatRequest): Record<string, unknown> {
  const data = record(input);
  const unknown = { status: 'unknown', device: request.device };
  if (!data || data.device !== request.device || typeof data.status !== 'string') return unknown;
  if (!(request.action ? writeStatuses : readStatuses).includes(data.status)) return unknown;
  const result: Record<string, unknown> = { status: data.status, device: request.device };
  if (typeof data.source === 'string' && sources.includes(data.source)) result.source = data.source;
  if (typeof data.observedAt === 'string' && /^\d{4}-\d\d-\d\dT[\d:.]+Z$/u.test(data.observedAt)) result.observedAt = data.observedAt;
  const state = record(data.state);
  if (!state) return result;
  const projected: Record<string, unknown> = {};
  for (const key of ['brightness', 'temperature', 'currentTemperature', 'humidity', 'volume']) {
    if (typeof state[key] === 'number' && Number.isFinite(state[key])) projected[key] = state[key];
  }
  for (const key of ['power', 'muted']) {
    if (typeof state[key] === 'boolean') projected[key] = state[key];
  }
  if (typeof state.state === 'string' && states.includes(state.state)) projected.state = state.state;
  if (typeof state.mode === 'string' && modes.includes(state.mode)) projected.mode = state.mode;
  const climateReadback = {
    fanMode: climateOptions.set_fan_mode,
    swingMode: climateOptions.set_swing_mode,
    presetMode: climateOptions.set_preset_mode,
    hvacAction: ['off', 'heating', 'cooling', 'drying', 'fan', 'idle', 'defrosting'],
  };
  if (request.device === 'bedroom_ac') {
    for (const [key, values] of Object.entries(climateReadback)) {
      if (typeof state[key] === 'string' && values.includes(state[key])) projected[key] = state[key];
    }
  }
  return { ...result, state: projected };
}

export function habitatBaseUrl(configured: string): URL {
  const url = new URL(configured);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
    throw new Error('Invalid Habitat service origin');
  }
  return url;
}

export async function callHabitat(input: {
  url: URL;
  token: string;
  request: HabitatRequest;
  requestId: string;
  signal?: AbortSignal | undefined;
  fetch?: typeof fetch;
}): Promise<Record<string, unknown>> {
  const { request } = input;
  try {
    const timeout = AbortSignal.timeout(9000);
    const response = await (input.fetch ?? fetch)(new URL(request.action ? '/v1/command' : '/v1/status', input.url), {
      method: 'POST',
      headers: { Authorization: `Bearer ${input.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(request.action ? { ...request, requestId: input.requestId } : request),
      redirect: 'error',
      signal: input.signal ? AbortSignal.any([input.signal, timeout]) : timeout,
    });
    if (response.ok || response.status === 422 || response.status === 400 || response.status === 409) {
      return responseFor(await response.json(), request);
    }
  } catch {
    // A lost response does not imply the service failed to act.
  }
  return { status: 'unknown', device: request.device };
}
