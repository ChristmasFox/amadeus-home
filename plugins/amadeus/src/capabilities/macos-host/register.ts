import type { OpenClawPluginApi, OpenClawPluginToolContext } from 'openclaw/plugin-sdk/core';
import { configFor, readOptionalFile, type AmadeusConfig } from '../../config.js';
import { requestJson } from '../../http.js';
import { isTrustedOwnerContext } from '../../owner.js';
import { Type } from 'typebox';
import { registerTool } from '../../shared/register-tool.js';
import { registerMacosHostToolGuard } from './tool-guard.js';

export function isGroupContext(context: OpenClawPluginToolContext): boolean {
  const conversationId = typeof context.nativeChannelId === 'string' ? context.nativeChannelId : '';
  const sessionKey = context.sessionKey ?? '';
  return /@g\.us$/u.test(conversationId) || /^-\d+$/u.test(conversationId) || /:group[:/]/u.test(sessionKey);
}

export function assertMacHostQueryContext(context: OpenClawPluginToolContext): void {
  if (!isTrustedOwnerContext(context) && !isGroupContext(context)) {
    throw new Error('macOS host telemetry requires owner or group query authorization');
  }
}

async function headers(config: AmadeusConfig): Promise<Record<string, string>> {
  const token = await readOptionalFile(config.macHostAgentTokenFile);
  return token ? { Authorization: `Bearer ${token}` } : {};
}

export async function requestMacHost(config: AmadeusConfig, path: string, signal?: AbortSignal): Promise<unknown> {
  try {
    return await requestJson(`${config.macHostAgentBaseUrl}${path}`, { headers: await headers(config), signal, timeoutMs: 8_000, includeErrorDetail: false });
  } catch {
    return { status: 'unavailable', error: 'host telemetry unavailable', host: config.macHostName ?? 'operator-mac' };
  }
}

export async function macHostStatus(config: AmadeusConfig, context: OpenClawPluginToolContext, signal?: AbortSignal): Promise<unknown> {
  assertMacHostQueryContext(context);
  return requestMacHost(config, '/v1/status', signal);
}

export async function macHostHistory(config: AmadeusConfig, context: OpenClawPluginToolContext, signal?: AbortSignal): Promise<unknown> {
  assertMacHostQueryContext(context);
  return requestMacHost(config, '/v1/history', signal);
}

export async function macHostProcesses(config: AmadeusConfig, context: OpenClawPluginToolContext, signal?: AbortSignal): Promise<unknown> {
  assertMacHostQueryContext(context);
  return requestMacHost(config, '/v1/processes', signal);
}

export async function macHostAnomalies(config: AmadeusConfig, signal?: AbortSignal): Promise<unknown> {
  return requestMacHost(config, '/v1/anomalies', signal);
}

// OpenClaw models commonly attach a short audit reason to read-only calls.
// Accepting it keeps the host tool strict while avoiding a schema rejection
// after the guest-shell guard redirects the model to the native capability.
const MacosHostParameters = Type.Object({
  reason: Type.Optional(Type.String({ maxLength: 200 })),
}, { additionalProperties: false });

export function registerMacosHost(api: OpenClawPluginApi): void {
  registerMacosHostToolGuard(api);
  registerTool(api, 'amadeus_macos_host_status', 'Read bounded, read-only telemetry from the configured operator macOS host in owner or group query contexts. It has no shell or control operation.', MacosHostParameters, async (_params, context, _notifier, signal) => macHostStatus(configFor(api), context, signal));
  registerTool(api, 'amadeus_macos_host_processes', 'Read bounded top CPU and memory processes from the configured operator macOS host in owner or group query contexts. It has no arbitrary command endpoint.', MacosHostParameters, async (_params, context, _notifier, signal) => macHostProcesses(configFor(api), context, signal));
}
