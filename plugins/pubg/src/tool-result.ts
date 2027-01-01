import { textResult } from 'openclaw/plugin-sdk/tool-results';
import { formatMetricNumber, type PubgTeamDamagePresentation } from '@rine-kit/presentation';
import type { ToolEnvelope } from '@rine-kit/pubg-domain';
import { KURISU_REPLY_EXAMPLES, jsonToolResult as sharedJsonToolResult, type ShareAppender } from '@rine-kit/pubg-reply';
import { tacticsReplyGuide, tacticsTotals } from './tactics.js';
import { commentaryAddressRule } from './group-addressing.js';

export const comparisonGuide = '比较前核对统计对象、时段、单位和分母。总量只跟同口径总量比，场均只跟场均比。分母不全就只陈述各自事实，吐槽也遵守。';
const teamRoastStyle = '沿用当前人设，像熟人互损那样写一段锐评吐槽。挑这张卡上最有槽点的表现或反差，点名损两句。群里刚聊的梗能接就接，没有就直接拿表现开涮。'
  + '嘴可以毒一点，笑点落在游戏表现上。别端水夸人、念数据或套用上次的段子，不编造比赛经过、对话或动机。不加锐评标签、标题或签名。'
  + comparisonGuide + commentaryAddressRule;

function teamDamageGuide(groupReport: boolean, completeWithHits: boolean): string {
  const card = '仅统计竞技，次数和伤害为选定时段累计值，不推断动机。把 displayText 原样发出，不要压缩掉分层或改动其中数字';
  const link = '若有 🔗 分享链接，原样保留在最后一行。';
  const unknown = '数据不完整时说明总量未知，未知不是 0。';
  if (!groupReport) {
    return card + '；可在卡片上方或下方附 1～2 句简短的 Kurisu 风格吐槽或点评（严禁编造未出现的次数、伤害或原因）。'
      + comparisonGuide + commentaryAddressRule + unknown + link;
  }
  return card + '。' + (completeWithHits ? teamRoastStyle + '把这段放在卡片前。' : '只发卡片。' + unknown) + link;
}

export type UnknownRecord = Record<string, unknown>;
type DamageDirectionLine = {
  actor: string;
  victim: string;
  count?: number;
  damage?: number;
  knownCount?: number;
  knownDamage?: number;
  complete: boolean;
};

export function record(value: unknown): UnknownRecord | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as UnknownRecord : undefined;
}

// Derived rates in the shared presentation can count player appearances
// against distinct matches. A lookup needs only the requested metrics and base.
export function focusedStats(details: UnknownRecord, metrics: readonly string[]) {
  const view = record(details.presentation);
  if (view?.type !== 'pubg_stats' || !Array.isArray(view.rows)) return details.displayText;
  const fields = new Set(['matches', ...metrics]);
  const rows = view.rows.map(item => {
    const row = record(item);
    const values = Object.entries(record(row?.values) ?? {}).filter(([key]) => fields.has(key));
    return { label: row?.label, values: Object.fromEntries(values) };
  });
  return { groupBy: view.groupBy, rows, range: details.dataSourceRange, asOf: details.asOf };
}

function finite(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function participantName(value: unknown): string | undefined {
  if (typeof value === 'string' && value) return value;
  const row = record(value);
  return typeof row?.name === 'string' ? row.name : typeof row?.playerId === 'string' ? row.playerId : undefined;
}

const TEAM_DAMAGE_RANK_BADGE = ['🥇', '🥈', '🥉'] as const;

type ActionBucket = { label: string; count: number };

function teamDamageActionText(source: unknown, meleeKind: unknown): { key: string; verb: string; unit: string } {
  if (source === 'MELEE') {
    if (meleeKind === 'KICK') return { key: 'MELEE:KICK', verb: '踢', unit: '脚' };
    if (meleeKind === 'PUNCH') return { key: 'MELEE:PUNCH', verb: '打', unit: '拳' };
    return { key: 'MELEE:OTHER', verb: '近战', unit: '次' };
  }
  if (source === 'GUN') return { key: 'GUN', verb: '枪击', unit: '次' };
  if (source === 'EXPLOSIVE') return { key: 'EXPLOSIVE', verb: '炸', unit: '次' };
  if (source === 'VEHICLE') return { key: 'VEHICLE', verb: '撞', unit: '次' };
  return { key: 'OTHER', verb: '误伤', unit: '次' };
}

function directionActionsByPair(rawData: UnknownRecord, rawDirections: UnknownRecord[]): Map<string, ActionBucket[]> {
  const idToName = new Map<string, string>();
  for (const row of rawDirections) {
    const actor = record(row.actor);
    const victim = record(row.victim);
    if (typeof actor?.playerId === 'string' && typeof actor.name === 'string') idToName.set(actor.playerId, actor.name);
    if (typeof victim?.playerId === 'string' && typeof victim.name === 'string') idToName.set(victim.playerId, victim.name);
  }
  const byPair = new Map<string, Map<string, { verb: string; unit: string; count: number }>>();
  const matches = Array.isArray(rawData.matches) ? rawData.matches : [];
  for (const match of matches) {
    const matchRow = record(match);
    const facts = Array.isArray(matchRow?.teamDamage) ? matchRow.teamDamage : [];
    for (const rawFact of facts) {
      const fact = record(rawFact);
      if (!fact) continue;
      const actorId = typeof fact.actorPlayerId === 'string' ? fact.actorPlayerId : undefined;
      const victimId = typeof fact.victimPlayerId === 'string' ? fact.victimPlayerId : undefined;
      const actorName = (actorId ? idToName.get(actorId) : undefined) ?? participantName(fact.actor) ?? actorId;
      const victimName = (victimId ? idToName.get(victimId) : undefined) ?? participantName(fact.victim) ?? victimId;
      const hits = finite(fact.hitCount);
      if (!actorName || !victimName || !hits || hits <= 0) continue;
      const pairKey = `${actorName}\u0000${victimName}`;
      const pairMap = byPair.get(pairKey) ?? new Map();
      const action = teamDamageActionText(fact.source, fact.meleeKind);
      const bucket = pairMap.get(action.key) ?? { verb: action.verb, unit: action.unit, count: 0 };
      bucket.count += Math.round(hits);
      pairMap.set(action.key, bucket);
      byPair.set(pairKey, pairMap);
    }
  }
  const result = new Map<string, ActionBucket[]>();
  for (const [pairKey, pairMap] of byPair) {
    const sorted = [...pairMap.values()]
      .sort((left, right) => right.count - left.count || left.verb.localeCompare(right.verb))
      .map((item) => ({ label: `${item.verb}${item.count}${item.unit}`, count: item.count }));
    result.set(pairKey, sorted);
  }
  return result;
}

function compactTeamDamageReply(reply: UnknownRecord, envelope: ToolEnvelope, groupReport: boolean) {
  const candidate = record(reply.presentation);
  if (candidate?.type !== 'pubg_team_damage' || (envelope.status !== 'ok' && envelope.status !== 'partial')) return undefined;
  const presentation = candidate as unknown as PubgTeamDamagePresentation;
  const originalText = typeof reply.displayText === 'string' ? reply.displayText : '';
  const title = originalText.split(/\r?\n/u)[0]?.trim() || `🥊 ${presentation.headline}`;
  const shareLine = originalText.split(/\r?\n/u).map((line) => line.trim()).reverse().find((line) => /^🔗\s+https?:\/\/\S+$/u.test(line));
  const rawData = record(envelope.data) ?? {};
  const rawDirections = Array.isArray(rawData.directions) ? rawData.directions.map((item) => record(item) ?? {}) : [];
  const totalCount = finite(rawData.totalHitCount);
  const totalDamage = finite(rawData.totalDamage);
  const complete = envelope.status === 'ok' && presentation.status === 'ok' && rawData.complete === true &&
    envelope.coverage?.complete === true && totalCount !== undefined && totalDamage !== undefined;

  const directions: DamageDirectionLine[] = presentation.directions.map((direction, index) => {
    const raw = rawDirections.find((item) => participantName(item.actor) === direction.actor && participantName(item.victim) === direction.victim) ?? rawDirections[index] ?? {};
    const rawActor = record(raw.actor);
    const rawVictim = record(raw.victim);
    const belongs = (!rawActor || participantName(raw.actor) === direction.actor) && (!rawVictim || participantName(raw.victim) === direction.victim);
    const source = belongs ? raw : {};
    const directionComplete = complete && direction.complete === true && source.complete !== false;
    return {
      actor: direction.actor,
      victim: direction.victim,
      ...(directionComplete ? { count: finite(direction.hitCount) ?? finite(source.hitCount) } : {}),
      ...(directionComplete ? { damage: finite(direction.damage) ?? finite(source.damage) } : {}),
      ...(finite(source.knownHitCount) !== undefined || finite(direction.knownHitCount) !== undefined || finite(source.hitCount) !== undefined || finite(direction.hitCount) !== undefined
        ? { knownCount: finite(source.knownHitCount) ?? finite(direction.knownHitCount) ?? finite(source.hitCount) ?? finite(direction.hitCount) } : {}),
      ...(finite(source.knownDamage) !== undefined || finite(direction.knownDamage) !== undefined || finite(source.damage) !== undefined || finite(direction.damage) !== undefined
        ? { knownDamage: finite(source.knownDamage) ?? finite(direction.knownDamage) ?? finite(source.damage) ?? finite(direction.damage) } : {}),
      complete: directionComplete,
    };
  });

  const actors = new Map<string, { actor: string; directions: DamageDirectionLine[]; complete: boolean; knownCount?: number; knownDamage?: number; count?: number; damage?: number }>();
  for (const direction of directions) {
    const actor = actors.get(direction.actor) ?? { actor: direction.actor, directions: [], complete: complete };
    actor.directions.push(direction);
    actor.complete &&= direction.complete;
    actors.set(direction.actor, actor);
  }
  const explicitTotals = presentation.actorTotals ?? [];
  for (const total of explicitTotals) {
    const actor = actors.get(total.actor) ?? { actor: total.actor, directions: [], complete: complete };
    actor.complete = complete && total.complete;
    actor.knownCount = finite(total.knownHitCount);
    actor.knownDamage = finite(total.knownDamage);
    if (actor.complete) {
      actor.count = finite(total.hitCount);
      actor.damage = finite(total.damage);
    }
    actors.set(total.actor, actor);
  }
  for (const actor of actors.values()) {
    if (actor.knownCount === undefined) {
      const counts = actor.directions.map((direction) => direction.knownCount);
      if (counts.some((count) => count !== undefined)) actor.knownCount = counts.reduce<number>((sum, count) => sum + (count ?? 0), 0);
    }
    if (actor.knownDamage === undefined) {
      const values = actor.directions.map((direction) => direction.knownDamage);
      if (values.some((value) => value !== undefined)) actor.knownDamage = values.reduce<number>((sum, value) => sum + (value ?? 0), 0);
    }
    if (actor.complete) {
      actor.count ??= actor.directions.every((direction) => direction.count !== undefined)
        ? actor.directions.reduce((sum, direction) => sum + (direction.count ?? 0), 0) : undefined;
      actor.damage ??= actor.directions.every((direction) => direction.damage !== undefined)
        ? actor.directions.reduce((sum, direction) => sum + (direction.damage ?? 0), 0) : undefined;
    }
  }

  const countText = (value: number | undefined, known: number | undefined, isComplete: boolean): string =>
    isComplete && value !== undefined ? `${Math.round(value)}次` : known !== undefined ? `已确认${Math.round(known)}次` : '次数未知';
  const damageText = (value: number | undefined, known: number | undefined, isComplete: boolean): string =>
    isComplete && value !== undefined ? `${formatMetricNumber('damage', value)}伤害` : known !== undefined ? `已知${formatMetricNumber('damage', known)}伤害` : '伤害未知';
  const dataRange = record(reply.dataSourceRange);
  const rangeText = typeof dataRange?.fromLocal === 'string' && typeof dataRange.toLocal === 'string'
    ? `${dataRange.fromLocal} ~ ${dataRange.toLocal}` : undefined;
  const updatedText = typeof reply.dataUpdatedAtLocal === 'string' ? reply.dataUpdatedAtLocal : undefined;
  const rawKnownCount = finite(rawData.knownHitCount);
  const rawKnownDamage = finite(rawData.knownDamage);
  const knownTotalCount = rawKnownCount ?? (directions.length && directions.every((direction) => direction.knownCount !== undefined)
    ? directions.reduce((sum, direction) => sum + (direction.knownCount ?? 0), 0) : undefined);
  const knownTotalDamage = rawKnownDamage ?? (directions.length && directions.every((direction) => direction.knownDamage !== undefined)
    ? directions.reduce((sum, direction) => sum + (direction.knownDamage ?? 0), 0) : undefined);
  const headlineText = title.replace(/^🥊\s*/u, '');
  const lines = [`🥊 **${headlineText}**`, '', complete
    ? `📊 **总计：** **${Math.round(totalCount)}次** · **${formatMetricNumber('damage', totalDamage)}伤害**`
    : `📊 **已确认：** **${knownTotalCount === undefined ? '次数未知' : `${Math.round(knownTotalCount)}次`}** · **${knownTotalDamage === undefined ? '伤害未知' : `已知${formatMetricNumber('damage', knownTotalDamage)}伤害`}**（完整总量未知，未知不按 0 处理）`];
  const telemetry = record(rawData.telemetry);
  const available = finite(telemetry?.availableMatchCount);
  const requested = finite(telemetry?.requestedMatchCount);
  const progress = !complete && available !== undefined && requested !== undefined &&
    Number.isSafeInteger(available) && Number.isSafeInteger(requested) && available >= 0 && requested > available
    ? `已核对 ${available}/${requested} 场` : undefined;
  const metaParts = [progress, rangeText ? `范围 ${rangeText}` : undefined, updatedText ? `更新 ${updatedText}` : undefined].filter(Boolean);
  if (metaParts.length) lines.push(`🕒 ${metaParts.join(' · ')}`);

  const orderedActors = [...actors.values()].sort((left, right) =>
    (right.knownCount ?? Number.NEGATIVE_INFINITY) - (left.knownCount ?? Number.NEGATIVE_INFINITY) ||
    (right.knownDamage ?? Number.NEGATIVE_INFINITY) - (left.knownDamage ?? Number.NEGATIVE_INFINITY) || left.actor.localeCompare(right.actor));
  const actionMap = directionActionsByPair(rawData, rawDirections);
  if (orderedActors.length) {
    lines.push('', '🎯 **误伤明细**');
    orderedActors.forEach((actor, actorIndex) => {
      if (actorIndex > 0) lines.push('');
      const actorComplete = complete && actor.complete;
      const badge = TEAM_DAMAGE_RANK_BADGE[actorIndex] ?? '🏅';
      lines.push(`${badge} **${actor.actor}** · ${countText(actor.count, actor.knownCount, actorComplete)} / ${damageText(actor.damage, actor.knownDamage, actorComplete)}`);
      actor.directions.sort((left, right) =>
        (right.knownCount ?? Number.NEGATIVE_INFINITY) - (left.knownCount ?? Number.NEGATIVE_INFINITY) ||
        (right.knownDamage ?? Number.NEGATIVE_INFINITY) - (left.knownDamage ?? Number.NEGATIVE_INFINITY) || left.victim.localeCompare(right.victim));
      for (const direction of actor.directions) {
        const directionComplete = complete && direction.complete;
        const actions = actionMap.get(`${direction.actor}\u0000${direction.victim}`);
        const hitSummary = actions?.length
          ? `${directionComplete ? '' : '已确认'}${actions.map((item) => item.label).join('、')}`
          : countText(direction.count, direction.knownCount, directionComplete);
        lines.push(`  └ ${direction.victim}：${hitSummary} · ${damageText(direction.damage, direction.knownDamage, directionComplete)}`);
      }
    });
  } else {
    lines.push('', complete && totalCount === 0 && totalDamage === 0
      ? '✨ 这段时间没有记录到队友误伤。' : '⚠️ 暂无可核对的误伤方向。');
  }

  const extras: string[] = [];
  if (complete && presentation.ledger?.highlights.length) {
    for (const highlight of presentation.ledger.highlights) extras.push(`🔥 **名场面：** ${highlight.label} · ${highlight.hitCount}次 / ${formatMetricNumber('damage', highlight.damage)}伤害`);
  }
  if (complete && presentation.ledger?.quiet.length) extras.push(`😇 **清白：** ${presentation.ledger.quiet.join('、')}（0次主动队内输出）`);
  if (extras.length) lines.push('', ...extras);
  if (shareLine) lines.push('', shareLine);
  else {
    const replyLink = record(reply.replyLink);
    if (replyLink?.kind === 'share' && typeof replyLink.url === 'string') lines.push('', `🔗 ${replyLink.url}`);
  }
  const completeWithHits = complete && !envelope.error && envelope.coverage?.status === 'OK' && totalCount > 0 &&
    directions.length > 0 && directions.every(row => row.complete && row.count !== undefined && row.damage !== undefined) &&
    orderedActors.every(actor => actor.complete);
  return { displayText: lines.join('\n'), replyGuide: teamDamageGuide(groupReport, completeWithHits) };
}

/*
 * Presentation and share construction stay in @rine-kit/pubg-reply. Lab applies a compact chat-only rendering for
 * team damage after that shared result is built; the original envelope and presentation remain intact.
 */
const SLIM_PUBG_DISPLAY_TOOLS = new Set(['pubg_query_stats', 'pubg_compare_stats', 'pubg_query_team_damage']);
const STATS_EXAMPLE_SUFFIX = KURISU_REPLY_EXAMPLES.stats && `\n\n${KURISU_REPLY_EXAMPLES.stats}`;

export function jsonToolResult(
  name: string, envelope: ToolEnvelope, fallbackTimezone = 'Asia/Shanghai', share?: ShareAppender, groupReport = false, mobile?: string, wireLimit = 18000,
): ReturnType<typeof textResult> {
  const shared = sharedJsonToolResult(name, envelope, fallbackTimezone, share && ((source, text, zone, view) =>
    view.type === 'pubg_status' && view.errorCode === 'presentation_invalid'
      ? { text } : share(source, text, zone, view))) as Record<string, unknown>;
  if (record(shared.presentation)?.errorCode === 'presentation_invalid') {
    const error = { code: 'presentation_invalid', retryable: false, reason: '复盘展示校验失败，不能引用本次结果。' };
    return textResult(JSON.stringify({ status: 'error', error, displayText: error.reason }),
      { ...shared, status: 'error', error, displayText: error.reason });
  }
  if (mobile && name === 'pubg_query_stats' && shared.status === 'ok' && record(shared.coverage)?.complete === true) {
    shared.displayText=mobile;
    shared.replyGuide = '团队战绩和玩家排名都先原样输出完整 displayText，保留首行标题、单行汇总、各玩家列表和冠军队对比，再另起一段点评。排名按卡片的指标和方向，点明榜首或并列，不按 KD 重排，不引用无关的硬件数据。链接由系统附加。单项追问按问题直接作答。' + teamRoastStyle;
  }
  if (envelope.error?.code === 'invalid_selector') {
    shared.replyGuide = `工具参数缺少或无效（${envelope.error.reason}）：请修正参数后立即重新调用工具（例如今日/昨日传 selector: { type: "relative_period", value: "today" }），不要把参数错误说成官方数据源故障。`;
  }
  if (name === 'pubg_query_team_damage' && envelope.status === 'error') {
    if (envelope.error?.code === 'team_damage_source_conflict') {
      shared.replyGuide = '筛选参数冲突。仅 MELEE 可指定具体的 meleeKind。查全部误伤时，省略 actorPlayer、victimPlayer、source、meleeKind，或都填 ALL。按原问题修正后最多再查一次，禁止用相同参数重试。';
      shared.displayText = '误伤筛选条件冲突，未取得本次记录。';
    } else if (envelope.error?.code === 'team_damage_direction_incomplete') {
      shared.displayText = '误伤查询缺少一方队员，未取得本次记录。';
      shared.replyGuide = '指定方向须同时给出两位不同的队员。查全部方向时同时省略 actorPlayer 和 victimPlayer。不要重复错误参数。';
    }
  }
  // The host truncates large text blocks mid-JSON. Keep the evidence receipt
  // parseable and retain the full domain result in details for local consumers.
  const period = name === 'pubg_get_period_review';
  const search = name === 'pubg_search_matches';
  if (period || search || name === 'pubg_get_review_facts') {
    const data = record(shared.data);
    const reviews = data?.reviews;
    const verified = period && Array.isArray(reviews)
      ? reviews.filter(row => row?.status === 'ok' && row.data?.facts && !row.error).length : 0;
    const partial = record(shared.presentation)?.type === 'pubg_period_review' && verified > 0 && shared.status === 'partial' &&
      record(shared.error)?.code === 'period_review_partial';
    const tactics = record(data?.tactics);
    if (partial || tactics || JSON.stringify(shared).length > wireLimit) {
      const { status, asOf, metricVersion, resultSetId, replyLink, error, displayText, replyGuide, dataSourceRange } = shared;
      const coverage = record(shared.coverage);
      const payload = {
        status, asOf, metricVersion, resultSetId, replyLink, dataSourceRange,
        coverage: { status: coverage?.status, complete: coverage?.complete, freshness: coverage?.freshness },
        ...(partial ? { warning: error, verifiedMatches: verified } : { error }),
        replyGuide: partial ? '必须注明遥测不完整，只报告已有证据的结果，缺失不算零。全期总数请另查 pubg_query_stats。' : replyGuide,
        ...(search ? { total: data?.total, page: data?.page, hasMore: data?.hasMore,
          matchIds: Array.isArray(data?.matches) ? data.matches.map(row => row.matchId) : [] } : {}),
        displayText,
      };
      const detail = partial ? { ...shared, data: { ...data, warning: error } } : shared;
      if (partial) delete detail.error;
      if (tactics && Array.isArray(tactics.rows) && (partial || (status === 'ok' && !error))) {
        const rows = [...tactics.rows];
        while (rows.length) {
          const complete = rows.length === tactics.total && rows.every(row => row?.champion);
          const effective = complete ? status : rows.some(Boolean) ? 'partial' : 'error';
          const wire = JSON.stringify({ ...payload, status: effective,
            displayText: undefined, verifiedMatches: rows.filter(Boolean).length, tactics: { ...tactics, rows, totals: tacticsTotals(rows) },
            replyGuide: tacticsReplyGuide });
          if (wire.length <= wireLimit) return textResult(wire, { ...detail, status: effective });
          rows.pop();
        }
        return textResult(JSON.stringify({ status: 'error', replyGuide: '战术明细过长，请缩小范围。' }), { ...detail, status: 'error' });
      }
      let wire = JSON.stringify(payload);
      if (wire.length > wireLimit && period && verified > 0 && Array.isArray(reviews) &&
          (partial || (status === 'ok' && !error && verified === reviews.length))) {
        const weapons = record(data?.weaponSummary);
        const totals = Array.isArray(weapons?.totals) ? weapons.totals : [];
        const summary = {
          ...payload, displayText: undefined, omitted: 'per_match_details',
          reviewedMatches: reviews.length, verifiedMatches: verified,
          weaponCoverageComplete: weapons?.complete === true,
          replyGuide: '仅报告已核验场次和已有汇总。必须注明覆盖缺口，未核验不代表没有遥测，缺失不算零。逐场明细需缩小范围重查。',
        };
        wire = JSON.stringify({ ...summary, weaponTotals: totals });
        if (wire.length > wireLimit) wire = JSON.stringify({ ...summary, omitted: 'per_match_details_and_totals' });
      }
      if (wire.length > wireLimit) {
        wire = JSON.stringify({ ...payload, displayText: undefined, omitted: true, status: 'error',
          replyGuide: '明细过长，请缩小范围重查，不得推断未提供的数值。' });
      }
      return textResult(wire, detail);
    }
  }
  const damageReply = compactTeamDamageReply(shared, envelope, groupReport);
  if (!damageReply) {
    if (SLIM_PUBG_DISPLAY_TOOLS.has(name) && typeof shared.displayText === 'string' && shared.displayText.trim()) {
      const presentation = record(shared.presentation);
      let replyGuide = typeof shared.replyGuide === 'string' ? shared.replyGuide : undefined;
      if (
        name === 'pubg_query_stats' && presentation?.type === 'pubg_stats' &&
        (shared.status === 'ok' || shared.status === 'partial') &&
        STATS_EXAMPLE_SUFFIX && replyGuide?.endsWith(STATS_EXAMPLE_SUFFIX) &&
        Array.isArray(presentation.rows) && presentation.rows.length > 0 &&
        shared.displayText.match(/^• \*\*出战 .+\n• 个人数据：.+/gmu)?.length === presentation.rows.length
      ) {
        replyGuide = replyGuide.slice(0, -STATS_EXAMPLE_SUFFIX.length);
      }
      const modelPayload = {
        ...(mobile && shared.displayText===mobile ? {cardVersion:2} : {}),
        displayText: shared.displayText,
        replyGuide,
        status: shared.status,
        asOf: shared.asOf,
        metricVersion: shared.metricVersion,
        replyLink: shared.replyLink,
        ...(shared.coverage !== undefined ? { coverage: shared.coverage } : {}),
        ...(shared.presentation !== undefined ? { presentation: shared.presentation } : {}),
        ...(shared.error !== undefined ? { error: shared.error } : {}),
      };
      return textResult(JSON.stringify(modelPayload), shared);
    }
    return textResult(JSON.stringify(shared), shared);
  }
  const { displayText: _display, replyGuide: _guide, ...rest } = shared as Record<string, unknown>;
  const fullDetails = { ...damageReply, ...rest };
  const rawData = record(rest.data);
  const slimData = rawData
    ? {
        totalHitCount: rawData.totalHitCount,
        totalDamage: rawData.totalDamage,
        knownHitCount: rawData.knownHitCount,
        knownDamage: rawData.knownDamage,
        complete: rawData.complete,
      }
    : rest.data;
  const modelPayload = {
    ...damageReply,
    status: rest.status,
    asOf: rest.asOf,
    metricVersion: rest.metricVersion,
    replyLink: rest.replyLink,
    presentation: rest.presentation,
    ...(rest.error !== undefined ? { error: rest.error } : {}),
    ...(slimData !== undefined ? { data: slimData } : {}),
  };
  return textResult(JSON.stringify(modelPayload), fullDetails);
}
