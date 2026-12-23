import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { registerImageAssets } from '../src/image-assets.js';
import { generateGif } from '../src/native-gif.js';
import test from 'node:test';
import type { OpenClawPluginApi } from 'openclaw/plugin-sdk/core';
import { registerAnimation } from '../src/animation.js';
import { deliveryRuns } from '../src/delivery-runs.js';
import { takeAnimationAsset } from '../src/animation-assets.js';

type Tool = { execute(id: string, input: unknown): Promise<{ details: { status: string } }> };
type Factory = (context: { sessionKey: string }) => Tool | null;
type GenerationRequest = Parameters<OpenClawPluginApi['runtime']['imageGeneration']['generate']>[0] & {
  imageRouteContext: { runId: string; configuredLogicalModel: string };
};
function instance(render: NonNullable<Parameters<typeof registerAnimation>[1]>, generate?: (request: GenerationRequest) => Promise<unknown>) {
  let factory!: Factory;
  let after!: (event: object, context: object) => void;
  registerAnimation({
    config: { agents: { defaults: { mediaModels: { image: { primary: 'configured/image' } } } } },
    runtime: { imageGeneration: { generate: generate ?? (async () => drawn) } },
    on(event: string, fn: typeof after) { if (event === 'after_tool_call') after = fn; },
    registerTool(value: Factory) { factory = value; },
    logger: { info() {}, warn() {} },
  } as unknown as OpenClawPluginApi, render);
  return { factory, after };
}
function toolFor(render: () => Promise<Buffer>) {
  const { factory } = instance(async () => { throw Error('worker must not render'); });
  const { after } = instance(render);
  return (sessionKey: string) => {
    const tool = factory({ sessionKey });
    if (!tool) return null;
    return { async execute(id: string, input: unknown, runId = deliveryRuns.runIdFor(sessionKey)) {
      const result = await tool.execute(id, input);
      after({ toolName: 'amadeus_animation', toolCallId: id, runId, params: input, result }, { sessionKey });
      return result;
    } };
  };
}
const params = { prompt: "橘猫追鱼" };
const mp4 = Buffer.from('0000ftypisom0000');
const run = { sessionKey: 'agent:main:whatsapp:group:demo', channel: 'whatsapp', origin: 'external_user' } as const;

test('one animation per WhatsApp turn including parallel and sequential retries', async () => {
  let count = 0;
  const factory = toolFor(async () => { count++; return mp4; });
  assert.equal(factory('agent:main:telegram:group:test'), null);
  assert.equal(factory('agent:other:whatsapp:group:test'), null);
  assert.equal(factory('agent:main:whatsapp:okabe:direct:fixture'), null);
  assert.equal(factory('agent:okabe:whatsapp:mayuri:direct:fixture'), null);
  assert.equal(factory('agent:main:whatsapp:secondary:direct:'), null);
  assert.equal(factory('agent:main:whatsapp:secondary:channel:fixture'), null);
  const tool = factory(run.sessionKey)!;
  const runId = 'animation-tool';
  deliveryRuns.start({ ...run, runId });
  assert.equal((await tool.execute('late', params, 'earlier')).details.status, 'queued');
  const execute = () => tool.execute('call', params);
  await Promise.all([execute(), execute()]);
  assert.equal((await execute()).details.status, 'queued');
  assert.equal(count, 1);
  const envelope = await deliveryRuns.prepare(runId, JSON.stringify({version:2, silent:false, parts:[{kind:'text',text:'好啦！'}]}));
  assert.deepEqual(envelope.parts.map(p => p.kind), ['attachment']);
  const part = envelope.parts[0]!;
  assert.ok(part.kind === 'attachment');
  assert.deepEqual(takeAnimationAsset(runId, part).bytes, mp4);
});

test('rejects bad inputs and internal turns before rendering', async () => {
  let count = 0;
  const tool = toolFor(async () => { count++; return mp4; })('agent:main:whatsapp:direct:fixture')!;
  for (const bad of [{loop: 'true'}, {referenceMode: 'ignore'}, {seconds:11},{seconds:1},{seconds:3.4},{template:'illustrated', shots:[]},{template:'chase'},{template:'exec'},{shots:[]}]) {
    assert.equal((await tool.execute('bad', { ...params, ...bad })).details.status, 'invalid_animation_parameters');
  }
  deliveryRuns.start({ ...run, sessionKey:'agent:main:whatsapp:direct:fixture', runId:'internal', origin:'cron' });
  assert.equal((await tool.execute('job', params)).details.status, 'queued');
  assert.equal(count, 0);
});

test('expired turn cannot attach to the next conversation turn', async () => {
  deliveryRuns.start({ ...run, runId:'old' });
  const tool = toolFor(async () => {
    deliveryRuns.start({ ...run, runId:'new' });
    return mp4;
  })(run.sessionKey)!;
  assert.equal((await tool.execute('expired', params)).details.status, 'queued');
  assert.equal((await deliveryRuns.prepare('old', reply)).silent, true);
  assert.deepEqual((await deliveryRuns.prepare('new', reply)).parts.map(part => part.kind), ['text']);
});

const reply = JSON.stringify({ version: 2, silent: false, parts: [{ kind: 'text', text: '开饭！' }] });

test('gateway awaits render and replaces the caption on failure without retrying', async () => {
  let calls = 0;
  const { after } = instance(async () => {
    calls++;
    await new Promise(resolve => setImmediate(resolve));
    throw Error('renderer unavailable');
  });
  const runId = 'render-failure';
  deliveryRuns.start({ ...run, runId });
  const event = { toolName: 'amadeus_animation', params, result: { details: { status: 'queued' } } };
  after({ ...event, error: 'failed' }, { runId });
  after(event, { runId, sessionKey: 'wrong-session' });
  after({ ...event, runId: 'stale' }, { runId });
  after({ ...event, params: { ...params, seconds: 60 } }, { runId });
  assert.equal(calls, 0);
  after(event, { runId });
  const envelope = await deliveryRuns.prepare(runId, reply);
  assert.deepEqual(envelope.parts, [{ kind: 'text', text: 'GIF 转换为 WhatsApp 视频时出错' }]);
  after(event, { runId });
  assert.equal(calls, 1);
});

const longLoop = { ...params, seconds: 10, loop: true };
const gif = Buffer.from("GIF89a");
const reference = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const drawn = { images: [{ buffer: gif }] };
const event = { toolName: 'amadeus_animation', params: longLoop, result: { details: { status: 'queued' } } };

test('native GIF requests a single animation, then sends only the MP4 and caption', async () => {
  const runId = 'long-loop';
  deliveryRuns.start({ ...run, runId });
  let generated = 0;
  let rendered = 0;
  const { factory, after } = instance(async (input, _signal, image) => {
    rendered++;
    assert.deepEqual(image, gif);
    assert.equal(input.seconds, 10);
    return mp4;
  }, async request => {
    generated++;
    assert.equal(request.modelOverride, undefined);
    assert.equal(request.count, 1);
    assert.equal(request.size, 'auto');
    assert.equal(request.inputImages, undefined);
    assert.equal(request.autoProviderFallback, false);
    assert.deepEqual(request.cfg.agents?.defaults?.mediaModels?.image, { primary: 'configured/image' });
    assert.deepEqual(request.imageRouteContext, { configuredLogicalModel: 'configured/image', runId, nativeGif: true });
    assert.match(request.prompt, /animated GIF lasting 10 seconds.*seamless loop/su);
    assert.doesNotMatch(request.prompt, /original character designs|supplied subjects/iu);
    assert.ok(request.prompt.includes(longLoop.prompt));
    return drawn;
  });
  const tool = factory(run)!;
  assert.equal((await tool.execute('call', longLoop)).details.status, 'queued');
  after(event, { runId });
  after(event, { runId });
  const envelope = await deliveryRuns.prepare(runId, reply);
  assert.equal(generated, 1);
  assert.equal(rendered, 1);
  assert.deepEqual(envelope.parts.map(part => part.kind), ['attachment']);
  const video = envelope.parts[0]!;
  assert.ok(video.kind === 'attachment');
  assert.equal(video.caption, '开饭！');
  assert.equal(video.mimeType, 'video/mp4');
  assert.deepEqual(takeAnimationAsset(runId, video).bytes, mp4);
});

test('legacy grids, missing reference and malformed image never silently become emoji or a second image request', async () => {
  let generations = 0;
  let renders = 0;
  const { factory, after } = instance(async () => { renders++; return mp4; }, async () => {
    generations++;
    return { images: [{ buffer: Buffer.from('<html>') }] };
  });
  const tool = factory(run)!;
  for (const bad of [{ shots: [] }, { shots: ['a', 'a', 'b', 'c'] }, { shots: ['a', 'b', 'c', ' '.repeat(5)] }, { seconds: 11 }]) {
    assert.equal((await tool.execute('call', { ...longLoop, ...bad })).details.status, 'invalid_animation_parameters');
  }
  for (const useReference of [true, false]) {
    const runId = 'invalid-reference-' + useReference;
    deliveryRuns.start({ ...run, runId });
    after({ ...event, params: { ...longLoop, useReference } }, { runId });
    const envelope = await deliveryRuns.prepare(runId, reply);
    assert.deepEqual(envelope.parts, [{ kind: 'text', text: useReference ? '没有收到可用的参考图，请重新附图' : '没有生成可用的动态 GIF' }]);
  }
  assert.equal(generations, 1);
  assert.equal(renders, 0);
});

test('abort releases the reply while keeping the generation slot occupied until the late image is discarded', async () => {
  let complete!: (value: typeof drawn) => void;
  let generated = 0;
  let rendered = 0;
  const { after } = instance(async () => { rendered++; return mp4; }, async () => {
    generated++;
    if (generated > 1) return drawn;
    return new Promise<typeof drawn>(resolve => { complete = resolve; });
  });
  const controller = new AbortController();
  deliveryRuns.start({ ...run, runId: 'cancelled' });
  after(event, { runId: 'cancelled', abortSignal: controller.signal });
  await new Promise(resolve => setImmediate(resolve));
  controller.abort();
  assert.deepEqual((await deliveryRuns.prepare('cancelled', reply)).parts, [{ kind: 'text', text: '动画任务已取消' }]);
  deliveryRuns.start({ ...run, runId: 'busy' });
  after(event, { runId: 'busy' });
  const waiting = deliveryRuns.prepare('busy', reply);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(generated, 1);
  complete(drawn);
  const [part] = (await waiting).parts;
  assert.ok(part?.kind === 'attachment');
  assert.deepEqual(takeAnimationAsset('busy', part).bytes, mp4);
  assert.equal(generated, 2);
  assert.equal(rendered, 1);
});

for (const [agent, directory] of [
  ['main', 'media/inbound'], ['main', 'workspace/main/media/inbound/turn'],
  ['okabe', 'workspace-okabe/media/inbound'], ['mayuri', 'workspace-mayuri/media/inbound'],
] as const) test(`reference images in ${directory} require the matching WhatsApp upload and reject symlinks`, async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'animation-reference-')));
  const upload = join(root, directory, 'subject.png');
  const hooks = new Map<string, (event: object, context: object) => unknown>();
  let calls = 0;
  const api = {
    config: { agents: { defaults: { mediaModels: { image: 'fixture/image' } } } },
    pluginConfig: { imageAssetServiceTokenFile: join(root, 'missing-token') },
    runtime: {
      state: { resolveStateDir: () => root },
      imageGeneration: { generate: async (request: { inputImages: unknown[]; prompt: string }) => {
        calls++;
        if (calls === 1) assert.match(request.prompt, /Preserve the identity and appearance of the supplied subjects/u);
        else assert.doesNotMatch(request.prompt, /Preserve the identity/u);
        if (calls === 2 || calls === 4) assert.match(request.prompt, /inspiration only/u);
        assert.deepEqual(request.inputImages, calls === 3 ? undefined : [{ buffer: reference, mimeType: 'image/png' }]);
        return drawn;
      } },
    },
    logger: { warn() {} },
    on(name: string, hook: (event: object, context: object) => unknown) { hooks.set(name, hook); },
    registerTool() {},
  } as unknown as OpenClawPluginApi;
  const context = { sessionKey: `agent:${agent}:whatsapp:direct:reference`, messageId: 'm1', runId: 'reference-' + agent + directory };
  const request = (runId = context.runId) => generateGif(api, { ...longLoop, useReference: true },
    { session: context.sessionKey, runId }, new AbortController().signal);
  try {
    await mkdir(join(root, directory), { recursive: true });
    await writeFile(upload, reference);
    deliveryRuns.start({ ...run, ...context });
    registerImageAssets(api);
    await hooks.get('message_received')!({ media: [{ path: upload, contentType: 'image/png' }] }, context);
    hooks.get('before_dispatch')!({ content: '动画' }, context);
    hooks.get('before_prompt_build')!({ prompt: '动画' }, context);
    await assert.rejects(request(), /reference_missing/);
    hooks.get('before_prompt_build')!({ prompt: '[media attached: media://inbound/subject.pngx (image/png)]' }, context);
    await assert.rejects(request(), /reference_missing/);
    hooks.get('before_prompt_build')!({ prompt: '[media attached: media://inbound/subject.png (image/png)]' }, context);
    assert.deepEqual(await request(), gif);
    for (const referenceMode of ['inspire', 'none'] as const) {
      assert.deepEqual(await generateGif(api, { ...longLoop, referenceMode, useReference: referenceMode === 'none' },
        { session: context.sessionKey, runId: context.runId }, new AbortController().signal), gif);
    }
    assert.deepEqual(await generateGif(api, { ...longLoop },
      { session: context.sessionKey, runId: context.runId }, new AbortController().signal), gif);
    await assert.rejects(request('other'), /reference_missing/);
    if (agent !== 'main') {
      const other = agent === 'okabe' ? 'mayuri' : 'okabe';
      const foreign = join(root, 'workspace-' + other, 'media/inbound/subject.png');
      await mkdir(join(root, 'workspace-' + other, 'media/inbound'), { recursive: true });
      await writeFile(foreign, reference);
      const next = { ...context, messageId: 'foreign' };
      await hooks.get('message_received')!({ media: [{ path: foreign, contentType: 'image/png' }] }, next);
      hooks.get('before_dispatch')!({ content: '动画' }, next);
      hooks.get('before_prompt_build')!({ prompt: '[media attached: ' + foreign + ' (image/png)]' }, next);
      await assert.rejects(request(), /reference_path/);
      await hooks.get('message_received')!({ media: [{ path: upload, contentType: 'image/png' }] }, context);
      hooks.get('before_dispatch')!({ content: '动画' }, context);
      hooks.get('before_prompt_build')!({ prompt: '[media attached: ' + upload + ' (image/png)]' }, context);
    }
    await rm(upload);
    await writeFile(join(root, 'private'), reference);
    await symlink(join(root, 'private'), upload);
    await assert.rejects(request(), /reference_path/);
    hooks.get('before_dispatch')!({ content: '动画' }, { ...context, messageId: 'm2' });
    await assert.rejects(request(), /reference_missing/);
    assert.equal(calls, 4);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

for (const agent of ['main', 'okabe', 'mayuri']) test(`${agent} account-scoped DM queues native GIF and delivers one video`, async () => {
  const runId = 'gif-' + agent;
  const account = agent === 'main' ? 'secondary' : agent;
  const direct = { ...run, sessionKey: `agent:${agent}:whatsapp:${account}:direct:fixture` };
  const input = { prompt: '橘猫挥手\n' + '继续走向夕阳。'.repeat(250) };
  let calls = 0;
  const { factory, after } = instance(async (params, _signal, image) => {
    assert.equal(params.prompt, input.prompt);
    assert.deepEqual(image, gif);
    return mp4;
  }, async request => {
    calls++;
    assert.equal(request.count, 1);
    assert.match(request.prompt, /animated GIF lasting 5 seconds.*Play the scene once/su);
    assert.doesNotMatch(request.prompt, /original character designs|supplied subjects/iu);
    assert.ok(request.prompt.endsWith(input.prompt));
    return drawn;
  });
  const tool = factory(direct)!;
  for (const bad of ['', ' ', 'x\0x', 'x'.repeat(16001)]) {
    assert.equal((await tool.execute('bad', { ...input, prompt: bad })).details.status, 'invalid_animation_parameters');
  }
  deliveryRuns.start({ ...direct, runId });
  const result = await tool.execute('loop', input);
  assert.equal(result.details.status, 'queued');
  after({ ...event, params: input, result }, { runId, sessionKey: direct.sessionKey });
  const envelope = await deliveryRuns.prepare(runId, reply);
  assert.equal(calls, 1);
  const video = envelope.parts[0]!;
  assert.ok(video.kind === 'attachment');
  assert.equal(video.caption, '开饭！');
  assert.deepEqual(takeAnimationAsset(runId, video).bytes, mp4);
});

test('a failed start notice does not block a fast video and a failed render uses the generated failure message', async () => {
  for (const fail of [false, true]) {
    const runId = 'notice-errors-' + fail;
    deliveryRuns.start({ ...run, runId });
    const stages: string[] = [];
    let after!: (event: object, ctx: object) => void;
    const api = {
      on(name: string, hook: typeof after) { if (name === 'after_tool_call') after = hook; },
      config: { agents: { defaults: { mediaModels: { image: 'fixture/image' } } } },
      runtime: { imageGeneration: { generate: async () => drawn } },
      registerTool() {}, logger: { info() {}, warn() {} },
    } as unknown as OpenClawPluginApi;
    registerAnimation(api, async () => {
      if (fail) throw Error('render');
      return mp4;
    }, async (_id, _session, kind) => {
      await new Promise(resolve => setImmediate(resolve));
      stages.push(kind);
      if (kind === 'accepted') throw Error('notice timeout');
      return '小猫没追上鱼，这段没画好。';
    });
    after({ toolName: 'amadeus_animation', params, result: { details: { status: 'queued' } } }, { runId });
    const envelope = await deliveryRuns.prepare(runId, reply);
    assert.deepEqual(stages, fail ? ['accepted', 'failed'] : ['accepted']);
    const [part] = envelope.parts;
    if (fail) assert.deepEqual(part, { kind: 'text', text: '小猫没追上鱼，这段没画好。' });
    else {
      assert.ok(part?.kind === 'attachment');
      assert.equal(part.caption, '开饭！');
      assert.deepEqual(takeAnimationAsset(runId, part).bytes, mp4);
    }
  }
});

test('FIFO spans independent chats, skips cancelled turns and advances after a provider error', async () => {
  let rejectFirst!: (reason: Error) => void;
  const first = new Promise<never>((_, reject) => { rejectFirst = reject; });
  const calls: string[] = [];
  const { after } = instance(async () => mp4, async request => {
    const id = request.imageRouteContext.runId;
    calls.push(id);
    if (id === 'first') return first;
    return drawn;
  });
  const cancelled = new AbortController();
  const start = (id: string) => {
    const sessionKey = run.sessionKey + id;
    deliveryRuns.start({ ...run, sessionKey, runId: id });
    after(event, { runId: id, sessionKey, abortSignal: id === 'skip' ? cancelled.signal : undefined });
    return deliveryRuns.prepare(id, id + ' 配文');
  };
  const jobs = ['first', 'second', 'skip', 'third'].map(start);
  cancelled.abort();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(calls, ['first']);
  rejectFirst(Error('private upstream data'));
  const results = await Promise.all(jobs);
  assert.deepEqual(calls, ['first', 'second', 'third']);
  assert.deepEqual(results[0]?.parts, [{ kind: 'text', text: '生成 GIF 时出错，具体原因未确认' }]);
  assert.equal(deliveryRuns.lastAnimationFailure(run.sessionKey + 'first'), '生成 GIF 时出错，具体原因未确认');
  assert.equal(deliveryRuns.lastAnimationFailure(run.sessionKey + 'second'), undefined);
  assert.deepEqual(results[2]?.parts, [{ kind: 'text', text: '动画任务已取消' }]);
  for (const index of [1, 3]) {
    const { runId, sessionKey, parts } = results[index]!;
    assert.equal(sessionKey, run.sessionKey + runId);
    const part = parts[0];
    assert.ok(part?.kind === 'attachment');
    assert.equal(part.caption, runId + ' 配文');
    assert.deepEqual(takeAnimationAsset(runId, part).bytes, mp4);
  }
});

test('queue deadline is reported separately and never starts the expired job', async () => {
  let release!: (value: typeof drawn) => void;
  let count = 0;
  const { after } = instance(async () => mp4, async () => {
    count++;
    return new Promise<typeof drawn>(resolve => { release = resolve; });
  });
  const controller = new AbortController();
  deliveryRuns.start({ ...run, runId: 'queue-head' });
  after(event, { runId: 'queue-head' });
  const sessionKey = run.sessionKey + '-timeout';
  deliveryRuns.start({ ...run, sessionKey, runId: 'queue-timeout' });
  after(event, { runId: 'queue-timeout', abortSignal: controller.signal });
  await new Promise(resolve => setImmediate(resolve));
  controller.abort(new DOMException('deadline', 'TimeoutError'));
  const expired = await deliveryRuns.prepare('queue-timeout', reply);
  assert.deepEqual(expired.parts, [{ kind: 'text', text: '排队超时，还没开始生成动画' }]);
  release(drawn);
  await deliveryRuns.prepare('queue-head', reply);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(count, 1);
  deliveryRuns.start({ ...run, sessionKey, runId: 'retry-queued' });
  deliveryRuns.claimAnimation('retry-queued', sessionKey);
  assert.equal(deliveryRuns.lastAnimationFailure(sessionKey), undefined);
});

test('only explicit upstream error codes qualify as content refusals', async () => {
  const { animationFailure } = await import('../src/animation-status.js');
  const signal = new AbortController().signal;
  assert.equal(animationFailure('image', { status: 429 }, signal), 'rate');
  assert.equal(animationFailure('image', { status: 503 }, signal), 'unavailable');
  assert.equal(animationFailure('image', { code: 'content_policy_violation' }, signal), 'rejected');
  assert.equal(animationFailure('image', new Error('unverified safety guess'), signal), 'image');
});
