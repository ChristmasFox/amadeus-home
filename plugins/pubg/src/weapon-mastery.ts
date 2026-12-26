import { readFileSync } from 'node:fs';
import type { OpenClawPluginApi } from 'openclaw/plugin-sdk/core';
import { textResult } from 'openclaw/plugin-sdk/tool-results';
import { Type } from 'typebox';
import type { PubgDomainService, ResolvePlayersInput } from '@rine-kit/pubg-domain';

export type WeaponStatsBucket = Readonly<{
  kills: number;
  groggies: number;
  damage: number;
  headshots: number;
  defeats: number;
  mostKillsInGame: number;
  mostGroggiesInGame: number;
  longestKill: number;
}>;

export type WeaponMasteryEntry = Readonly<{
  weaponId: string;
  level: number;
  tier: number;
  xp: number;
  official: WeaponStatsBucket;
  competitive: WeaponStatsBucket;
  total: WeaponStatsBucket;
  legacyStatsTotal?: WeaponStatsBucket;
}>;

export type WeaponMasterySelection = Readonly<{
  matched: boolean;
  weapons: readonly WeaponMasteryEntry[];
}>;

export function normalizePubgApiKey(raw: string | undefined): string {
  if (!raw) return '';
  return raw.trim().replace(/^Bearer\s+/iu, '').trim();
}

function num(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

function parseBucket(raw: unknown): WeaponStatsBucket {
  const obj = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  return {
    kills: Math.round(num(obj.Kills)),
    groggies: Math.round(num(obj.Groggies)),
    damage: Math.round(num(obj.DamagePlayer)),
    headshots: Math.round(num(obj.HeadShots)),
    defeats: Math.round(num(obj.Defeats)),
    mostKillsInGame: Math.round(num(obj.MostKillsInAGame)),
    mostGroggiesInGame: Math.round(num(obj.MostGroggiesInAGame)),
    longestKill: Math.round(num(obj.LongestKill ?? obj.LongestDefeat)),
  };
}

function hasNonZeroStats(bucket: WeaponStatsBucket): boolean {
  return bucket.kills > 0 || bucket.groggies > 0 || bucket.damage > 0 || bucket.defeats > 0;
}

export function parseWeaponMasterySummaries(raw: unknown): readonly WeaponMasteryEntry[] {
  const root = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const data = root.data && typeof root.data === 'object' ? (root.data as Record<string, unknown>) : {};
  const attrs = data.attributes && typeof data.attributes === 'object' ? (data.attributes as Record<string, unknown>) : {};
  const summaries = attrs.weaponSummaries && typeof attrs.weaponSummaries === 'object'
    ? (attrs.weaponSummaries as Record<string, unknown>)
    : {};

  const entries: WeaponMasteryEntry[] = [];
  for (const [weaponId, value] of Object.entries(summaries)) {
    if (!value || typeof value !== 'object') continue;
    const item = value as Record<string, unknown>;
    const official = parseBucket(item.OfficialStatsTotal);
    const competitive = parseBucket(item.CompetitiveStatsTotal);
    const legacy = parseBucket(item.StatsTotal);
    const total: WeaponStatsBucket = {
      kills: official.kills + competitive.kills,
      groggies: official.groggies + competitive.groggies,
      damage: official.damage + competitive.damage,
      headshots: official.headshots + competitive.headshots,
      defeats: official.defeats + competitive.defeats,
      mostKillsInGame: Math.max(official.mostKillsInGame, competitive.mostKillsInGame),
      mostGroggiesInGame: Math.max(official.mostGroggiesInGame, competitive.mostGroggiesInGame),
      longestKill: Math.max(official.longestKill, competitive.longestKill),
    };
    const includeLegacy = !hasNonZeroStats(total) && hasNonZeroStats(legacy);
    entries.push({
      weaponId,
      level: Math.round(num(item.LevelCurrent)),
      tier: Math.round(num(item.TierCurrent)),
      xp: Math.round(num(item.XPTotal)),
      official,
      competitive,
      total,
      ...(includeLegacy ? { legacyStatsTotal: legacy } : {}),
    });
  }

  entries.sort((a, b) =>
    b.total.kills - a.total.kills ||
    b.total.groggies - a.total.groggies ||
    b.xp - a.xp ||
    a.weaponId.localeCompare(b.weaponId),
  );
  return entries;
}

function normalizeToken(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]/gu, '');
}

export function selectWeaponMastery(
  weapons: readonly WeaponMasteryEntry[],
  weaponQuery?: string,
  top?: number,
): WeaponMasterySelection {
  const query = typeof weaponQuery === 'string' ? normalizeToken(weaponQuery) : '';
  if (query) {
    const hits = weapons.filter((entry) => normalizeToken(entry.weaponId).includes(query));
    if (hits.length > 0) {
      return { matched: true, weapons: top ? hits.slice(0, top) : hits };
    }
  }
  const active = weapons.filter((entry) =>
    entry.xp > 0 || hasNonZeroStats(entry.total) || Boolean(entry.legacyStatsTotal),
  );
  const pool = active.length > 0 ? active : weapons;
  return {
    matched: false,
    weapons: top ? pool.slice(0, top) : pool,
  };
}

export async function fetchWeaponMastery(params: Readonly<{
  accountId: string;
  platform?: string;
  apiKey: string;
  apiBaseUrl?: string;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
}>): Promise<readonly WeaponMasteryEntry[]> {
  const cleanKey = normalizePubgApiKey(params.apiKey);
  if (!cleanKey) throw new Error('pubg_api_key_missing');
  const accountId = params.accountId.trim();
  if (!accountId || !/^account\.[a-zA-Z0-9_-]+$/u.test(accountId)) {
    throw new Error('invalid_account_id');
  }
  const platform = (params.platform || 'steam').trim();
  const baseUrl = (params.apiBaseUrl || 'https://api.pubg.com').replace(/\/+$/u, '');
  const url = `${baseUrl}/shards/${encodeURIComponent(platform)}/players/${encodeURIComponent(accountId)}/weapon_mastery`;
  const timeout = AbortSignal.timeout(15_000);
  const signal = params.signal ? AbortSignal.any([params.signal, timeout]) : timeout;
  const doFetch = params.fetchImpl ?? fetch;
  const response = await doFetch(url, {
    method: 'GET',
    headers: {
      Authorization: `Bearer ${cleanKey}`,
      Accept: 'application/vnd.api+json',
    },
    signal,
  });
  if (!response.ok) {
    throw new Error(`pubg_weapon_mastery_http_${response.status}`);
  }
  const json = await response.json();
  return parseWeaponMasterySummaries(json);
}

const WeaponMasteryParameters = Type.Object({
  personId: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })),
  personAlias: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })),
  playerName: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })),
  accountId: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })),
  weapon: Type.Optional(Type.String({
    minLength: 1,
    maxLength: 64,
    description: 'Optional case-insensitive substring of the official weaponId (e.g. PanzerFaust, M416, Mortar). If omitted or unmatched, all non-zero weapons are returned so you can match any nickname semantically.',
  })),
  top: Type.Optional(Type.Integer({ minimum: 1, maximum: 100 })),
}, { additionalProperties: false });

export function registerPubgWeaponMasteryTool(
  api: OpenClawPluginApi,
  getService: (config: Record<string, unknown>) => PubgDomainService,
  resolveSessionId: (ctx: { sessionKey?: string; sessionId?: string }) => string,
): void {
  api.registerTool(
    (ctx) => ({
      name: 'amadeus_pubg_weapon_mastery',
      label: 'PUBG Weapon Mastery',
      description: 'Fetch a player’s official lifetime PUBG weapon mastery stats (kills, groggies/knocks, damage, headshots, longest kill, level/tier) split by official (normal) and competitive (ranked) plus combined totals. Pass weapon (optional English/ID substring) or omit it to inspect all weapons and match any nickname semantically.',
      parameters: WeaponMasteryParameters,
      async execute(_id, raw, signal) {
        const params = (raw && typeof raw === 'object' ? raw : {}) as {
          personId?: string; personAlias?: string; playerName?: string; accountId?: string; weapon?: string; top?: number;
        };
        const pluginCfg = (api.pluginConfig ?? {}) as Record<string, unknown>;
        const apiKeyFile = typeof pluginCfg.apiKeyFile === 'string' && pluginCfg.apiKeyFile.trim()
          ? pluginCfg.apiKeyFile.trim()
          : process.env.PUBG_API_KEY_FILE?.trim();
        const apiKey = normalizePubgApiKey(apiKeyFile ? readFileSync(apiKeyFile, 'utf8') : process.env.PUBG_API_KEY);
        if (!apiKey) {
          const payload = { status: 'error', error: { code: 'api_key_missing', message: 'PUBG API key is not configured.' } };
          return textResult(JSON.stringify(payload), payload);
        }
        const apiBaseUrl = typeof pluginCfg.apiBaseUrl === 'string' && pluginCfg.apiBaseUrl.trim()
          ? pluginCfg.apiBaseUrl.trim()
          : process.env.PUBG_API_BASE_URL?.trim();
        let accountId = params.accountId?.trim();
        let playerName = params.playerName?.trim();
        let platform = 'steam';
        if (!accountId) {
          const service = getService(pluginCfg);
          const sessionId = resolveSessionId(ctx);
          const resolveInput: ResolvePlayersInput = {
            sessionId,
            ...(params.personId ? { personIds: [params.personId] } : {}),
            ...(params.personAlias ? { personAliases: [params.personAlias] } : {}),
            ...(params.playerName ? { playerNames: [params.playerName] } : {}),
          };
          const resolved = await service.resolvePlayers(resolveInput);
          const players = (resolved.data as { players?: Array<{ accountId?: string; name?: string }>; platform?: string } | undefined)?.players;
          const first = players?.[0];
          if (resolved.status !== 'ok' || !first?.accountId) {
            const payload = { status: 'error', error: { code: 'player_not_resolved', message: 'Could not resolve PUBG accountId for the requested player.' } };
            return textResult(JSON.stringify(payload), payload);
          }
          accountId = first.accountId;
          playerName = first.name ?? playerName;
          platform = (resolved.data as { platform?: string } | undefined)?.platform ?? platform;
        }
        try {
          const allWeapons = await fetchWeaponMastery({ accountId, platform, apiKey, apiBaseUrl, signal });
          const selection = selectWeaponMastery(allWeapons, params.weapon, params.top);
          const payload = {
            status: 'ok',
            data: {
              player: { accountId, ...(playerName ? { name: playerName } : {}), platform },
              totalWeapons: allWeapons.length,
              matched: selection.matched,
              ...(params.weapon ? { weaponQuery: params.weapon } : {}),
              weapons: selection.weapons,
            },
            replyGuide: 'Use exact numbers from official (normal), competitive (ranked), and total (official + competitive). Groggies means knocks (击倒). Never invent stats for weapons not present in weapons.',
          };
          return textResult(JSON.stringify(payload), payload);
        } catch (error) {
          const detail = error instanceof Error ? error.message : 'weapon_mastery_failed';
          const payload = { status: 'error', error: { code: 'weapon_mastery_unavailable', message: detail } };
          return textResult(JSON.stringify(payload), payload);
        }
      },
    }),
    { name: 'amadeus_pubg_weapon_mastery' },
  );
}
