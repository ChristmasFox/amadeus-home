import { FACT } from '@rine-kit/pubg-reply';
import { commentaryAddressRule, isAmount, playerNumber, type GroupNames } from './group-addressing.js';
import type { PubgStatsPresentation } from '@rine-kit/presentation';

export const teamRoastStyle = '沿用当前人设，像熟人互损那样写一段锐评吐槽。挑这张卡上最有槽点的表现或反差，点名损两句。群里刚聊的梗能接就接，没有就直接拿表现开涮。'
  + '嘴可以毒一点，笑点落在游戏表现上。别端水夸人、念数据或套用上次的段子，不编造比赛经过、对话或动机。'
  + commentaryAddressRule;

export const teamReplyGuide = '战绩卡和链接由服务端附上。' + teamRoastStyle
  + '称号要对得上这张卡，统计数字和名次留给卡片。只输出一个 text part，末行单独写「全队战绩」。';

type TeamReport = { players: Map<string, ReadonlySet<string> | null> };

// Both the tool and the delivery guard must agree on which reports can carry a standalone reaction.
export function completeTeamReport(result: Record<string, unknown>): TeamReport | undefined {
  const stats = result.presentation as PubgStatsPresentation | undefined;
  const coverage = result.coverage as { complete?: boolean; status?: string } | undefined;
  if (result.status !== 'ok' || result.error || typeof result.displayText !== 'string' || !FACT.test(result.displayText) ||
      stats?.type !== 'pubg_stats' || stats.status !== 'ok' || stats.operation !== 'report' || stats.groupBy !== 'player' ||
      !Array.isArray(stats.rows) || !stats.rows.length || coverage?.complete !== true || coverage.status !== 'OK') return;
  const players: TeamReport['players'] = new Map();
  const blocks = result.displayText.split('\n\n');
  for (const row of stats.rows) {
    if (typeof row?.label !== 'string' || !row.label.trim() ||
        !(Number.isFinite(row.values?.kd) || Number.isFinite(row.values?.damage))) return;
    if (!/^[a-z0-9_-]{1,32}$/iu.test(row.label) || !/[a-z]/iu.test(row.label) || /\d{8}/u.test(row.label)) continue;
    const block = blocks.find(part => part.split('\n', 1)[0].endsWith('**' + row.label + '**'));
    if (!block) continue;
    const titles = new Set(Array.from(block.matchAll(/（(?:全队)?([^（）\n]+)）/gu), match => match[1]));
    // A zero-padded player number is a nickname only when exactly one displayed handle owns it.
    const short = playerNumber(row.label);
    for (const name of [row.label.toLowerCase(), short]) {
      if (name) players.set(name, players.has(name) ? null : titles);
    }
  }
  return { players };
}

const unsafeText = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}@]|\[\[|(?:https?|media|file|data|ftp|javascript):|(?:[a-z0-9-]+\.)+[a-z]{2,}\b/iu;
const unsupportedResult = /冠军|吃鸡|决赛圈|团灭|赢了|输了|全队战绩|第[零〇一二两三四五六七八九十百千万]+(?!眼|印象|反应|感觉|时间|天)/u;
const score = /[零〇一二两三四五六七八九十百千万]+\s*(?:次|场|局|杀|个?人头|分(?!钟)|连|点(?:伤害|输出)|名|助攻|救援|击杀|淘汰|伤害)|(?<!拉)[一二两三四五六七八九十百千万]+把/u;

const namedAfterTitle = /^[\s*]*(?:是|当然是|归|属于|给|当属|还得是|:)?[\s*]*([a-z0-9_-]+)/iu;

// Mask only references supported by this card, then check the remaining text for invented figures.
function referencesMatch(text: string, report: TeamReport): boolean {
  let subject: ReadonlySet<string> | undefined;
  let valid = true;
  const rest = text.replace(/[a-z0-9_-]+|(?<!均)伤害第一|助攻王|救援王|破点王|[。!?;]/giu, (token, index: number) => {
    if (/^[。!?;]$/u.test(token)) {
      subject = undefined;
      return token;
    }
    if (/^\p{Script=Han}/u.test(token)) {
      const name = namedAfterTitle.exec(text.slice(index + token.length))?.[1]?.toLowerCase();
      const owner = name ? report.players.get(name) : subject;
      const supported = owner ? owner.has(token) : !name && [...report.players.values()].some(titles => titles?.has(token));
      if (!supported) valid = false;
      return '';
    }
    const player = report.players.get(token.toLowerCase());
    if (!player) return token;
    if (isAmount(text, token, index)) return token;
    subject = player;
    return '';
  });
  return valid && !/\p{N}/u.test(rest) && !unsupportedResult.test(rest);
}

// Never compose a substitute. A rejected reaction leaves the verified card intact.
export function teamParagraph(draft: string, report: TeamReport, names?: GroupNames): string {
  const text = draft.trim();
  if (!text || text.length > 240 || !/\p{L}/u.test(text)) return '';
  const checked = text.normalize('NFKC');
  if (unsafeText.test(checked) || score.test(checked) || /(.)\1{5}/u.test(checked)) return '';
  if (!referencesMatch(names?.forVerification(checked) ?? checked, report)) return '';
  return names?.forChat(text) ?? text;
}
