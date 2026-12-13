import type { AnyAgentTool, OpenClawPluginApi, OpenClawPluginToolContext } from 'openclaw/plugin-sdk/core';
import { textResult } from 'openclaw/plugin-sdk/tool-results';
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

function compactResult(details: unknown) {
  return textResult(JSON.stringify(details), details);
}

function makeTool<S extends TSchema>(
  api: OpenClawPluginApi,
  name: string,
  description: string,
  parameters: S,
  handler: (params: Params<S>, context: OpenClawPluginToolContext, notifier: OwnerNotifier,
    signal?: AbortSignal, toolCallId?: string) => Promise<unknown>,
): (context: OpenClawPluginToolContext) => AnyAgentTool {
  const groupSteamTool = name === 'steam_get_profile' || name === 'steam_friends_status' || name === 'steam_game_info';
  return (context) => ({
    name,
    label: name,
    description,
    ...((groupSteamTool &&
        (context.agentId ?? 'main') === 'main' && (context.messageChannel ?? 'whatsapp') === 'whatsapp' &&
        /^agent:main:whatsapp:group:\d+(?:-\d+)?@g\.us(?::thread:whatsapp-account-[a-z0-9_-]+)?$/u.test(context.sessionKey ?? '')) ||
      DIRECT_ONLY_TOOL_NAMES.has(name) ? { catalogMode: 'direct-only' as const } : {}),
    parameters,
    async execute(toolCallId, rawParams, signal) {
      try {
        const notifier = new OwnerNotifier(api, configFor(api));
        return compactResult(await handler(rawParams as Params<S>, context, notifier, signal, toolCallId));
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        api.logger.warn(`${name} failed: ${message}`);
        return compactResult({ status: 'error', message });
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
