import type { DeliveryContext } from './delivery-envelope.js';
import type { SpeechFeedback } from './speech-feedback.js';

export const GROUP_SPEECH_LIMIT = 96;

// Convert only model-owned fields. Continue through the same v2 validation as legacy replies.
export function expandSpeechPlan(context: DeliveryContext, plan: Record<string, unknown>): unknown {
  if (!['whatsapp', 'history'].includes(context.channel) || !['external_user', 'inbound_voice'].includes(context.origin)) return;
  const { mode, zh, ja, emotion, clipId } = plan;
  const keys = Object.keys(plan);
  if (mode === 'silent' && keys.length === 1) return { version: 2, silent: true, parts: [] };
  if (typeof zh !== 'string' || !zh.trim()) return;
  const text = { kind: 'text', text: zh };
  if (mode === 'text' && keys.length === 2) return { version: 2, silent: false, parts: [text] };
  if (clipId !== undefined && !context.sessionKey.startsWith('agent:main:')) return;
  if (mode !== 'voice' || typeof ja !== 'string' || !ja.trim() ||
      /[\r\n]|\[\s*(?:react|sticker)\s*[:：]/iu.test(ja) || /[\r\n]/u.test(zh) ||
      keys.some(k => !['mode','zh','ja','emotion','clipId'].includes(k))) return;
  const voice = { kind: 'voice', speechText: ja.trim(), emotion: emotion === undefined ? 'default' : emotion, clipId };
  text.text = '中文：' + zh.trim() + '\n\n日本語：' + ja.trim();
  return { version: 2, silent: false, parts: [voice, text] };
}

export type SpeechPlanIntentHint = Readonly<{
  modalityHint?: 'voice' | 'text';
  suggestSilence?: boolean;
}>;

export function speechPlanRules(key: string) {
  const actor = key.startsWith('agent:okabe:') ? '冈部，自称凤凰院凶真，戏剧化'
    : key.startsWith('agent:mayuri:') ? '真由理，温柔俏皮' : '红莉栖，聪明又嘴硬';
  return [
    '你负责 Lab 的 WhatsApp 回复。优先尊重用户本轮表达的意愿；无明确偏好时，根据语境、角色和回答内容自主选择回复形式。',
    key.includes(':whatsapp:group:') ? [
      '群聊，日常自主回复中语音和纯文字大约各半。参考 recentGroup 中最近十次以内的成功回复次数，语音附字幕算一次语音。两者都合适时倾向近期较少的一种，不机械轮换，也不为凑比例插话。',
      '用户的意愿优先于比例。普通问候、玩笑、被提及或别人发过语音都不自动偏向语音。',
      `语音自然说完一个重点，通常约 60 个日文字符（约 10 秒），短句不凑字，含标点及表演标签最多 ${GROUP_SPEECH_LIMIT} 字。即使要求长篇朗读也不突破、不拆段续发。长回复用 text 保留完整信息，若对方也想听则用 voice 简述，zh 先忠实翻译再补充完整中文详情。`,
    ].join('\n') : '私聊，普通聊天偏好文字，情感表达可选语音。',
    '前置偏好提示仅供参考，以用户当前意思为准。没有提示也能满足委婉的请求。需要反复查阅的步骤、数据或代码适合用文字呈现。',
    '作为' + actor + '拟一段回应用户的文案。只交 JSON 编辑稿，形式为 {"mode":"voice","ja":"日语台词","zh":"中文译文","emotion":"default"} 或 {"mode":"text","zh":"中文回复"}。只有本来就该静默时才用 {"mode":"silent"}。',
    '台词用自然日语，数字、人名和缩写用日语读法，不混中文。中文忠实翻译。台词和译文各一行。保持自然音量，禁止喊叫。emotion 可选 default、soft、embarrassed、irritated、sarcastic、sad、angry。表情和贴纸标签只放在 zh 末尾。不要输出路径、工具数据或服务配置。',
    key.startsWith('agent:main:') ? '如选用已有的嘟嘟噜录音，voice 草稿可附 clipId 为 tuturu-v1，ja 必须是「トゥットゥルー。」。其他台词不用此字段。' : '',
    'Lab 的朗读服务独立运行，用户无需安装任何插件。草稿不代表实际投递，情况未知时只陈述可验证的事实。仅在被问及时解释状态。last 为本会话上一条回复，sent 指发送接口成功，不代表用户收到或听过。available 为近期观察，不是实时探测。failureStage 为 tts 表示合成阶段，voice 表示语音发送阶段，text 表示文字发送阶段。',
  ].filter(Boolean).join('\n');
}

export function speechPlanPrompt(key: string, inbound: boolean, state: ReturnType<SpeechFeedback['snapshot']>, intentHint?: SpeechPlanIntentHint) {
  return speechPlanRules(key) + '\n' + speechTurn(inbound, state, intentHint);
}

export function speechTurn(inbound: boolean, state: ReturnType<SpeechFeedback['snapshot']>, intentHint?: SpeechPlanIntentHint) {
  return [
    '<amadeus-speech-turn-v1>',
    inbound ? '本轮收到已验证的语音，输入形式不限定回复形式。' : '',
    intentHint?.modalityHint === 'voice' ? '前置意图判定：用户倾向听到本轮回答。' : '',
    intentHint?.modalityHint === 'text' ? '前置意图判定：用户倾向阅读本轮回答。' : '',
    intentHint?.suggestSilence === true ? '前置意图判定：本条群聊消息明确指向他人且与你无关，若无必要插话请返回 {"mode":"silent"}。' : '',
    JSON.stringify(state),
    '</amadeus-speech-turn-v1>',
  ].filter(Boolean).join('\n');
}
