import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { patchDirectToolsSource, PIN } from './patch-openclaw-direct-tools.mjs';

const url = new URL('../plugins/amadeus/node_modules/openclaw/dist/' + PIN.module, import.meta.url);
const hook = registerHooks({ load(id, context, next) {
  const result = next(id, context);
  if (!id.endsWith('/' + PIN.module)) return result;
  const source = patchDirectToolsSource(result.source.toString());
  assert.equal(patchDirectToolsSource(source), source);
  return { ...result, source };
} });
const { s: directory } = await import(url);
hook.deregister();
const tools = ['tool_search', 'optional', 'web_search', 'required', 'memory_get'].map(name =>
  ({ name, description: name, parameters: { type: 'object' }, execute: async () => name }));
tools.splice(2, 0, { ...tools[1], name: 'always', catalogMode: 'direct-only' });
const run = names => {
  globalThis.__amadeusIntentCoordinatorV1 = { directToolsFor: () => names };
  return directory({ tools, config: { tools: { toolSearch: { enabled: true, mode: 'directory' } } },
    directToolNames: ['required'], catalogRef: {}, sessionKey: 'agent:main:whatsapp:group:fixture' }).tools;
};
const base = run([]);
const extra = run(['optional', 'always', 'required', 'web_search', 'unauthorized']);
assert.deepEqual(base.map(t => t.name), ['tool_search', 'always', 'web_search', 'required', 'memory_get']);
assert.deepEqual(extra, [...base, tools[1]]);
assert.deepEqual(run([]), base);

const direct = name => ({ ...tools[1], name, catalogMode: 'direct-only' });
const common = [tools[0], ...Array.from({ length: 24 }, (_, index) => direct('fixed_' + index)),
  direct('amadeus_ibm5100_games'), direct('amadeus_ibm5100_snapshot')];
const collector = ['claim', 'query', 'devices', 'history'].map(action => direct('amadeus_collector_' + action));
const revoke = direct('amadeus_collector_revoke');
const member = direct('amadeus_cloud_pc');
const owner = ['wake', 'shutdown', 'launch', 'prepare', 'close', 'boost', 'boost_status'].map(action => direct('amadeus_ibm5100_' + action));
function project(grants, group = true) {
  const input = [...common.slice(0, 12), ...grants, ...common.slice(12)];
  const original = [...input];
  globalThis.__amadeusIntentCoordinatorV1 = { directToolsFor: () => [] };
  const visible = directory({ tools: input, config: { tools: { toolSearch: { enabled: true, mode: 'directory' } } },
    sessionKey: group ? 'agent:main:whatsapp:group:fixture:thread:whatsapp-account-secondary' : 'agent:main:whatsapp:direct:fixture',
    catalogRef: {} }).tools;
  assert.deepEqual(input, original);
  assert.equal(visible.length, original.length);
  assert.ok(original.every(tool => visible.includes(tool)));
  return visible;
}
const nobody = project([]);
const personal = project([member, ...collector]);
const control = project([...owner, ...collector]);
const mentioned = project([member, collector[0], collector[1], revoke, collector[2], collector[3]]);
function commonCount(a, b) {
  const index = a.findIndex((tool, i) => tool !== b[i]);
  return index < 0 ? a.length : index;
}
const counts = [commonCount(nobody, personal), commonCount(personal, control), commonCount(personal, mentioned)];
console.log('group common prefix', counts);
assert.deepEqual(counts, [27, 31, 32]);
assert.deepEqual(project([member, ...collector], false), [...common.slice(0, 12), member, ...collector, ...common.slice(12)]);
