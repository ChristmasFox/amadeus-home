import type { DeliveryContext } from './delivery-envelope.js';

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

export const SPEECH_FACT_FALLBACK = 'Lab 的朗读由独立服务处理，你无需安装插件。我无法确认这次的语音状态。';

// Check affirmative installation claims only. Questions, negations and unrelated products are valid.
export function claimsSpeechDependency(value: string): boolean {
  const text = value.normalize('NFKC').replace(/[*_`]/gu, '');
  if (/(?:サウンド|sound)プラグイン(?:を|が)(?:追加|有効|インストール|必要)/iu.test(text)
    && !/不要|必要(?:は|が)?(?:ない|ありません)|要らない|間違|勘違い/u.test(text)) return true;
  if (!/sound\s*(?:插件|plugin)|音频插件|语音插件/iu.test(text)) return false;
  // A correction may quote the previous diagnosis in one sentence and retract it in the next.
  const corrected = text.replace(/(?:刚才|之前|先前).{0,10}(?:说|认为)[「“][^」”\n]{1,140}[」”](?=.{0,18}(?:说错|搞错|不对|收回))/gu, '');
  return corrected.split(/[。！!\n]/u).some(sentence => {
    if (/(?:在|使用|关于)\s*(?:ChatGPT|Codex)/iu.test(sentence) && !/WhatsApp|Lab/iu.test(sentence)) return false;
    if (/[?？](?:\s*\[react:[^\]]+\])?$/u.test(sentence.trim()) || /不需要|无需|不用|不必|不依赖|不要求|说错|误解|搞错|不对|并非|勘違い|收回|并不|说得不对|判断失误|判断错|说法不对|说得不准|不准确|不成立|不属实|说法有误|does not require|do not need/iu.test(sentence)) return false;
    return /(?:需要|请|得先|必须|要先|还得|缺少|没有|没法|没(?:有)?(?:可用|接入|启用|安装)|未安装|添加|安装|启用|接上|装上|need|install|add|enable).{0,20}(?:sound\s*(?:插件|plugin)|语音插件|音频插件)/iu.test(sentence)
      || /sound\s*(?:插件|plugin).{0,12}(?:才能|才可以|没接通|不可用|未安装|is required)/iu.test(sentence);
  });
}

export type SpeechPlanIntentHint = Readonly<{
  modalityHint?: 'voice' | 'text';
  suggestSilence?: boolean;
}>;

export function speechPlanPrompt(key: string, inbound: boolean, state: unknown, intentHint?: SpeechPlanIntentHint) {
  const actor = key.startsWith('agent:okabe:') ? '冈部，自称凤凰院凶真，戏剧化'
    : key.startsWith('agent:mayuri:') ? '真由理，温柔俏皮' : '红莉栖，聪明又嘴硬';
  return [
    '你在对 Lab 的 WhatsApp 对话做意图标注。请根据最新一条用户消息和语境，选择用户希望收到或适合收到的回复形式。',
    key.includes(':whatsapp:group:') ? '群聊，问候、斗嘴、接梗、安慰偏好语音。' : '私聊，普通聊天偏好文字，情感表达可选语音。',
    '尊重用户本轮的明确要求。用户在等你开口时催问“语音呢”属于希望听到回复。对服务、安装、排障的咨询适合文字。之前助手对能力的判断和当前可用工具不影响用户意图。',
    '先标注偏好，然后作为' + actor + '拟一段回应用户的文案。只交 JSON 编辑稿，形式为 {"mode":"voice","ja":"日语台词","zh":"中文译文","emotion":"default"} 或 {"mode":"text","zh":"中文回复"}。只有本来就该静默时才用 {"mode":"silent"}。',
    '台词用自然日语，数字、人名和缩写用日语读法，不混中文。中文忠实翻译。台词和译文各一行。保持自然音量，禁止喊叫。emotion 可选 default、soft、embarrassed、irritated、sarcastic、sad、angry。表情和贴纸标签只放在 zh 末尾。不要输出路径、工具数据或服务配置。',
    key.startsWith('agent:main:') ? '如选用已有的嘟嘟噜录音，voice 草稿可附 clipId 为 tuturu-v1，ja 必须是「トゥットゥルー。」。其他台词不用此字段。' : '',
    inbound ? '本轮收到已验证的语音，非静默时用 voice。' : '',
    !inbound && intentHint?.modalityHint === 'voice' ? '前置意图判定：本条更适合语音回复，若非必须静默请优先选 voice。' : '',
    !inbound && intentHint?.modalityHint === 'text' ? '前置意图判定：本条更适合文字回复，请优先选 text。' : '',
    intentHint?.suggestSilence === true ? '前置意图判定：本条群聊消息明确指向他人且与你无关，若无必要插话请返回 {"mode":"silent"}。' : '',
    'Lab 的朗读服务独立运行，用户无需安装任何插件。草稿不代表实际投递，情况未知时只陈述可验证的事实。仅在被问及时解释状态。last 为本会话上一条回复，sent 指发送接口成功，不代表用户收到或听过。available 为近期观察，不是实时探测。failureStage 为 tts 表示合成阶段，voice 表示语音发送阶段，text 表示文字发送阶段。',
    JSON.stringify(state),
  ].filter(Boolean).join('\n');
}
