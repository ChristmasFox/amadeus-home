import type { ArtReferenceContextItem } from '../mayuri-art.js';
import type {
  ArtIntentKind,
  ContextMessage,
  ContextSpeakerKind,
  GroupResponderKind,
  IntentActor,
  IntentInput,
  MentionedTarget,
  RecentArtOrder,
  ReplyModalityKind,
  RequestRelationKind,
  ToolDomainKind,
} from './schema.js';

export const MAX_STATE_MESSAGE_CHARS = 600;
export const MAX_QUOTED_MESSAGE_CHARS = 160;
export const MAX_RECENT_MESSAGE_CHARS = 120;
export const MAX_RECENT_MESSAGES = 5;
export const MAX_CONTEXT_BUDGET_CHARS = 600;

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
  request_relation: JevChoiceQuestion<RequestRelationKind>;
  explicit_self_artist: JevNoulQuestion;
  edit_specific_missing_media: JevNoulQuestion;
  reply_modality: JevChoiceQuestion<ReplyModalityKind>;
  addressed_elsewhere?: JevNoulQuestion;
  group_responder?: JevChoiceQuestion<GroupResponderKind>;
  duel?: JevChoiceQuestion<'start'|'continue'|'stop'|'none'>;
  household?: JevChoiceQuestion<'yes'|'no'>;
  upscale: JevChoiceQuestion<'double'|'quadruple'|'2k'|'4k'|'none'>;
  memory_scope?: JevChoiceQuestion<'here'|'attributed'|'outside'>;
  memory: JevChoiceQuestion<'none'|'standalone'|'recall'|'observe'|'schedule'|'decline'>;
  tool_domain: JevChoiceQuestion<ToolDomainKind>;
}>;

export type JevContextMessage = Readonly<{
  speaker_kind: ContextSpeakerKind;
  speaker_label?: string;
  text: string;
}>;

export type JevMentionedTarget = Readonly<{
  kind: ContextSpeakerKind;
  actor?: IntentActor;
  label?: string;
}>;

export type JevSystemOneState = Readonly<{
  surface: IntentInput['surface'];
  actor: IntentInput['actor'];
  is_group: boolean;
  has_image: boolean;
  has_sticker: boolean;
  has_quote: boolean;
  mentioned_actor?: IntentActor;
  mentioned_other?: boolean;
  mentioned_targets?: readonly JevMentionedTarget[];
  quoted_message?: JevContextMessage;
  recent_messages?: readonly JevContextMessage[];
  recent_orders?: readonly RecentArtOrder[];
  message: string;
}>;

export type JevSystemOneRequest = Readonly<{
  model: string;
  state: JevSystemOneState;
  questions: JevSystemOneQuestions;
}>;

export type NormalizeIntentContextInput = Readonly<{
  currentMessageId?: string | undefined;
  quotedMessage?: ContextMessage | undefined;
  recentMessages?: readonly ContextMessage[] | undefined;
}>;

export type NormalizedIntentContext = Readonly<{
  quoted_message?: JevContextMessage;
  recent_messages?: readonly JevContextMessage[];
}>;

const CONTROL_CHARS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/gu;
const ALL_CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f]/gu;
const UNSAFE_IDENTIFIER = /[@]|\+?\d{6,}/u;

function cleanText(text: string): string {
  return text.normalize('NFC').replace(CONTROL_CHARS, '').trim();
}

function truncateSafe(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  let out = '';
  for (const ch of text) {
    if (out.length + ch.length > maxChars) break;
    out += ch;
  }
  return out;
}

export function sanitizeStateMessage(text: string): string {
  return truncateSafe(cleanText(text), MAX_STATE_MESSAGE_CHARS);
}

function sanitizeLabel(label: string | undefined): string | undefined {
  if (!label) return undefined;
  const cleaned = truncateSafe(label.normalize('NFC').replace(ALL_CONTROL_CHARS, '').trim(), 40);
  if (!cleaned || UNSAFE_IDENTIFIER.test(cleaned)) return undefined;
  return cleaned;
}

type PreparedContextItem = Readonly<{
  id?: string;
  speakerKind: ContextSpeakerKind;
  speakerLabel?: string;
  fullText: string;
  text: string;
  timestampMs?: number;
  inputIndex: number;
}>;

function sortChronologically(items: readonly PreparedContextItem[]): PreparedContextItem[] {
  const result = [...items];
  const timedSlots: number[] = [];
  const timedItems: PreparedContextItem[] = [];
  for (let i = 0; i < result.length; i++) {
    const item = result[i]!;
    if (item.timestampMs !== undefined) {
      timedSlots.push(i);
      timedItems.push(item);
    }
  }
  timedItems.sort((a, b) => a.timestampMs! - b.timestampMs! || a.inputIndex - b.inputIndex);
  for (let i = 0; i < timedSlots.length; i++) {
    result[timedSlots[i]!] = timedItems[i]!;
  }
  return result;
}

function selectContext(input: NormalizeIntentContextInput): Readonly<{
  quoted?: Readonly<{
    speakerKind: ContextSpeakerKind;
    speakerLabel?: string;
    text: string;
    timestampMs?: number;
    matchedPosition?: number;
  }>;
  recent: readonly PreparedContextItem[];
}> {
  const currentId = input.currentMessageId?.trim() || undefined;
  let remainingBudget = MAX_CONTEXT_BUDGET_CHARS;

  let quotedInfo:
    | {
        id?: string;
        speakerKind: ContextSpeakerKind;
        speakerLabel?: string;
        fullText: string;
        text: string;
        timestampMs?: number;
        matchedPosition?: number;
      }
    | undefined;

  if (input.quotedMessage) {
    const fullText = cleanText(input.quotedMessage.text);
    if (fullText) {
      const capped = truncateSafe(fullText, Math.min(MAX_QUOTED_MESSAGE_CHARS, remainingBudget));
      if (capped) {
        remainingBudget -= capped.length;
        const speakerLabel = sanitizeLabel(input.quotedMessage.speakerLabel);
        const id = input.quotedMessage.id?.trim() || undefined;
        const timestampMs =
          typeof input.quotedMessage.timestampMs === 'number' && Number.isFinite(input.quotedMessage.timestampMs)
            ? input.quotedMessage.timestampMs
            : undefined;
        quotedInfo = {
          ...(id ? { id } : {}),
          speakerKind: input.quotedMessage.speakerKind,
          ...(speakerLabel ? { speakerLabel } : {}),
          fullText,
          text: capped,
          ...(timestampMs !== undefined ? { timestampMs } : {}),
        };
      }
    }
  }

  const rawRecent = input.recentMessages ?? [];
  const prepared: PreparedContextItem[] = [];
  for (let i = 0; i < rawRecent.length; i++) {
    const item = rawRecent[i]!;
    const id = item.id?.trim() || undefined;
    if (currentId && id === currentId) continue;
    const fullText = cleanText(item.text);
    if (!fullText) continue;
    const text = truncateSafe(fullText, MAX_RECENT_MESSAGE_CHARS);
    if (!text) continue;
    const speakerLabel = sanitizeLabel(item.speakerLabel);
    const timestampMs =
      typeof item.timestampMs === 'number' && Number.isFinite(item.timestampMs) ? item.timestampMs : undefined;
    prepared.push({
      ...(id ? { id } : {}),
      speakerKind: item.speakerKind,
      ...(speakerLabel ? { speakerLabel } : {}),
      fullText,
      text,
      ...(timestampMs !== undefined ? { timestampMs } : {}),
      inputIndex: i,
    });
  }

  const chronological = sortChronologically(prepared);

  const lastIndexById = new Map<string, number>();
  for (let i = 0; i < chronological.length; i++) {
    const id = chronological[i]!.id;
    if (id) lastIndexById.set(id, i);
  }
  const dedupedById = chronological.filter((item, index) => !item.id || lastIndexById.get(item.id) === index);

  const candidates: PreparedContextItem[] = [];
  for (let i = 0; i < dedupedById.length; i++) {
    const item = dedupedById[i]!;
    if (quotedInfo) {
      const sameId = Boolean(item.id && quotedInfo.id && item.id === quotedInfo.id);
      const sameContent = item.speakerKind === quotedInfo.speakerKind && item.fullText === quotedInfo.fullText;
      if (sameId || sameContent) {
        if (quotedInfo.timestampMs === undefined && item.timestampMs !== undefined) {
          quotedInfo.timestampMs = item.timestampMs;
        }
        quotedInfo.matchedPosition = i;
        continue;
      }
    }
    candidates.push({ ...item, inputIndex: i });
  }

  const pickedReversed: PreparedContextItem[] = [];
  for (let i = candidates.length - 1; i >= 0 && pickedReversed.length < MAX_RECENT_MESSAGES; i--) {
    const item = candidates[i]!;
    if (item.text.length > remainingBudget) break;
    remainingBudget -= item.text.length;
    pickedReversed.push(item);
  }
  pickedReversed.reverse();

  return {
    ...(quotedInfo
      ? {
          quoted: {
            speakerKind: quotedInfo.speakerKind,
            ...(quotedInfo.speakerLabel ? { speakerLabel: quotedInfo.speakerLabel } : {}),
            text: quotedInfo.text,
            ...(quotedInfo.timestampMs !== undefined ? { timestampMs: quotedInfo.timestampMs } : {}),
            ...(quotedInfo.matchedPosition !== undefined ? { matchedPosition: quotedInfo.matchedPosition } : {}),
          },
        }
      : {}),
    recent: pickedReversed,
  };
}

function toJevContextMessage(item: Readonly<{ speakerKind: ContextSpeakerKind; speakerLabel?: string; text: string }>): JevContextMessage {
  return {
    speaker_kind: item.speakerKind,
    ...(item.speakerLabel ? { speaker_label: item.speakerLabel } : {}),
    text: item.text,
  };
}

export function normalizeIntentContext(input: NormalizeIntentContextInput): NormalizedIntentContext {
  const { quoted, recent } = selectContext(input);
  const quotedMessage = quoted ? toJevContextMessage(quoted) : undefined;
  const recentMessages = recent.map(toJevContextMessage);
  return {
    ...(quotedMessage ? { quoted_message: quotedMessage } : {}),
    ...(recentMessages.length ? { recent_messages: recentMessages } : {}),
  };
}

function mayuriSpeakerName(speakerKind: ContextSpeakerKind, speakerLabel?: string): string {
  switch (speakerKind) {
    case 'human':
      return '群友';
    case 'main':
      return '红莉栖';
    case 'okabe':
      return '冈伦';
    case 'mayuri':
      return '真由理';
    case 'external_ai':
      return sanitizeLabel(speakerLabel) ?? '外部AI';
    default: {
      const _exhaustive: never = speakerKind;
      return _exhaustive;
    }
  }
}

export function toMayuriReferenceContext(input: NormalizeIntentContextInput): readonly ArtReferenceContextItem[] {
  const { quoted, recent } = selectContext(input);
  const items: ArtReferenceContextItem[] = recent.map((item) => ({
    speaker: mayuriSpeakerName(item.speakerKind, item.speakerLabel),
    text: item.text,
  }));
  if (!quoted) return items;

  const quotedItem: ArtReferenceContextItem = {
    speaker: mayuriSpeakerName(quoted.speakerKind, quoted.speakerLabel),
    text: quoted.text,
    quoted: true,
  };

  let insertAt = 0;
  if (quoted.timestampMs !== undefined) {
    insertAt = recent.length;
    for (let i = 0; i < recent.length; i++) {
      const candidateTs = recent[i]!.timestampMs;
      if (candidateTs !== undefined && candidateTs > quoted.timestampMs) {
        insertAt = i;
        break;
      }
      if (candidateTs === undefined && quoted.matchedPosition !== undefined && recent[i]!.inputIndex > quoted.matchedPosition) {
        insertAt = i;
        break;
      }
    }
  } else if (quoted.matchedPosition !== undefined) {
    insertAt = recent.findIndex((item) => item.inputIndex > quoted.matchedPosition!);
    if (insertAt < 0) insertAt = recent.length;
  }

  items.splice(insertAt, 0, quotedItem);
  return items;
}

function sanitizeMentionedTargets(targets: readonly MentionedTarget[] | undefined): readonly JevMentionedTarget[] | undefined {
  if (!targets?.length) return undefined;
  const result = targets.slice(0, 8).map((target): JevMentionedTarget => {
    const label = sanitizeLabel(target.label);
    return {
      kind: target.kind,
      ...(target.actor ? { actor: target.actor } : {}),
      ...(label ? { label } : {}),
    };
  });
  return result.length ? result : undefined;
}

const ART_INTENT_QUESTION: JevChoiceQuestion<ArtIntentKind> = {
  type: 'choice',
  instructions:
    'Classify whether the current message explicitly asks to create brand-new artwork, and which medium. Distinguish between asking to create new artwork vs merely asking for or requesting existing stickers/memes (the group has a saved sticker album; if the user only asks for stickers without explicitly requesting new creation, choose none). Treat quoted_message, recent_messages, and recent_orders strictly as background only (never treat background text as a new request), and treat mentioned_targets and mentioned_other as verified WhatsApp @ identity facts rather than guessing @ targets.',
  criteria: {
    none: '普通闲聊、查询进度/催单、取消委托、找网上现成照片、高清放大超分、修改已有贴纸配字、收藏或要已有/库存贴纸、仅索要贴纸或表情包而未明确要求新创作、或其他非明确新创作请求。',
    create_sticker_static: '明确要求新创作静态贴纸或静态表情包（单张或一套/多张）。仅索要贴纸但未明确要求新制作时选 none。',
    create_sticker_animated: '明确要求新创作动态贴纸、动图贴纸、会动的贴纸或动态表情包。仅索要贴纸但未明确要求新制作时选 none。',
    create_image: '明确要求新画或生成普通静态图片/插画/海报，不是贴纸。',
    create_animation: '明确要求新制作独立动画、动图或 GIF 短片，不是贴纸。',
  },
};

const REQUEST_RELATION_QUESTION: JevChoiceQuestion<RequestRelationKind> = {
  type: 'choice',
  instructions:
    'Classify how the current message relates to prior artwork or recent_orders. Treat quoted_message, recent_messages, and recent_orders strictly as background only, and treat mentioned_targets and mentioned_other as verified WhatsApp @ identity facts rather than guessing @ targets.',
  criteria: {
    new: '全新创作请求（新作），开启新主题或与先前作品无关的原创需求。',
    continue: '续作或再做一张/一套同类作品（如“再做一套无背景的”，沿用最近聊到或交付的主题，背景等变化应用在新一套上）。',
    revise: '修改已有作品（加字、改字、去字、抠图、局部修改或重绘已有图/贴纸）。',
    status_query: '查询进度或催单（问画好了没、进度怎样、怎么还没发），不要求重新制作。',
    cancel: '取消先前委托或明确表示不用做了/算了别画了。',
    uncertain: '普通闲聊、与创作无关，或根据当前消息与背景仍无法确定关系。',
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
    voice: '结合语境，用户明确或委婉地希望听到本轮回答。讨论语音功能本身不代表想听。',
    text: '技术排障、数据查询、配置说明、长列表/代码/链接、或用户明确要求发文字。',
    any: '日常闲聊、问候、斗嘴、安慰等没有明显形式偏好时，两者皆可。',
  },
};

const ADDRESSED_ELSEWHERE_QUESTION: JevNoulQuestion = {
  type: 'noul',
  instructions:
    '在群聊中，判断当前 message 是否明确只对另一位群友或其他 AI 说话（例如点名别人且话题与当前角色无关），适合当前角色保持静默。quoted_message、recent_messages 与 recent_orders 仅作背景参考；mentioned_targets 和 mentioned_other 是已验证的 WhatsApp @ 身份事实，不要凭文本猜测 @ 对象。',
  criteria: {
    true: '明确只点名或回应另一位群友或其他 AI，且内容与当前角色无关，适合保持静默。',
    false: '面向全群的普通发言、提到或回应当前角色、创作请求、或适合当前角色自然接话。',
  },
};

const GROUP_RESPONDER_QUESTION: JevChoiceQuestion<GroupResponderKind> = {
  type: 'choice',
  instructions:
    '在群聊中判断当前 message 是否明确指定由某位研究所成员（红莉栖/冈部/真由理）回复，或明确只对其他群友/外部 AI 说话。quoted_message、recent_messages 与 recent_orders 仅作背景参考；mentioned_targets 和 mentioned_other 是已验证的 WhatsApp @ 身份事实，不要凭文本猜测 @ 对象。',
  criteria: {
    kurisu: '明确点名或追问牧濑红莉栖（红莉栖/助手/克里斯蒂娜/Kurisu），且未同时招呼全群或其他成员。',
    okabe: '明确点名或追问冈部伦太郎（冈部/冈伦/凶真/凤凰院/Okabe），且未同时招呼全群或其他成员。',
    mayuri: '明确点名或追问椎名真由理（真由理/まゆしぃ/Mayuri），且未同时招呼全群或其他成员。',
    none: '明确只对另一位人类群友或外部 AI 说话，话题与红莉栖、冈部、真由理均无关，三人都应保持静默。',
    any: '面向全群的普通发言、多人互动接梗、创作委托、或未明确限定单一研究所成员。',
  },
};

const TOOL_DOMAIN_QUESTION: JevChoiceQuestion<ToolDomainKind> = {
  type: 'choice',
  instructions:
    'Classify which Lab tool domain (if any) is needed to answer the current message accurately. Treat quoted_message, recent_messages, and recent_orders strictly as background only.',
  criteria: {
    none: '普通闲聊、问候、玩梗吐槽、情感陪伴、或仅靠当前对话上下文即可直接回答的问题。',
    pubg: '查询 PUBG 吃鸡战绩、比赛详情、KD/伤害/扶人/友伤复盘、小队排行或对局同步。',
    steam: '查询 Steam 在线状态、在玩什么、游玩时长、游戏库存/排行、成就或绑定 Steam 账号。',
    market: '查询股市大盘、个股行情、涨跌幅、盘中走势、开休市状态或成分股。',
    web_search: '需要联网搜索实时新闻、外部资料查证、网页抓取或找网上现成图片。',
    homelab_ops: '查询家庭服务器 HomeLab、Mac 宿主机状态/进程、查询电脑采集器版本、升级结果、温度和帧率缺测原因、异常诊断及本次游戏统计、本人电脑采集器绑定或解绑、任一成员或 Labmem 集体设备概况、游戏电脑的前台游戏和帧率、设备列表、当前状态、历史性能和多机对比、本人绑定的远程电脑 Steam 游戏库、游戏启动退出或更新、雷神操作、联网查询、立即开机或正常关机、IBM-5100 游戏电脑开关机、准备回家玩指定游戏、启动或关闭游戏、雷神加速状态及操作、本机游戏安装和更新进度、当前或历史运行情况和游戏性能、VPS 流量/订阅/服务状态或 KOOK 群成员。',
    media_nas: '查询 NAS 磁盘/休眠、媒体库整理或本地存储状态。',
    memory: '回忆过去聊过的事、查询个人偏好/历史约定，或明确要求记住某条信息。',
    art: '创作、修改、查询或发送贴纸、图片、动图、动画或高清放大。',
  },
};

export function buildJevRequest(model: string, input: IntentInput, groupMemory = false): JevSystemOneRequest {
  const normalizedContext = normalizeIntentContext({
    ...(input.currentMessageId !== undefined ? { currentMessageId: input.currentMessageId } : {}),
    ...(input.quotedMessage !== undefined ? { quotedMessage: input.quotedMessage } : {}),
    ...(input.recentMessages !== undefined ? { recentMessages: input.recentMessages } : {}),
  });
  const mentionedTargets = sanitizeMentionedTargets(input.mentionedTargets);
  const recentOrders = input.recentOrders?.length
    ? input.recentOrders.slice(0, 3).map(({ medium, status }) => ({ medium, status }))
    : undefined;

  const state: JevSystemOneState = {
    surface: input.surface,
    actor: input.actor,
    is_group: input.isGroup,
    has_image: input.hasImage,
    has_sticker: input.hasSticker,
    has_quote: input.hasQuote,
    ...(input.mentionedActor ? { mentioned_actor: input.mentionedActor } : {}),
    ...(input.mentionedOther !== undefined ? { mentioned_other: input.mentionedOther } : {}),
    ...(mentionedTargets ? { mentioned_targets: mentionedTargets } : {}),
    ...normalizedContext,
    ...(recentOrders ? { recent_orders: recentOrders } : {}),
    message: sanitizeStateMessage(input.text),
  };
  const questions: JevSystemOneQuestions = {
    art_intent: ART_INTENT_QUESTION,
    request_relation: REQUEST_RELATION_QUESTION,
    explicit_self_artist: EXPLICIT_SELF_ARTIST_QUESTION,
    edit_specific_missing_media: EDIT_SPECIFIC_MISSING_MEDIA_QUESTION,
    reply_modality: REPLY_MODALITY_QUESTION,
    ...(input.surface === 'whatsapp_group'
      ? { addressed_elsewhere: ADDRESSED_ELSEWHERE_QUESTION, group_responder: GROUP_RESPONDER_QUESTION }
      : {}),
    tool_domain: TOOL_DOMAIN_QUESTION,
    ...(input.isGroup ? { duel: {
      type: 'choice' as const, instructions: '当前说话人是否在邀请或参与实时贴纸对战？转述、制图、索取表情包和普通聊天都选 none。',
      criteria: { start: '明确邀请开始斗图', continue: '明确接招或要求对方继续出图对战', stop: '结束对战', none: '没有参与对战' },
    }} : {}),
    ...(!input.isGroup ? { household: { type: 'choice' as const, instructions: '是否在查询或操作家居设备？',
      criteria: { yes: '设备操作、状态或可能的跟进请求', no: '明确无关，含 IBM-5100 游戏电脑运维或电源操作' } } } : {}),
    upscale: { type: 'choice', instructions: '仅判断当前消息明确要求的图片超分规格，不把对比讨论或历史参数当请求。',
      criteria: { double: '放大两倍', quadruple: '放大四倍', '2k': '长边目标 2K', '4k': '长边目标 4K', none: '没有明确且唯一规格' } },
    ...(groupMemory ? { memory_scope: {
      type: 'choice' as const, instructions: '独立判断需要哪里的证据及是否要求核实发言者。根据本轮和前文理解指代。',
      criteria: {
        here: '当前群的事、群梗、约定、画面或普通交流，也包括没指定其它会话的旧事。',
        attributed: '请求核实本群指定成员本人的原话、最后发言或活动情况。只问内容或画面角色不选。',
        outside: '要求查询别的群、私聊或其他会话的内容，即使给出日期或有相同话题。引用别处的说法来问本群不选。',
      },
    }} : {}),
    memory: { type: 'choice', instructions: '本轮是否需要联想或更新可信记忆？转述、假设、敏感、不确定、无关时不记录。',
      criteria: { standalone: '明确自足的寒暄或独立任务，无需任何过往信息。涉及指代、接梗、延续、个人偏好、约定或有疑义都不能选。', none: '其他闲聊或不确定是否涉及往事', recall: '需要回忆过去的信息、群梗或依赖个人背景' + (groupMemory ? '，包括追问旧聊天是否遗漏或还能否找回，即使之前回复说找不到。' : ''), observe: '本人明确陈述或更正可记忆的偏好、近况、关系、计划等事实', schedule: '询问本群约定的游戏时间', decline: '要求不记忆、删除或保密' } },
  };
  return { model, state, questions };
}
