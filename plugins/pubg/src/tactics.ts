import { analyzeMatchStory, normalizeWeaponName, type MatchStory } from '@rine-kit/pubg-intelligence';
import type { ToolEnvelope } from '@rine-kit/pubg-domain';
import type { RawTelemetryArchive } from '@rine-kit/pubg-intelligence/archive';

export const deepReviewGuide = [
  '这是群友点的完整复盘，沿用群内人设，自己没参赛，实验室编号不能当作玩家身份。直接跟人说话，别写教练报告、观察/分工标签、标题、审核过程或固定开场。手机阅读，每段两三句，资料丰富时约500至700字，按用户要求调整。',
  '选两三个真正影响打法的问题讲透。用同批冠军和自身不同情境作对照，解释差距在哪一步扩大，换一种解释再看数据是否支持。挑出群友值得保留的长处和付出的代价，结合各自表现把配合串起来，讲清什么条件下换打法、如何判断奏效。篇幅留给你的判断、群友间的配合和决策的取舍。别用连续分数堆出长文，正文只挑三四组最关键的数，其他发现说清意思即可。让人听得出你在意这帮人，可以跟他们抬杠，但别编谁说过什么。不要列流水账或照读战绩。',
  'extra 是同批补查。补查的down是本队被击倒，不表示双方中本队先倒；hurt是本队受伤。各自首次符合条件的事件才是该波统计起点。只有downFirst能说明双方先后。按各自 plan 和 replyGuide 解读。paired 是同一组基准事件内的交叉统计，当前查询是A，queryB指另一查询编号。withA、withoutA分别是出现和没出现A时，B的matched/count。两条件不保证先后，不证明因果。不同查询分母不能拼接。优先用补查验证反例，缺数据不凑篇幅。',
  '讲清观察与推测的区别，别猜语音、视野或操作。注意起始人数、冠军筛选和小样本，局限用人话简短说明。用游戏里的动作说明事件和时段，不说窗口、锚点、核验等术语。',
].join('');

export const tacticsReplyGuide = [
  '默认像赛后教练和队友说话，先回答最值得调整的一件事。用简短自然的 PUBG 术语概括反复出现的交战结果，解释战术代价，再给下一把能直接执行的分工或口令。证据不足就直说。',
  '只取最有区分度的数据或一个代表性场景。不要按局列流水账、罗列时间点或照读字段。只有用户要求定位，或某个具体失误有明确证据且值得回看，才附对应局号和时间。用户明确要求的明细照给。',
  '把观察和建议分开。没有录像不能断言同一枪线、站位、视野、沟通或决策失误。极短连倒没有反应窗口，不能据此怪队友不补枪。倒地前回伤不能证明倒地后是否接枪。冠军数据仅支持节奏对比，不能据此还原赢法。',
  '只分析返回的行，说明缺失或截断。跟踪人数不足时不得称全队。最终排名前五不等于当时仅剩五队。精确间隔用 finalPair.seconds，不要用取整时间相减。',
].join('');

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
  damage?: number;
  killer?: Participant;
  finishDamageInfo?: { damageTypeCategory?: string; damageCauserName?: string };
  characters?: { character: Participant }[];
  gameResultOnFinished?: { results: (Participant & { rank: number; stats: { killCount: number } })[] };
};

// Compare the two knock locations, not the distance between the players at one instant.
function finalPair(events: Event[], telemetry: Event[], tracked: ReadonlySet<string>) {
  const [a, b] = events.slice(-2);
  if (!a || !b || a.victim?.accountId === b.victim?.accountId) return null;
  const elapsed = Date.parse(b._D) - Date.parse(a._D);
  if (!Number.isFinite(elapsed) || elapsed < 0) return null;
  const p = a.victim?.location;
  const q = b.victim?.location;
  const distance = p && q ? Math.hypot(p.x - q.x, p.y - q.y) : NaN;
  const opponents = a.attacker && b.attacker && a.attacker.teamId !== a.victim?.teamId &&
    b.attacker.teamId !== b.victim?.teamId && Number.isInteger(a.attacker.teamId) && Number.isInteger(b.attacker.teamId);
  const sameTeam = opponents ? a.attacker!.teamId === b.attacker!.teamId : null;
  const from = Date.parse(a._D);
  const to = Date.parse(b._D);
  const teammateHit = sameTeam && tracked.size > 1 && elapsed > 0 ? telemetry.some(e =>
    e._T === 'LogPlayerTakeDamage' && (e.damage ?? 0) > 0 && e.victim?.teamId === a.attacker?.teamId &&
    e.attacker && tracked.has(e.attacker.accountId) && e.attacker.accountId !== a.victim?.accountId &&
    Date.parse(e._D) > from && Date.parse(e._D) < to) : null;
  return {
    teammateHit,
    seconds: elapsed / 1000,
    meters: Number.isFinite(distance) ? Math.round(distance / 10) / 10 : null,
    sameTeam,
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
  const tracked = new Set(squad.map(p => p.accountId));
  const ours = analyzeMatchStory(events, tracked);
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
    finalPair: finalPair(knocks.filter((_, i) => downs[i].outcome === 'died'), events, tracked),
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
    guide: '按查询顺序，null 为缺失。size 跟踪人数，roster 开局全队人数。downs=[成员,倒地秒,距离米,此前20秒伤害我方的队数,我方同期对击倒方伤害,结果,击倒来源]，零伤害不能推断没开枪。deaths=[成员,死亡秒,终结来源]，含返场后再次死亡，区分击倒和补杀。finalPair 是最后两次倒地后淘汰（不同成员）的间隔秒、两处水平距离米、是否同一敌队和同一击倒者，不代表同时站位。teammateHit 指两次倒地之间其他跟踪队友有无对同一击倒队造成伤害，不等于架枪与否。late=[第3圈起晚进次数,可统计圈数]。champion 为结算第一队，firstFightSec 首战秒，final180Kills 结束前180秒击杀。不得推断作弊、段位或动机。没有独立标注及完整参赛分母，疑似作弊队胜率不可算。',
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
    sameTeamPairsWithin10s: pairs.filter(pair => pair.sameTeam).length,
    championMatches: available.filter(row => row.champion).length,
  };
}
