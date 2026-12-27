import { analyzeMatchStory, normalizeWeaponName, type MatchStory } from '@rine-kit/pubg-intelligence';
import type { ToolEnvelope } from '@rine-kit/pubg-domain';
import type { RawTelemetryArchive } from '@rine-kit/pubg-intelligence/archive';

type Facts = { players: { playerId: string; playerName: string }[]; squad: { placement: number } };
type Review = {
  matchId: string;
  status: string;
  error?: unknown;
  data?: { facts?: Facts };
};

type Participant = { accountId: string; teamId: number };
type Event = {
  _T: string;
  _D: string;
  victim?: Participant & { location?: { x: number; y: number } };
  attacker?: Participant;
  killer?: Participant;
  finishDamageInfo?: { damageTypeCategory?: string; damageCauserName?: string };
  characters?: { character: Participant }[];
  gameResultOnFinished?: { results: (Participant & { rank: number; stats: { killCount: number } })[] };
};

// Compare the two knock locations, not the distance between the players at one instant.
function finalPair(events: Event[]) {
  const [a, b] = events.slice(-2);
  if (!a || !b || a.victim?.accountId === b.victim?.accountId) return null;
  const elapsed = Date.parse(b._D) - Date.parse(a._D);
  if (!Number.isFinite(elapsed) || elapsed < 0) return null;
  const p = a.victim?.location;
  const q = b.victim?.location;
  const distance = p && q ? Math.hypot(p.x - q.x, p.y - q.y) : NaN;
  const opponents = a.attacker && b.attacker && a.attacker.teamId !== a.victim?.teamId &&
    b.attacker.teamId !== b.victim?.teamId && Number.isInteger(a.attacker.teamId) && Number.isInteger(b.attacker.teamId);
  return {
    seconds: elapsed / 1000,
    meters: Number.isFinite(distance) ? Math.round(distance / 10) / 10 : null,
    sameTeam: opponents ? a.attacker!.teamId === b.attacker!.teamId : null,
    samePlayer: opponents && a.attacker?.accountId && b.attacker?.accountId
      ? a.attacker.accountId === b.attacker.accountId : null,
  };
}

function rotations(story: MatchStory) {
  return [story.rotation.lateEntries, story.rotation.circlesChecked];
}

export function tacticsRow(events: Event[], facts: Facts) {
  const roster = events.find(e => e._T === 'LogMatchStart')?.characters?.map(p => p.character);
  const names = new Map(facts.players.map(p => [p.playerId, p.playerName]));
  const squad = roster?.filter(p => names.has(p.accountId));
  if (!squad?.length || new Set(squad.map(p => p.teamId)).size !== 1) return null;
  const ours = analyzeMatchStory(events, new Set(squad.map(p => p.accountId)));
  // A revive from a random teammate and a second life both matter, even outside the tracked roster.
  const start = Date.parse(events.find(e => e._T === 'LogMatchStart')!._D);
  if (!Number.isFinite(start)) return null;
  const deaths = [];
  const knocks: Event[] = [];
  const pending = new Map<string, number>();
  const downs = ours.downs.map(d => ({
    member: d.member, seconds: d.t, meters: d.meters, teams: d.teamsHitting,
    damage: d.attackerTeam === null ? null : d.returnDamage, weapon: d.weapon, outcome: 'unknown',
  }));
  let next = 0;
  for (const e of events) {
    const id = e.victim?.accountId;
    if (!id || !names.has(id)) continue;
    if (e._T === 'LogPlayerMakeGroggy') {
      if (downs[next]?.member !== id) return null;
      knocks.push(e);
      pending.set(id, next++);
      continue;
    }
    const killed = e._T === 'LogPlayerKillV2' || e._T === 'LogPlayerKill';
    if (!killed && e._T !== 'LogPlayerRevive') continue;
    const index = pending.get(id);
    if (index !== undefined) downs[index].outcome = killed ? 'died' : 'revived';
    pending.delete(id);
    if (killed) {
      const info = e.finishDamageInfo;
      const source = info?.damageTypeCategory === 'Damage_DBNO' ? '倒地淘汰' :
        info?.damageTypeCategory === 'Damage_BlueZone' ? '蓝圈' :
        info?.damageCauserName ? normalizeWeaponName(info.damageCauserName) : info?.damageTypeCategory ?? null;
      deaths.push([names.get(id), Math.round((Date.parse(e._D) - start) / 1000), source]);
    }
  }
  if (next !== downs.length) return null;
  const results = events.find(e => e._T === 'LogMatchEnd')?.gameResultOnFinished?.results.filter(r => r.rank === 1);
  const winners = roster?.filter(p => p.teamId === results?.[0]?.teamId);
  let champion = null;
  if (results?.length && winners?.length && winners.length === results.length &&
      winners.every(p => results.some(r => r.teamId === p.teamId && r.accountId === p.accountId && Number.isInteger(r.stats?.killCount)))) {
    const story = analyzeMatchStory(events, new Set(winners.map(p => p.accountId)));
    const end = Date.parse(events.find(e => e._T === 'LogMatchEnd')!._D);
    const kills = events.filter(e => (e._T === 'LogPlayerKillV2' || e._T === 'LogPlayerKill') &&
      e.killer?.teamId === winners[0].teamId && e.victim && e.victim.teamId !== winners[0].teamId);
    const total = results.reduce((sum, r) => sum + r.stats.killCount, 0);
    champion = {
      size: winners.length, kills: total, late: rotations(story),
      final180Kills: kills.length === total && Number.isFinite(end)
        ? kills.filter(e => Date.parse(e._D) >= end - 180_000 && Date.parse(e._D) <= end).length : null,
      firstFightSec: story.fights[0]?.start ?? null,
    };
  }
  return {
    rank: facts.squad.placement, size: squad.length, roster: roster?.filter(p => p.teamId === squad[0].teamId).length, late: rotations(ours),
    downs: downs.map(d => [names.get(d.member), d.seconds, d.meters, d.teams, d.damage, d.outcome, d.weapon]),
    finalPair: finalPair(knocks.filter((_, i) => downs[i].outcome === 'died')),
    deaths,
    champion,
  };
}

export async function tacticalReview(envelope: ToolEnvelope, archive: Pick<RawTelemetryArchive, 'read'>, signal?: AbortSignal) {
  const data = envelope.data as { reviews?: Review[] };
  const categories = (envelope.queryResolved as { categories?: string[] })?.categories;
  if (!categories?.some(c => ['tactics', 'deaths', 'winners', 'suspicious'].includes(c)) ||
      !['ok', 'partial'].includes(envelope.status) || !Array.isArray(data?.reviews)) return;
  const rows = [];
  for (const review of data.reviews.slice(0, 32)) {
    signal?.throwIfAborted();
    let row = null;
    if (review.status === 'ok' && !review.error && review.data?.facts) {
      try {
        const raw = await archive.read(review.matchId);
        if (raw) row = tacticsRow(JSON.parse(new TextDecoder().decode(raw)), review.data.facts);
      } catch { /* Corrupt or missing archives stay explicit gaps in the original order. */ }
    }
    rows.push(row);
  }
  return {
    total: data.reviews.length, rows,
    guide: '按查询顺序，null 为缺失。size 跟踪人数，roster 开局全队人数。downs=[成员,倒地秒,距离米,此前20秒伤害我方的队数,我方同期对击倒方伤害,结果,击倒来源]，零伤害不能推断没开枪。deaths=[成员,死亡秒,终结来源]，含返场后再次死亡，区分击倒和补杀。finalPair 是最后两次倒地后淘汰（不同成员）的间隔秒、两处水平距离米、是否同一敌队和同一击倒者，不代表同时站位。late=[第3圈起晚进次数,可统计圈数]。champion 为结算第一队，firstFightSec 首战秒，final180Kills 结束前180秒击杀。不得推断作弊、段位或动机。没有独立标注及完整参赛分母，疑似作弊队胜率不可算。',
  };
}

// Count only rows actually sent to the model, including when the host text limit trims a period.
export function tacticsTotals(rows: ReturnType<typeof tacticsRow>[]) {
  const available = rows.filter(row => row !== null);
  const fatal = available.flatMap(row => row.downs.filter(d => d[5] === 'died'));
  const topFive = available.filter(row => row.rank >= 1 && row.rank <= 5)
    .flatMap(row => row.downs.filter(d => d[5] === 'died'));
  const pairs = available.flatMap(row => row.finalPair && row.finalPair.seconds <= 10 ? [row.finalPair] : []);
  return {
    fatalDowns: fatal.length, zeroReturn: fatal.filter(d => d[4] === 0).length,
    unknownReturn: fatal.filter(d => d[4] === null).length,
    topFiveFatalDowns: topFive.length, topFiveZeroReturn: topFive.filter(d => d[4] === 0).length,
    finalPairsWithin10s: pairs.length, within10sSamePlayer: pairs.filter(pair => pair.samePlayer).length,
    championMatches: available.filter(row => row.champion).length,
  };
}
