import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { AnyAgentTool, OpenClawPluginApi, OpenClawPluginToolContext } from 'openclaw/plugin-sdk/core';
import { localPath, localSender } from '../src/capabilities/habitat/local-ingress.js';
import { registerHabitat } from '../src/capabilities/habitat/register.js';

type Route = Parameters<OpenClawPluginApi['registerHttpRoute']>[0];
type Dispatch = Parameters<OpenClawPluginApi['runtime']['channel']['reply']['dispatchReplyWithBufferedBlockDispatcher']>[0];
type NativeToolPolicy = (context: Record<string, unknown>) => string[] | undefined;
type Hook = (...args: never[]) => unknown;
const result = { queuedFinal: true, counts: { final: 1, tool: 0, block: 0 } };

test('M204 local requests use a distinct capability, native scoped dispatch and Kurisu plain text', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'habitat-local-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const habitatServiceTokenFile = join(directory, 'service');
  const habitatLocalTokenFile = join(directory, 'local');
  const serviceToken = 'a'.repeat(40);
  const localToken = 'b'.repeat(40);
  await writeFile(habitatServiceTokenFile, serviceToken, { mode: 0o600 });
  await writeFile(habitatLocalTokenFile, localToken, { mode: 0o600 });

  const factories = new Map<string, (context: OpenClawPluginToolContext) => AnyAgentTool>();
  const hooks = new Map<string, Hook>();
  const nativeRequests: Dispatch[] = [];
  const sidecarBodies: unknown[] = [];
  let route: Route | undefined;
  let nativeFailure = false;
  const server = createServer(async (req, res) => {
    if (req.url === '/v1/status') {
      assert.equal(req.headers.authorization, `Bearer ${serviceToken}`);
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks).toString());
      sidecarBodies.push(body);
      res.end(JSON.stringify({ device: body.device, status: 'available' }));
    } else {
      if (req.headers['x-test-bridge'] === '1') {
        Object.defineProperty(req.socket, 'remoteAddress', { value: '172.18.0.1', configurable: true });
        try {
          await route?.handler(req, res);
        } finally {
          Reflect.deleteProperty(req.socket, 'remoteAddress');
        }
      } else {
        await route?.handler(req, res);
      }
    }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const address = server.address();
  assert(address && typeof address === 'object');
  const origin = `http://127.0.0.1:${address.port}`;
  const globalState = globalThis as typeof globalThis & { __amadeusHabitatToolPolicyV1: NativeToolPolicy };
  const previous = globalState.__amadeusHabitatToolPolicyV1;
  t.after(() => { globalState.__amadeusHabitatToolPolicyV1 = previous; });
  const api = {
    config: { tools: { toolsBySender: { '*': { allow: ['web_fetch'] } } } },
    pluginConfig: { habitatServiceTokenFile, habitatLocalTokenFile, habitatServiceBaseUrl: origin },
    logger: { warn() {} },
    on(name: string, hook: Hook) { hooks.set(name, hook); },
    registerTool(factory: (context: OpenClawPluginToolContext) => AnyAgentTool, options: { name: string }) { factories.set(options.name, factory); },
    registerHttpRoute(value: Route) { route = value; },
    runtime: { channel: { reply: {
      async dispatchReplyWithBufferedBlockDispatcher(params: Dispatch) {
        nativeRequests.push(params);
        const ctx = params.ctx;
        if (nativeFailure) {
          await params.dispatcherOptions.deliver(
            { text: 'internal dispatch failure', isError: true },
            { kind: 'final' } as Parameters<Dispatch['dispatcherOptions']['deliver']>[1],
          );
          return result;
        }
        assert.equal(ctx.Provider, 'webchat');
        assert.equal(ctx.CommandAuthorized, false);
        assert.equal(ctx.OriginatingChannel, undefined);
        assert.equal(ctx.SenderId, localSender);
        const lifecycle = {
          agentId: 'main', sessionKey: ctx.SessionKey, messageId: ctx.MessageSid,
          channel: 'webchat', accountId: ctx.AccountId, senderId: ctx.SenderId,
          runId: params.replyOptions!.runId, senderIsOwner: false,
        };
        assert.equal(globalState.__amadeusHabitatToolPolicyV1({ ...lifecycle, channel: 'whatsapp' }), undefined);
        assert.deepEqual(globalState.__amadeusHabitatToolPolicyV1(lifecycle), ['amadeus_habitat_status']);
        const prompt = hooks.get('before_prompt_build')!(...([{}, lifecycle] as never[])) as { appendSystemContext: string };
        assert.match(prompt.appendSystemContext, /本地文本入口.*Kurisu/u);
        const block = hooks.get('before_tool_call')!(...([{ toolName: 'exec' }, lifecycle] as never[]));
        assert.equal((block as { block: boolean }).block, true);

        const factory = factories.get('amadeus_habitat_status')!;
        const fake = factory({
          agentId: 'main', sessionKey: ctx.SessionKey, messageChannel: 'webchat',
          agentAccountId: ctx.AccountId, requesterSenderId: ctx.SenderId,
          amadeusHabitatMessageId: ctx.MessageSid, amadeusHabitatRunId: 'forged',
        } as OpenClawPluginToolContext);
        const wrongOrigin = factory({
          agentId: 'main', sessionKey: ctx.SessionKey, messageChannel: 'whatsapp', amadeusHabitatRunId: lifecycle.runId,
        } as OpenClawPluginToolContext);
        const valid = factory({
          agentId: 'main', sessionKey: ctx.SessionKey, amadeusHabitatRunId: lifecycle.runId,
        } as OpenClawPluginToolContext);
        for (const [tool, expected] of [[fake, 'rejected'], [wrongOrigin, 'rejected'], [valid, 'available']] as const) {
          const reply = await tool.execute('test-call', { device: 'living_room_light' });
          assert.equal(JSON.parse((reply.content[0] as { text: string }).text).status, expected);
        }
        await params.dispatcherOptions.deliver({
          text: JSON.stringify({ version: 2, silent: false, parts: [{ kind: 'text', text: '客厅灯开着。问得挺及时嘛。' }] }),
        }, { kind: 'final' } as Parameters<Dispatch['dispatcherOptions']['deliver']>[1]);
        return result;
      },
    } } },
  } as unknown as OpenClawPluginApi;

  registerHabitat(api, undefined, undefined, async () => ({ kind: 'status', devices: ['living_room_light'] }));
  const inboundRoute = route;
  // A prepared native registry can resolve the tool factory separately.
  registerHabitat(api, undefined, undefined, async () => ({ kind: 'status', devices: ['living_room_light'] }));
  route = inboundRoute;
  assert.equal(route?.match, 'exact');
  assert.equal(route?.auth, 'plugin');
  const requestId = 'e0b21f63-e5f8-4a2c-b0c1-250094610023';
  const conversationId = '5369d366-16be-4b9c-ac2a-f2fb51f79807';
  const request = { requestId, conversationId, text: '看看客厅灯现在的状态' };
  const post = (token: string, payload: unknown = request) => fetch(new URL(localPath, origin), {
    method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const bridged = await fetch(new URL(localPath, origin), {
    method: 'POST', headers: {
      Authorization: `Bearer ${localToken}`, 'Content-Type': 'application/json',
      'X-Test-Bridge': '1', 'X-Forwarded-For': '127.0.0.1',
    }, body: JSON.stringify(request),
  });
  assert.equal(bridged.status, 403);
  assert.equal((await post(serviceToken)).status, 401);
  assert.equal((await post(localToken, { ...request, sessionKey: 'agent:main:other' })).status, 400);
  assert.equal((await post(localToken, { ...request, text: '/reset' })).status, 400);
  const replies = await Promise.all([post(localToken), post(localToken)]);
  for (const reply of replies) {
    assert.equal(reply.status, 200);
    assert.deepEqual(await reply.json(), { status: 'ok', text: '客厅灯开着。问得挺及时嘛。' });
  }
  assert.equal((await post(localToken, { ...request, text: '关闭客厅灯' })).status, 409);
  assert.equal(nativeRequests.length, 1);
  assert.match(nativeRequests[0]?.ctx.SessionKey ?? '', /^agent:main:webchat:habitat-local:direct:[a-f0-9]{24}$/u);
  assert.deepEqual(nativeRequests[0]?.toolsAllow, ['amadeus_habitat_status']);
  assert.deepEqual(nativeRequests[0]?.cfg.tools?.toolsBySender, {
    '*': { allow: ['web_fetch'] },
    [`channel:webchat:${localSender}`]: { allow: ['amadeus_habitat_status'] },
  });
  assert.deepEqual(api.config.tools?.toolsBySender, { '*': { allow: ['web_fetch'] } });
  assert.deepEqual(sidecarBodies, [{ device: 'living_room_light' }]);
  const actual = nativeRequests[0]!;
  assert.equal(globalState.__amadeusHabitatToolPolicyV1({
    agentId: 'main', sessionKey: actual.ctx.SessionKey, messageId: actual.ctx.MessageSid,
    channel: 'webchat', accountId: actual.ctx.AccountId, senderId: actual.ctx.SenderId, runId: actual.replyOptions!.runId,
  }), undefined);
  nativeFailure = true;
  const failed = await post(localToken, { ...request, requestId: '35f32d76-b0d1-4e6c-a7b8-d89dfb139cb7' });
  assert.equal(failed.status, 502);
  assert.deepEqual(await failed.json(), { status: 'error', reason: 'reply_unavailable' });
  await writeFile(habitatLocalTokenFile, serviceToken);
  assert.equal((await post(localToken)).status, 503);
});
