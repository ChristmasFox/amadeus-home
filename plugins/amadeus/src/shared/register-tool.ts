import type { AnyAgentTool, OpenClawPluginApi, OpenClawPluginToolContext } from 'openclaw/plugin-sdk/core';
import { jsonResult } from 'openclaw/plugin-sdk/core';
import { Static, type TSchema } from 'typebox';
import { configFor } from '../config.js';
import { OwnerNotifier } from '../owner.js';

type Params<S extends TSchema> = Static<S>;

const DIRECT_ONLY_TOOL_NAMES: ReadonlySet<string> = new Set([
  'identity_resolve',
  'steam_get_playtime',
  'amadeus_homelab_status',
  'amadeus_habitat_status',
  'amadeus_habitat_command',
  'amadeus_macos_host_status',
  'amadeus_nas',
  'amadeus_vps_report',
  'amadeus_web_image',
]);

function failure(error: unknown): unknown {
  return { status: 'error', message: error instanceof Error ? error.message : String(error) };
}

function makeTool<S extends TSchema>(
  api: OpenClawPluginApi,
  name: string,
  description: string,
  parameters: S,
  handler: (params: Params<S>, context: OpenClawPluginToolContext, notifier: OwnerNotifier,
    signal?: AbortSignal, toolCallId?: string) => Promise<unknown>,
): (context: OpenClawPluginToolContext) => AnyAgentTool {
  return (context) => ({
    name,
    label: name,
    description,
    ...(DIRECT_ONLY_TOOL_NAMES.has(name) ? { catalogMode: 'direct-only' as const } : {}),
    parameters,
    async execute(toolCallId, rawParams, signal) {
      try {
        const notifier = new OwnerNotifier(api, configFor(api));
        return jsonResult(await handler(rawParams as Params<S>, context, notifier, signal, toolCallId));
      } catch (error) {
        api.logger.warn(`${name} failed: ${error instanceof Error ? error.message : String(error)}`);
        return jsonResult(failure(error));
      }
    },
  });
}

export function registerTool<S extends TSchema>(
  api: OpenClawPluginApi,
  name: string,
  description: string,
  parameters: S,
  handler: (params: Params<S>, context: OpenClawPluginToolContext, notifier: OwnerNotifier,
    signal?: AbortSignal, toolCallId?: string) => Promise<unknown>,
): void {
  api.registerTool(makeTool(api, name, description, parameters, handler), { name });
}
