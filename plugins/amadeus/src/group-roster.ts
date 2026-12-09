import type { OpenClawPluginApi } from 'openclaw/plugin-sdk/core';
import type { AddressingRecord } from '@agent/identity';
import { configFor } from './config.js';
import { groupAddressing } from './identity.js';
import { discoverLabPersonas, readWhatsAppAccountIdentitySync, type LabPersona, type WhatsAppAccountIdentity } from './lab-personas.js';
import { GROUP_VOICE_ANCHOR } from './voice-anchor.js';

/**
 * Group roster: the reviewed forms of address of a group's members, injected into every turn of that group's
 * session. They live in the identity store (seeded from the external presets file), so a session reset or a
 * compaction never takes them away, and they never reach another conversation.
 */
const WHATSAPP_GROUP = /:group:([^:\s]+@g\.us)(?::|$)/u;
const AGENT_ID_FROM_SESSION = /^agent:([^:]+):/u;
const GROUP_CURRENT_TURN_EVIDENCE_RULE = `群聊事实核验（硬规则）：本轮回答身份问题前，必须调用 identity_resolve 并查看本轮结果；本轮回答击杀或战绩前，必须调用适用的 PUBG 工具并查看本轮结果，涉及人名或自称时还必须先调用 identity_resolve。不得根据上下文、旧轮次结果或记忆猜测谁是谁、身份、击杀或战绩；缺少本轮工具结果时先调用工具。普通闲聊不受此规则影响。`;

export function groupIdFromSessionKey(sessionKey: unknown): string | undefined {
  return typeof sessionKey === 'string' ? WHATSAPP_GROUP.exec(sessionKey)?.[1] : undefined;
}

function agentIdFromSessionKey(sessionKey: unknown): string | undefined {
  return typeof sessionKey === 'string' ? AGENT_ID_FROM_SESSION.exec(sessionKey)?.[1] : undefined;
}

function normalizedName(value: string): string {
  return value.trim().toLocaleLowerCase();
}

/** Render only identity aliases that were reviewed or confirmed in the identity store. */
export function renderGroupRoster(records: AddressingRecord[]): string | undefined {
  if (!records.length) return undefined;
  const lines = records.map((record) => {
    const avoidKeys = new Set(record.avoid.map(normalizedName));
    const addressKey = normalizedName(record.addressAs);
    const names = [...record.aliases, record.displayName]
      .map((name) => name.trim())
      .filter(Boolean)
      .filter((name, index, all) => all.findIndex((candidate) => normalizedName(candidate) === normalizedName(name)) === index)
      .filter((name) => !avoidKeys.has(normalizedName(name)) && normalizedName(name) !== addressKey);
    const pushNames = names.length ? names.join(' / ') : '未配置';
    const pubgAccount = record.externalAccounts.find((account) => account.provider === 'pubg')?.externalId;
    const avoid = record.avoid.length ? `；不要叫：${record.avoid.join('、')}` : '';
    const note = record.note ? `；${record.note}` : '';
    return `- WhatsApp 推送名 / 自称「${pushNames}」 = 称呼「${record.addressAs}」 = PUBG 账号「${pubgAccount ?? '未绑定'}」${avoid}${note}`;
  });
  return `## 本群名册\n${lines.join('\n')}`;
}

export function renderLabAiRoster(
  personas: readonly LabPersona[],
  currentAgentId: string | undefined,
  readIdentity: (accountId: string) => WhatsAppAccountIdentity | undefined = readWhatsAppAccountIdentitySync,
): string | undefined {
  if (!personas.length) return undefined;
  const rows: string[] = [];
  let hasIdentifier = false;
  for (const persona of personas) {
    const id = readIdentity(persona.accountId);
    const idParts: string[] = [];
    if (id?.lid) {
      hasIdentifier = true;
      idParts.push(`WhatsApp \`@${id.lid}\``);
    }
    if (id?.e164) {
      hasIdentifier = true;
      idParts.push(`手机号 \`${id.e164}\``);
    }
    if (!idParts.length) continue;
    const isSelf = Boolean(currentAgentId && persona.agentId === currentAgentId);
    const label = isSelf ? `**你自己**：${persona.displayName}` : persona.displayName;
    const mentionHint = isSelf ? '' : `｜群里叫对方用 \`${persona.mentionTag}\``;
    rows.push(`- ${label}｜${idParts.join('，')}${mentionHint}`);
  }
  if (!hasIdentifier || !rows.length) return undefined;
  return [
    '## 本群 LAB AI 成员与 @LID 对照（含你自己）',
    ...rows,
    '规则：看到 `@数字` 先对照上表认人，绝不把 `@其他AI` 误认成 `@自己` 去抢答，也不要漏认 `@你自己`；看到其他 AI 的手机号或名字发言时按上表认清是谁，不要把她们认成人类群友。',
  ].join('\n');
}

export { GROUP_VOICE_ANCHOR };

export function registerGroupRoster(
  api: OpenClawPluginApi,
  readIdentity: (accountId: string) => WhatsAppAccountIdentity | undefined = readWhatsAppAccountIdentitySync,
): void {
  api.on('before_prompt_build', (_event, context) => {
    const isCompanionAgent = typeof context.sessionKey === 'string' && /^agent:(okabe|mayuri):/u.test(context.sessionKey);
    // The full Kurisu identity rule + voice anchor belongs to Kurisu; other unknown agents get nothing.
    if (typeof context.sessionKey === 'string' && /^agent:(?!main:|okabe:|mayuri:)[^:]+:/u.test(context.sessionKey)) return;
    const groupId = groupIdFromSessionKey(context.sessionKey);
    if (!groupId) return;
    const labAiRoster = api.config
      ? renderLabAiRoster(discoverLabPersonas(api.config), agentIdFromSessionKey(context.sessionKey), readIdentity)
      : undefined;
    try {
      const roster = renderGroupRoster(groupAddressing(configFor(api), groupId));
      if (isCompanionAgent) {
        const text = [roster, labAiRoster].filter(Boolean).join('\n\n');
        return text ? { appendSystemContext: text } : undefined;
      }
      return {
        appendSystemContext: [GROUP_CURRENT_TURN_EVIDENCE_RULE, roster, labAiRoster, GROUP_VOICE_ANCHOR].filter(Boolean).join('\n\n'),
      };
    } catch {
      // A roster problem must never block the reply; the turn simply has no roster.
      api.logger.warn('amadeus group roster unavailable');
      if (isCompanionAgent) return labAiRoster ? { appendSystemContext: labAiRoster } : undefined;
      return { appendSystemContext: [GROUP_CURRENT_TURN_EVIDENCE_RULE, labAiRoster, GROUP_VOICE_ANCHOR].filter(Boolean).join('\n\n') };
    }
  });
}
