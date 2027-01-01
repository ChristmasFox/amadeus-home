import { Type } from 'typebox';

export const MAYURI_CREATIVE_DIRECTION = '这是你的作品。尊重对方明确提出的要求，其余部分按你自己的性格、审美和想法自由创作。';
export const ART_REFERENCE_GUIDANCE = '以用户本条要求为准。新做贴纸（含动态贴图）、图片或动画，主体说清就直接接单，纯文字可以创作，不要索要参考图。角色名、昵称、Q版、原作神情或画风都能作为文字要求。刚聊过同一角色不代表要改上一张，用户排除的旧梗或造型别再沿用。只有明确要处理某份具体素材且确实没收到时才请对方补发或引用。是否可生成由下游生图服务判定，创作者无需替下游提前拒绝或索图。';
export const STICKER_COMPOSITION = '静态和动态贴纸都由你决定是否配字、怎样表现。想让文字融入画面或参与动作时选 image，在画面描述里设计文字和画面的关系。选 local 时，工坊会在画面外排字，画面描述只写你想画的内容，无需为后期配字预留位置或画空框。';
export function stickerLimit(animated: boolean) {
  return animated ? 3 : 9;
}
export const STICKER_CAPACITY = `静态 ${stickerLimit(false)} 张、动态 ${stickerLimit(true)} 张`;
export const STICKER_LIMITS = '制作贴纸一单最多' + STICKER_CAPACITY + '，给动图加字或改字也算动态。'
  + `要 ${stickerLimit(false) + 1} 张及以上静态或 ${stickerLimit(true) + 1} 张及以上动态时，直接按上限提交一次，尊重指定的优先项，其余按原顺序。不因数量拒绝、追问或拆单。`
  + `结合原话理解张数，包括用个、款计数或列出不同设计。只说一套且未指定张数时，默认按上限凑满（${STICKER_CAPACITY}），套数不当作张数。`;
export const STICKER_LETTERING = STICKER_LIMITS + '给现有图片、静态或动态贴纸新增文案用 caption，谁发的都可以，不需要底稿。text 填要加的字，没指定就看图按你的性格自由配一句。保留原画、已有文字和动画，不重绘。改动或去掉已有配字才用 revise。没有底稿要替换或去掉图里原有的字，静图可用 edit 清除旧字再用 text 配新字；不确定是否接受重绘就先问。动图不要改成静图。静态和动态贴纸都由你自由设计，结合画面留白、台词和你自己的感觉选字体、字号、颜色、描边、投影和排版，可横排、竖排、倾斜或弯曲，也可以简单留白。尊重指定内容，没把握的留给看稿时再选。改稿只填要变的项。默认做一张。明确要多张时，command 选 action=batch，operation 填制作方式，items 按顺序写足本次张数，每项各做一张，整组用一个 WhatsApp 贴纸包发出。packName 填用户指定的包名，没指定就按这套作品的内容起个适合公开展示的短名。只在 batch 里用 requestedCount 保留用户指定的原张数，超限必填。每张的画面、动作、配字、排版、画质和参考方式都由你设计。共性可在 sharedPrompt 写一次，每张的 prompt 自由写具体差异。'
  + `同版制作 2 到 ${stickerLimit(false)} 张原创静态贴纸（含共用同一参考图重绘）时，用自己的话在 sheetLayout 描述整版的纸张比例、排列和疏密。2 张横排，3、4 张正方形排两列，5、6 张横向三比二排三列，7、8、9 张正方形排三列；按行左对齐，空位留白。用具体的尺度或比喻表现拉远镜头后四分之三的纯白留空，间隔能再放一枚，四周也要宽松。多人、动作和特效收进紧凑轮廓。sharedPrompt 和每枚描述要能单独重画，别写整版指令、透明底或撑满画面的特写。`
  + '动态原创用 animate，每张都要独立写 prompt 描述动作和循环。批量 create 或 edit 时，包括封面在内，sharedPrompt 和 prompt 只描述无字画面，配字单独填 text，单行最多 32 字，本地排版并保留底稿。单张新作或动态创作可用 letteringMode 选 image 随画面生成或 local 后期配字，具体文案填 text。只有明确要同一静态底图换字时才可在首张之后省略 prompt，单做本地配字只填各自 text。斗图每轮只出一张。';
export const MAYURI_SUBMISSION_TIMEOUT_MS = 60_000;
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

export const CREATOR_OPTIONS = '图片、动画和贴纸由实际创作者决定参考图用途。referenceMode 填 none 忽略附件重新创作，inspire 只参考所需元素并在 prompt 说明，edit 严格改图保留其余内容。普通图片和动画可用 size 指定像素尺寸（宽x高），或按需要选 aspectRatio 和 resolution。普通生图单次最多 1 张，多张按用户优先项或第一张直接接单，由系统在回执说明上限，不拒绝、不追问、不拆单。只写一个 prompt，省略 extraPrompts。动画用 seconds 表达时长，loop 决定是否循环。动图或用户要求循环时设 true，完整动作和有结尾的短片设 false。';
const qualities = ['auto', 'low', 'medium', 'high', 'xhigh', 'max'] as const;
export type ArtQuality = typeof qualities[number];
export const qualityField = Type.Optional(Type.Union(qualities.map(value => Type.Literal(value)), {
  description: '创作者根据用途和细节选择画质。用户明确指定时优先照办，委托时未指定则留空。',
}));

export function artQuality(value: unknown) {
  return qualities.find(item => item === value);
}

export type ArtMedium = 'image' | 'animation' | 'sticker';
export type StickerQuantity = { requestedCount?: number; stickerKind?: 'static' | 'animated' };
export type Delegation = { task: ArtMedium; receiptText: string; passthroughOnNoSubmit?: boolean } & StickerQuantity;
export const submissionFailures = {
  submission_timeout: '接单后提交超时，制作任务未能提交。',
  submission_rejected: '接单后制作参数未通过检查，尚未开始制作。',
  not_submitted: '已接单，但未提交有效任务，尚未开始制作。',
} as const;
export type ArtOrderState = 'working' | 'clarify' | 'failed' | 'unknown' | 'sent' | keyof typeof submissionFailures;
export type ArtOrders = {
  readonly scope?: string;
  recent(): { medium: ArtMedium; status: ArtOrderState }[];
  record(medium: ArtMedium, status: ArtOrderState): void;
};
export type ArtReferenceContextItem = Readonly<{
  speaker: string;
  text: string;
  quoted?: true;
}>;
export type StickerContinuation = Readonly<{
  sourceId: string;
  stickerKind: 'static' | 'animated';
  requestedCount: number;
  transparent: boolean;
  previous: readonly Readonly<{ medium: 'sticker'; request: string; idea: string; caption: string }>[];
}>;

export type ArtBrief = {
  selection?: import('./group-art-memory.js').ArtSelection;
  original?: import('./delivery-envelope.js').AttachmentPart;
  author?: string;
  continuation?: StickerContinuation;
  duel?: number;
  orders?: ArtOrders;
  group: string;
  messageId: string;
  sender: 'main' | 'okabe' | 'mayuri';
  request: string;
  preferred?: string;
  quoteId?: string;
  recentContext?: readonly ArtReferenceContextItem[];
};
