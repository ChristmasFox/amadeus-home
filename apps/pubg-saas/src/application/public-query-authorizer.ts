import { createHash, randomUUID } from 'node:crypto';
import { createTeamContext, type TeamContext } from '@rine-kit/pubg-domain/core';
import type { Pool, PoolClient, QueryResultRow } from 'pg';
import { parseKookRequest } from '../channels/kook/request-event.js';
import type { TrustedKookDirectMessage, TrustedKookGroupMessage } from '../channels/kook/trusted-group-event.js';
import { sanitizeKookAssistantReplyContent } from './kook-message-queue.js';
import { PostgresPubgRepository, type TrustedConversationScope } from '../infrastructure/postgres/pubg-repository.js';
import type { KookIngressJob } from './kook-ingress-queue.js';
import { MAX_TEAM_ROSTER_SIZE } from '../contracts/team-roster.js';
import type { GateMemoryScope } from './gate-memory-store.js';
import { kookConversationCheckpointScopeDigest, MAX_AGENT_CONVERSATION_ROWS } from './gate-conversation-checkpoints.js';
import { KOOK_CHANNEL_BINDING_FILTER, KOOK_CHANNEL_BINDING_JOIN, KOOK_CHANNEL_VERSION_JOIN } from './kook-channel-binding-sql.js';

type MessageEvent = TrustedKookGroupMessage | TrustedKookDirectMessage;
export interface PublicQueryPermissionChecker {
  isGuildMember(guildId: string, userId: string): Promise<boolean>;
  isTextChannelMember(guildId: string, channelId: string, userId: string): Promise<boolean>;
}
export interface PublicQueryTeamSelection { tenantId: string; teamId: string }
export interface PublicQueryTeamChoice extends PublicQueryTeamSelection { label: string; pubgShard: string }
export interface KookAgentConversationTurn { role: 'user' | 'assistant'; content: string }
export interface KookAgentConversationWindow {
  turns: KookAgentConversationTurn[];
  currentSpeakerLabel: string;
  currentQuoteContext: string | null;
  rollingCheckpoint?: {
    text: string;
    generation: number;
    coverageFrom: string;
    coverageThrough: string;
    coveredMessageCount: number;
    sourceEventIds: string[];
  } | null;
}
export interface KookAgentRunRecord {
  modelId: string | null;
  outcome: 'replied' | 'authorization_denied' | 'provider_fallback' | 'tool_degraded' | 'model_unconfigured';
  failureCode: string | null;
  inputTokens: number | null;
  outputTokens: number | null;
  totalTokens: number | null;
}
export interface PublicQueryAuthorizerOptions {
  botAccountId: string;
  maxTeamChoices?: number;
}
const authorizedQuery = Symbol('authorized-public-pubg-query');
export interface AuthorizedPublicQuery {
  readonly [authorizedQuery]: true;
  readonly requestId: string;
  readonly teamContext: TeamContext;
  readonly conversation: TrustedConversationScope;
  readonly repository: PostgresPubgRepository;
}
export type PublicQueryAuthorization = { kind: 'authorized'; query: AuthorizedPublicQuery }
  | { kind: 'team_selection_required'; choices: PublicQueryTeamChoice[] };

function requiredId(value: string): string {
  if (typeof value !== 'string' || !value.trim() || value.length > 256) throw new Error('public_query_selection_invalid');
  return value.trim();
}
function sameTeam(row: QueryResultRow, selection: PublicQueryTeamSelection): boolean {
  return row.tenant_id === selection.tenantId && row.team_id === selection.teamId;
}
function choice(row: QueryResultRow): PublicQueryTeamChoice {
  return { tenantId: String(row.tenant_id), teamId: String(row.team_id), label: String(row.label), pubgShard: String(row.pubg_shard) };
}

/** Public queries begin only from an active durable ingress lease. Caller/model
 * tenant fields, event objects and session IDs are never authority. Group reads
 * do not create DM grants; an account claim does not imply guild/team access. */
export class PublicQueryAuthorizer {
  private readonly botId: string;
  private readonly maxChoices: number;
  private readonly pendingContextChecks = new Map<string, Promise<boolean>>();
  constructor(private readonly pool: Pool, private readonly permissions: PublicQueryPermissionChecker, options: PublicQueryAuthorizerOptions) {
    this.botId = requiredId(options.botAccountId);
    this.maxChoices = options.maxTeamChoices ?? 20;
    if (!Number.isSafeInteger(this.maxChoices) || this.maxChoices < 2 || this.maxChoices > 200) throw new Error('public_query_limits_invalid');
  }

  private async storedJob(client: Pool | PoolClient, job: KookIngressJob, lock = false): Promise<KookIngressJob> {
    if (job.botAccountId !== this.botId) throw new Error('public_query_bot_scope_mismatch');
    const result = await client.query(
      `SELECT * FROM kook_ingress_events WHERE bot_account_id=$1 AND event_id=$2 AND lease_token=$3
       AND status='processing' AND lease_until>now() AND expires_at>now()${lock ? ' FOR UPDATE' : ''}`,
      [this.botId, job.eventId, job.leaseToken],
    );
    const row = result.rows[0];
    const parsed = parseKookRequest(row?.event_json?.d, this.botId);
    if (!row || !parsed || parsed.eventId !== job.eventId || !['group', 'direct'].includes(parsed.request.kind)
      || parsed.request.kind !== row.event_kind || parsed.userId !== row.user_id || parsed.guildId !== row.guild_id
      || parsed.channelId !== row.channel_id || createHash('sha256').update(JSON.stringify(parsed.envelope)).digest('hex') !== row.fingerprint) {
      throw new Error('public_query_ingress_unavailable');
    }
    return {
      botAccountId: this.botId, eventId: job.eventId, leaseToken: job.leaseToken, attemptCount: Number(row.attempt_count), request: parsed.request,
      boundTeam: typeof row.tenant_id === 'string' && typeof row.team_id === 'string' ? { tenantId: row.tenant_id, teamId: row.team_id } : null,
      bindingRevision: row.binding_revision === null ? null : String(row.binding_revision),
    };
  }

  private async targets(client: Pool | PoolClient, job: KookIngressJob, selection: PublicQueryTeamSelection | undefined, lock = false): Promise<QueryResultRow[]> {
    if (job.request.kind === 'group') {
      if (selection) throw new Error('public_query_group_selection_forbidden');
      const event = job.request.event;
      const result = await client.query(
        `SELECT team.*,tenant.guild_id FROM tenants tenant
         JOIN teams team ON team.tenant_id=tenant.tenant_id
         ${KOOK_CHANNEL_BINDING_JOIN}
         WHERE ${KOOK_CHANNEL_BINDING_FILTER} AND binding.team_id=team.team_id
         ${lock ? 'FOR SHARE OF team,binding' : ''}`, [this.botId, event.guildId, event.channelId],
      );
      const version = await client.query(`SELECT revision FROM channel_binding_versions WHERE bot_account_id=$1 AND channel_id=$2${lock ? ' FOR SHARE' : ''}`, [this.botId, event.channelId]);
      if (!job.boundTeam || !result.rows[0] || !sameTeam(result.rows[0], job.boundTeam)
        || job.bindingRevision !== String(version.rows[0]?.revision ?? 0)) throw new Error('public_query_binding_changed');
      return result.rows;
    }
    if (job.request.kind !== 'direct') throw new Error('public_query_message_required');
    const result = await client.query(
      `SELECT team.*,tenant.guild_id FROM tenants tenant JOIN teams team ON team.tenant_id=tenant.tenant_id
       JOIN team_user_access access ON access.tenant_id=team.tenant_id AND access.team_id=team.team_id
         AND access.platform=tenant.platform AND access.bot_account_id=tenant.bot_account_id
       WHERE tenant.platform='kook' AND tenant.bot_account_id=$1 AND access.user_id=$2
         ${selection ? 'AND team.tenant_id=$4 AND team.team_id=$5' : ''}
       ORDER BY team.tenant_id,team.team_id LIMIT $3 ${lock ? 'FOR SHARE OF team,access' : ''}`,
      [this.botId, job.request.event.userId, this.maxChoices + 1, ...(selection ? [selection.tenantId, selection.teamId] : [])],
    );
    if (result.rows.length > this.maxChoices) throw new Error('public_query_explicit_team_required');
    return result.rows;
  }

  async authorize(jobInput: KookIngressJob, selected?: PublicQueryTeamSelection): Promise<PublicQueryAuthorization> {
    const selection = selected ? { tenantId: requiredId(selected.tenantId), teamId: requiredId(selected.teamId) } : undefined;
    const job = await this.storedJob(this.pool, jobInput);
    const candidates = await this.targets(this.pool, job, selection);
    const event = job.request.event as MessageEvent;
    const eligible: QueryResultRow[] = [];
    for (const target of candidates) {
      const allowed = job.request.kind === 'group'
        ? await this.permissions.isTextChannelMember(String(target.guild_id), job.request.event.channelId, event.userId)
        : await this.permissions.isGuildMember(String(target.guild_id), event.userId);
      if (allowed) eligible.push(target);
    }
    if (!eligible.length) throw new Error('public_query_access_denied');
    if (eligible.length > 1) return { kind: 'team_selection_required', choices: eligible.map(choice) };
    const selectedTarget = choice(eligible[0]!);
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const current = await this.storedJob(client, jobInput, true);
      if (current.request.kind === 'direct' && !selection && (await this.targets(client, current, undefined, true)).length !== 1) {
        throw new Error('public_query_explicit_team_required');
      }
      const target = (await this.targets(client, current, current.request.kind === 'direct' ? selectedTarget : undefined, true)).find(row => sameTeam(row, selectedTarget));
      if (!target) throw new Error('public_query_access_denied');
      const currentEvent = current.request.event as MessageEvent;
      if (currentEvent.userId !== event.userId || current.request.kind !== job.request.kind) throw new Error('public_query_ingress_unavailable');
      const kind = current.request.kind === 'group' ? 'bound_channel' : 'direct_team';
      const channel = current.request.kind === 'group' ? current.request.event.channelId : `dm:${this.botId}:${event.userId}`;
      const scope = [selectedTarget.tenantId, selectedTarget.teamId, this.botId, event.userId, channel, kind];
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [JSON.stringify(['public-query-session', ...scope])]);
      const members = await client.query(
        `SELECT member.pubg_account_id,account.display_name AS official_name,COALESCE(array_agg(alias.display_alias ORDER BY alias.alias_key)
         FILTER (WHERE alias.alias_key IS NOT NULL),'{}') AS aliases
         FROM team_members member JOIN teams team ON team.tenant_id=member.tenant_id AND team.team_id=member.team_id
         LEFT JOIN pubg_accounts account ON account.shard=team.pubg_shard AND account.account_id=member.pubg_account_id
         LEFT JOIN team_aliases alias ON alias.tenant_id=member.tenant_id
           AND alias.team_id=member.team_id AND alias.pubg_account_id=member.pubg_account_id
         WHERE member.tenant_id=$1 AND member.team_id=$2 GROUP BY member.pubg_account_id,account.display_name ORDER BY member.pubg_account_id`, scope.slice(0, 2),
      );
      if (!members.rowCount || members.rowCount > MAX_TEAM_ROSTER_SIZE) throw new Error('public_query_roster_unavailable');
      const teamContext = createTeamContext(selectedTarget.tenantId, {
        id: selectedTarget.teamId, label: String(target.label), platform: String(target.pubg_shard),
        // Fall back to the stable account ID until a public official name has
        // been persisted; never import the private default roster.
        players: members.rows.map(member => ({ id: String(member.pubg_account_id), name: String(member.official_name ?? member.pubg_account_id), aliases: member.aliases.map(String) })),
      });
      const revision = String(target.query_revision), bindingRevision = kind === 'bound_channel' ? current.bindingRevision : null;
      const previous = await client.query(
        `SELECT session.* FROM public_query_requests request JOIN public_query_sessions session ON session.session_id=request.session_id
         WHERE request.bot_account_id=$1 AND request.event_id=$2`, [this.botId, current.eventId],
      );
      let sessionId: string;
      if (previous.rowCount) {
        const row = previous.rows[0]!;
        if (!sameTeam(row, selectedTarget) || row.user_id !== event.userId || row.channel_id !== channel || row.kind !== kind
          || String(row.team_revision) !== revision || (row.binding_revision === null ? null : String(row.binding_revision)) !== bindingRevision)
          throw new Error('public_query_request_scope_changed');
        sessionId = String(row.session_id);
      } else {
        const existing = await client.query(
          `SELECT session_id FROM public_query_sessions WHERE tenant_id=$1 AND team_id=$2 AND bot_account_id=$3
           AND user_id=$4 AND channel_id=$5 AND kind=$6 AND team_revision=$7 AND binding_revision IS NOT DISTINCT FROM $8::BIGINT
         ORDER BY updated_at DESC,session_id LIMIT 1 FOR UPDATE`, [...scope, revision, bindingRevision],
        );
        sessionId = existing.rows[0] ? String(existing.rows[0].session_id) : randomUUID();
        await client.query(
          `INSERT INTO public_query_sessions(session_id,tenant_id,team_id,platform,bot_account_id,user_id,channel_id,kind,team_revision,binding_revision,expires_at)
           VALUES ($1,$2,$3,'kook',$4,$5,$6,$7,$8,$9,'infinity'::timestamptz)
           ON CONFLICT (session_id) DO UPDATE SET expires_at='infinity'::timestamptz,updated_at=now()`, [sessionId, ...scope, revision, bindingRevision],
        );
        const requestId = createHash('sha256').update(JSON.stringify(['kook', this.botId, current.eventId])).digest('hex');
        await client.query('INSERT INTO public_query_requests(bot_account_id,event_id,request_id,session_id) VALUES ($1,$2,$3,$4)', [this.botId, current.eventId, requestId, sessionId]);
      }
      const conversation: TrustedConversationScope = { platform: 'kook', kind, botAccountId: this.botId, userId: event.userId, channelId: channel, sessionId };
      const query: AuthorizedPublicQuery = {
        [authorizedQuery]: true, requestId: createHash('sha256').update(JSON.stringify(['kook', this.botId, current.eventId])).digest('hex'),
        teamContext, conversation, repository: new PostgresPubgRepository(this.pool, teamContext, conversation, { requireManagedSession: true }),
      };
      await client.query('COMMIT');
      return { kind: 'authorized', query };
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally { client.release(); }
  }

  private contextMembership(job: KookIngressJob, event: TrustedKookGroupMessage): Promise<boolean> {
    const { guildId, channelId, userId } = event;
    const key = JSON.stringify([this.botId, job.eventId, job.leaseToken, job.bindingRevision,
      job.boundTeam?.tenantId, job.boundTeam?.teamId, guildId, channelId, userId]);
    const pending = this.pendingContextChecks.get(key);
    if (pending) return pending;
    const check = this.permissions.isTextChannelMember(guildId, channelId, userId)
      .finally(() => { this.pendingContextChecks.delete(key); });
    this.pendingContextChecks.set(key, check);
    return check;
  }

  /** Memory admission is read-only so recall cannot renew PUBG sessions or compete for their write locks. */
  async resolveMemoryScope(jobInput: KookIngressJob, purpose?: 'search'): Promise<GateMemoryScope | null> {
    const job = await this.storedJob(this.pool, jobInput);
    if (job.request.kind === 'direct') {
      // A trusted DM does not imply group or PUBG team access.
      return { kind: 'dm', botAccountId: this.botId, actorId: job.request.event.userId };
    }
    const bound = job.boundTeam;
    if (job.request.kind !== 'group' || !bound ||
        job.bindingRevision === null || !/^[1-9][0-9]{0,17}$/u.test(job.bindingRevision)) return null;
    const event = job.request.event;
    const verifyBinding = async () => this.pool.query(
      `SELECT tenant.tenant_id,binding.team_id,tenant.guild_id,version.revision
       FROM tenants tenant
       ${KOOK_CHANNEL_BINDING_JOIN}
       ${KOOK_CHANNEL_VERSION_JOIN}
       JOIN kook_ingress_events ingress ON ingress.bot_account_id=tenant.bot_account_id
         AND ingress.event_id=$5 AND ingress.lease_token=$6
         AND ingress.status='processing' AND ingress.lease_until>now() AND ingress.expires_at>now()
       WHERE ${KOOK_CHANNEL_BINDING_FILTER}
         AND tenant.tenant_id=$4 AND binding.team_id=$7
         AND version.revision=$8::BIGINT
         AND ingress.event_kind='group' AND ingress.user_id=$9
         AND ingress.guild_id=$2 AND ingress.channel_id=$3
         AND ingress.tenant_id=$4 AND ingress.team_id=$7
         AND ingress.binding_revision=$8::BIGINT
       LIMIT 2`,
      [this.botId, event.guildId, event.channelId, bound.tenantId,
        job.eventId, job.leaseToken, bound.teamId, job.bindingRevision, event.userId],
    );
    const before = await verifyBinding();
    if (before.rowCount !== 1) return null;
    const allowed = purpose === 'search'
      ? await this.contextMembership(job, event)
      : await this.permissions.isTextChannelMember(event.guildId, event.channelId, event.userId);
    if (!allowed) return null;
    const after = await verifyBinding();
    if (after.rowCount !== 1) return null;
    const live = after.rows[0]!;
    return { kind: 'channel', botAccountId: this.botId,
      channelId: event.channelId, tenantId: String(live.tenant_id),
      teamId: String(live.team_id), bindingRevision: String(live.revision) };
  }

  /** Returns the retained, speaker-labeled history from this trusted channel/DM.
   * IDs stay in PostgreSQL and are used only to resolve quoted-message links. */
  async loadAgentConversation(jobInput: KookIngressJob): Promise<KookAgentConversationWindow> {
    const job = await this.storedJob(this.pool, jobInput);
    if (job.request.kind !== 'group' && job.request.kind !== 'direct') return { turns: [], currentSpeakerLabel: '成员1', currentQuoteContext: null, rollingCheckpoint: null };
    const userId = job.request.event.userId;
    const channelId = job.request.kind === 'group' ? job.request.event.channelId : `dm:${this.botId}:${userId}`;
    const emptyWindow = (): KookAgentConversationWindow => ({ turns: [], currentSpeakerLabel: '成员1', currentQuoteContext: null, rollingCheckpoint: null });

    if (job.request.kind === 'group') {
      try {
        await this.verifyConversationBinding(this.pool, job);
        if (!await this.contextMembership(job, job.request.event)) return emptyWindow();
      } catch {
        // A failed channel check disables historical context only. The current
        // event can still receive ordinary-chat handling; PUBG tools perform
        // their own fresh authorization before reading team data.
        return emptyWindow();
      }
    }

    const client = await this.pool.connect();
    let rows: Array<{ messageId: string; kind: 'assistant' | 'human'; speakerId: string; replyTo: string | null; content: string }>;
    let quotedRow: { message_id: unknown; speaker_kind: unknown; speaker_id: unknown; content: unknown } | undefined;
    let checkpointRow: QueryResultRow | undefined;
    try {
      await client.query('BEGIN');
      const current = await this.storedJob(client, jobInput, true);
      if (current.request.kind === 'group') await this.verifyConversationBinding(client, current);

      let result: { rows: QueryResultRow[] };
      let scopePredicate: string;
      let scopeParams: unknown[];
      let quotePosition: number;
      if (current.request.kind === 'group') {
        const revision = current.bindingRevision;
        if (revision === null) throw new Error('public_query_binding_changed');
        const tenantId = current.boundTeam?.tenantId ?? null;
        const teamId = current.boundTeam?.teamId ?? null;
        scopePredicate = `context_scope_kind='group'
          AND context_binding_revision=$4::BIGINT
          AND context_tenant_id IS NOT DISTINCT FROM $5::TEXT
          AND context_team_id IS NOT DISTINCT FROM $6::TEXT
          AND EXISTS (SELECT 1 FROM channel_binding_versions version
            WHERE version.bot_account_id=$1 AND version.channel_id=$2 AND version.revision=$4::BIGINT)
          AND EXISTS (SELECT 1 FROM kook_ingress_events ingress
            WHERE ingress.bot_account_id=$1 AND ingress.event_id=$3 AND ingress.lease_token=$7
              AND ingress.status='processing' AND ingress.lease_until>now() AND ingress.expires_at>now()
              AND ingress.event_kind='group' AND ingress.channel_id=$2
              AND ingress.binding_revision=$4::BIGINT
              AND ingress.tenant_id IS NOT DISTINCT FROM $5::TEXT
              AND ingress.team_id IS NOT DISTINCT FROM $6::TEXT)`;
        scopeParams = [this.botId, channelId, current.eventId, revision, tenantId, teamId, current.leaseToken];
        quotePosition = 8;
        result = await client.query(
          `SELECT message_id,speaker_kind,speaker_id,reply_to_message_id,content FROM (
             SELECT message_id,speaker_kind,speaker_id,reply_to_message_id,content,created_at
             FROM kook_conversation_messages
             WHERE bot_account_id=$1 AND channel_id=$2 AND message_id<>$3 AND ${scopePredicate}
             ORDER BY created_at DESC,message_id DESC LIMIT $8
           ) recent ORDER BY created_at,message_id`,
          [...scopeParams, MAX_AGENT_CONVERSATION_ROWS],
        );
      } else {
        scopePredicate = `context_scope_kind='direct'`;
        scopeParams = [this.botId, channelId, current.eventId, current.leaseToken];
        quotePosition = 6;
        result = await client.query(
          `SELECT message_id,speaker_kind,speaker_id,reply_to_message_id,content FROM (
             SELECT message_id,speaker_kind,speaker_id,reply_to_message_id,content,created_at
             FROM kook_conversation_messages
             WHERE bot_account_id=$1 AND channel_id=$2 AND message_id<>$3 AND ${scopePredicate}
               AND EXISTS (SELECT 1 FROM kook_ingress_events ingress
                 WHERE ingress.bot_account_id=$1 AND ingress.event_id=$3 AND ingress.lease_token=$4
                   AND ingress.status='processing' AND ingress.lease_until>now() AND ingress.expires_at>now()
                   AND ingress.event_kind='direct' AND ingress.channel_id IS NULL)
             ORDER BY created_at DESC,message_id DESC LIMIT $5
           ) recent ORDER BY created_at,message_id`,
          [...scopeParams.slice(0, 4), MAX_AGENT_CONVERSATION_ROWS],
        );
      }
      rows = result.rows.map(row => ({
      messageId: String(row.message_id),
      kind: row.speaker_kind === 'assistant' ? 'assistant' as const : 'human' as const,
      speakerId: String(row.speaker_id),
      replyTo: typeof row.reply_to_message_id === 'string' ? row.reply_to_message_id : null,
      content: String(row.content),
      }));

      const currentQuoteId = current.request.kind === 'group' ? current.request.event.quotedMessageId : null;
      if (current.request.kind === 'group' && currentQuoteId && !rows.some(row => row.messageId === currentQuoteId)) {
        const quoteResult = await client.query(
          `SELECT message_id,speaker_kind,speaker_id,content
           FROM kook_conversation_messages
           WHERE bot_account_id=$1 AND channel_id=$2 AND message_id=$${quotePosition}
             AND ${scopePredicate}
             AND EXISTS (SELECT 1 FROM kook_ingress_events ingress
               WHERE ingress.bot_account_id=$1 AND ingress.event_id=$3 AND ingress.lease_token=$7
                 AND ingress.status='processing' AND ingress.lease_until>now() AND ingress.expires_at>now()
                 AND ingress.event_kind='group' AND ingress.channel_id=$2)
             AND EXISTS (SELECT 1 FROM channel_binding_versions version
               WHERE version.bot_account_id=$1 AND version.channel_id=$2 AND version.revision=$4::BIGINT)
           LIMIT 1`,
          [...scopeParams, currentQuoteId],
        );
        quotedRow = quoteResult.rows[0];
      }

      const checkpointScope = {
        botAccountId: this.botId,
        channelId,
        kind: current.request.kind === 'group' ? 'group' as const : 'direct' as const,
        tenantId: current.request.kind === 'group' ? current.boundTeam?.tenantId ?? null : null,
        teamId: current.request.kind === 'group' ? current.boundTeam?.teamId ?? null : null,
        bindingRevision: current.request.kind === 'group' ? current.bindingRevision : null,
      };
      const scopeDigest = kookConversationCheckpointScopeDigest(checkpointScope);
      if (current.request.kind === 'group') {
        const checkpointResult = await client.query(
          `SELECT generation,coverage_from,coverage_through,covered_message_count,source_event_ids,checkpoint_text
           FROM kook_conversation_checkpoints checkpoint
           WHERE checkpoint.bot_account_id=$1 AND checkpoint.channel_id=$2 AND checkpoint.scope_digest=$3
             AND checkpoint.context_scope_kind='group'
             AND checkpoint.context_tenant_id IS NOT DISTINCT FROM $4::TEXT
             AND checkpoint.context_team_id IS NOT DISTINCT FROM $5::TEXT
             AND checkpoint.context_binding_revision=$6::BIGINT AND checkpoint.rebuildable=true
             AND EXISTS (SELECT 1 FROM channel_binding_versions version
               WHERE version.bot_account_id=$1 AND version.channel_id=$2 AND version.revision=$6::BIGINT)
             AND EXISTS (SELECT 1 FROM kook_ingress_events ingress
               WHERE ingress.bot_account_id=$1 AND ingress.event_id=$7 AND ingress.lease_token=$8
                 AND ingress.status='processing' AND ingress.lease_until>now() AND ingress.expires_at>now()
                 AND ingress.event_kind='group' AND ingress.channel_id=$2
                 AND ingress.tenant_id IS NOT DISTINCT FROM $4::TEXT
                 AND ingress.team_id IS NOT DISTINCT FROM $5::TEXT
                 AND ingress.binding_revision=$6::BIGINT)
           LIMIT 1`,
          [this.botId, channelId, scopeDigest, checkpointScope.tenantId, checkpointScope.teamId,
            checkpointScope.bindingRevision, current.eventId, current.leaseToken],
        );
        checkpointRow = checkpointResult.rows[0];
      } else {
        const checkpointResult = await client.query(
          `SELECT generation,coverage_from,coverage_through,covered_message_count,source_event_ids,checkpoint_text
           FROM kook_conversation_checkpoints checkpoint
           WHERE checkpoint.bot_account_id=$1 AND checkpoint.channel_id=$2 AND checkpoint.scope_digest=$3
             AND checkpoint.context_scope_kind='direct' AND checkpoint.context_tenant_id IS NULL
             AND checkpoint.context_team_id IS NULL AND checkpoint.context_binding_revision IS NULL
             AND checkpoint.rebuildable=true
             AND EXISTS (SELECT 1 FROM kook_ingress_events ingress
               WHERE ingress.bot_account_id=$1 AND ingress.event_id=$4 AND ingress.lease_token=$5
                 AND ingress.status='processing' AND ingress.lease_until>now() AND ingress.expires_at>now()
                 AND ingress.event_kind='direct' AND ingress.user_id=$6 AND ingress.channel_id IS NULL)
           LIMIT 1`,
          [this.botId, channelId, scopeDigest, current.eventId, current.leaseToken, userId],
        );
        checkpointRow = checkpointResult.rows[0];
      }
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      if (error instanceof Error && error.message === 'public_query_binding_changed') {
        rows = [];
        quotedRow = undefined;
      } else {
        throw error;
      }
    } finally {
      client.release();
    }

    const labels = new Map<string, string>([[this.botId, '助手'], [userId, '成员1']]);
    let nextLabel = 2;
    const labelFor = (speakerId: string) => {
      if (speakerId === this.botId) return '助手';
      let label = labels.get(speakerId);
      if (!label) { label = `成员${nextLabel++}`; labels.set(speakerId, label); }
      return label;
    };
    const byId = new Map(rows.map(row => [row.messageId, row]));
    const currentQuoteId = job.request.kind === 'group' ? job.request.event.quotedMessageId : null;
    const recentQuote = currentQuoteId ? byId.get(currentQuoteId) : undefined;
    const currentQuote = recentQuote ?? (quotedRow ? {
      messageId: String(quotedRow.message_id),
      kind: quotedRow.speaker_kind === 'assistant' ? 'assistant' as const : 'human' as const,
      speakerId: String(quotedRow.speaker_id),
      replyTo: null,
      content: String(quotedRow.content),
    } : undefined);
    const currentQuoteContext = currentQuote
      ? `引用目标消息 ${currentQuote.messageId}，来自${labelFor(currentQuote.speakerId)}：“${currentQuote.content}”`
      : null;
    const turns: KookAgentConversationTurn[] = [];
    for (const row of rows) {
      const target = row.replyTo ? byId.get(row.replyTo) : undefined;
      const relation = target
        ? `（回复对象${labelFor(target.speakerId)}，引用：“${target.content}”）`
        : row.replyTo ? `（回复目标消息 ${row.replyTo}；正文不在近期窗口）` : '';
      const content = row.kind === 'human'
        ? `${labelFor(row.speakerId)}说：${relation}${row.content}`
        : sanitizeKookAssistantReplyContent(row.content);
      turns.push({ role: row.kind === 'assistant' ? 'assistant' : 'user', content });
    }
    const rollingCheckpoint = checkpointRow ? {
      text: String(checkpointRow.checkpoint_text),
      generation: Number(checkpointRow.generation),
      coverageFrom: checkpointRow.coverage_from instanceof Date
        ? checkpointRow.coverage_from.toISOString() : String(checkpointRow.coverage_from),
      coverageThrough: checkpointRow.coverage_through instanceof Date
        ? checkpointRow.coverage_through.toISOString() : String(checkpointRow.coverage_through),
      coveredMessageCount: Number(checkpointRow.covered_message_count),
      sourceEventIds: Array.isArray(checkpointRow.source_event_ids)
        ? checkpointRow.source_event_ids.filter((id): id is string => typeof id === 'string') : [],
    } : null;
    return { turns, currentSpeakerLabel: '成员1', currentQuoteContext, rollingCheckpoint };
  }

  private async verifyConversationBinding(client: Pool | PoolClient, job: KookIngressJob): Promise<void> {
    if (job.request.kind !== 'group' || job.bindingRevision === null) throw new Error('public_query_binding_changed');
    const event = job.request.event;
    const current = await client.query(
      `SELECT version.revision,binding.tenant_id,binding.team_id,tenant.guild_id
       FROM channel_binding_versions version
       LEFT JOIN channel_bindings binding ON binding.platform='kook'
         AND binding.bot_account_id=version.bot_account_id AND binding.channel_id=version.channel_id
       LEFT JOIN tenants tenant ON tenant.tenant_id=binding.tenant_id
         AND tenant.platform='kook' AND tenant.bot_account_id=binding.bot_account_id
       WHERE version.bot_account_id=$1 AND version.channel_id=$2`,
      [this.botId, event.channelId],
    );
    const row = current.rows[0];
    const liveTeam = row && row.tenant_id !== null && row.team_id !== null && row.guild_id === event.guildId
      ? { tenantId: String(row.tenant_id), teamId: String(row.team_id) }
      : null;
    if (!row || String(row.revision) !== job.bindingRevision
      || (row.team_id !== null && !liveTeam)
      || Boolean(job.boundTeam) !== Boolean(liveTeam)
      || (job.boundTeam && liveTeam && (job.boundTeam.tenantId !== liveTeam.tenantId || job.boundTeam.teamId !== liveTeam.teamId))) {
      throw new Error('public_query_binding_changed');
    }
  }

  /** Stores only outcome, model identifier, token totals and trusted actor scope.
   * No prompt, completion, tool input, or raw provider error is retained. */
  async recordAgentRun(jobInput: KookIngressJob, record: KookAgentRunRecord): Promise<void> {
    const job = await this.storedJob(this.pool, jobInput);
    if (job.request.kind !== 'group' && job.request.kind !== 'direct') throw new Error('public_agent_message_required');
    if (record.failureCode !== null && !/^[a-z0-9_]{1,64}$/u.test(record.failureCode)) throw new Error('public_agent_failure_code_invalid');
    await this.pool.query(
      `INSERT INTO kook_agent_runs(bot_account_id,event_id,user_id,channel_id,model_id,outcome,failure_code,
        input_tokens,output_tokens,total_tokens,expires_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,now()+interval '30 days')
       ON CONFLICT (bot_account_id,event_id) DO UPDATE SET model_id=EXCLUDED.model_id,outcome=EXCLUDED.outcome,
        failure_code=EXCLUDED.failure_code,input_tokens=EXCLUDED.input_tokens,output_tokens=EXCLUDED.output_tokens,
        total_tokens=EXCLUDED.total_tokens,expires_at=EXCLUDED.expires_at`,
      [this.botId, job.eventId, job.request.event.userId,
        job.request.kind === 'group' ? job.request.event.channelId : `dm:${this.botId}:${job.request.event.userId}`,
        record.modelId, record.outcome, record.failureCode, record.inputTokens, record.outputTokens, record.totalTokens],
    );
  }

  /** Removes expired metadata and unreachable result/context rows, scoped to
   * this public bot. Usage details are retained for at most 30 days. */
  async prune(): Promise<void> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(`WITH expired AS (
        SELECT ctid FROM public_query_sessions
        WHERE bot_account_id=$1 AND expires_at<=now()
        ORDER BY expires_at LIMIT 1000 FOR UPDATE SKIP LOCKED
      ) DELETE FROM public_query_sessions session USING expired WHERE session.ctid=expired.ctid`, [this.botId]);
      for (const table of ['session_contexts', 'result_sets']) {
        await client.query(`WITH expired AS (
          SELECT saved.ctid FROM ${table} saved
          WHERE saved.platform='kook' AND saved.bot_account_id=$1
            AND (saved.expires_at<=now() OR NOT EXISTS (
              SELECT 1 FROM public_query_sessions session WHERE session.session_id=saved.session_id
                AND session.bot_account_id=saved.bot_account_id AND session.expires_at>now()))
          ORDER BY saved.expires_at LIMIT 1000 FOR UPDATE SKIP LOCKED
        ) DELETE FROM ${table} saved USING expired WHERE saved.ctid=expired.ctid`, [this.botId]);
      }
      await client.query(`WITH expired AS (
        SELECT usage_id FROM usage_records
        WHERE platform='kook' AND bot_account_id=$1 AND recorded_at<=now()-interval '30 days'
        ORDER BY recorded_at LIMIT 1000 FOR UPDATE SKIP LOCKED
      ) DELETE FROM usage_records usage USING expired WHERE usage.usage_id=expired.usage_id`, [this.botId]);
      await client.query('COMMIT');
    } catch (error) { await client.query('ROLLBACK').catch(() => undefined); throw error; }
    finally { client.release(); }
  }
}
