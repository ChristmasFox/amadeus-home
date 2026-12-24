import type { ArtIntentKind, IntentInput, ReplyModalityKind } from './schema.js';

export type JevChoiceQuestion<T extends string> = Readonly<{
  type: 'choice';
  instructions: string;
  criteria: Readonly<Record<T, string>>;
}>;

export type JevNoulQuestion = Readonly<{
  type: 'noul';
  instructions: string;
  criteria: Readonly<{ true: string; false: string }>;
}>;

export type JevSystemOneQuestions = Readonly<{
  art_intent: JevChoiceQuestion<ArtIntentKind>;
  explicit_self_artist: JevNoulQuestion;
  edit_specific_missing_media: JevNoulQuestion;
  reply_modality: JevChoiceQuestion<ReplyModalityKind>;
  addressed_elsewhere?: JevNoulQuestion;
}>;

export type JevSystemOneState = Readonly<{
  surface: IntentInput['surface'];
  actor: IntentInput['actor'];
  is_group: boolean;
  has_image: boolean;
  has_sticker: boolean;
  has_quote: boolean;
  mentioned_actor?: IntentInput['actor'];
  recent_orders?: readonly ('sticker' | 'image' | 'animation')[];
  message: string;
}>;

export type JevSystemOneRequest = Readonly<{
  model: string;
  state: JevSystemOneState;
  questions: JevSystemOneQuestions;
}>;

const MAX_STATE_MESSAGE_CHARS = 600;

function sanitizeStateMessage(text: string): string {
  const cleaned = text.normalize('NFC').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/gu, '').trim();
  return [...cleaned].slice(0, MAX_STATE_MESSAGE_CHARS).join('');
}

const ART_INTENT_QUESTION: JevChoiceQuestion<ArtIntentKind> = {
  type: 'choice',
  instructions: 'Classify whether the user message is requesting newly created artwork, and which medium.',
  criteria: {
    none: '普通闲聊、查询进度/催单、找网上现成照片、高清放大超分、修改已有贴纸配字、收藏或发库存贴纸、或其他非新创作请求。',
    create_sticker_static: '要求新制作静态贴纸或静态表情包，包括一套/多张静态贴纸。',
    create_sticker_animated: '要求新制作动态贴纸、动图贴纸、会动的贴纸或动态表情包。',
    create_image: '要求新画或生成普通静态图片/插画/海报，不是贴纸。',
    create_animation: '要求新制作独立动画、动图或 GIF 短片，不是贴纸。',
  },
};

const EXPLICIT_SELF_ARTIST_QUESTION: JevNoulQuestion = {
  type: 'noul',
  instructions: '用户是否明确点名要求当前对话角色本人亲手画图/自拍，而非只是提到角色名作为画中主角或日常 @ 聊天。',
  criteria: {
    true: '用户明确要求该角色本人亲手画、拍自拍、或不要交给别人代画。',
    false: '普通委托创作、把角色名当作画面主角、或只是日常 @ 该角色请她安排画图。',
  },
};

const EDIT_SPECIFIC_MISSING_MEDIA_QUESTION: JevNoulQuestion = {
  type: 'noul',
  instructions: '用户是否明确要求对某张具体已存在的图片或贴纸做修改/抠图/加字/改字，且本条既没有附图也没有引用该图。',
  criteria: {
    true: '要求修改/抠图/加字/改字某张具体已有图片或贴纸，但 has_image、has_sticker、has_quote 全为 false。',
    false: '纯文字要求新画某个角色或场景（含动漫角色二创）、已有附图或引用、或并非改图请求。',
  },
};

const REPLY_MODALITY_QUESTION: JevChoiceQuestion<ReplyModalityKind> = {
  type: 'choice',
  instructions: 'Choose whether the user prefers or is best served by a voice reply or a text reply.',
  criteria: {
    voice: '问候、日常闲聊、情感安慰、斗嘴接梗、或用户明确要求发语音/催问“语音呢”。',
    text: '技术排障、数据查询、配置说明、长列表/代码/链接、或用户明确要求发文字。',
    any: '两者皆可，无明显倾向。',
  },
};

const ADDRESSED_ELSEWHERE_QUESTION: JevNoulQuestion = {
  type: 'noul',
  instructions: '在群聊中，这条消息是否明确只对另一位群友或其他 AI 说话（例如点名别人且话题与当前角色无关），适合当前角色保持静默。',
  criteria: {
    true: '明确只点名或回应另一位群友或其他 AI，且内容与当前角色无关，适合保持静默。',
    false: '面向全群的普通发言、提到或回应当前角色、创作请求、或适合当前角色自然接话。',
  },
};

export function buildJevRequest(model: string, input: IntentInput): JevSystemOneRequest {
  const state: JevSystemOneState = {
    surface: input.surface,
    actor: input.actor,
    is_group: input.isGroup,
    has_image: input.hasImage,
    has_sticker: input.hasSticker,
    has_quote: input.hasQuote,
    ...(input.mentionedActor ? { mentioned_actor: input.mentionedActor } : {}),
    ...(input.recentOrders?.length ? { recent_orders: input.recentOrders.slice(0, 3) } : {}),
    message: sanitizeStateMessage(input.text),
  };
  const questions: JevSystemOneQuestions = {
    art_intent: ART_INTENT_QUESTION,
    explicit_self_artist: EXPLICIT_SELF_ARTIST_QUESTION,
    edit_specific_missing_media: EDIT_SPECIFIC_MISSING_MEDIA_QUESTION,
    reply_modality: REPLY_MODALITY_QUESTION,
    ...(input.surface === 'whatsapp_group' ? { addressed_elsewhere: ADDRESSED_ELSEWHERE_QUESTION } : {}),
  };
  return { model, state, questions };
}
