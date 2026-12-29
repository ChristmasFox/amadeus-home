import type { OpenClawPluginToolContext } from 'openclaw/plugin-sdk/core';
import {
  IdentityStore,
  type AddressingRecord,
  type AliasScope,
  type IdentityContext,
  type TrustedChannelIdentity,
} from '@agent/identity';
import type { AmadeusConfig } from './config.js';
import { chatKind } from './remember.js';

export type IdentityResolveReference = 'self' | 'alias' | 'person' | 'mention' | 'reply_sender';
export type IdentityMutationTarget = 'current_sender' | 'mention' | 'reply_sender';

export interface IdentityResolveInput {
  reference: IdentityResolveReference;
  alias?: string;
  personId?: string;
  scope?: AliasScope;
  mentionIndex?: number;
}

export interface IdentityGetPersonInput {
  personId?: string;
  displayName?: string;
}

export interface IdentityBindChannelInput {
  personId: string;
  target?: IdentityMutationTarget;
  mentionIndex?: number;
}

export interface IdentityAddAliasInput {
  personId: string;
  alias: string;
  scope: AliasScope;
  source: 'confirmed' | 'observed';
  confidence?: number;
  evidenceSummary?: string;
}

export interface IdentityLinkAccountInput {
  personId: string;
  provider: string;
  externalId: string;
  label?: string;
}

export interface IdentityListCandidatesInput {
  scope?: AliasScope;
}

export interface IdentityConfirmCandidateInput {
  candidateId: string;
}

const stores = new Map<string, IdentityStore>();

interface TrustedInboundReply {
  replySender: TrustedChannelIdentity;
  expiresAt: number;
}

interface TrustedInboundSender {
  senderId: string;
  expiresAt: number;
}

const trustedInboundReplies = new Map<string, TrustedInboundReply>();
const trustedInboundSenders = new Map<string, TrustedInboundSender>();
const TRUSTED_INBOUND_REPLY_TTL_MS = 5 * 60 * 1000;

function text(value: unknown): string | undefined {
  if (typeof value === 'string' && value.trim()) return value.trim();
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return undefined;
}

function object(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function storeKey(config: AmadeusConfig) {
  return `${config.identityDatabasePath}\u0000${config.identityPresetsFile ?? ''}`;
}

function identityStore(config: AmadeusConfig): IdentityStore {
  const key = storeKey(config);
  const existing = stores.get(key);
  if (existing) {
    if (config.identityPresetsFile) existing.refreshPresets(config.identityPresetsFile);
    return existing;
  }
  const store = new IdentityStore(config.identityDatabasePath, config.identityPresetsFile ? { presetsFile: config.identityPresetsFile } : {});
  stores.set(key, store);
  return store;
}

/** The reviewed forms of address for one group (empty when none are configured). */
export function groupAddressing(config: AmadeusConfig, groupId: string): AddressingRecord[] {
  return identityStore(config).listAddressing('group', groupId);
}

/** Use only reviewed, unambiguous names bound to this exact WhatsApp group. */
export function reviewedGroupSenders(config: AmadeusConfig, groupId: string) {
  const store = identityStore(config);
  const records = store.listAddressing('group', groupId);
  const names = new Map<string, string>();
  const rows = store.db.prepare(`
    SELECT platform_user_id, min(person_id) AS person FROM channel_identities
    WHERE channel='whatsapp' AND conversation_id=?
    GROUP BY platform_user_id HAVING count(DISTINCT person_id)=1
  `).all(groupId);
  for (const row of rows) {
    const member = records.find(r => r.personId === row.person);
    if (member && records.filter(r => r.addressAs === member.addressAs).length === 1) {
      names.set(String(row.platform_user_id), member.addressAs);
    }
  }
  return names;
}

/** Only borrow an open store. Opening or refreshing it can write presets. */
export function prepareGroupAddressing(config: AmadeusConfig, groupId: string) {
  const store = stores.get(storeKey(config));
  if (!store) return;
  // data_version covers other connections, total_changes covers our own.
  const version = store.db.prepare('SELECT data_version, total_changes() AS writes FROM pragma_data_version');
  const before = version.get();
  if (!before) return;
  const unchanged = () => {
    const now = version.get();
    return now?.data_version === before.data_version && now?.writes === before.writes;
  };
  const records = store.listAddressing('group', groupId);
  if (!unchanged()) return;
  return { records, current: (next: AmadeusConfig) => identityStore(next) === store && unchanged() };
}

export interface GroupMemberMention {
  personId: string;
  addressAs: string;
  names: string[];
  e164: string;
}

function normalizeWhatsAppE164(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.includes('@lid')) return undefined;
  const withoutDomain = trimmed.replace(/@s\.whatsapp\.net$/iu, '').replace(/^whatsapp:/iu, '');
  const digits = withoutDomain.replace(/^\+/u, '');
  return /^[1-9]\d{6,14}$/u.test(digits) ? `+${digits}` : undefined;
}

/** Reviewed group members who also have a verified WhatsApp E.164 identity in the identity store. */
export function groupMemberWhatsAppMentions(config: AmadeusConfig, groupId: string): GroupMemberMention[] {
  if (!/@g\.us$/u.test(groupId)) return [];
  const store = identityStore(config);
  const records = store.listAddressing('group', groupId);
  if (!records.length) return [];
  const stmt = store.db.prepare(
    `SELECT platform_user_id FROM channel_identities WHERE person_id = ? AND channel = 'whatsapp' ORDER BY (conversation_id = ?) DESC, updated_at DESC`,
  );
  const members: GroupMemberMention[] = [];
  for (const record of records) {
    const rows = stmt.all(record.personId, groupId) as Array<{ platform_user_id?: unknown }>;
    const e164 = rows.map((row) => normalizeWhatsAppE164(row.platform_user_id)).find(Boolean);
    if (!e164) continue;
    const avoid = new Set(record.avoid.map((name) => name.trim().toLocaleLowerCase()));
    const names = [record.addressAs, record.displayName, ...record.aliases]
      .map((name) => name.trim())
      .filter((name) => name.length > 0 && !avoid.has(name.toLocaleLowerCase()))
      .filter((name, index, all) => all.findIndex((c) => c.toLocaleLowerCase() === name.toLocaleLowerCase()) === index);
    if (!names.length) continue;
    members.push({ personId: record.personId, addressAs: record.addressAs, names, e164 });
  }
  return members;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
}

/**
 * Resolve `@<member name>` tags in group text to native WhatsApp `@+<e164>` mentions.
 * Leaves email-like tokens (`a@b`) untouched, matches longest names first, and skips
 * unknown or excluded E.164 targets (fail-closed).
 */
export function resolveGroupMemberMentions(
  text: string,
  members: readonly GroupMemberMention[],
  excludeE164?: string,
): string {
  if (!text.includes('@') || !members.length) return text;
  const candidates: Array<{ name: string; e164: string; ascii: boolean }> = [];
  for (const member of members) {
    if (!/^\+[1-9]\d{6,14}$/u.test(member.e164)) continue;
    if (excludeE164 && member.e164 === excludeE164) continue;
    for (const name of member.names) {
      candidates.push({ name, e164: member.e164, ascii: /^[\x20-\x7e]+$/u.test(name) });
    }
  }
  candidates.sort((a, b) => b.name.length - a.name.length);
  let out = text;
  for (const { name, e164, ascii } of candidates) {
    const pattern = new RegExp(
      `(^|[\\s([{\\u3000-\\u303f\\uff00-\\uffef])@${escapeRegExp(name)}${ascii ? '(?![A-Za-z0-9_])' : ''}`,
      ascii ? 'giu' : 'gu',
    );
    out = out.replace(pattern, `$1@${e164}`);
  }
  return out;
}

/**
 * Bridge the host's typed inbound hook to the later plugin-tool context.
 *
 * OpenClaw exposes reply metadata on inbound hooks but intentionally does not
 * copy it into every plugin tool context. Keep only the channel-native sender
 * id, scoped to the canonical session and a short TTL; never persist message
 * text or display names. Explicit toolBindings remain the first source when a
 * host integration supplies them.
 */
export function rememberTrustedInboundReply(input: {
  sessionKey?: unknown;
  channel?: unknown;
  accountId?: unknown;
  conversationId?: unknown;
  senderId?: unknown;
  senderE164?: unknown;
  replyToSender?: unknown;
}): void {
  const sessionKey = text(input.sessionKey);
  if (!sessionKey) return;
  const channel = text(input.channel);
  const senderId = text(input.senderId) ?? (channel === 'whatsapp' ? text(input.senderE164) : undefined);
  if (channel && senderId) {
    trustedInboundSenders.set(sessionKey, {
      senderId,
      expiresAt: Date.now() + TRUSTED_INBOUND_REPLY_TTL_MS,
    });
  } else {
    trustedInboundSenders.delete(sessionKey);
  }
  const replyToSender = text(input.replyToSender);
  if (!channel || !replyToSender) {
    trustedInboundReplies.delete(sessionKey);
    return;
  }
  const accountId = text(input.accountId);
  const conversationId = text(input.conversationId);
  trustedInboundReplies.set(sessionKey, {
    replySender: {
      channel,
      ...(accountId ? { accountId } : {}),
      ...(conversationId ? { conversationId } : {}),
      platformUserId: replyToSender,
    },
    expiresAt: Date.now() + TRUSTED_INBOUND_REPLY_TTL_MS,
  });
}

export function forgetTrustedInboundReply(sessionKey: unknown): void {
  const normalized = text(sessionKey);
  if (normalized) trustedInboundReplies.delete(normalized);
  if (normalized) trustedInboundSenders.delete(normalized);
}

function trustedInboundSenderFor(sessionKey: unknown): string | undefined {
  const normalized = text(sessionKey);
  if (!normalized) return undefined;
  const current = trustedInboundSenders.get(normalized);
  if (!current) return undefined;
  if (current.expiresAt <= Date.now()) {
    trustedInboundSenders.delete(normalized);
    return undefined;
  }
  return current.senderId;
}

/**
 * WhatsApp Web's direct-message adapter can omit SenderId/SenderE164 from the
 * tool context even though OpenClaw has already admitted a host-generated
 * direct session. Recover only that route identity; never infer a sender from
 * message text or from a group/channel session key.
 */
function trustedWhatsAppDirectSenderFromSession(sessionKey: unknown, channel: string | undefined): string | undefined {
  if (channel !== 'whatsapp') return undefined;
  const normalized = text(sessionKey);
  if (!normalized) return undefined;
  const match = /^agent:[^:]+:whatsapp:[^:]+:direct:(.+)$/u.exec(normalized);
  return match?.[1] ? text(match[1]) : undefined;
}

function trustedInboundReplyFor(sessionKey: unknown): TrustedChannelIdentity | undefined {
  const normalized = text(sessionKey);
  if (!normalized) return undefined;
  const current = trustedInboundReplies.get(normalized);
  if (!current) return undefined;
  if (current.expiresAt <= Date.now()) {
    trustedInboundReplies.delete(normalized);
    return undefined;
  }
  return current.replySender;
}

function baseContext(context: OpenClawPluginToolContext): IdentityContext {
  const delivery = context.deliveryContext;
  const channel = text(context.messageChannel ?? delivery?.channel);
  const accountId = text(delivery?.accountId ?? context.agentAccountId);
  const conversationId = text(context.nativeChannelId ?? delivery?.to ?? delivery?.threadId);
  const senderId = text(context.requesterSenderId)
    ?? (channel === 'whatsapp' ? text((context as unknown as { requesterSenderE164?: unknown }).requesterSenderE164) : undefined)
    ?? trustedInboundSenderFor(context.sessionKey)
    ?? trustedWhatsAppDirectSenderFromSession(context.sessionKey, channel);
  const result: IdentityContext = {
    ...(channel ? { channel } : {}),
    ...(accountId ? { accountId } : {}),
    ...(conversationId ? { conversationId } : {}),
    ...(senderId ? { senderId } : {}),
  };
  const binding = object(context.toolBindings?.identity);
  const rawMentions = binding?.mentions ?? binding?.mentionedUsers;
  const mentions = Array.isArray(rawMentions)
    ? rawMentions.flatMap((item) => {
      const row = object(item);
      const platformUserId = text(row?.platformUserId ?? row?.userId ?? row?.jid ?? row?.id);
      if (!platformUserId) return [];
      const mentionChannel = text(row?.channel) ?? channel;
      const mentionAccountId = text(row?.accountId) ?? accountId;
      const mentionConversationId = text(row?.conversationId) ?? conversationId;
      const mention: TrustedChannelIdentity = {
        platformUserId,
        ...(mentionChannel ? { channel: mentionChannel } : {}),
        ...(mentionAccountId ? { accountId: mentionAccountId } : {}),
        ...(mentionConversationId ? { conversationId: mentionConversationId } : {}),
      };
      return [mention];
    })
    : [];
  if (mentions.length) result.mentions = mentions;
  const reply = object(binding?.replySender ?? binding?.quotedSender);
  const replyUserId = text(reply?.platformUserId ?? reply?.userId ?? reply?.jid ?? reply?.id);
  if (replyUserId) {
    const replyChannel = text(reply?.channel) ?? channel;
    const replyAccountId = text(reply?.accountId) ?? accountId;
    const replyConversationId = text(reply?.conversationId) ?? conversationId;
    result.replySender = {
      platformUserId: replyUserId,
      ...(replyChannel ? { channel: replyChannel } : {}),
      ...(replyAccountId ? { accountId: replyAccountId } : {}),
      ...(replyConversationId ? { conversationId: replyConversationId } : {}),
    };
  }
  if (!result.replySender) {
    const inboundReply = trustedInboundReplyFor(context.sessionKey);
    if (inboundReply) result.replySender = inboundReply;
  }
  return result;
}

function trustedTarget(context: OpenClawPluginToolContext, target: IdentityMutationTarget, mentionIndex?: number): TrustedChannelIdentity {
  const current = baseContext(context);
  if (target === 'current_sender') {
    if (!current.channel || !current.senderId) throw new Error('trusted_sender_metadata_unavailable');
    return {
      channel: current.channel,
      ...(current.accountId ? { accountId: current.accountId } : {}),
      ...(current.conversationId ? { conversationId: current.conversationId } : {}),
      platformUserId: current.senderId,
    };
  }
  if (target === 'reply_sender') {
    if (!current.replySender) throw new Error('trusted_reply_sender_metadata_unavailable');
    return current.replySender;
  }
  if (mentionIndex === undefined || !Number.isInteger(mentionIndex) || mentionIndex < 0) throw new Error('mention_index_required');
  const mention = current.mentions?.[mentionIndex];
  if (!mention) throw new Error('trusted_mention_metadata_unavailable');
  return mention;
}

function requireOwner(context: OpenClawPluginToolContext): void {
  if (context.senderIsOwner !== true) throw new Error('identity_mutation_requires_owner_confirmation');
}

function referenceFor(input: IdentityResolveInput) {
  if (input.reference === 'self') return { type: 'self' as const };
  if (input.reference === 'person') return { type: 'person' as const, personId: input.personId ?? (() => { throw new Error('person_id_required'); })() };
  if (input.reference === 'alias') return {
    type: 'alias' as const,
    alias: input.alias ?? (() => { throw new Error('alias_required'); })(),
    ...(input.scope ? { scope: input.scope } : {}),
  };
  if (input.reference === 'reply_sender') return { type: 'reply_sender' as const };
  if (input.mentionIndex === undefined || !Number.isInteger(input.mentionIndex) || input.mentionIndex < 0) throw new Error('mention_index_required');
  return { type: 'mention' as const, index: input.mentionIndex };
}

export function identityContextFromOpenClaw(context: OpenClawPluginToolContext): IdentityContext {
  return baseContext(context);
}

export async function identityResolve(config: AmadeusConfig, input: IdentityResolveInput, context: OpenClawPluginToolContext): Promise<unknown> {
  return identityStore(config).resolve(referenceFor(input), baseContext(context));
}

export async function identityGetPerson(config: AmadeusConfig, input: IdentityGetPersonInput): Promise<unknown> {
  const store = identityStore(config);
  const person = input.personId
    ? store.getPerson(input.personId)
    : input.displayName
      ? store.findPersonByDisplayName(input.displayName)
      : undefined;
  return person ? { status: 'resolved', person } : { status: 'not_found', reason: 'person_not_found' };
}

export async function identityBindChannel(config: AmadeusConfig, input: IdentityBindChannelInput, context: OpenClawPluginToolContext): Promise<unknown> {
  requireOwner(context);
  const target = input.target ?? 'current_sender';
  const binding = identityStore(config).bindChannel({
    personId: input.personId,
    identity: trustedTarget(context, target, input.mentionIndex),
    source: 'confirmed',
    confidence: 1,
  });
  return { status: 'bound', binding, person: identityStore(config).getPerson(input.personId) };
}

export async function identityAddAlias(config: AmadeusConfig, input: IdentityAddAliasInput, context: OpenClawPluginToolContext): Promise<unknown> {
  // Aliases are a group-visible convenience: anyone in a group may add one; outside groups a confirmed alias stays owner-only.
  if (input.source === 'confirmed' && chatKind(context.sessionKey) !== 'group') requireOwner(context);
  if (input.source === 'observed' && input.scope !== 'group') throw new Error('observed_alias_requires_group_scope');
  const current = baseContext(context);
  const alias = identityStore(config).addAlias({
    personId: input.personId,
    alias: input.alias,
    scope: input.scope,
    ...(input.scope === 'group' ? { scopeId: current.conversationId } : {}),
    source: input.source,
    ...(input.confidence === undefined ? {} : { confidence: input.confidence }),
    ...(input.evidenceSummary ? { evidenceSummary: input.evidenceSummary } : {}),
  });
  return { status: input.source === 'confirmed' ? 'confirmed' : 'candidate', alias, person: identityStore(config).getPerson(input.personId) };
}

export async function identityLinkAccount(config: AmadeusConfig, input: IdentityLinkAccountInput, context: OpenClawPluginToolContext): Promise<unknown> {
  requireOwner(context);
  const account = identityStore(config).linkAccount({
    personId: input.personId,
    provider: input.provider,
    externalId: input.externalId,
    ...(input.label ? { label: input.label } : {}),
    source: 'confirmed',
    confidence: 1,
  });
  return { status: 'linked', account, person: identityStore(config).getPerson(input.personId) };
}

export async function identityListCandidates(config: AmadeusConfig, input: IdentityListCandidatesInput, context: OpenClawPluginToolContext): Promise<unknown> {
  const current = baseContext(context);
  const candidates = identityStore(config).listCandidates({ ...(input.scope ? { scope: input.scope } : {}), context: current });
  return { status: 'ok', candidates };
}

export async function identityConfirmCandidate(config: AmadeusConfig, input: IdentityConfirmCandidateInput, context: OpenClawPluginToolContext): Promise<unknown> {
  requireOwner(context);
  const alias = identityStore(config).confirmCandidate(input.candidateId);
  return { status: 'confirmed', alias, person: identityStore(config).getPerson(alias.personId) };
}

/** Best effort: a Steam account linked by a sender who is a known person is mirrored into that person's external accounts. */
export function identityMirrorExternalAccount(config: AmadeusConfig, context: OpenClawPluginToolContext, provider: string, externalId: string, label?: string, reference: { type: 'self' } | { type: 'reply_sender' } | { type: 'mention'; index: number } = { type: 'self' }): string | undefined {
  try {
    const store = identityStore(config);
    const resolution = store.resolve(reference, baseContext(context)) as { status?: string; person?: { personId?: string } };
    const personId = resolution.status === 'resolved' ? resolution.person?.personId : undefined;
    if (!personId) return undefined;
    store.linkAccount({ personId, provider, externalId, ...(label ? { label } : {}), source: 'confirmed', confidence: 1 });
    return personId;
  } catch {
    return undefined;
  }
}

/** The person a trusted reference (alias) resolves to, if any. */
export function identityPersonIdForAlias(config: AmadeusConfig, alias: string, context: OpenClawPluginToolContext): string | undefined {
  try {
    const resolution = identityStore(config).resolve({ type: 'alias', alias, scope: 'group' }, baseContext(context)) as { status?: string; person?: { personId?: string } };
    return resolution.status === 'resolved' ? resolution.person?.personId : undefined;
  } catch {
    return undefined;
  }
}

/** The person a trusted sender reference (self, mention, replied-to message) resolves to, if any. */
export function identityPersonIdForSender(config: AmadeusConfig, reference: { type: 'self' } | { type: 'reply_sender' } | { type: 'mention'; index: number }, context: OpenClawPluginToolContext): string | undefined {
  try {
    const resolution = identityStore(config).resolve(reference, baseContext(context)) as { status?: string; person?: { personId?: string } };
    return resolution.status === 'resolved' ? resolution.person?.personId : undefined;
  } catch {
    return undefined;
  }
}

/** WhatsApp groups and the people seen in them (a reviewed group alias or an inbound identity tied to that group). */
export function identityWhatsAppGroupPeople(config: AmadeusConfig): Array<{ groupId: string; personIds: string[] }> {
  const { db } = identityStore(config);
  const groups = new Map<string, Set<string>>();
  const add = (rows: Array<Record<string, unknown>>): void => {
    for (const row of rows) {
      const groupId = String(row.group_id ?? '');
      if (!/@g\.us$/u.test(groupId)) continue;
      const people = groups.get(groupId) ?? new Set<string>();
      people.add(String(row.person_id));
      groups.set(groupId, people);
    }
  };
  add(db.prepare(`SELECT conversation_id AS group_id, person_id FROM channel_identities WHERE channel = 'whatsapp' AND conversation_id LIKE '%@g.us'`).all() as Array<Record<string, unknown>>);
  add(db.prepare(`SELECT scope_id AS group_id, person_id FROM addressing WHERE scope = 'group'`).all() as Array<Record<string, unknown>>);
  return [...groups].map(([groupId, people]) => ({ groupId, personIds: [...people] }));
}

/** The display name of a known person, if any. */
export function identityDisplayName(config: AmadeusConfig, personId: string): string | undefined {
  try {
    return identityStore(config).getPerson(personId)?.displayName || undefined;
  } catch {
    return undefined;
  }
}

/** Only current group bindings and reviewed names; never expose account identifiers to inference. */
export function computerMembers(config: AmadeusConfig, group: string, account: string, owner?: string) {
  const store = identityStore(config);
  const rows = store.db.prepare(`
    SELECT DISTINCT person_id FROM channel_identities
    WHERE channel='whatsapp' AND account_id=? AND conversation_id=? ORDER BY person_id
  `).all(account, group);
  const names = new Map(store.listAddressing('group', group).map(r => [r.personId, r]));
  return rows.flatMap(row => {
    const id = String(row.person_id);
    const profile = store.getPerson(id);
    if (!profile) return [];
    const record = names.get(id);
    const label = record?.addressAs ?? profile.displayName;
    const aliases = [...new Set([label, profile.displayName, ...record?.aliases ?? []])];
    const isOwner = !!owner && profile.channelIdentities.some(binding =>
      binding.channel === 'whatsapp' && binding.accountId === account &&
      normalizeWhatsAppE164(binding.platformUserId) === '+' + owner);
    return [{ id, label, aliases, isOwner }];
  });
}
