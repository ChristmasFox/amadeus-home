import { normalizeState } from './devices.mjs';

export function createHomeAssistant({ origin, token, timeoutMs = 1500, fetcher = fetch }) {
  const url = new URL(origin);
  const privateHost = ['localhost', '127.0.0.1', '[::1]', 'host.docker.internal'].includes(url.hostname);
  if ((url.protocol !== 'https:' && !(url.protocol === 'http:' && privateHost))
    || url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
    throw new Error('HA origin must be HTTPS or a private host origin');
  }
  if (!token || /\s/.test(token)) throw new Error('HA bearer file is invalid');
  if (!Number.isInteger(timeoutMs) || timeoutMs < 50 || timeoutMs > 5000) throw new Error('HA timeout must be 50–5000 ms');

  function request(path, body) {
    return fetcher(new URL(path, url), {
      ...body,
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      signal: AbortSignal.timeout(timeoutMs),
      redirect: 'error',
    }).catch(() => null);
  }

  async function discard(response) {
    await response?.body?.cancel().catch(() => {});
  }

  async function humidity(entity) {
    const response = await request(`/api/states/${entity}`);
    if (response?.status !== 200) {
      await discard(response);
      return undefined;
    }
    const data = await response.json().catch(() => null);
    const value = typeof data?.state === 'string' && data.state.trim() ? Number(data.state) : NaN;
    return data?.entity_id === entity && Number.isFinite(value) && value >= 0 && value <= 100 ? value : undefined;
  }

  return {
    async ready() {
      const response = await request('/api/');
      await discard(response);
      return response?.status === 200;
    },
    async state(device, includeHumidity = false) {
      const { humidityEntity, playbackEntity } = device;
      const entity = playbackEntity ?? device.entity;
      const source = playbackEntity ? 'home_assistant' : device.source;
      if (!entity) return { status: 'unknown', source, reason: 'infrared_no_readback' };
      const [response, humidityValue] = await Promise.all([
        request(`/api/states/${entity}`),
        includeHumidity && humidityEntity ? humidity(humidityEntity) : undefined,
      ]);
      if (response?.status === 404) {
        await discard(response);
        return { status: 'unavailable', source, reason: 'entity_not_found' };
      }
      if (response?.status !== 200) {
        await discard(response);
        return { status: 'unknown', source, reason: 'state_read_failed' };
      }
      const data = await response.json().catch(() => null);
      if (data?.entity_id !== entity || typeof data.state !== 'string' || !/^[\p{L}\p{N} _-]{1,60}$/u.test(data.state)
        || (data.attributes !== undefined && (!data.attributes || typeof data.attributes !== 'object' || Array.isArray(data.attributes)))) {
        return { status: 'unknown', source, reason: 'invalid_state_response' };
      }
      const observedAt = new Date().toISOString();
      const sourceTime = Date.parse(data.last_updated);
      const lastUpdatedAt = Number.isFinite(sourceTime) ? new Date(sourceTime).toISOString() : undefined;
      const status = ['unknown', 'unavailable'].includes(data.state) ? 'unavailable' : 'available';
      const state = normalizeState(data);
      if (humidityValue !== undefined) state.humidity = humidityValue;
      return { status, source, observedAt, lastUpdatedAt, state };
    },
    async command({ path, data }) {
      const response = await request(`/api/services/${path}`, {
        method: 'POST',
        body: JSON.stringify(data),
      });
      await discard(response);
      if (response?.status === 200) return 'accepted';
      if ([400, 401, 403, 404, 405].includes(response?.status)) return 'rejected';
      return 'unknown';
    },
  };
}
