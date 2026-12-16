import { readFile } from 'node:fs/promises';
import type { OpenClawPluginApi } from 'openclaw/plugin-sdk/core';

export const pluginConfigSchema = {
  jsonSchema: { type: 'object', additionalProperties: true },
} as const;

export interface AmadeusConfig {
  productRadarBaseUrl: string;
  productRadarApiKeyFile?: string;
  mediaAdapterBaseUrl: string;
  homeLabServiceBaseUrl: string;
  habitatServiceBaseUrl: string;
  habitatServiceTokenFile?: string;
  habitatLocalTokenFile?: string;
  openWrtBaseUrl: string;
  macSshHost: string;
  macSshUser: string;
  macSshKeyFile: string;
  macSshKnownHostsFile?: string;
  kookApiBaseUrl: string;
  kookTokenFile?: string;
  ownerTargetFile: string;
  ownerWhatsappAccountId: string;
  ownerNotificationDeliveryEnabled: boolean;
  notificationOutboxDir: string;
  notificationHoldFile?: string;
  identityDatabasePath: string;
  identityPresetsFile?: string;
  longbridgeApiBaseUrl: string;
  longbridgeAuthBaseUrl: string;
  longbridgeClientIdFile: string;
  longbridgeClientSecretFile?: string;
  longbridgeOAuthStateFile: string;
  longbridgeSdkTokenDir: string;
  macHostAgentBaseUrl: string;
  macHostAgentTokenFile: string;
  macHostName: string;
  imageAssetServiceBaseUrl: string;
  imageAssetServiceTokenFile: string;
  imageAssetContainerRoot: string;
  /** SearXNG used by the web image search tool (same instance as web_search). */
  searxngBaseUrl: string;
  kiwiVmBaseUrl: string;
  kiwiVmCredentialsFile: string;
  vpsSshHost: string;
  vpsSshUser: string;
  vpsSshPort: number;
  vpsSshKeyFile: string;
  vpsSshKnownHostsFile: string;
  vpsUsageStateFile: string;
  vpsAccountMapFile?: string;
  steamApiKeyFile?: string;
  steamApiBaseUrl: string;
  steamDatabasePath: string;
  /** 'off' keeps the presence service idle; 'deliver' lets it post to enabled groups. */
  steamBroadcastMode: 'off' | 'deliver';
  /** 'off' keeps autonomous main-group Lab chatter idle; 'deliver' lets enabled Lab personas occasionally start banter in the main group. */
  labChatterMode: 'off' | 'deliver';
  /** File containing the main WhatsApp group JID (`...@g.us`) for autonomous Lab chatter and Status audience discovery. */
  externalAisFile: string;
  labChatterGroupTargetFile: string;
  /** Persistent JSON file storing LabChatterController schedule, activity timestamp, and daily count across restarts. */
  labChatterStateFile: string;
  labChatterMinGapMinutes?: number;
  labChatterMaxGapMinutes?: number;
  labChatterMaxPerDay?: number;
  labChatterQuietMinutes?: number;
  labChatterActiveStartHour?: number;
  labChatterActiveEndHour?: number;
  labChatterActiveEndMinute?: number;
  labChatterPhotoProbability?: number;
  /** 'off' keeps autonomous WhatsApp Status (Stories) idle; 'deliver' lets enabled Lab personas post daily Statuses visible to main-group members. */
  labStatusMode: 'off' | 'deliver';
  /** Persistent JSON file storing daily life state and WhatsApp Status history for chat context and event rotation. */
  labLifeStateFile: string;
  luckinAuthDir: string;
  luckinMcpUrl: string;
  steamWhatsappAccountId: string;
  /** Origins whose share links a tool may declare as the reply's last line (see reply-links.ts). */
  replyLinkOrigins: string[];
}

function stringValue(value: unknown, fallback: string): string {
  return typeof value === 'string' && value.trim() ? value.trim() : fallback;
}

function originList(value: unknown): string[] {
  const items = Array.isArray(value) ? value : typeof value === 'string' ? value.split(',') : [];
  const origins: string[] = [];
  for (const item of items) {
    try {
      const url = new URL(String(item).trim());
      if (url.protocol === 'https:') origins.push(url.origin);
    } catch { /* ignore malformed entries */ }
  }
  return [...new Set(origins)];
}

function integerValue(value: unknown, fallback: number): number {
  const parsed = typeof value === 'number' ? value : Number(value);
  return Number.isInteger(parsed) && parsed >= 1 && parsed <= 65_535 ? parsed : fallback;
}

function optionalBoundedInteger(value: unknown, min: number, max: number, name: string): number | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  const parsed = typeof value === 'number' ? value : Number(value);
  if (!Number.isInteger(parsed) || parsed < min || parsed > max) {
    throw new Error(`${name} must be an integer between ${min} and ${max}`);
  }
  return parsed;
}

function optionalProbability(value: unknown, name: string): number | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  const parsed = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(parsed) || parsed < 0 || parsed > 1) {
    throw new Error(`${name} must be a number between 0 and 1`);
  }
  return parsed;
}

export function ownerRouting(api: Pick<OpenClawPluginApi, 'pluginConfig'>) {
  const value = api.pluginConfig ?? {};
  return {
    ownerTargetFile: stringValue(value.ownerTargetFile ?? process.env.OWNER_WHATSAPP_TARGET_FILE, '/run/secrets/owner_whatsapp_target'),
    ownerWhatsappAccountId: stringValue(value.ownerWhatsappAccountId ?? process.env.OWNER_WHATSAPP_ACCOUNT_ID, 'secondary'),
  };
}

export function configFor(api: OpenClawPluginApi): AmadeusConfig {
  const value = api.pluginConfig ?? {};
  const owner = ownerRouting(api);
  const env = (name: string): string | undefined => process.env[name]?.trim() || undefined;
  const file = (key: string, envName: string, fallback: string): string => stringValue(value[key] ?? env(envName), fallback);
  const optionalFile = (key: string, envName: string): string | undefined => stringValue(value[key] ?? env(envName), '') || undefined;
  const habitatLocalTokenFile = optionalFile('habitatLocalTokenFile', 'AMADEUS_HABITAT_LOCAL_TOKEN_FILE');
  const habitatServiceTokenFile = optionalFile('habitatServiceTokenFile', 'AMADEUS_HABITAT_SERVICE_TOKEN_FILE');
  const productRadarApiKeyFile = optionalFile('productRadarApiKeyFile', 'PRODUCT_RADAR_API_KEY_FILE');
  const macSshKnownHostsFile = optionalFile('macSshKnownHostsFile', 'MAC_CONTROL_KNOWN_HOSTS_FILE');
  const kookTokenFile = optionalFile('kookTokenFile', 'KOOK_BOT_TOKEN_FILE');
  const identityPresetsFile = optionalFile('identityPresetsFile', 'IDENTITY_PRESETS_FILE');
  const longbridgeClientSecretFile = optionalFile('longbridgeClientSecretFile', 'LONGBRIDGE_CLIENT_SECRET_FILE');
  const macHostAgentTokenFile = optionalFile('macHostAgentTokenFile', 'MAC_HOST_AGENT_TOKEN_FILE');
  const imageAssetServiceTokenFile = optionalFile('imageAssetServiceTokenFile', 'AMADEUS_IMAGE_SERVICE_TOKEN_FILE');
  const vpsAccountMapFile = optionalFile('vpsAccountMapFile', 'VPS_ACCOUNT_MAP_FILE');
  const notificationHoldFile = optionalFile('notificationHoldFile', 'OWNER_NOTIFICATION_HOLD_FILE');
  const steamApiKeyFile = optionalFile('steamApiKeyFile', 'STEAM_API_KEY_FILE');
  const steamMode = value.steamBroadcastMode ?? env('STEAM_BROADCAST_MODE') ?? 'off';
  if (steamMode !== 'off' && steamMode !== 'deliver') throw new Error('steamBroadcastMode must be off or deliver');
  const labChatterMode = value.labChatterMode ?? env('AMADEUS_LAB_CHATTER_MODE') ?? 'off';
  if (labChatterMode !== 'off' && labChatterMode !== 'deliver') throw new Error('labChatterMode must be off or deliver');
  const labChatterMinGapMinutes = optionalBoundedInteger(value.labChatterMinGapMinutes ?? env('AMADEUS_LAB_CHATTER_MIN_GAP_MINUTES'), 5, 720, 'labChatterMinGapMinutes');
  const labChatterMaxGapMinutes = optionalBoundedInteger(value.labChatterMaxGapMinutes ?? env('AMADEUS_LAB_CHATTER_MAX_GAP_MINUTES'), 5, 1440, 'labChatterMaxGapMinutes');
  const labChatterMaxPerDay = optionalBoundedInteger(value.labChatterMaxPerDay ?? env('AMADEUS_LAB_CHATTER_MAX_PER_DAY'), 1, 48, 'labChatterMaxPerDay');
  const labChatterQuietMinutes = optionalBoundedInteger(value.labChatterQuietMinutes ?? env('AMADEUS_LAB_CHATTER_QUIET_MINUTES'), 0, 180, 'labChatterQuietMinutes');
  const labChatterActiveStartHour = optionalBoundedInteger(value.labChatterActiveStartHour ?? env('AMADEUS_LAB_CHATTER_ACTIVE_START_HOUR'), 0, 23, 'labChatterActiveStartHour');
  const labChatterActiveEndHour = optionalBoundedInteger(value.labChatterActiveEndHour ?? env('AMADEUS_LAB_CHATTER_ACTIVE_END_HOUR'), 0, 23, 'labChatterActiveEndHour');
  const labChatterActiveEndMinute = optionalBoundedInteger(value.labChatterActiveEndMinute ?? env('AMADEUS_LAB_CHATTER_ACTIVE_END_MINUTE'), 0, 59, 'labChatterActiveEndMinute');
  const labChatterPhotoProbability = optionalProbability(value.labChatterPhotoProbability ?? env('AMADEUS_LAB_CHATTER_PHOTO_PROBABILITY'), 'labChatterPhotoProbability');
  const labStatusMode = value.labStatusMode ?? env('AMADEUS_LAB_STATUS_MODE') ?? 'off';
  if (labStatusMode !== 'off' && labStatusMode !== 'deliver') throw new Error('labStatusMode must be off or deliver');
  const ownerDeliverySetting = value.ownerNotificationDeliveryEnabled ?? env('OWNER_NOTIFICATION_DELIVERY_ENABLED');
  let ownerNotificationDeliveryEnabled: boolean;
  if (ownerDeliverySetting === undefined) ownerNotificationDeliveryEnabled = true;
  else if (ownerDeliverySetting === true || ownerDeliverySetting === 'true') ownerNotificationDeliveryEnabled = true;
  else if (ownerDeliverySetting === false || ownerDeliverySetting === 'false') ownerNotificationDeliveryEnabled = false;
  else throw new Error('ownerNotificationDeliveryEnabled must be a boolean');
  return {
    productRadarBaseUrl: file('productRadarBaseUrl', 'PRODUCT_RADAR_BASE_URL', 'http://product-radar:5315').replace(/\/$/u, ''),
    ...(productRadarApiKeyFile ? { productRadarApiKeyFile } : {}),
    mediaAdapterBaseUrl: file('mediaAdapterBaseUrl', 'MEDIA_ADAPTER_BASE_URL', 'http://media-organizer-adapter:8765').replace(/\/$/u, ''),
    habitatServiceBaseUrl: file('habitatServiceBaseUrl', 'AMADEUS_HABITAT_SERVICE_BASE_URL', 'http://host.docker.internal:18812'),
    ...(habitatServiceTokenFile ? { habitatServiceTokenFile } : {}),
    ...(habitatLocalTokenFile ? { habitatLocalTokenFile } : {}),
    homeLabServiceBaseUrl: file('homeLabServiceBaseUrl', 'HOME_LAB_SERVICE_BASE_URL', 'http://host.docker.internal').replace(/\/$/u, ''),
    openWrtBaseUrl: file('openWrtBaseUrl', 'OPENWRT_BASE_URL', 'http://192.168.5.1').replace(/\/$/u, ''),
    macSshHost: file('macSshHost', 'MAC_CONTROL_HOST', 'host.docker.internal'),
    macSshUser: file('macSshUser', 'MAC_CONTROL_USER', ''),
    macSshKeyFile: file('macSshKeyFile', 'MAC_CONTROL_KEY', '/run/secrets/mac_ssh_key'),
    ...(macSshKnownHostsFile ? { macSshKnownHostsFile } : {}),
    kookApiBaseUrl: file('kookApiBaseUrl', 'KOOK_API_BASE_URL', 'https://www.kookapp.cn/api/v3').replace(/\/$/u, ''),
    ...(kookTokenFile ? { kookTokenFile } : {}),
    ...owner,
    ownerNotificationDeliveryEnabled,
    notificationOutboxDir: file('notificationOutboxDir', 'OWNER_NOTIFICATION_OUTBOX_DIR', '/var/lib/openclaw/notifications'),
    ...(notificationHoldFile ? { notificationHoldFile } : {}),
    identityDatabasePath: file('identityDatabasePath', 'IDENTITY_DATABASE_PATH', '/data/identity.sqlite'),
    ...(identityPresetsFile ? { identityPresetsFile } : {}),
    longbridgeApiBaseUrl: file('longbridgeApiBaseUrl', 'LONGBRIDGE_API_BASE_URL', 'https://openapi.longbridge.com').replace(/\/$/u, ''),
    longbridgeAuthBaseUrl: file('longbridgeAuthBaseUrl', 'LONGBRIDGE_AUTH_BASE_URL', 'https://openapi.longbridge.com').replace(/\/$/u, ''),
    longbridgeClientIdFile: file('longbridgeClientIdFile', 'LONGBRIDGE_CLIENT_ID_FILE', '/run/secrets/longbridge_client_id'),
    ...(longbridgeClientSecretFile ? { longbridgeClientSecretFile } : {}),
    longbridgeOAuthStateFile: file('longbridgeOAuthStateFile', 'LONGBRIDGE_OAUTH_STATE_FILE', '/data/longbridge-oauth.json'),
    longbridgeSdkTokenDir: file('longbridgeSdkTokenDir', 'LONGBRIDGE_SDK_TOKEN_DIR', '/home/node/.longbridge/openapi/tokens'),
    macHostAgentBaseUrl: file('macHostAgentBaseUrl', 'MAC_HOST_AGENT_BASE_URL', 'http://host.docker.internal:18791').replace(/\/$/u, ''),
    macHostAgentTokenFile: macHostAgentTokenFile ?? '/run/secrets/mac_host_agent_token',
    macHostName: file('macHostName', 'MAC_HOST_NAME', 'operator-mac'),
    imageAssetServiceBaseUrl: file('imageAssetServiceBaseUrl', 'AMADEUS_IMAGE_SERVICE_BASE_URL', 'http://host.docker.internal:18792').replace(/\/$/u, ''),
    imageAssetServiceTokenFile: imageAssetServiceTokenFile ?? '/run/secrets/amadeus_image_service_token',
    imageAssetContainerRoot: file('imageAssetContainerRoot', 'AMADEUS_IMAGE_ASSET_CONTAINER_ROOT', '/var/lib/amadeus/image-assets').replace(/\/$/u, ''),
    searxngBaseUrl: file('searxngBaseUrl', 'SEARXNG_BASE_URL', 'http://searxng:8080').replace(/\/$/u, ''),
    kiwiVmBaseUrl: file('kiwiVmBaseUrl', 'KIWIVM_BASE_URL', 'https://api.64clouds.com/v1').replace(/\/$/u, ''),
    kiwiVmCredentialsFile: file('kiwiVmCredentialsFile', 'KIWIVM_CREDENTIALS_FILE', '/run/secrets/kiwivm_credentials.json'),
    vpsSshHost: file('vpsSshHost', 'VPS_SSH_HOST', 'amadeus-gateway'),
    vpsSshUser: file('vpsSshUser', 'VPS_SSH_USER', 'vps-readonly'),
    vpsSshPort: integerValue(value.vpsSshPort ?? env('VPS_SSH_PORT'), 22),
    vpsSshKeyFile: file('vpsSshKeyFile', 'VPS_SSH_KEY_FILE', '/run/secrets/vps_ssh_key'),
    vpsSshKnownHostsFile: file('vpsSshKnownHostsFile', 'VPS_SSH_KNOWN_HOSTS_FILE', '/run/secrets/vps_ssh_known_hosts'),
    vpsUsageStateFile: file('vpsUsageStateFile', 'VPS_USAGE_STATE_FILE', '/data/vps-usage-state.json'),
    ...(vpsAccountMapFile ? { vpsAccountMapFile } : {}),
    ...(steamApiKeyFile ? { steamApiKeyFile } : {}),
    steamApiBaseUrl: file('steamApiBaseUrl', 'STEAM_API_BASE_URL', 'https://api.steampowered.com').replace(/\/$/u, ''),
    steamDatabasePath: file('steamDatabasePath', 'STEAM_DATABASE_PATH', '/data/steam.sqlite'),
    steamBroadcastMode: steamMode,
    labChatterMode,
    externalAisFile: file('externalAisFile', 'AMADEUS_EXTERNAL_AIS_FILE', '/data/amadeus-external-ais.json'),
    labChatterGroupTargetFile: file('labChatterGroupTargetFile', 'AMADEUS_LAB_CHATTER_GROUP_TARGET_FILE', '/data/pubg-review-group-target'),
    labChatterStateFile: file('labChatterStateFile', 'AMADEUS_LAB_CHATTER_STATE_FILE', '/data/lab-chatter-state.json'),
    ...(labChatterMinGapMinutes !== undefined ? { labChatterMinGapMinutes } : {}),
    ...(labChatterMaxGapMinutes !== undefined ? { labChatterMaxGapMinutes } : {}),
    ...(labChatterMaxPerDay !== undefined ? { labChatterMaxPerDay } : {}),
    ...(labChatterQuietMinutes !== undefined ? { labChatterQuietMinutes } : {}),
    ...(labChatterActiveStartHour !== undefined ? { labChatterActiveStartHour } : {}),
    ...(labChatterActiveEndHour !== undefined ? { labChatterActiveEndHour } : {}),
    ...(labChatterActiveEndMinute !== undefined ? { labChatterActiveEndMinute } : {}),
    ...(labChatterPhotoProbability !== undefined ? { labChatterPhotoProbability } : {}),
    labStatusMode,
    labLifeStateFile: file('labLifeStateFile', 'AMADEUS_LAB_LIFE_STATE_FILE', '/data/lab-life-state.json'),
    luckinAuthDir: file('luckinAuthDir', 'LUCKIN_AUTH_DIR', '/data/luckin-auth').replace(/\/$/u, ''),
    luckinMcpUrl: file('luckinMcpUrl', 'LUCKIN_MCP_URL', 'https://gwmcp.lkcoffee.com/order/user/mcp'),
    steamWhatsappAccountId: file('steamWhatsappAccountId', 'STEAM_WHATSAPP_ACCOUNT_ID', owner.ownerWhatsappAccountId),
    replyLinkOrigins: originList(value.replyLinkOrigins ?? env('AMADEUS_REPLY_LINK_ORIGINS')),
  };
}

export async function readOptionalFile(path: string | undefined): Promise<string | undefined> {
  if (!path) return undefined;
  try {
    const value = await readFile(path, 'utf8');
    return value.trim() || undefined;
  } catch {
    return undefined;
  }
}

export async function readRequiredFile(path: string, label: string): Promise<string> {
  const value = await readOptionalFile(path);
  if (!value) throw new Error(`${label} is unavailable`);
  return value;
}
