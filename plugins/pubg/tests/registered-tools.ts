import type { AnyAgentTool, OpenClawPluginApi, OpenClawPluginToolContext } from 'openclaw/plugin-sdk/core';
import entry, { type PluginConfig } from '../src/index.js';

export function createRegisteredTools(config: PluginConfig, toolContext: OpenClawPluginToolContext): Map<string, AnyAgentTool> {
  const tools = new Map<string, AnyAgentTool>();
  const api = {
    pluginConfig: config,
    logger: { info() {}, warn() {}, error() {}, debug() {} },
    on() {},
    registerService() {},
    registerTool(toolOrFactory: unknown) {
      const built = typeof toolOrFactory === 'function'
        ? (toolOrFactory as (ctx: OpenClawPluginToolContext) => AnyAgentTool | AnyAgentTool[] | null | undefined)(toolContext)
        : toolOrFactory;
      const list = Array.isArray(built) ? built : built ? [built] : [];
      for (const item of list) {
        if (item && typeof item === 'object' && 'name' in item && typeof item.name === 'string') {
          tools.set(item.name, item as AnyAgentTool);
        }
      }
    },
  } as unknown as OpenClawPluginApi;
  entry.register(api);
  return tools;
}
