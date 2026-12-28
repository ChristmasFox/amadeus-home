import { Type, type Static } from 'typebox';
import { Check } from 'typebox/value';
import { distance, weapon, type Event, type Person } from './battle.js';
import type { NormalizedMatch } from '@rine-kit/pubg-domain';
import type { RawTelemetryArchive } from '@rine-kit/pubg-intelligence/archive';

function choice<const T extends string[]>(...values: T) {
  return Type.Unsafe<T[number]>({ type: 'string', enum: values });
}
const events = ['hit', 'hurt', 'knock', 'down', 'kill', 'death', 'revive', 'rescued', 'shot'] as const;
const fields = [
  'player',
  'phase',
  'weapon',
  'cause',
  'map',
  'range',
  'seconds',
  'damage',
  'distance',
  'size',
  'placement',
] as const;
const filter = Type.Object(
  {
    field: choice(...fields),
    op: choice('eq', 'ne', 'gt', 'gte', 'lt', 'lte'),
    value: Type.String({ minLength: 1, maxLength: 64 }),
  },
  { additionalProperties: false },
);
const filters = Type.Array(filter, { maxItems: 10 });
export const planFields = {
  unit: Type.Optional(choice('event', 'encounter', 'target', 'knock')),
  side: choice('ours', 'champion', 'both'),
  event: choice(...events),
  where: filters,
  groupBy: Type.Array(choice(...fields), { maxItems: 3, uniqueItems: true }),
  related: choice('none', ...events),
  relatedWhere: filters,
  withinSeconds: Type.Integer({ minimum: 0, maximum: 120 }),
  direction: choice('before', 'after'),
  member: choice('any', 'same', 'teammate'),
  opponent: choice('any', 'same', 'sameTeam'),
  sameKnock: Type.Boolean(),
};
export const aggregateDescription =
  'Custom ranked telemetry event aggregation. team=true. For one named player use side=ours and player eq resolved in-game name in where. relatedWhere only filters follow-up events. Separate mode and side automatically. Anchor event from squad perspective: hit/hurt enemy damage dealt/taken (positive, standing victim), knock/down enemy knock dealt/taken, kill/death elimination credited/all deaths, revive/rescued giver/recipient, shot weapon attack. Player is friendly participant; tracked exact PUBG ID or anonymous OTHER. For each anchor count whether at least one related event in same match strictly before/after within 1..120s, inclusive upper bound. member compares friendly participants, opponent compares enemy participants. sameKnock requires same victim and DBNO id. No window: related=none, withinSeconds=0, direction=after, member=opponent=any, sameKnock=false, relatedWhere=[]. where and relatedWhere AND filters, string values incl numeric. [] for no filters/grouping. phase 0 before first circle; seconds since match start; distance horizontal meters; range <50, 50-99, 100-199, 200+; weapon AR/SR/DMR/rocket/other; cause raw item or causer code; size starting roster, placement final rank. unit defaults to event. encounter: first eligible anchor per enemy squad engagement (gap >30s across opposing hits, knocks and kills); target: first per opposing player per match; knock: first per victim+DBNO ID for knock/down/revive/rescued only. Add player grouping for separate units per friendly participant. Other dimensions describe first anchor. Max 100 matches. No raw logs or code.';
export type Plan = Static<ReturnType<typeof planSchema>>;
function planSchema() {
  return Type.Object(planFields, { additionalProperties: false });
}
const schema = planSchema();
const numeric = new Set(['phase', 'seconds', 'damage', 'distance', 'size', 'placement']);
export function validPlan(value: unknown): value is Plan {
  if (!Check(schema, value)) return false;
  const p = value as Plan;
  if (p.unit === 'knock' && !['knock', 'down', 'revive', 'rescued'].includes(p.event)) return false;
  if (
    (p.unit === 'target' || p.unit === 'encounter') &&
    !['hit', 'hurt', 'knock', 'down', 'kill'].includes(p.event)
  )
    return false;
  if (
    p.related === 'none'
      ? p.withinSeconds !== 0 || p.relatedWhere.length || p.sameKnock || p.member !== 'any' || p.opponent !== 'any'
      : !p.withinSeconds
  )
    return false;
  for (const [kind, conditions] of [
    [p.event, p.where],
    [p.related, p.relatedWhere],
  ] as const) {
    const keys = conditions.map((c) => c.field);
    if (conditions === p.where) keys.push(...p.groupBy);
    if (keys.includes('damage') && kind !== 'hit' && kind !== 'hurt') return false;
    if (
      (kind === 'shot' || kind === 'revive' || kind === 'rescued') &&
      (p.opponent !== 'any' || keys.includes('distance') || keys.includes('range'))
    )
      return false;
    if (p.sameKnock && ['hit', 'hurt', 'shot'].includes(kind)) return false;
    if ((kind === 'revive' || kind === 'rescued') && (keys.includes('cause') || keys.includes('weapon')))
      return false;
    for (const c of conditions) {
      if (
        numeric.has(c.field) ? !c.value.trim() || !Number.isFinite(Number(c.value)) : !['eq', 'ne'].includes(c.op)
      )
        return false;
    }
  }
  return true;
}
type Row = {
  kind: Plan['event'];
  member: string;
  enemy?: Person;
  knock?: string;
  encounter?: number;
  fields: Partial<Record<(typeof fields)[number], string | number>> & { seconds: number };
};
function accept(r: Row, filters: Plan['where']) {
  return filters.every(({ field, op, value }) => {
    const x = r.fields[field];
    if (x === undefined) return false;
    const y = typeof x === 'number' ? Number(value) : value;
    switch (op) {
      case 'eq':
        return x === y;
      case 'ne':
        return x !== y;
      case 'gt':
        return x > y;
      case 'gte':
        return x >= y;
      case 'lt':
        return x < y;
      case 'lte':
        return x <= y;
    }
  });
}
function extract(
  raw: Event[],
  match: NormalizedMatch,
  team: Person[],
  winner: boolean,
  start: number,
  plan: Plan,
) {
  const members = new Set(team.map((c) => c.accountId));
  const names = new Map(match.players.map((p) => [p.accountId, p.playerName]));
  const rows: Row[] = [];
  let phase = 0;
  for (const e of raw) {
    const seconds = (Date.parse(e._D) - start) / 1000;
    if (!(seconds >= 0)) continue;
    if (e._T === 'LogPhaseChange' && e.common?.isGame === e.phase) phase = e.phase;
    const v = e.victim;
    const a = e._T === 'LogPlayerKillV2' ? e.killer : e.attacker;
    const cause =
      e._T === 'LogPlayerAttack'
        ? e.weapon?.itemId
        : e._T === 'LogPlayerKillV2'
          ? e.killerDamageInfo?.damageCauserName
          : e.damageCauserName;
    function emit(kind: Row['kind'], p?: Person, enemy?: Person) {
      if (!p || !members.has(p.accountId)) return;
      // Keep intervening hostile events so filters cannot split a continuous fight.
      if (kind !== plan.event && kind !== plan.related && !(plan.unit === 'encounter' && enemy)) return;
      const d = enemy ? distance(p, enemy) : undefined;
      const meters = Number.isFinite(d) ? d : undefined;
      const label = names.get(p.accountId);
      const safeCause = cause && /^[a-zA-Z0-9_]{1,96}$/.test(cause) ? cause : undefined;
      rows.push({
        kind,
        member: p.accountId,
        enemy,
        knock: v && e.dBNOId != null && e.dBNOId >= 0 ? v.accountId + '/' + e.dBNOId : undefined,
        fields: {
          seconds,
          phase,
          map: match.mapName,
          size: team.length,
          placement: winner ? 1 : (match.players[0].rank ?? undefined),
          player: label && /^[-a-z0-9_]{1,32}$/i.test(label) ? label : 'OTHER',
          distance: meters,
          range:
            meters === undefined
              ? undefined
              : meters < 50
                ? '<50'
                : meters < 100
                  ? '50-99'
                  : meters < 200
                    ? '100-199'
                    : '200+',
          damage: kind === 'hit' || kind === 'hurt' ? e.damage : undefined,
          cause: safeCause,
          weapon: safeCause ? weapon(safeCause) : undefined,
        },
      });
    }
    if (e._T === 'LogPlayerAttack') emit('shot', a);
    if (!v) continue;
    if (e._T === 'LogPlayerRevive') {
      emit('revive', e.reviver);
      emit('rescued', v);
    }
    if (e._T === 'LogPlayerKillV2') emit('death', v, a?.accountId && a.teamId !== v.teamId ? a : undefined);
    if (!a?.accountId || !v.accountId || a.teamId == null || v.teamId == null || a.teamId === v.teamId) continue;
    if (e._T === 'LogPlayerKillV2') emit('kill', a, v);
    if (e._T === 'LogPlayerMakeGroggy') {
      emit('knock', a, v);
      emit('down', v, a);
    }
    if (e._T === 'LogPlayerTakeDamage' && e.damage > 0 && !v.isDBNO) {
      emit('hit', a, v);
      emit('hurt', v, a);
    }
  }
  rows.sort((a, b) => a.fields.seconds - b.fields.seconds);
  if (plan.unit === 'encounter') {
    const ongoing = new Map<number, { index: number; last: number }>();
    for (const [index, r] of rows.entries()) {
      if (!r.enemy || r.enemy.teamId == null) continue;
      const last = ongoing.get(r.enemy.teamId);
      const time = Math.round(r.fields.seconds * 1000);
      r.encounter = last && time - last.last <= 30000 ? last.index : index;
      ongoing.set(r.enemy.teamId, { index: r.encounter, last: time });
    }
  }
  return rows;
}

function compatible(a: Row, b: Row, p: Plan) {
  if ((p.member === 'same' && a.member !== b.member) || (p.member === 'teammate' && a.member === b.member))
    return false;
  if (p.sameKnock && (!a.knock || a.knock !== b.knock)) return false;
  if (p.opponent === 'any') return true;
  if (!a.enemy || !b.enemy) return false;
  return p.opponent === 'same'
    ? !!a.enemy.accountId && a.enemy.accountId === b.enemy.accountId
    : a.enemy.teamId != null && a.enemy.teamId === b.enemy.teamId;
}

export function unitGuide(unit: Plan['unit']) {
  switch (unit) {
    case 'encounter':
      return '按同局同敌队的交火去重，双方有效伤害、击倒或击杀间隔超过30秒分波。';
    case 'target':
      return '按同局同一敌方玩家去重。';
    case 'knock':
      return '按同局同一受害者的同一次倒地去重，获救后再倒另计。';
    default:
      return '按事件逐条计数，多条伤害可对应一次倒地。';
  }
}

function bucket(group: Record<string, unknown>) {
  return {
    group,
    matches: new Set<string>(),
    count: 0,
    matched: 0,
    distinctRelated: 0,
    delay: 0,
    damage: 0,
    distances: 0,
    meters: 0,
  };
}
// Plans traverse the same matches in order. Share only the current game's
// decoded log, never an entire day's telemetry or data across requests.
export function batchReader(archive: Pick<RawTelemetryArchive, 'read'>) {
  let current: { id: string; data: Promise<Event[]> } | undefined;
  return (id: string) => {
    if (current?.id !== id)
      current = {
        id,
        data: archive
          .read(id)
          .then((bytes) => (bytes ? (JSON.parse(new TextDecoder().decode(bytes)) as Event[]) : [])),
      };
    return current.data;
  };
}
export async function aggregate(
  matches: NormalizedMatch[],
  archive: Pick<RawTelemetryArchive, 'read'>,
  p: Plan,
  signal?: AbortSignal,
  read = batchReader(archive),
  onMatch?: (group: string, ordinal: number) => void,
) {
  if (
    !validPlan(p) ||
    !matches.length ||
    matches.length > 100 ||
    new Set(matches.map((m) => m.matchId)).size !== matches.length ||
    matches.some((m) => !m.isCompetitive)
  )
    return { status: 'error', reason: 'invalid_plan_or_scope' };
  const groups = new Map<string, ReturnType<typeof bucket>>();
  const coverage = new Map<string, number>();
  let verified = 0,
    comparisons = 0,
    excluded = 0,
    collapsed = 0;
  for (const match of matches) {
    signal?.throwIfAborted();
    let datasets;
    try {
      const raw = await read(match.matchId);
      const start = raw.find((e) => e._T === 'LogMatchStart');
      const end = raw.find((e) => e._T === 'LogMatchEnd');
      const roster = start?.characters?.map((c) => c.character);
      const winner = end?.gameResultOnFinished?.results.find((r) => r.rank === 1)?.accountId;
      if (!start || !end || !winner || !roster || !match.players.length || !Number.isFinite(Date.parse(start._D)))
        continue;
      const ours = roster.find((c) => c.accountId === match.players[0].accountId)?.teamId;
      const best = roster.find((c) => c.accountId === winner)?.teamId;
      if (
        ours == null ||
        best == null ||
        !match.players.every((m) => roster.some((c) => c.accountId === m.accountId && c.teamId === ours))
      )
        continue;
      datasets = (['ours', 'champion'] as const)
        .filter((s) => p.side === 'both' || s === p.side)
        .map((side) => ({
          side,
          rows: extract(
            raw,
            match,
            roster.filter((c) => c.teamId === (side === 'ours' ? ours : best)),
            side === 'champion',
            Date.parse(start._D),
            p,
          ),
        }));
    } catch {
      continue;
    }
    signal?.throwIfAborted();
    verified++;
    coverage.set(match.gameMode, (coverage.get(match.gameMode) ?? 0) + 1);
    for (const { side, rows } of datasets) {
      const related = rows.filter((r) => r.kind === p.related && accept(r, p.relatedWhere));
      // Never carry identity or window state across games or across sides.
      const units = new Set<string>();
      const outcomes = new Map<string, Set<Row | string>>();
      let cursor = 0;
      for (const r of rows) {
        if (r.kind !== p.event || !accept(r, p.where)) continue;
        if (p.unit && p.unit !== 'event') {
          const id = p.unit === 'encounter' ? r.encounter : p.unit === 'target' ? r.enemy?.accountId : r.knock;
          if (id == null) {
            excluded++;
            continue;
          }
          const unique = JSON.stringify([p.groupBy.includes('player') ? r.member : null, id]);
          if (units.has(unique)) {
            collapsed++;
            continue;
          }
          units.add(unique);
        }
        const group: Record<string, unknown> = { mode: match.gameMode, side };
        for (const field of p.groupBy) group[field] = r.fields[field] ?? null;
        const key = JSON.stringify(group);
        const b = groups.get(key) ?? bucket(group);
        groups.set(key, b);
        if (groups.size > 64) return { status: 'error', reason: 'too_many_groups_narrow_filters' };
        b.count++;
        b.matches.add(match.matchId);
        b.damage += Number(r.fields.damage ?? 0);
        if (typeof r.fields.distance === 'number') {
          b.meters += r.fields.distance;
          b.distances++;
        }
        const before = p.direction === 'before',
          t = r.fields.seconds;
        while (
          cursor < related.length &&
          (before ? related[cursor].fields.seconds < t : related[cursor].fields.seconds <= t)
        )
          cursor++;
        for (let i = before ? cursor - 1 : cursor; i >= 0 && i < related.length; i += before ? -1 : 1) {
          const other = related[i],
            dt = Math.abs(other.fields.seconds - t);
          if (Math.round(dt * 1000) > p.withinSeconds * 1000) break;
          if (++comparisons > 2_000_000) return { status: 'error', reason: 'narrow_window_or_range' };
          if (!compatible(r, other, p)) continue;
          const seen = outcomes.get(key) ?? new Set<Row | string>();
          const outcome = (other.kind === 'knock' || other.kind === 'down') && other.knock ? other.knock : other;
          if (!seen.has(outcome)) b.distinctRelated++;
          seen.add(outcome);
          outcomes.set(key, seen);
          b.matched++;
          onMatch?.(key, b.count);
          b.delay += dt;
          break;
        }
      }
    }
  }
  const round = (x: number) => Number(x.toFixed(2));
  return {
    status: !verified ? 'error' : verified === matches.length ? 'ok' : 'partial',
    selected: matches.length,
    verified,
    excluded,
    collapsed,
    verifiedByMode: Object.fromEntries(coverage),
    plan: p,
    rows: [...groups.values()].map((b) => ({
      group: b.group,
      count: b.count,
      matches: b.matches.size,
      ...(p.related === 'none'
        ? {}
        : {
            matched: b.matched,
            distinctRelated: b.distinctRelated,
            percent: round((100 * b.matched) / b.count),
            meanDelaySec: b.matched ? round(b.delay / b.matched) : null,
          }),
      ...(['hit', 'hurt'].includes(p.event)
        ? { totalDamage: round(b.damage), meanDamage: round(b.damage / b.count) }
        : {}),
      ...(b.distances ? { distances: b.distances, meanMeters: round(b.meters / b.distances) } : {}),
    })),
    replyGuide:
      unitGuide(p.unit) +
      '去重时选过滤后首次事件作为时间起点和分组依据，仅按player分组时再按己方成员分别去重。collapsed为合并条数，excluded为缺去重键跳过条数。distinctRelated为各组命中关联事件去重数，不可跨组相加。只算已核验竞技局，按模式和队伍分开。count 是锚点事件次数，matches 是有此事件的局数。matched 为符合前后条件的锚点数，每锚点只取最近一次，同一关联事件可对应多个锚点。倒地限敌人造成，排除环境、友伤和无有效攻击者记录。空组无观察值，null 缺字段，OTHER 是匿名成员集合。先说明范围和分母，不能据无伤害推断没开枪，不猜视野、动机或因果。',
  };
}
