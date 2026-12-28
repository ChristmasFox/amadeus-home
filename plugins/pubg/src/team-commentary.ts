import { commentaryAddressRule, playerNumber, type GroupNames } from './group-addressing.js';
import type { PubgStatsPresentation } from '@rine-kit/presentation';

export const comparisonGuide = '比较前核对统计对象、时段、单位和分母。总量只跟同口径总量比，场均只跟场均比。分母不全就只陈述各自事实，吐槽也遵守。';
export const teamRoastStyle = '沿用当前人设，像熟人互损那样写一段锐评吐槽。挑这张卡上最有槽点的表现或反差，点名损两句。群里刚聊的梗能接就接，没有就直接拿表现开涮。'
  + '嘴可以毒一点，笑点落在游戏表现上。别端水夸人、念数据或套用上次的段子，不编造比赛经过、对话或动机。不加锐评标签、标题或签名。'
  + comparisonGuide + commentaryAddressRule;

export const teamReplyGuide = '战绩卡和链接由服务端附上。' + teamRoastStyle
  + '称号和表现要对得上这张卡，点评限一段，统计数字和名次留给卡片。只输出一个 text part，末行单独写「全队战绩」。';

type TeamReport = { players: Map<string, boolean> };

// Both the tool and the delivery guard must agree on which reports can carry a standalone reaction.
export function completeTeamReport(result: Record<string, unknown>): TeamReport | undefined {
  const stats = result.presentation as PubgStatsPresentation | undefined;
  const coverage = result.coverage as { complete?: boolean; status?: string } | undefined;
  if (result.status !== 'ok' || result.error || typeof result.displayText !== 'string' || !result.displayText.trim() ||
      stats?.type !== 'pubg_stats' || stats.status !== 'ok' || stats.operation !== 'report' || stats.groupBy !== 'player' ||
      !Array.isArray(stats.rows) || !stats.rows.length || coverage?.complete !== true || coverage.status !== 'OK') return;
  const players: TeamReport['players'] = new Map();
  const blocks = result.displayText.split('\n\n');
  for (const row of stats.rows) {
    if (typeof row?.label !== 'string' || !row.label.trim() ||
        !(Number.isFinite(row.values?.kd) || Number.isFinite(row.values?.damage))) return;
    if (!/^[a-z0-9_-]{1,32}$/iu.test(row.label) || !/[a-z]/iu.test(row.label) || /\d{8}/u.test(row.label)) continue;
    const block = blocks.find(part => {
      const header=part.split('\n',1)[0];
      return header.includes('**'+row.label+'**') || header.includes('**'+row.label+'（');
    });
    if (!block) continue;
    const short = playerNumber(row.label);
    for (const name of [row.label.toLowerCase(), short]) {
      if (name) players.set(name, !players.has(name));
    }
  }
  if (!stats.rows.some(row => result.displayText && String(result.displayText).includes(row.label))) return;
  return { players };
}

const unsafeText = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}@]|\[\[|(?:https?|media|file|data|ftp|javascript):|(?:[a-z0-9-]+\.)+[a-z]{2,}\b/iu;
// Never compose a substitute. A rejected reaction leaves the verified card intact.
export function teamParagraph(draft: string, report: TeamReport, names?: GroupNames): string {
  const text = draft.trim();
  if (!text || text.length > 240 || !/\p{L}/u.test(text)) return '';
  const checked = text.normalize('NFKC');
  if (unsafeText.test(checked) || /(.)\1{5}/u.test(text)) return '';
  const rest = (names?.forVerification(checked) ?? checked).replace(/[a-z0-9_-]+/giu,
    token => report.players.get(token.toLowerCase()) ? '' : token);
  if (/\p{N}/u.test(rest)) return '';
  return names?.forChat(text, true) ?? text;
}
