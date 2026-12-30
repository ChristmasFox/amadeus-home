import { playerRanking } from './player-ranking.js';
import type { NormalizedMatch, SqlitePubgRepository, ToolEnvelope, PubgDomainService } from '@rine-kit/pubg-domain';
import type { RawTelemetryArchive } from '@rine-kit/pubg-intelligence/archive';
import { investigateDay } from './daily-investigation.js';
import { currentRanks } from './opponent-ranks.js';
import { battle, add, side, type Battle, type Analysis } from './battle.js';
import { groupNames, type ReadGroupRoster } from './group-addressing.js';

export const COMPARISON_HEADER = '👑 **我方 vs 冠军队**';
export const sources = new WeakMap<
  PubgDomainService,
  {
    db: Pick<SqlitePubgRepository, 'getMatch'>;
    archive: Pick<RawTelemetryArchive, 'read'>;
    api?: { apiKey: string; baseUrl: string };
  }
>();
export function coachBoundary() {
  return (globalThis as Record<string, unknown>).__amadeusDeliveryBoundaryV2_20260930 as
    | {
        pubgGroupNames?: ReadGroupRoster;
        planDaily?: (input: object) => Promise<unknown>;
        dailyCoach?: (facts: unknown) => Promise<string | undefined>;
      }
    | undefined;
}
const pct = (n: number, d: number) => (d ? ((100 * n) / d).toFixed(1) + '%' : '—');
const modeName: Record<string, string> = { squad: '四排', duo: '双排', 'squad-fpp': '四排 FPP', 'duo-fpp': '双排 FPP' };
export const battleGuide = 'startedN 是开局 N 人的局数。按敌队枪伤间隔超过30秒分段，mutual 为双向交火，窗口至末枪后30秒。downFirst/knockFirst 为窗口内双方首个击倒是本队先倒/先放倒对手的交火数，downLoss/knockLoss 为各自窗口内本队有人死亡的交火数。rescued 为 downFirst 中同次倒地90秒内扶起，rescuedLoss 为其中窗口内有死亡，只有 afterRescueLoss 才指扶起之后窗口内仍有死亡。可重叠，可能有第三方。outsideN 为第 N 圈刷新时在白圈外的人次，survivedN 为其中活到下一圈的人次，未必在移动。outsideFightDeaths 只统计三至五圈刷新时在白圈外、未活到下圈且死亡发生在双向交火至末枪后30秒内的人次，outsideGunDeaths 统计刷新时在白圈外、未活到下圈且击杀归因为枪伤的人次，两项可重叠。无法确定死亡时是否在圈外、是否正在移动。冠军是按结果筛选的参照，不能据此断言因果。';
export function scoreboard(matches: NormalizedMatch[], reports: Map<string, Battle>, title: string, group = '', ranking?: ReturnType<typeof playerRanking>) {
  const modes = [...new Set(matches.map((m) => m.gameMode))];
  const cards = modes.map((mode) => {
    const games = matches.filter((m) => m.gameMode === mode);
    const ids = [...new Set(games.flatMap((m) => m.players.map((p) => p.accountId)))];
    const names = groupNames(
      coachBoundary()?.pubgGroupNames,
      group,
      games.flatMap((m) => m.players.map((p) => p.playerName)),
    );
    const rows = ids
      .map((id) => {
        const played = games.filter((m) => m.players.some((p) => p.accountId === id));
        const stats = played.map((m) => m.players.find((p) => p.accountId === id)!);
        const sum = (field: 'kills' | 'damage' | 'assists' | 'revives' | 'headshotKills' | 'dbnos') =>
          stats.reduce((s, p) => s + p[field], 0);
        const kills = sum('kills'),
          deaths = stats.reduce((s, p) => s + (p.deaths ?? Number.NaN), 0);
        const details = played.flatMap((m) => reports.get(m.matchId)?.players.get(id) ?? []);
        const x = details.slice(1).reduce(
          (s, p) => {
            add(s, p);
            return s;
          },
          { ...details[0] },
        );
        const name = stats[0].playerName,
          alias = names?.forChat(name);
        return {
          id,
          name,
          label: name + (alias && alias !== name ? '（' + alias + '）' : ''),
          n: played.length,
          kills,
          kd: kills / Math.max(1, deaths),
          avg: sum('damage') / played.length,
          assists: sum('assists'),
          knocks: sum('dbnos'),
          revives: sum('revives'),
          head: sum('headshotKills'),
          longest: Math.max(...stats.map((p) => p.longestKill)),
          detail: details.length === played.length ? x : undefined,
          medals: [] as string[],
        };
      })
      .sort((a, b) => b.kd - a.kd || b.avg - a.avg);
    const legend = new Map<string, string>();
    function award(icon: string, title: string, score: (r: (typeof rows)[number]) => number) {
      if (rows.length < 2) return;
      const best = Math.max(...rows.map(score));
      const winners = rows.filter((r) => score(r) === best);
      if (best > 0 && winners.length === 1 && winners[0].medals.length < 2) {
        winners[0].medals.push(icon);
        legend.set(icon, title);
      }
    }
    award('🎯', '破点王', (r) => r.detail?.opening ?? NaN);
    award('💉', '医疗兵', (r) => r.revives);
    award('💣', '爆破专家', (r) => (r.detail?.rockets ?? NaN) / Math.max(1, r.detail?.knocks ?? 0));
    award('🔭', '神枪手', (r) => r.longest);
    award('🤝', '金牌辅助', (r) => r.assists);
    const visible = ranking ? [...ranking.entries.keys()].flatMap(id => rows.find(r => r.id === id) ?? []) : rows;
    const heading = ranking ? title + ' · ' + ranking.title : title;
    const lines = ['🏆 **' + heading + '｜竞技' + (modeName[mode] ?? mode) + '**'];
    const placements = games.map((m) => m.players[0].rank);
    const top = (n: number) => placements.filter((r) => r != null && r <= n).length;
    lines.push(
      '🎮 ' +
        games.length +
        ' 局' +
        (placements.every((r) => r != null)
          ? ' · 🐔 ' + top(1) + ' 鸡 · 前五 ' + top(5) + ' 次 · 前十 ' + top(10) + ' 次'
          : ' · 名次不全'),
    );
    if (ranking) lines.push('按' + (modes.length > 1 ? '跨模式总榜的' : '') + ranking.label + ranking.order);
    visible.forEach((r, i) => {
      const entry = ranking?.entries.get(r.id);
      const position = entry?.position ?? i + 1;
      const score = entry ? ' · ' + ranking!.label + ' ' + entry.score : '';
      const d = r.detail;
      lines.push(
        '',
        (['🥇', '🥈', '🥉'][position - 1] ?? position + '.') + ' **' + r.label + score + '**' + (r.medals.length ? ' ' + r.medals.join('') : ''),
        '- **KD ' + (Number.isFinite(r.kd) ? r.kd.toFixed(2) : '—') + '｜场均伤害 ' + r.avg.toFixed(1) + '**',
        '- ' + r.n + ' 局 · ' + r.kills + ' 杀 · ' + r.assists + ' 助攻 · ' + r.knocks + ' 击倒',
      );
      if (d) {
        const resolved = d.converted + d.revived + d.otherCredit === d.knocks;
        lines.push(
          '- 击倒转杀率 ' +
            (resolved && d.knocks
              ? '**' + pct(d.converted, d.knocks) + '** （' + d.converted + '/' + d.knocks + '）'
              : resolved
                ? '—'
                : '结算不全'),
          '- 率先击倒 ' + d.opening + ' 次 · 率先倒地 ' + d.down + ' 次',
        );
      }
      lines.push('- ' + r.revives + ' 救援 · ' + r.head + ' 爆头 · 最远击杀 ' + r.longest.toFixed(1) + 'm');
    });
    const badges = [...legend].filter(([icon]) => visible.some(r => r.medals.includes(icon)))
      .map(([icon, name]) => icon + ' ' + name);
    if (badges.length) lines.push('', badges.slice(0, 3).join('　'));
    if (badges.length > 3) lines.push(badges.slice(3).join('　'));
    const paired = games.flatMap((m) => reports.get(m.matchId) ?? []);
    const us = side(),
      champion = side();
    for (const r of paired) {
      add(us, r.us);
      add(champion, r.champion);
    }
    if (paired.length !== games.length) lines.push('遥测覆盖 ' + paired.length + '/' + games.length + ' 局，缺失项略。');
    if (paired.length) {
      lines.push('', COMPARISON_HEADER);
      const metric = (label: string, f: (s: typeof us) => string) =>
        lines.push('- ' + label + ' **' + f(us) + '** / ' + f(champion));
      metric('场均击杀', (s) => (s.kills / paired.length).toFixed(2));
      metric('交战先手率', (s) => pct(s.first, s.fights));
      metric('步枪有效命中率', (s) => pct(s.hits, s.shots));
      metric('交火无减员率', (s) => pct(s.mutualIntact, s.mutual));
      metric('圈外转移存活率', (s) => pct(s.survived, s.outside));
    }
    return { text: lines.join('\n'), mode, verified: paired.length, us, champion, profiles: visible.map((r) => ({ name: r.name, ...r.detail })) };
  }).filter(card => card.profiles.length);
  return { text: cards.map((c) => c.text).join('\n\n'), guide: battleGuide, segments: cards.map(({text, ...facts}) => facts) };
}

export async function mobileReport(
  service: PubgDomainService,
  result: ToolEnvelope,
  title: string,
  group?: string,
  signal?: AbortSignal,
  analysis?: Analysis,
  investigate = false,
  ranked = false,
) {
  const source = sources.get(service),
    ids = result.evidenceRefs?.matchIds;
  if (!source || !ids?.length || ids.length > 100 || result.status !== 'ok') return;
  const matches = ids.flatMap((id) => source.db.getMatch(id) ?? []);
  if (
    matches.length !== ids.length ||
    matches.some(
      (m) => !m.isCompetitive || !m.players.length || m.players.some((p) => !/^[-a-z0-9_]{1,32}$/iu.test(p.playerName)),
    )
  )
    return;
  const ranking = ranked ? playerRanking(result.data) : undefined;
  if (ranked && !ranking) return;
  if (ranking && [...ranking.entries.keys()].some(id => !matches.some(m => m.players.some(p => p.accountId === id)))) return;
  const reports = new Map<string, Battle>();
  for (const m of matches) {
    signal?.throwIfAborted();
    try {
      const raw = await source.archive.read(m.matchId);
      const r =
        raw &&
        battle(
          JSON.parse(new TextDecoder().decode(raw)),
          m.players.map((p) => p.accountId),
          analysis,
        );
      if (r) reports.set(m.matchId, r);
    } catch {
      /* The scoreboard counts missing archives separately. */
    }
  }
  if (!analysis) return scoreboard(matches, reports, title, group, ranking);
  const segments = [];
  for (const mode of new Set(matches.map((m) => m.gameMode))) {
    const games = matches.filter((m) => m.gameMode === mode);
    const paired = games.filter((m) => reports.has(m.matchId));
    const us = side(),
      champion = side();
    const people = new Map<string, Record<string, number>>();
    const enemies = [];
    for (const m of paired) {
      const r = reports.get(m.matchId)!;
      add(us, r.us);
      add(champion, r.champion);
      for (const p of m.players) {
        const x = r.players.get(p.accountId)!;
        const previous = people.get(p.playerName);
        if (previous) add(previous, { ...x, games: 1 });
        else people.set(p.playerName, { ...x, games: 1 });
      }
    }
    const game = matches.length === 1 && analysis.view === 'opponents' ? paired[0] : undefined;
    const report = game && reports.get(game.matchId);
    const teams = [];
    let ranks;
    if (game && report) {
      const teamRef = (id: number) => game.matchId + '/' + id;
      for (const { teamId, ...row } of report.opponents)
        enemies.push({ ...row, teamRef: teamRef(teamId) });
      const members = new Map<number, string[]>();
      for (const { teamId, accountId } of report.roster) {
        if (teamId === undefined || !Number.isInteger(teamId)) continue;
        if (!members.has(teamId)) {
          members.set(teamId, []);
          teams.push({ teamRef: teamRef(teamId), rank: report.placements.get(teamId), own: teamId === report.team });
        }
        members.get(teamId)!.push(accountId);
      }
      teams.sort((a, b) => (a.rank ?? Infinity) - (b.rank ?? Infinity));
      if (analysis.rankTeamRef && game.shard === 'steam') {
        const selected = [...members].find(([id]) => teamRef(id) === analysis.rankTeamRef);
        if (selected) ranks = await currentRanks(source.api, selected[1], mode, signal);
      }
    }
    segments.push({
      mode,
      selected: games.length,
      verified: paired.length,
      us,
      champion,
      players: [...people],
      teams: game ? teams : undefined,
      enemies,
      ranks,
    });
  }
  const summary = { filter: analysis, segments, verified: reports.size, total: matches.length };
  const planner = investigate && coachBoundary()?.planDaily;
  if (!planner || reports.size !== matches.length) return { text: '', profiles: [], analysis: summary };
  const extra = await investigateDay(matches, source.archive, { ...summary, guide: battleGuide }, planner, signal);
  signal?.throwIfAborted();
  return { text: '', profiles: [], analysis: { ...summary, extra } };
}
