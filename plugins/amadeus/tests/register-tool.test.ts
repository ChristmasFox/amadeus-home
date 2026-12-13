import assert from 'node:assert/strict';
import test from 'node:test';
import type { AnyAgentTool, OpenClawPluginApi, OpenClawPluginToolContext } from 'openclaw/plugin-sdk/core';
import { Type } from 'typebox';
import { registerTool } from '../src/shared/register-tool.js';

test('registered tools return compact JSON and preserve success and error details', async () => {
  let factory!: (context: OpenClawPluginToolContext) => AnyAgentTool;
  const api = {
    pluginConfig: {},
    logger: { warn() {} },
    registerTool(value: typeof factory) { factory = value; },
  } as unknown as OpenClawPluginApi;
  const payload = { lines: ['  中  文\n"🧪"  '], nested: { value: null } };
  registerTool(api, 'fixture', 'fixture', Type.Object({ fail: Type.Boolean() }), async ({ fail }) => {
    if (fail) throw new Error('fixture error');
    return payload;
  });
  const tool = factory({});
  for (const fail of [false, true]) {
    const result = await tool.execute(String(fail), { fail });
    const expected = fail ? { status: 'error', message: 'fixture error' } : payload;
    assert.deepEqual(result.details, expected);
    assert.deepEqual(result.content, [{ type: 'text', text: JSON.stringify(expected) }]);
  }
});
