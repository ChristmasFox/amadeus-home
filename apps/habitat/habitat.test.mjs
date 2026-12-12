import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { openCommandJournal } from './command-journal.mjs';
import { habitatControl } from './control.mjs';
import { loadDevices } from './devices.mjs';
import { createHomeAssistant } from './home-assistant.mjs';
import { createHabitatServer } from './server.mjs';

const deviceMap = {
  living_room_light: { entity: 'switch.fixture_lamp', source: 'xiaomi_cloud', actions: { turn_on: true, turn_off: true } },
  bedroom_ac: {
    entity: 'climate.fixture_ac',
    humidityEntity: 'sensor.fixture_humidity',
    source: 'midea_cloud',
    minTemperature: 17,
    maxTemperature: 28,
    actions: { turn_on: true, set_temperature: true, set_fan_mode: true, set_swing_mode: true, set_preset_mode: true },
  },
  living_room_ac: { source: 'infrared', actions: {
    turn_on: 'button.fixture_infrared', set_temperature: 'number.fixture_ir_temperature',
    fan_up: 'button.fixture_fan_up', fan_down: 'button.fixture_fan_down',
    temperature_up: 'button.fixture_temperature_up', temperature_down: 'button.fixture_temperature_down',
  } },
  apple_tv: { entity: 'media_player.fixture_tv', source: 'lan', actions: { wake: 'remote.fixture_tv' } },
  speaker_s12: { entity: 'media_player.fixture_speaker', source: 'lan', actions: { set_volume: true, set_muted: true } },
  speaker_pro: { entity: 'media_player.fixture_speaker_pro', source: 'xiaomi_cloud', actions: {
    play: true, pause: true, wake: 'button.fixture_speaker_wake', sleep: 'switch.fixture_speaker_sleep',
  } },
};
const serviceToken = 'fixture-service-only';
const haToken = 'fixture-ha-only';

async function listen(server) {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${server.address().port}`;
}

async function fixture(t, { apply = true, commandStatus = 200, ready = true, speakerPlayback = false, playbackDelayMs = 0 } = {}) {
  const path = mkdtempSync(join(tmpdir(), 'habitat-test-'));
  const journal = openCommandJournal(join(path, 'journal.sqlite'));
  const commands = [];
  const state = new Map([
    ['switch.fixture_lamp', { state: 'off', attributes: { friendly_name: 'private_fixture_name' } }],
    ['climate.fixture_ac', { state: 'cool', attributes: { temperature: 26, current_temperature: 25.1, preset_mode: 'none' } }],
    ['media_player.fixture_speaker_pro', { state: 'playing', attributes: {} }],
    ['media_player.fixture_speaker_playback', { state: 'playing', attributes: {} }],
    ['sensor.fixture_humidity', { state: '48', attributes: { unit_of_measurement: '%' } }],
  ]);
  const haServer = createServer(async (request, response) => {
    assert.equal(request.headers.authorization, `Bearer ${haToken}`);
    if (request.url === '/api/') {
      response.writeHead(ready ? 200 : 503).end();
      return;
    }
    if (request.method === 'POST') {
      const data = JSON.parse(await new Response(request).text());
      commands.push([request.url, data]);
      if (apply && request.url === '/api/services/switch/turn_on') {
        state.get(data.entity_id).state = 'on';
      }
      if (apply && request.url === '/api/services/switch/turn_off') {
        state.get(data.entity_id).state = 'off';
      }
      if (apply && data.entity_id === 'climate.fixture_ac') {
        for (const field of ['fan_mode', 'swing_mode', 'preset_mode']) {
          if (request.url === '/api/services/climate/set_' + field) {
            state.get(data.entity_id).attributes[field] = data[field];
          }
        }
      }
      if (apply && data.entity_id === 'media_player.fixture_speaker_playback') {
        const changed = () => { state.get(data.entity_id).state = request.url.endsWith('media_pause') ? 'idle' : 'playing'; };
        if (playbackDelayMs) setTimeout(changed, playbackDelayMs);
        else changed();
      }
      response.writeHead(commandStatus).end();
      return;
    }
    const entity = request.url.slice('/api/states/'.length);
    const value = state.get(entity);
    if (!value) response.writeHead(404).end();
    else response.end(JSON.stringify({ entity_id: entity, last_updated: '2026-01-01T00:00:00Z', ...value }));
  });
  const ha = createHomeAssistant({ origin: await listen(haServer), token: haToken });
  const control = habitatControl({ devices: loadDevices(speakerPlayback ? {
    ...deviceMap, speaker_pro: { ...deviceMap.speaker_pro, playbackEntity: 'media_player.fixture_speaker_playback' },
  } : deviceMap), ha, journal, settleMs: 0 });
  const server = createHabitatServer({ token: serviceToken, control, ha });
  const origin = await listen(server);
  t.after(async () => {
    await Promise.all([haServer, server].map((target) => new Promise((resolve) => target.close(resolve))));
    journal.close();
    rmSync(path, { recursive: true, force: true });
  });

  function post(operation, body, bearer = serviceToken) {
    return fetch(`${origin}/v1/${operation}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${bearer}` },
      body: JSON.stringify(body),
    });
  }
  const command = (device, action, requestId, value) => post('command', { device, action, requestId, value })
    .then((response) => response.json());
  return { state, commands, origin, command, post };
}

test('private API returns device state and separate humidity without exposing entity identifiers', async (t) => {
  const app = await fixture(t);
  const invalid = await app.post('status', { device: 'bedroom_ac' }, 'invalid-token');
  assert.equal(invalid.status, 401);
  await invalid.arrayBuffer();
  const malformed = await app.post('status', { device: 'bedroom_ac', url: '/arbitrary' });
  assert.equal(malformed.status, 400);
  await malformed.arrayBuffer();
  const output = await app.post('status', { device: 'bedroom_ac' }).then((r) => r.json());
  assert.equal(output.status, 'available');
  assert.equal(output.source, 'midea_cloud');
  assert.deepEqual(output.state, { state: 'cool', mode: 'cool', power: true, temperature: 26, currentTemperature: 25.1, humidity: 48, presetMode: 'none' });
  assert.equal(output.lastUpdatedAt, '2026-01-01T00:00:00.000Z');
  assert.equal((await app.post('status', { device: 'living_room_ac' }).then((r) => r.json())).reason, 'infrared_no_readback');
  assert.equal((await app.post('status', { device: 'bedroom_ac' }).then((r) => r.json())).device, 'bedroom_ac');
  const metrics = await fetch(app.origin + '/metrics').then((r) => r.text());
  assert.match(metrics, /habitat_ha_ready 1/);
  assert.match(metrics, /habitat_requests_total\{operation="status",result="available"\} 2/);
  assert.match(metrics, /habitat_request_duration_seconds_count\{operation="status"\} 4/);
  assert.doesNotMatch(metrics, /fixture_(?:ac|lamp)|bedroom_ac|private_fixture_name/);
});

test('bedroom climate options use explicit HA services and confirm matching readback', async (t) => {
  const app = await fixture(t);
  const settings = [
    ['fan_mode', 'fanMode', 'high'],
    ['swing_mode', 'swingMode', 'both'],
    ['preset_mode', 'presetMode', 'eco'],
  ];
  for (const [attribute, field, value] of settings) {
    const action = 'set_' + attribute;
    const result = await app.command('bedroom_ac', action, 'test-' + action, value);
    assert.equal(result.status, 'confirmed');
    assert.equal(result.state[field], value);
    assert.deepEqual(app.commands.at(-1), ['/api/services/climate/' + action, {
      entity_id: 'climate.fixture_ac', [attribute]: value,
    }]);
  }
  assert.equal((await app.command('bedroom_ac', 'set_swing_mode', 'bad-swing-mode', 'eco')).reason, 'invalid_value');
  assert.equal((await app.command('living_room_ac', 'set_fan_mode', 'wrong-device', 'high')).reason, 'unsupported_action');
  assert.equal(app.commands.length, settings.length);
});

test('relative infrared controls press the mapped button once without promising device readback', async (t) => {
  const app = await fixture(t);
  for (const action of ['fan_up', 'fan_down', 'temperature_up', 'temperature_down']) {
    const result = await app.command('living_room_ac', action, 'ir-' + action);
    assert.equal(result.status, 'accepted');
    assert.equal(result.reason, 'no_readback');
    assert.deepEqual(app.commands.at(-1), ['/api/services/button/press', { entity_id: 'button.fixture_' + action }]);
  }
  assert.equal((await app.command('living_room_ac', 'set_temperature', 'ir-half-deg', 24.5)).reason, 'invalid_value');
  assert.equal((await app.command('living_room_ac', 'fan_up', 'ir-unknown-count', 2)).reason, 'invalid_value');
  assert.equal(app.commands.length, 4);
});

test('Xiaomi cloud speaker play and pause send HA media commands without claiming a playback state', async (t) => {
  const app = await fixture(t);
  for (const action of ['play', 'pause']) {
    const result = await app.command('speaker_pro', action, 'speaker-' + action);
    assert.equal(result.status, 'accepted');
    assert.equal(result.reason, 'no_readback');
    assert.deepEqual(app.commands.at(-1), ['/api/services/media_player/media_' + action, { entity_id: 'media_player.fixture_speaker_pro' }]);
  }
});

test('speaker proxy confirms pause and resume from the live entity despite stale cloud playback state', async (t) => {
  const app = await fixture(t, { speakerPlayback: true, playbackDelayMs: 60 });
  const paused = await app.command('speaker_pro', 'pause', 'speaker-proxy-pause');
  assert.equal(paused.status, 'confirmed');
  assert.equal(paused.state.state, 'idle');
  assert.equal(app.state.get('media_player.fixture_speaker_pro').state, 'playing');
  const status = await app.post('status', { device: 'speaker_pro' }).then((r) => r.json());
  assert.equal(status.state.state, 'idle');
  assert.equal(status.source, 'home_assistant');

  const playing = await app.command('speaker_pro', 'play', 'speaker-proxy-resume');
  assert.equal(playing.status, 'confirmed');
  assert.equal(playing.state.state, 'playing');
  assert.deepEqual(app.commands.map(([path, { entity_id }]) => [path, entity_id]), [
    ['/api/services/media_player/media_pause', 'media_player.fixture_speaker_playback'],
    ['/api/services/media_player/media_play', 'media_player.fixture_speaker_playback'],
  ]);
});

test('switching active bedroom presets clears and confirms the old one before applying the new one', async (t) => {
  const app = await fixture(t);
  const state = app.state.get('climate.fixture_ac');
  state.attributes.preset_mode = 'eco';
  const result = await app.command('bedroom_ac', 'set_preset_mode', 'eco-to-comfort', 'comfort');
  assert.equal(result.status, 'confirmed');
  assert.equal(result.state.presetMode, 'comfort');
  assert.deepEqual(app.commands.map(([, data]) => data.preset_mode), ['none', 'comfort']);

  const stalled = await fixture(t, { apply: false });
  stalled.state.get('climate.fixture_ac').attributes.preset_mode = 'eco';
  const response = await stalled.command('bedroom_ac', 'set_preset_mode', 'eco-to-boost', 'boost');
  assert.equal(response.status, 'accepted');
  assert.equal(response.reason, 'preset_transition_incomplete');
  assert.deepEqual(stalled.commands.map(([, data]) => data.preset_mode), ['none']);
});

test('rejects unsupported devices, values and actions before HA write; deduplicates and confirms', async (t) => {
  const app = await fixture(t);
  assert.equal((await app.command('unknown_device', 'turn_on', 'fixture-01')).reason, 'unknown_device');
  assert.equal((await app.command('bedroom_ac', 'set_temperature', 'fixture-02', 999)).reason, 'invalid_value');
  assert.equal((await app.command('speaker_s12', 'set_muted', 'fixture-03', 'yes')).reason, 'invalid_value');
  assert.equal((await app.command('bedroom_ac', 'set_raw_url', 'fixture-04', '/api/config')).reason, 'unsupported_action');
  assert.deepEqual(app.commands, []);

  const [first, replay] = await Promise.all([
    app.command('living_room_light', 'turn_on', 'replay-key'),
    app.command('living_room_light', 'turn_on', 'replay-key'),
  ]);
  assert.deepEqual(first, replay);
  assert.equal(first.status, 'confirmed');
  assert.deepEqual(app.commands, [['/api/services/switch/turn_on', { entity_id: 'switch.fixture_lamp' }]]);
  assert.equal((await app.command('living_room_light', 'turn_off', 'replay-key')).reason, 'request_id_conflict');
  assert.equal(app.commands.length, 1);
});

test('infrared and Apple TV never present acceptance as confirmed power; stale readback remains accepted', async (t) => {
  const app = await fixture(t, { apply: false });
  assert.equal((await app.command('living_room_ac', 'turn_on', 'fixture-ir')).status, 'accepted');
  assert.equal((await app.command('apple_tv', 'wake', 'fixture-tv')).status, 'accepted');
  const stale = await app.command('living_room_light', 'turn_on', 'stale-state');
  assert.equal(stale.status, 'accepted');
  assert.equal(stale.reason, 'target_not_confirmed');
  assert.equal(stale.state.state, 'off');
  assert.deepEqual(app.commands, [
    ['/api/services/button/press', { entity_id: 'button.fixture_infrared' }],
    ['/api/services/remote/send_command', { entity_id: 'remote.fixture_tv', command: 'wakeup' }],
    ['/api/services/switch/turn_on', { entity_id: 'switch.fixture_lamp' }],
  ]);
});

test('uncertain service receipt can be confirmed by readback and dependency failure fails readiness', async (t) => {
  const app = await fixture(t, { commandStatus: 503, ready: false });
  const health = await fetch(app.origin + '/healthz');
  assert.equal(health.status, 503);
  await health.arrayBuffer();
  assert.equal((await app.command('living_room_light', 'turn_on', 'uncertain-01')).status, 'confirmed');
  assert.equal((await app.command('apple_tv', 'wake', 'uncertain-02')).status, 'unknown');
});

test('interrupted durable writes reconcile rather than dispatching again', async (t) => {
  const path = mkdtempSync(join(tmpdir(), 'habitat-interrupt-'));
  const file = join(path, 'journal.sqlite');
  const fingerprint = JSON.stringify(['living_room_light', 'turn_on', undefined]);
  let journal = openCommandJournal(file);
  for (const requestId of ['already-executed', 'unknown-outcome']) journal.claim(requestId, fingerprint);
  journal.close();
  journal = openCommandJournal(file);
  t.after(() => {
    journal.close();
    rmSync(path, { recursive: true, force: true });
  });
  let state = 'on';
  const ha = {
    state: async () => ({ status: 'available', state: { state, power: state === 'on' } }),
    command: async () => assert.fail('an interrupted command must not resend'),
  };
  const control = habitatControl({ devices: loadDevices(deviceMap), ha, journal });
  assert.equal((await control.command({
    device: 'living_room_light', action: 'turn_on', requestId: 'already-executed',
  })).status, 'confirmed');
  state = 'off';
  assert.equal((await control.command({
    device: 'living_room_light', action: 'turn_on', requestId: 'unknown-outcome',
  })).reason, 'interrupted_command');
});

test('expired or canceled requests cannot dispatch an appliance write', async (t) => {
  const journal = openCommandJournal(':memory:');
  t.after(() => journal.close());
  const control = habitatControl({
    devices: loadDevices(deviceMap),
    ha: { command: async () => assert.fail('an expired or canceled request must not dispatch') },
    journal,
  });
  const input = { device: 'living_room_ac', action: 'turn_on', requestId: 'expired-request' };
  assert.equal((await control.command(input, { deadline: Date.now() - 500 })).reason, 'request_expired');
  const signal = AbortSignal.abort();
  assert.equal((await control.command({ ...input, requestId: 'cancel-request' }, { signal })).reason, 'request_expired');
});

test('configuration refuses arbitrary Home Assistant targets and general URLs', () => {
  assert.throws(() => loadDevices({ stranger: { entity: 'camera.fixture', source: 'lan', actions: {} } }), /Invalid device definition/);
  assert.throws(() => loadDevices({ ...deviceMap, apple_tv: {
    ...deviceMap.apple_tv, actions: { wake: 'switch.unrelated_fixture' },
  } }), /Invalid action target/);
  assert.throws(() => createHomeAssistant({ origin: 'http://example.org', token: haToken }), /private host origin/);
});
