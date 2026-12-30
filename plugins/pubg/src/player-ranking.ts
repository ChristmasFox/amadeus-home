// Ranks, ties and limits belong to the query engine. A mode's KD cannot reproduce a cross-mode rank.
const labels: Record<string,string> = {
  matches:'局数', kills:'击杀', assists:'助攻', damage:'总伤害', avg_damage:'场均伤害', kd:'KD',
  deaths:'死亡', wins:'吃鸡', top10:'前十', rank:'名次', dbnos:'击倒', revives:'救援',
  headshot_kills:'爆头', survival_time:'存活秒数', longest_kill:'最远击杀（米）',
  performance_score:'综合表现分', chicken_index:'菜鸡指数',
};

export function playerRanking(value: unknown) {
  if (!value || typeof value !== 'object') return;
  const data = value as Record<string,unknown>;
  const { metric, direction, rows, operation } = data;
  if (data.groupBy !== 'player' || !Array.isArray(rows) || typeof metric !== 'string' ||
      !Object.hasOwn(labels,metric) || (direction !== 'asc' && direction !== 'desc')) return;
  const label = labels[metric]!;
  const title = operation === 'strongest' ? '最强榜' : operation === 'weakest' ? '最弱榜' : label+'榜';
  const entries = new Map<string,{position:number;score:number}>();
  for (const row of rows) {
    if (row?.activityStatus === 'NO_ACTIVITY') continue;
    const score = row?.metrics?.[metric];
    if (typeof row?.key !== 'string' || entries.has(row.key) || !Number.isFinite(score) ||
        !Number.isSafeInteger(row.position) || row.position < 1) return;
    entries.set(row.key,{position:row.position,score});
  }
  if (entries.size) return { title, label, entries, order:direction === 'asc' ? '从低到高' : '从高到低' };
}
