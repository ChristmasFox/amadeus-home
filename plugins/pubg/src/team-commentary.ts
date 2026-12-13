import { formatMetricNumber, type PubgStatsPresentation } from '@rine-kit/presentation';

export type TeamObservation = { lead: string; fallback: string };

const units = { matches: '局', damage: '伤害', avg_damage: '场均伤害', kills: '杀', assists: '助攻', revives: '救援' };

export function teamObservation(stats: PubgStatsPresentation, card: string): TeamObservation | undefined {
  if (stats.type !== 'pubg_stats' || stats.operation !== 'report' || stats.groupBy !== 'player' ||
      stats.status !== 'ok' || stats.rows.length < 2 || !card.includes('团队合计')) return;
  if (new Set(stats.rows.map(row => row.label)).size !== stats.rows.length) return;
  const players = stats.rows.flatMap(({ label, values }) => {
    if (!/^[\p{L}\p{N}_-]{1,32}$/u.test(label) || /\d{10}/u.test(label)) return [];
    const block = card.split('**' + label + '**\n')[1]?.split('\n\n')[0];
    if (!block) return [];
    const amounts = new Set(block.match(/场均伤害 \d+(?:\.\d+)?|(?<![\d.])\d+(?:\.\d+)? (?:局|杀|助攻|伤害|救援)/gu));
    function visible(key: keyof typeof units) {
      const unit = units[key];
      const value = values[key];
      if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return;
      const number = formatMetricNumber(key, value);
      const fragment = key === 'avg_damage' ? unit + ' ' + number : number + ' ' + unit;
      if (amounts.has(fragment)) return { shown: number, score: Number(number) };
    }
    const matches = visible('matches');
    if (!matches?.score) return [];
    return [{
      label, matches: matches.score, damage: visible('damage'), average: visible('avg_damage'),
      kills: visible('kills'), assists: visible('assists'), revives: visible('revives'),
    }];
  });
  if (!players.length) return;
  const best = (key: 'damage' | 'average' | 'kills' | 'assists' | 'revives') =>
    players.reduce((a, b) => (b[key]?.score ?? 0) > (a[key]?.score ?? 0) ? b : a);
  const volume = best('damage');
  const pace = best('average');
  const scorer = best('kills');
  const rescue = best('revives');
  const support = best('assists');
  if (volume.damage && pace.damage && volume.average && pace.average && pace.matches < volume.matches &&
      volume.damage.score > pace.damage.score && pace.average.score > volume.average.score) {
    return {
      lead: `${volume.label} 的 ${volume.damage.shown} 总伤害够亮眼了吧？可一看场均伤害，${pace.label} 反倒占了上风，${pace.average.shown} 对 ${volume.average.shown}。`,
      fallback: '差点就照着总数发奖了。哼，还好我多看了眼出勤表！',
    };
  }
  if (scorer.kills?.score && rescue.revives?.score && scorer !== rescue) {
    return {
      lead: `${scorer.label} 的 ${scorer.kills.shown} 杀够抢眼了吧？我倒想先夸夸 ${rescue.label} 那 ${rescue.revives.shown} 次救援。`,
      fallback: '下回谁又只截击杀那一栏，我可要替负责捞人的家伙抗议了。',
    };
  }
  if (support.assists?.score && support.kills) {
    return {
      lead: `${support.label} 自己拿了 ${support.kills.shown} 杀，还给队友送了 ${support.assists.shown} 次助攻。`,
      fallback: '你们晒战绩的时候记得把助攻这栏也截进去啊，省得又要我替人讨功劳。',
    };
  }
  if (scorer.kills && volume.damage?.score) {
    const who = volume === scorer ? '拿下了' : scorer.label + ' 拿了';
    return {
      lead: `${volume.label} 打出 ${volume.damage.shown} 伤害，${who} ${scorer.kills.shown} 杀。`,
      fallback: '哼，想靠击杀数让我给你们排座次？先把旁边那栏伤害也读完再说。',
    };
  }
}

export function teamParagraph(observation: TeamObservation, draft: string): string {
  const safe = draft.length >= 16 && draft.length <= 96 && !/(.)\1{5}/u.test(draft) &&
    /^(?:[\p{Script=Han} ，。？！、…—“”‘’「」『』（）～~!?]|MVP)+$/u.test(draft) &&
    !/(?:[零〇一二两三四五六七八九十百千万]+\s*(?:次|场|局|杀|人头|分|把|连|点(?!都|也)|名|助攻|伤害)|冠军|吃鸡|决赛圈|团灭|赢了|输了|第一名|全队战绩|点评|锐评)/u.test(draft);
  return observation.lead + (safe ? draft : observation.fallback);
}
