import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, rmSync, writeFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { OpenClawPluginApi } from 'openclaw/plugin-sdk/core';
import { configFor } from '../src/config.js';
import { LabLifeStateStore, STATUS_TTL_MS, type PostedStatusRecord } from '../src/lab-life-state.js';
import { prunePhotos, resolvePhoto } from '../src/status-photo.js';
import { registerStatusPhoto } from '../src/status-photo-tool.js';
import { registerDeliveryBoundary } from '../src/delivery-boundary.js';
import { deliveryRuns } from '../src/delivery-runs.js';

for (const agent of ['main','mayuri','okabe']) test(agent + ' status photo stays scoped, survives restart and expires at 24h', async t => {
  const root = mkdtempSync(join(tmpdir(), 'status-photo-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const group = 'lab@g.us';
  const accountId = agent === 'main' ? 'secondary' : agent;
  const sessionKey = 'agent:' + agent + ':whatsapp:group:' + group + ':thread:whatsapp-account-' + accountId;
  const runId = 'resend-' + agent;
  const file = join(root, 'life.json');
  const target = join(root, 'target');
  writeFileSync(target, group);
  const hooks = new Map<string, (...args: any[]) => any>();
  let factory!: (ctx: {sessionKey:string}) => any;
  const api = { config: {}, pluginConfig: { labLifeStateFile: file, labChatterGroupTargetFile: target },
    on(k:string, f: any) { hooks.set(k,f); }, registerTool(f:any) { factory=f; },
    logger: { info(){}, warn(){} } } as unknown as OpenClawPluginApi;
  const config = configFor(api);
  const store = new LabLifeStateStore(file);
  const now = Date.now();
  const bytes = Buffer.from('89504e470d0a1a0a1234', 'hex');
  const record: PostedStatusRecord = { id: 'photo', agentId: agent, accountId, caption:'hello', displayName:agent, postedAt:now, perspective:'pov' };
  record.photo = store.saveStatusImage(group, record, bytes);
  store.recordStatus(record, now);
  const boundary = registerDeliveryBoundary(api);
  registerStatusPhoto(api, config);
  assert.equal(factory({ sessionKey: sessionKey.replace(group, 'other@g.us') }), null);
  assert.equal(factory({ sessionKey: sessionKey.replace(':group:', ':direct:') }), null);
  const tool = factory({ sessionKey });
  const other = agent === 'okabe' ? 'mayuri' : 'okabe';
  assert.equal((await factory({sessionKey:'agent:' + other + ':whatsapp:group:' + group}).execute('other', {key:record.photo.key})).details.status, 'unavailable');
  const sent: Buffer[] = [];
  const unexpected = async () => { throw Error('unexpected'); };
  const plan = boundary.createWhatsAppPlan({
    sessionKey, accountId, conversationId: group, messageId: runId, inboundVoice:false,
    start(){},stop(){},sendDocument:unexpected,sendText:unexpected,sendVoice:unexpected,
    async sendImage(asset,caption) { assert.equal(caption,'原图'); sent.push(asset.bytes); return {}; },
  });
  plan.replyOptions.onAgentRunStart(runId);
  deliveryRuns.start({ sessionKey,runId,channel:'whatsapp',origin:'external_user' });
  const result = await tool.execute('latest',{});
  assert.equal(result.details.key,record.photo.key);
  for (let i=0;i<2;i++) hooks.get('after_tool_call')!({toolName:tool.name,runId,result},{sessionKey});
  await plan.delivery.deliver({text:JSON.stringify({version:2,silent:false,parts:[{kind:'text',text:'原图'}]})},{kind:'final'});
  assert.deepEqual(sent,[bytes]);
  const records = store.read(now).statuses;
  assert.ok(resolvePhoto(config,sessionKey,records,record.photo.key,now+STATUS_TTL_MS-1));
  assert.equal(resolvePhoto(config,sessionKey,records,record.photo.key,now+STATUS_TTL_MS),undefined);
  prunePhotos(file,now+STATUS_TTL_MS);
  assert.deepEqual(readdirSync(file+'.photos'),[]);
  assert.equal((await tool.execute('expired',{})).details.status,'unavailable');
});
