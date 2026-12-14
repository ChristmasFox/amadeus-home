import { FACT } from '@rine-kit/pubg-reply';
import type { PubgStatsPresentation } from '@rine-kit/presentation';

export const teamReplyGuide = '战绩卡和链接由服务端附上。沿用当前人设，结合群里正在聊的事和这份战绩，自由写一段有内容的点评。数字留给卡片。末行单独写「全队战绩」。';

// Both the tool and the delivery guard must agree on which reports can carry a standalone reaction.
export function completeTeamReport(result: Record<string, unknown>): { labels: string[] } | undefined {
  const stats = result.presentation as PubgStatsPresentation | undefined;
  const coverage = result.coverage as { complete?: boolean; status?: string } | undefined;
  if (result.status !== 'ok' || result.error || typeof result.displayText !== 'string' || !FACT.test(result.displayText) ||
      stats?.type !== 'pubg_stats' || stats.status !== 'ok' || stats.operation !== 'report' || stats.groupBy !== 'player' ||
      !Array.isArray(stats.rows) || !stats.rows.length || coverage?.complete !== true || coverage.status !== 'OK') return;
  const labels: string[] = [];
  for (const row of stats.rows) {
    if (typeof row?.label !== 'string' || !row.label.trim() ||
        !(Number.isFinite(row.values?.kd) || Number.isFinite(row.values?.damage))) return;
    if (result.displayText.includes('**' + row.label + '**')) labels.push(row.label);
  }
  return { labels };
}

const unsafeText = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}@]|\[\[|(?:https?|media|file|data|ftp|javascript):|(?:[a-z0-9-]+\.)+[a-z]{2,}\b/iu;
const unsupportedResult = /冠军|吃鸡|决赛圈|团灭|赢了|输了|全队战绩|第[零〇一二两三四五六七八九十百千万]+(?!眼|印象|反应|感觉|时间|天)/u;
const score = /[零〇一二两三四五六七八九十百千万]+\s*(?:次|场|局|杀|个?人头|分(?!钟)|连|点(?:伤害|输出)|名|助攻|救援|击杀|淘汰|伤害)|(?<!拉)[一二两三四五六七八九十百千万]+把/u;

// Never compose a substitute. A rejected reaction leaves the verified card intact.
export function teamParagraph(draft: string, labels: readonly string[] = []): string {
  const text = draft.trim();
  if (!text || text.length > 240 || !/\p{L}/u.test(text)) return '';
  const checked = text.normalize('NFKC');
  if (unsafeText.test(checked) || unsupportedResult.test(checked) || score.test(checked) || /(.)\1{5}/u.test(checked)) return '';
  const withoutHandles = checked.replace(/[a-z0-9_-]+/giu, handle =>
    /[a-z]/iu.test(handle) && !/\d{8}/u.test(handle) && labels.includes(handle) ? '' : handle);
  return /\p{N}/u.test(withoutHandles) ? '' : text;
}
