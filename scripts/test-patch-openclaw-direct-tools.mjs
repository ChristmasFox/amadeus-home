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
