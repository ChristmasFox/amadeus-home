import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { AnyAgentTool, OpenClawPluginApi, OpenClawPluginToolContext } from 'openclaw/plugin-sdk/core';
import { householdIntent, registerHabitat } from '../src/capabilities/habitat/register.js';
import { livingRoomClassifier, parseClimateIntent } from '../src/capabilities/habitat/climate-intent.js';
import { parseRequest } from '../src/capabilities/habitat/protocol.js';

test('Habitat recognizes device aliases, explicit controls, ambiguous choices, and temperature follow-up', () => {
  assert.deepEqual(householdIntent('暂停 S12 音箱'), { devices: ['speaker_pro'], writable: true });
  assert.equal(parseRequest({ device: 'speaker_s12', action: 'play' }, true), undefined);
  assert.deepEqual(householdIntent('客厅灯现在开着吗'), { devices: ['living_room_light'], writable: false });
  assert.deepEqual(householdIntent('把卧室冷锋开到 26℃'), { devices: ['bedroom_ac'], writable: true });
  assert.deepEqual(householdIntent('关掉客厅灯，同时暂停 Apple TV'), { devices: ['living_room_light', 'apple_tv'], writable: true });
  assert.deepEqual(householdIntent('开空调'), { devices: [], writable: true });
  assert.deepEqual(householdIntent('调到 27℃', 'bedroom_ac'), { devices: ['bedroom_ac'], writable: true });
  assert.deepEqual(householdIntent('调到 27℃'), { devices: [], writable: true });
  assert.deepEqual(householdIntent('那再调高一点。', 'bedroom_ac'), { devices: ['bedroom_ac'], writable: false, temperatureDirection: '高' });
  assert.deepEqual(householdIntent('调低一点', 'living_room_light'), { devices: [], writable: false, temperatureDirection: '低' });
  assert.deepEqual(householdIntent('打开吧', 'living_room_light'), { devices: ['living_room_light'], writable: true, powerAction: 'turn_on' });
  assert.deepEqual(householdIntent('打开吧'), { devices: [], writable: false });
  assert.deepEqual(householdIntent('打开吧', 'apple_tv'), { devices: [], writable: false });
  assert.equal(householdIntent('翻译：把卧室冷锋开到 26℃'), undefined);
  assert.equal(householdIntent('帮我查一下服务器状态'), undefined);
  for (const [action, value] of [['turn_on', true], ['turn_off', false]] as const) {
    const power = { device: 'living_room_light', action };
    assert.deepEqual(parseRequest({ ...power, value }, true), power);
    assert.equal(parseRequest({ ...power, value: !value }, true), undefined);
    assert.deepEqual(parseRequest({ ...power, value: Number(value) }, true), power);
    assert.equal(parseRequest({ ...power, value: Number(!value) }, true), undefined);
    assert.equal(parseRequest({ ...power, value: 2 }, true), undefined);
  }
  assert.deepEqual(parseRequest({ device: 'speaker_pro', action: 'set_muted', value: 1 }, true),
    { device: 'speaker_pro', action: 'set_muted', value: true });
  assert.deepEqual(parseRequest({ device: 'speaker_pro', action: 'set_volume', value: 1 }, true),
    { device: 'speaker_pro', action: 'set_volume', value: 1 });
  for (const input of [
    { device: 'light.original_entity', action: 'turn_on' },
    { device: 'living_room_light', action: 'turn_on', requestId: 'model-supplied' },
    { device: 'speaker_pro', action: 'set_volume', value: 101 },
    { device: 'bedroom_ac', action: 'set_temperature', value: 24.2 },
    { device: 'apple_tv', action: 'set_temperature', value: 25 },
    { device: 'bedroom_ac', action: 'set_mode', value: 'unsupported' },
  ]) assert.equal(parseRequest(input, true), undefined);
});

test('bedroom intent accepts a bounded plan and rejects model output that would widen the scope', () => {
  assert.deepEqual(parseClimateIntent('{"kind":"command","commands":[{"action":"set_mode","value":"heat"},{"action":"set_temperature","value":26.5}]}'), {
    kind: 'command',
    commands: [{ device: 'bedroom_ac', action: 'set_mode', value: 'heat' }, { device: 'bedroom_ac', action: 'set_temperature', value: 26.5 }],
  });
  assert.deepEqual(parseClimateIntent('{"kind":"adjust_temperature","delta":-1.5}'), { kind: 'adjust_temperature', delta: -1.5 });
  assert.deepEqual(parseClimateIntent('{"kind":"command","commands":[{"action":"fan_up"},{"action":"temperature_down"}]}', 'living_room_ac'), {
    kind: 'command', commands: [{ device: 'living_room_ac', action: 'fan_up' }, { device: 'living_room_ac', action: 'temperature_down' }],
  });
  assert.deepEqual(parseClimateIntent('{"kind":"command","commands":[{"action":"set_temperature","value":24.5}]}', 'living_room_ac'), { kind: 'unavailable' });
  assert.deepEqual(parseClimateIntent('{"kind":"command","commands":[{"action":"set_fan_mode","value":"high"}]}', 'living_room_ac'), { kind: 'unavailable' });

  for (const invalid of [
    '{"kind":"command","commands":[{"device":"living_room_light","action":"turn_on"}]}',
    '{"kind":"command","commands":[{"action":"set_temperature","value":31}]}',
    '{"kind":"command","commands":[{"action":"set_mode","value":"heat"},{"action":"set_mode","value":"cool"}]}',
    '{"kind":"command","commands":[{"action":"set_preset_mode","value":"horizontal"}]}',
    '{"kind":"command","commands":[{"action":"turn_off","value":0}]}',
  ]) assert.deepEqual(parseClimateIntent(invalid), { kind: 'unavailable' });
});

test('infrared intent retries transient classification failure before any action is authorized', async () => {
  let attempts = 0;
  const classify = livingRoomClassifier({}, async () => {
    attempts += 1;
    if (attempts === 1) throw new Error('temporary provider failure');
    return '{"kind":"command","commands":[{"action":"turn_off"}]}';
  });
  assert.deepEqual(await classify('把客厅空调关掉', true),
    { kind: 'command', commands: [{ device: 'living_room_ac', action: 'turn_off' }] });
  assert.equal(attempts, 2);

  attempts = 0;
  const skip = livingRoomClassifier({}, async () => {
    attempts += 1;
    return '{"kind":"none"}';
  });
  assert.deepEqual(await skip('不用关客厅空调', true), { kind: 'none' });
  assert.equal(attempts, 1);
});

type Hook = (...args: never[]) => unknown;
const owner = '+12025550123';
const accountId = 'secondary';
const sessionKey = `agent:main:whatsapp:${accountId}:direct:${owner}`;
const runtime = (messageId: string) => ({
  agentId: 'main', sessionKey, messageId, runId: `run-${messageId}`,
  channel: 'whatsapp', accountId, senderId: owner, senderIsOwner: true,
});
const globals = globalThis as typeof globalThis & {
  __amadeusHabitatToolPolicyV1: (context: Partial<ReturnType<typeof runtime>>) => string[] | undefined;
  __amadeusHabitatTranscriptV1: (session: string, message: string, transcript: string) => Promise<void>;
};

function fakeApi(pluginConfig: Record<string, unknown>) {
  const hooks = new Map<string, Hook>();
  const tools = new Map<string, (context: OpenClawPluginToolContext) => AnyAgentTool>();
  const api = {
    pluginConfig,
    logger: { warn() {} },
    on(name: string, hook: Hook) { hooks.set(name, hook); },
    registerTool(factory: (context: OpenClawPluginToolContext) => AnyAgentTool, options: { name: string }) { tools.set(options.name, factory); },
  } as unknown as OpenClawPluginApi;
  return {
    api,
    tools,
    async invoke(name: string, ...args: unknown[]) {
      return hooks.get(name)?.(...args as never[]);
    },
  };
}

test('Habitat client is disabled when a token file is not configured', () => {
  const { api, tools } = fakeApi({ habitatServiceTokenFile: '' });
  registerHabitat(api);
  assert.equal(tools.size, 0);
});

test('only a verified current owner DM reaches the service; voice, persona, settlement and scoped tool policy are retained', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'habitat-plugin-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const ownerTargetFile = join(directory, 'owner');
  const habitatServiceTokenFile = join(directory, 'habitat');
  const fakeToken = 'abcde'.repeat(8);
  await writeFile(ownerTargetFile, owner, { mode: 0o600 });
  await writeFile(habitatServiceTokenFile, fakeToken, { mode: 0o600 });
  const requests: { path: string; authorization: string | undefined; body: Record<string, unknown> }[] = [];
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString());
    requests.push({ path: req.url ?? '', authorization: req.headers.authorization, body });
    const result = req.url === '/v1/status'
      ? { status: 'available', device: body.device, state: { state: 'on', power: true, leakedPayload: 'omit' }, source: 'lan' }
      : { status: 'accepted', device: body.device, source: body.device === 'bedroom_ac' ? 'midea_cloud' : 'infrared' };
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify(result));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const address = server.address();
  assert(address && typeof address === 'object');
  const { api, tools, invoke } = fakeApi({ ownerTargetFile, habitatServiceTokenFile, habitatServiceBaseUrl: `http://localhost:${address.port}` });
  const semanticInputs: string[] = [];
  registerHabitat(api, async (text, priorBedroom) => {
    semanticInputs.push(text);
    if (text === '把屋里睡觉那台调到二十六度') {
      return parseClimateIntent('{"kind":"command","commands":[{"action":"set_temperature","value":26}]}');
    }
    if (priorBedroom && text === '再暖一点，二十七度') {
      return parseClimateIntent('{"kind":"command","commands":[{"action":"set_temperature","value":27}]}');
    }
    if (priorBedroom && text === '再调高一点') return { kind: 'clarify' };
    return { kind: 'none' };
  }, async (text) => {
    if (text === '客厅空调开着吗？') return { kind: 'status' };
    if (text === '客厅空调先把风开大一格，再降一格温度') {
      return parseClimateIntent('{"kind":"command","commands":[{"action":"fan_up"},{"action":"temperature_down"}]}', 'living_room_ac');
    }
    return { kind: 'none' };
  });

  const statusName = 'amadeus_habitat_status';
  const commandName = 'amadeus_habitat_command';
  const admit = (messageId: string, body: string, native: Record<string, unknown> = {}, event: Record<string, unknown> = {}, ctx: Record<string, unknown> = {}) => invoke('before_dispatch', {
    channel: 'whatsapp', isGroup: false, amadeusHabitatNative: { body, transport: { forwarded: false, fromMe: false, batched: false }, ...native }, ...event,
  }, {
    channelId: 'whatsapp', accountId, sessionKey, messageId, senderId: owner, ...ctx,
  });
  const call = async (name: string, messageId: string, modelArgs: unknown, context: Record<string, unknown> = {}) => {
    const tool = tools.get(name)!({
      agentId: 'main', sessionKey, agentAccountId: accountId, messageChannel: 'whatsapp',
      requesterSenderId: owner, senderIsOwner: true,
      amadeusHabitatMessageId: messageId, amadeusHabitatRunId: `run-${messageId}`, ...context,
    } as OpenClawPluginToolContext);
    const result = await tool.execute('model-call-id', modelArgs);
    return JSON.parse((result.content[0] as { text: string }).text);
  };

  for (const [id, native, event, ctx] of [
    ['quote', {}, { replyToBody: '关掉客厅灯', replyToIsQuote: true }, {}],
    ['forward', { transport: { forwarded: true, fromMe: false, batched: false } }, {}, {}],
    ['self', { transport: { forwarded: false, fromMe: true, batched: false } }, {}, {}],
    ['batch', { transport: { forwarded: false, fromMe: false, batched: true } }, {}, {}],
    ['cron', { provenance: 'internal_system' }, {}, {}],
    ['handoff', { provenance: 'inter_session' }, {}, {}],
    ['telegram', {}, { channel: 'telegram' }, { channelId: 'telegram' }],
    ['group', {}, { isGroup: true }, { sessionKey: 'agent:main:whatsapp:group:example@g.us' }],
    ['guest', {}, {}, { senderId: '+12025550124' }],
    ['nonmain', {}, {}, { sessionKey: `agent:okabe:whatsapp:${accountId}:direct:${owner}` }],
    ['different-account', {}, {}, { accountId: 'default' }],
  ] as const) {
    await admit(id, id === 'quote' ? '引用供你参考' : '关掉客厅灯', native, event, ctx);
    assert.deepEqual(globals.__amadeusHabitatToolPolicyV1(runtime(id)), ['forward', 'self', 'batch'].includes(id) ? [] : undefined, id);
    assert.equal((await call(commandName, id, { device: 'living_room_light', action: 'turn_off' })).status, 'rejected', id);
  }
  await admit('real', '客厅灯现在开着吗');
  assert.equal(globals.__amadeusHabitatToolPolicyV1({ ...runtime('real'), senderIsOwner: false }), undefined);
  assert.equal((await call(statusName, 'real', { device: 'living_room_light' })).status, 'rejected');
  assert.equal(requests.length, 0);

  assert.deepEqual(globals.__amadeusHabitatToolPolicyV1(runtime('real')), [statusName]);
  const prompt = await invoke('before_prompt_build', {}, runtime('real')) as { appendSystemContext: string };
  assert.match(prompt.appendSystemContext, /Kurisu.*DeliveryEnvelope/u);
  assert.match(prompt.appendSystemContext, /已下发、暂未确认/u);
  for (const toolName of ['exec', 'web_fetch', 'read', 'sessions_spawn', 'tool_search']) {
    assert.deepEqual(await invoke('before_tool_call', { toolName }, runtime('real')), {
      block: true, blockReason: 'Habitat turns allow only Habitat device tools',
    });
  }
  assert.equal((await call(commandName, 'real', { device: 'living_room_light', action: 'turn_off' })).status, 'rejected');
  assert.deepEqual(await call(statusName, 'real', { device: 'living_room_light' }), {
    status: 'available', device: 'living_room_light', state: { state: 'on', power: true }, source: 'lan',
  });
  assert.equal(requests[0]?.authorization, `Bearer ${fakeToken}`);
  assert.deepEqual(requests[0]?.body, { device: 'living_room_light' });
  await invoke('agent_end', { runId: 'run-real' });
  assert.equal((await call(statusName, 'real', { device: 'living_room_light' })).status, 'rejected');
  await admit('real', '关掉客厅灯');
  assert.deepEqual(globals.__amadeusHabitatToolPolicyV1({ ...runtime('real'), runId: 'replay' }), []);

  await admit('voice', '', { audio: true });
  assert.equal(globals.__amadeusHabitatToolPolicyV1(runtime('voice')), undefined);
  await globals.__amadeusHabitatTranscriptV1(sessionKey, 'unrelated', '关闭客厅灯');
  assert.equal(globals.__amadeusHabitatToolPolicyV1(runtime('voice')), undefined);
  await globals.__amadeusHabitatTranscriptV1(sessionKey, 'voice', '把屋里睡觉那台调到二十六度');
  assert.deepEqual(globals.__amadeusHabitatToolPolicyV1(runtime('voice')), [statusName, commandName]);
  assert.equal((await call(commandName, 'voice', { device: 'living_room_light', action: 'turn_off' })).status, 'rejected');
  const params = { device: 'bedroom_ac', action: 'set_temperature', value: 26 };
  assert.equal((await call(commandName, 'voice', { ...params, value: 27 })).status, 'rejected');
  const result = await call(commandName, 'voice', params);
  assert.deepEqual(result, { status: 'accepted', device: 'bedroom_ac', source: 'midea_cloud' });
  assert.equal((await call(commandName, 'voice', params)).status, 'rejected');
  assert.match(String(requests[1]?.body.requestId), /^[a-f0-9]{64}$/u);
  assert.deepEqual(semanticInputs, ['把屋里睡觉那台调到二十六度']);

  await admit('follow-up', '再暖一点，二十七度');
  assert.deepEqual(globals.__amadeusHabitatToolPolicyV1(runtime('follow-up')), [statusName, commandName]);
  assert.equal((await call(commandName, 'follow-up', { ...params, value: 27 })).status, 'accepted');
  assert.equal(requests.length, 3);
  await admit('relative', '再调高一点');
  assert.deepEqual(globals.__amadeusHabitatToolPolicyV1(runtime('relative')), [statusName]);
  assert.equal((await call(commandName, 'relative', { ...params, value: 28 })).status, 'rejected');
  assert.equal((await call(statusName, 'relative', { device: 'living_room_ac' })).status, 'rejected');
  const followup = await invoke('before_prompt_build', {}, runtime('relative')) as { appendSystemContext: string };
  assert.match(followup.appendSystemContext, /请求中的设备或设置不明确/u);
  assert.equal(requests.length, 3);

  const midea = await invoke('before_prompt_build', {}, runtime('voice')) as { appendSystemContext: string };
  assert.match(midea.appendSystemContext, /卧室美的冷锋通过美的云查询和回读/u);
  assert.doesNotMatch(midea.appendSystemContext, /红外/u);
  await admit('living-room-ac', '客厅空调开着吗？');
  assert.deepEqual(globals.__amadeusHabitatToolPolicyV1(runtime('living-room-ac')), [statusName]);
  const infrared = await invoke('before_prompt_build', {}, runtime('living-room-ac')) as { appendSystemContext: string };
  assert.match(infrared.appendSystemContext, /客厅空调使用红外/u);
  assert.doesNotMatch(infrared.appendSystemContext, /美的云/u);

  await admit('light-status', '客厅灯现在开着吗？');
  assert.deepEqual(globals.__amadeusHabitatToolPolicyV1(runtime('light-status')), [statusName]);
  assert.equal((await call(statusName, 'light-status', { device: 'living_room_light' })).status, 'available');

  await admit('open-it', '打开吧');
  assert.deepEqual(globals.__amadeusHabitatToolPolicyV1(runtime('open-it')), [statusName, commandName]);
  assert.equal((await call(commandName, 'open-it', { device: 'bedside_lamp', action: 'turn_on' })).status, 'rejected');
  assert.equal((await call(commandName, 'open-it', { device: 'living_room_light', action: 'turn_off' })).status, 'rejected');
  assert.equal((await call(commandName, 'open-it', { device: 'living_room_light', action: 'turn_on' })).status, 'accepted');
  assert.equal(requests.length, 5);
  assert.equal(requests[4]?.body.device, 'living_room_light');
  assert.equal(requests[4]?.body.action, 'turn_on');

  await admit('multi-status', '客厅灯和床头灯现在开着吗？');
  await admit('ambiguous-open', '打开吧');
  assert.deepEqual(globals.__amadeusHabitatToolPolicyV1(runtime('ambiguous-open')), [statusName]);
  assert.equal((await call(commandName, 'ambiguous-open', { device: 'living_room_light', action: 'turn_on' })).status, 'rejected');
  assert.equal(requests.length, 5);

  await admit('explicit-power', '打开客厅灯');
  assert.deepEqual(globals.__amadeusHabitatToolPolicyV1(runtime('explicit-power')), [statusName, commandName]);
  const power = { device: 'living_room_light', action: 'turn_on' };
  assert.equal((await call(commandName, 'explicit-power', { ...power, value: false })).status, 'rejected');
  assert.equal((await call(commandName, 'explicit-power', { ...power, value: true })).status, 'accepted');
  assert.equal((await call(commandName, 'explicit-power', power)).status, 'accepted');
  assert.equal((await call(commandName, 'explicit-power', { ...power, value: 0 })).status, 'rejected');
  assert.equal((await call(commandName, 'explicit-power', { ...power, value: 1 })).status, 'accepted');
  assert.equal(requests.length, 8);
  const sent = requests[5]?.body;
  assert.equal(sent?.device, 'living_room_light');
  assert.equal(sent?.action, 'turn_on');
  assert.equal(Object.hasOwn(sent ?? {}, 'value'), false);
  assert.deepEqual(requests[5], requests[6]);
  assert.deepEqual(requests[5], requests[7]);

  await admit('infrared-plan', '客厅空调先把风开大一格，再降一格温度');
  assert.deepEqual(globals.__amadeusHabitatToolPolicyV1(runtime('infrared-plan')), [statusName, commandName]);
  const up = { device: 'living_room_ac', action: 'fan_up' };
  const down = { device: 'living_room_ac', action: 'temperature_down' };
  assert.equal((await call(commandName, 'infrared-plan', down)).status, 'rejected');
  assert.equal((await call(commandName, 'infrared-plan', up)).status, 'accepted');
  assert.equal((await call(commandName, 'infrared-plan', up)).status, 'rejected');
  assert.equal((await call(commandName, 'infrared-plan', down)).status, 'accepted');
  assert.deepEqual(requests.slice(-2).map((request) => request.body.action), ['fan_up', 'temperature_down']);

});
