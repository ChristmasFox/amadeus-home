import { Type } from 'typebox';

export const MAYURI_CREATIVE_DIRECTION = '这是你的作品。尊重对方明确提出的要求，其余部分按你自己的性格、审美和想法自由创作。';
export const ART_REFERENCE_GUIDANCE = '以用户本条要求为准。新做贴纸（含动态贴图）、图片或动画，主体说清就直接接单，纯文字可以创作，不要索要参考图。角色名、昵称、Q版、原作神情或画风都能作为文字要求。刚聊过同一角色不代表要改上一张，用户排除的旧梗或造型别再沿用。只有明确要处理某份具体素材且确实没收到时才请对方补发或引用。';
export const STICKER_LETTERING = '给现有图片、静态或动态贴纸新增文案用 caption，谁发的都可以，不需要底稿。text 填要加的字，没指定就看图按你的性格自由配一句。保留原画、已有文字和动画，不重绘。改动或去掉已有配字才用 revise。没有底稿要替换或去掉图里原有的字，静图可用 edit 清除旧字再用 text 配新字；不确定是否接受重绘就先问。动图不要改成静图。静态和动态贴纸都由你自由设计，结合画面留白、台词和你自己的感觉选字体、字号、颜色、描边、投影和排版，可横排、竖排、倾斜或弯曲，也可以简单留白。尊重指定内容，没把握的留给看稿时再选。改稿只填要变的项。默认一张。明确要求一组静态或动态贴纸时，在同一次调用里设计整组，首张用主参数，后续逐张填 extras（共最多六张）。每张可独立设计画面、动作、配字、排版、画质和参考方式。独立画面分别填完整 prompt。新作的 letteringMode 可选 image（文字与画面一起生成，无法单独改字）或 local（工坊后期配字，保留底稿），具体文案填 text。不需要配字时直接描述画面。仅在用户明确要同一底图换字或只做本地配字时才只填各自 text。斗图每轮只出一张。';
export const MAYURI_SUBMISSION_TIMEOUT_MS = 30_000;
export const MAX_ART_PROMPT = 16_000;
export function validArtPrompt(value: unknown): value is string {
  return typeof value === 'string' && !!value.trim() && value.length <= MAX_ART_PROMPT &&
    !/\p{C}/u.test(value.replace(/[\n\r\t\u200d]/gu, ''));
}

export const referenceModes = ['none', 'inspire', 'edit'] as const;
export type ReferenceMode = typeof referenceModes[number];
export const referenceModeField = Type.Optional(Type.Union(referenceModes.map(value => Type.Literal(value)), {
  description: 'none 独立创作，inspire 只借鉴指定元素，edit 在原作上修改并保留其余内容。',
}));
export const geometryFields = {
  size: Type.Optional(Type.String({ pattern: '^(auto|[1-9][0-9]{0,5}x[1-9][0-9]{0,5})$' })),
  aspectRatio: Type.Optional(Type.String({ maxLength: 20 })),
  resolution: Type.Optional(Type.Union(['1K', '2K', '4K'].map(v => Type.Literal(v)))),
};

export const CREATOR_OPTIONS = '图片、动画和贴纸由实际创作者决定参考图用途。referenceMode 填 none 忽略附件重新创作，inspire 只参考所需元素并在 prompt 说明，edit 严格改图保留其余内容。普通图片和动画可用 size 指定像素尺寸（宽x高），或按需要选 aspectRatio 和 resolution。图片默认一张，明确要多张时用 count 一至四张。同题变化共用 prompt；要不同场景时首张写 prompt，其余按顺序写 extraPrompts，每张一个完整描述。动画用 seconds 表达时长，loop 决定是否循环。动图或用户要求循环时设 true，完整动作和有结尾的短片设 false。';
const qualities = ['auto', 'low', 'medium', 'high', 'xhigh', 'max'] as const;
export type ArtQuality = typeof qualities[number];
export const qualityField = Type.Optional(Type.Union(qualities.map(value => Type.Literal(value)), {
  description: '创作者根据用途和细节选择画质。用户明确指定时优先照办，委托时未指定则留空。',
}));

export function artQuality(value: unknown) {
  return qualities.find(item => item === value);
}

export type ArtMedium = 'image' | 'animation' | 'sticker';
export type Delegation = { task: ArtMedium; receiptText: string };
export type ArtOrderState = 'working' | 'clarify' | 'failed' | 'unknown' | 'sent';
export type ArtOrders = {
  readonly scope?: string;
  recent(): { medium: ArtMedium; status: ArtOrderState }[];
  record(medium: ArtMedium, status: ArtOrderState): void;
};
export type ArtBrief = {
  duel?: number;
  orders?: ArtOrders;
  group: string;
  messageId: string;
  sender: 'main' | 'okabe' | 'mayuri';
  request: string;
  preferred?: string;
  quoteId?: string;
};
