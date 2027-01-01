import type { OpenClawPluginToolContext } from 'openclaw/plugin-sdk/core';
import { conversationIdentity } from './conversation.js';
import { IdentityStore, type IdentityResolution, type PersonSnapshot } from '@agent/identity';
import { PubgDomainService, type ToolEnvelope } from '@rine-kit/pubg-domain';
import { PLUGIN_ID, type PluginConfig, configString } from './runtime.js';

export type IdentitySubjectInput = {
  playerIds?: string[];
  playerNames?: string[];
  personIds?: string[];
  personAliases?: string[];
  team?: boolean;
};

const identityStoreCache = new Map<string, IdentityStore>();

function identityFor(config: PluginConfig): IdentityStore {
  const databasePath = configString(config, 'identityDatabasePath', 'IDENTITY_DATABASE_PATH') ?? '/data/identity.sqlite';
  const presetsFile = configString(config, 'identityPresetsFile', 'IDENTITY_PRESETS_FILE');
  const key = `${databasePath}\u0000${presetsFile ?? ''}`;
  const existing = identityStoreCache.get(key);
  if (existing) {
    if (presetsFile) existing.refreshPresets(presetsFile);
    return existing;
  }
  const store = new IdentityStore(databasePath, presetsFile ? { presetsFile } : {});
  identityStoreCache.set(key, store);
  return store;
}

export function stripIdentityFields(input: IdentitySubjectInput): Omit<IdentitySubjectInput, 'personIds' | 'personAliases' | 'team'> {
  const { personIds: _personIds, personAliases: _personAliases, team: _team, ...rest } = input;
  return rest;
}

function subjectError(code: string, reason: string): ToolEnvelope {
  return {
    status: 'error',
    data: {},
    coverage: {
      status: 'SOURCE_UNAVAILABLE',
      complete: false,
      coverageStart: null,
      coverageEnd: null,
      checkedAt: new Date().toISOString(),
      failedMatchIds: [],
      sourceUnavailable: false,
      freshness: 'unknown',
    },
    asOf: new Date().toISOString(),
    metricVersion: 'pubg-metrics-v1',
    queryResolved: { tool: PLUGIN_ID, identity: 'required' },
    evidenceRefs: { matchIds: [], playerIds: [], fields: [], calculation: 'identity_resolution' },
    error: { code, retryable: false, reason },
  };
}

function accountIdsForPerson(person: PersonSnapshot, service: PubgDomainService): { playerIds: string[]; playerNames: string[] } {
  const accounts = person.externalAccounts.filter((account) => account.provider.toLowerCase() === 'pubg');
  const playerIds: string[] = [];
  const playerNames: string[] = [];
  for (const account of accounts) {
    const match = service.team.players.find((player) => [player.id, player.name, ...player.aliases].some((value) => value.toLocaleLowerCase() === account.externalId.toLocaleLowerCase()));
    if (match) playerIds.push(match.id);
    else playerNames.push(account.externalId);
  }
  return { playerIds: [...new Set(playerIds)], playerNames: [...new Set(playerNames)] };
}

async function resolvePersonAccounts(
  personIds: string[],
  service: PubgDomainService,
  config: PluginConfig,
  sessionId: string,
  signal?: AbortSignal,
): Promise<{ playerIds: string[]; playerNames: string[] } | ToolEnvelope> {
  const store = identityFor(config);
  const playerIds: string[] = [];
  const unresolvedNames: string[] = [];
  for (const personId of [...new Set(personIds.map((value) => value.trim()).filter(Boolean))]) {
    const person = store.getPerson(personId);
    if (!person) return subjectError('identity_person_not_found', personId);
    const accounts = accountIdsForPerson(person, service);
    if (!accounts.playerIds.length && !accounts.playerNames.length) return subjectError('identity_pubg_account_unbound', person.displayName);
    playerIds.push(...accounts.playerIds);
    unresolvedNames.push(...accounts.playerNames);
  }
  if (unresolvedNames.length) {
    const resolved = await service.resolvePlayers({ sessionId, playerNames: [...new Set(unresolvedNames)], ...(signal ? { signal } : {}) });
    const data = resolved.data && typeof resolved.data === 'object' ? resolved.data as Record<string, unknown> : {};
    const matches = Array.isArray(data.matches) ? data.matches : [];
    const resolvedIds = matches.flatMap((value) => {
      if (!value || typeof value !== 'object') return [];
      const accountId = (value as Record<string, unknown>).accountId;
      return typeof accountId === 'string' && accountId.trim() ? [accountId.trim()] : [];
    });
    if (resolved.status !== 'ok' || resolvedIds.length !== unresolvedNames.length) {
      return subjectError('identity_pubg_account_unresolved', unresolvedNames.join(','));
    }
    playerIds.push(...resolvedIds);
  }
  return { playerIds: [...new Set(playerIds)], playerNames: [] };
}

export async function prepareIdentitySubject(
  service: PubgDomainService,
  config: PluginConfig,
  input: IdentitySubjectInput,
  toolContext: OpenClawPluginToolContext,
  sessionId: string,
  signal?: AbortSignal,
): Promise<IdentitySubjectInput | ToolEnvelope> {
  const explicitPlayerIds = input.playerIds?.length ?? 0;
  const explicitPlayerNames = input.playerNames?.length ?? 0;
  const explicitPersons = input.personIds?.length ?? 0;
  const explicitAliases = input.personAliases?.length ?? 0;
  if (input.team === true) {
    if (explicitPlayerIds || explicitPlayerNames || explicitPersons || explicitAliases) return subjectError('identity_subject_conflict', 'team cannot be combined with another subject');
    return { ...stripIdentityFields(input), playerIds: service.team.players.map((player) => player.id) };
  }
  if (explicitPlayerIds || explicitPlayerNames) {
    if (explicitPersons || explicitAliases) return subjectError('identity_subject_conflict', 'personIds/personAliases cannot be combined with playerIds or playerNames');
    return stripIdentityFields(input);
  }
  if (explicitPersons && explicitAliases) {
    return subjectError('identity_subject_conflict', 'personIds cannot be combined with personAliases');
  }
  let personIds = input.personIds;
  if (!personIds?.length && explicitAliases) {
    const context = conversationIdentity(toolContext);
    const store = identityFor(config);
    const resolvedIds: string[] = [];
    for (const rawAlias of input.personAliases ?? []) {
      const alias = rawAlias.trim();
      if (!alias) continue;
      const resolution = store.resolve({ type: 'alias', alias }, context);
      if (resolution.status !== 'resolved' || !resolution.person) {
        return subjectError('identity_alias_unresolved', resolution.reason ?? alias);
      }
      resolvedIds.push(resolution.person.personId);
    }
    if (!resolvedIds.length) return subjectError('identity_alias_unresolved', 'empty_person_aliases');
    personIds = [...new Set(resolvedIds)];
  }
  if (!personIds?.length) {
    const context = conversationIdentity(toolContext);
    const resolution: IdentityResolution = identityFor(config).resolve({ type: 'self' }, context);
    if (resolution.status !== 'resolved' || !resolution.person) {
      return subjectError('identity_sender_unbound', resolution.reason ?? 'current sender is not bound to a canonical Person');
    }
    personIds = [resolution.person.personId];
  }
  const accounts = await resolvePersonAccounts(personIds, service, config, sessionId, signal);
  if (!('playerIds' in accounts)) return accounts;
  return { ...stripIdentityFields(input), playerIds: accounts.playerIds, ...(accounts.playerNames.length ? { playerNames: accounts.playerNames } : {}) };
}
