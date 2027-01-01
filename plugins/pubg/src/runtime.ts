import { sources } from './scoreboard.js';
import { readFileSync } from 'node:fs';
import { Static, Type } from 'typebox';
import { record } from './tool-result.js';
import { LabTelemetryDownloader, LabTelemetryRepository } from './telemetry-recovery.js';
import { LabPubgApiClient } from './player-checks.js';
import { normalizePubgApiKey } from './weapon-mastery.js';
import { queryShareFor as sharedQueryShareFor, type ShareAppender } from '@rine-kit/pubg-reply';
import {
  assertTeamConfig,
  PubgDomainService,
  SqlitePubgRepository,
  SqlitePubgRepositoryAdapter,
  TelemetryWorker,
  createTeamContext,
  loadTeamConfig,
} from '@rine-kit/pubg-domain';
import { RawTelemetryArchive } from '@rine-kit/pubg-intelligence/archive';

export const PLUGIN_ID = 'pubg';

export const PluginConfigSchema = Type.Object({
  databasePath: Type.Optional(Type.String({ maxLength: 1024 })),
  telemetryArchiveDir: Type.Optional(Type.String({ maxLength: 1024 })),
  teamConfigFile: Type.Optional(Type.String({ maxLength: 1024 })),
  apiKeyFile: Type.Optional(Type.String({ maxLength: 1024 })),
  apiBaseUrl: Type.Optional(Type.String({ maxLength: 512 })),
  timezone: Type.Optional(Type.String({ maxLength: 128 })),
  businessDayStart: Type.Optional(Type.String({ pattern: '^(?:[01][0-9]|2[0-3]):[0-5][0-9]$' })),
  maxMatches: Type.Optional(Type.Integer({ minimum: 1, maximum: 1000 })),
  freshnessMs: Type.Optional(Type.Integer({ minimum: 1000, maximum: 86_400_000 })),
  identityDatabasePath: Type.Optional(Type.String({ maxLength: 1024 })),
  identityPresetsFile: Type.Optional(Type.String({ maxLength: 1024 })),
  sessionReviewMode: Type.Optional(Type.Union([Type.Literal('off'), Type.Literal('dry-run'), Type.Literal('deliver')])),
  reviewGroupTargetFile: Type.Optional(Type.String({ maxLength: 1024 })),
  reviewGroupExpectedName: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })),
  reviewGroupAccountId: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })),
  reviewPageBaseUrl: Type.Optional(Type.String({ maxLength: 512 })),
  ownerNotificationOutboxDir: Type.Optional(Type.String({ maxLength: 1024 })),
}, { additionalProperties: false });

export type PluginConfig = Static<typeof PluginConfigSchema>;

const serviceCache = new Map<string, PubgDomainService>();

export function configString(config: PluginConfig, key: keyof PluginConfig, envKey: string): string | undefined {
  const configured = config[key];
  return typeof configured === 'string' && configured.trim() ? configured.trim() : process.env[envKey]?.trim() || undefined;
}

function readLabTeam(path: string | undefined) {
  if (!path) throw new Error('team_config_file_required');
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    throw new Error('team_config_unreadable');
  }
  const team = assertTeamConfig(raw);
  const selected = record(raw)?.clipsPlayerId;
  const clipsPlayerId = team.players.find(player => player.id === selected)?.id ?? null;
  return { team, clipsPlayerId };
}

function makeService(config: PluginConfig): PubgDomainService {
  const databasePath = configString(config, 'databasePath', 'PUBG_DATABASE_PATH') ?? '/data/pubg.sqlite';
  const archiveDirectory = configString(config, 'telemetryArchiveDir', 'PUBG_TELEMETRY_ARCHIVE_DIR') ?? '/var/lib/amadeus/pubg-telemetry-archive';
  const teamConfigFile = configString(config, 'teamConfigFile', 'PUBG_TEAM_CONFIG_FILE');
  const { team, clipsPlayerId } = readLabTeam(teamConfigFile);
  const apiKeyFile = configString(config, 'apiKeyFile', 'PUBG_API_KEY_FILE');
  const rawApiKey = apiKeyFile ? readFileSync(apiKeyFile, 'utf8') : process.env.PUBG_API_KEY;
  const apiKey = normalizePubgApiKey(rawApiKey) || undefined;
  const apiBaseUrl = configString(config, 'apiBaseUrl', 'PUBG_API_BASE_URL');
  const apiClient = apiKey
    ? new LabPubgApiClient({ apiKey, ...(apiBaseUrl ? { baseUrl: apiBaseUrl } : {}) })
    : undefined;
  const teamContext = createTeamContext('private', team);
  const sqlite = new SqlitePubgRepository(databasePath);
  const repository = apiClient
    ? new LabTelemetryRepository(sqlite, teamContext, clipsPlayerId)
    : new SqlitePubgRepositoryAdapter(sqlite, teamContext);
  const service = new PubgDomainService({
    teamContext,
    repository,
    ...(apiClient ? {
      apiClient,
      telemetryWorker: new TelemetryWorker({
        team, store: repository,
        downloader: new LabTelemetryDownloader({
          apiKey: apiClient.apiKey, baseUrl: apiClient.baseUrl, archive: new RawTelemetryArchive(archiveDirectory),
        }),
      }),
    } : {}),
    ...(configString(config, 'timezone', 'PUBG_TIMEZONE') ? { timezone: configString(config, 'timezone', 'PUBG_TIMEZONE') } : {}),
    ...(configString(config, 'businessDayStart', 'PUBG_BUSINESS_DAY_START') ? { businessDayStart: configString(config, 'businessDayStart', 'PUBG_BUSINESS_DAY_START') } : {}),
    ...(config.maxMatches ? { maxMatches: config.maxMatches } : {}),
    ...(config.freshnessMs ? { freshnessMs: config.freshnessMs } : {}),
  });
  sources.set(service,{db:sqlite,api:apiClient,archive:new RawTelemetryArchive(archiveDirectory)});
  return service;
}

export function serviceFor(config: PluginConfig): PubgDomainService {
  const databasePath = configString(config, 'databasePath', 'PUBG_DATABASE_PATH') ?? '/data/pubg.sqlite';
  const archiveDirectory = configString(config, 'telemetryArchiveDir', 'PUBG_TELEMETRY_ARCHIVE_DIR') ?? '/var/lib/amadeus/pubg-telemetry-archive';
  const teamConfigFile = configString(config, 'teamConfigFile', 'PUBG_TEAM_CONFIG_FILE') ?? '';
  const apiBaseUrl = configString(config, 'apiBaseUrl', 'PUBG_API_BASE_URL') ?? '';
  const key = JSON.stringify({ databasePath, archiveDirectory, teamConfigFile, apiBaseUrl });
  const current = serviceCache.get(key);
  if (current) return current;
  const service = makeService(config);
  serviceCache.set(key, service);
  return service;
}

const shareStores = new Map<string, SqlitePubgRepository>();
const shareSquads = new Map<string, string>();

/** Appends the share link to query answers when the plugin knows the Intelligence Lab origin (reviewPageBaseUrl). */
export function queryShareFor(name: string, config: PluginConfig): ShareAppender | undefined {
  const shareBaseUrl = configString(config, 'reviewPageBaseUrl', 'PUBG_REVIEW_PAGE_BASE_URL');
  if (!shareBaseUrl) return undefined;
  const databasePath = configString(config, 'databasePath', 'PUBG_DATABASE_PATH') ?? '/data/pubg.sqlite';
  const teamConfigFile = configString(config, 'teamConfigFile', 'PUBG_TEAM_CONFIG_FILE');
  const squadKey = teamConfigFile ?? '';
  if (!shareSquads.has(squadKey)) shareSquads.set(squadKey, loadTeamConfig({ path: teamConfigFile, required: true }).id);
  return sharedQueryShareFor(name, {
    shareBaseUrl,
    squadId: shareSquads.get(squadKey)!,
    store: () => {
      let store = shareStores.get(databasePath);
      if (!store) { store = new SqlitePubgRepository(databasePath); shareStores.set(databasePath, store); }
      return store;
    },
  });
}
