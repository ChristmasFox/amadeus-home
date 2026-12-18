import { saulHint } from './saul.js';
import { groupAis, readExternalAis, resolveAiMentions, type GroupAi } from './external-ais.js';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import type { OpenClawPluginApi } from 'openclaw/plugin-sdk/core';
import { configFor, type AmadeusConfig } from './config.js';
import { nineRouterCompleter, type Completer } from './dm-digest.js';
import { groupAddressing, groupMemberWhatsAppMentions, resolveGroupMemberMentions, type GroupMemberMention } from './identity.js';
import { LabLifeStateStore, type PostedStatusRecord } from './lab-life-state.js';
import {
  discoverLabPersonas,
  getWhatsAppDirectSender,
  nineRouterImageGenerator,
  type ImageGenerator,
  type LabPersona,
  type WhatsAppDirectSender,
} from './lab-personas.js';

export type LabSpeakerId = string;
export type LabSpeakerProfile = LabPersona;

export const LAB_SPEAKERS: readonly LabPersona[] = discoverLabPersonas({
  channels: { whatsapp: { defaultAccount: 'secondary', accounts: { secondary: { enabled: true }, okabe: { enabled: true }, mayuri: { enabled: true } } } },
  bindings: [
    { agentId: 'okabe', match: { channel: 'whatsapp', accountId: 'okabe' } },
    { agentId: 'mayuri', match: { channel: 'whatsapp', accountId: 'mayuri' } },
  ],
});

export interface LabChatterScene {
  id: string;
  title: string;
  direction: string;
}

export const LAB_CHATTER_SCENES: readonly LabChatterScene[] = [
  {
    id: 'future-gadget-lab',
    title: '未来道具研究所经典日常',
    direction: '聊《命运石之门》未来道具研究所里的经典梗或新脑洞——比如电话微波炉（暂定）、刚买的香蕉/凝胶香蕉、IBN 5100、冰箱里的 Dr Pepper 失踪案、刚缝好的 Cosplay 服装、多汁炸鸡块一号、或者给新未来道具编号——顺手拉一位群友或另一位 AI 评理、夸夸或接梗。',
  },
  {
    id: 'worldline-observation',
    title: '世界线观测与机关阴谋',
    direction: '把此刻的真实时间点、星期几或群里安静的现状当成一次“世界线变动 / 机关的试探”，开一句带《命运石之门》味道的玩笑或科学吐槽，自然拉一位群友或另一位 AI 来见证或拆台。',
  },
  {
    id: 'fourth-wall-break',
    title: '打破第四面墙',
    direction: '轻轻打破第四面墙：调侃你们其实住在 WhatsApp 群和研究所服务器容器里、明明是未来道具研究所却整天陪群友聊天查战绩、或者吐槽群友怎么突然集体潜水是不是跳去了另一条世界线，顺手 @ 一位群友或另一位 AI 讨论。',
  },
  {
    id: 'pull-member-banter',
    title: '拉群友日常闲聊/吐槽/问候',
    direction: '结合现在的时间点（上午摸鱼、午饭/晚饭、下午犯困、下班、周末或睡前），像真实熟人一样主动 @ 一位本群成员，随口问候、吐槽、问他在干嘛、问吃没吃饭或者抛一个轻松好玩的问题拉他出来聊。',
  },
  {
    id: 'steins-gate-skit',
    title: '命运石之门角色小剧场',
    direction: '直接用《命运石之门》剧里的相处节奏向另一位 AI 伙伴开一句话——比如吐槽、喊人、立宣言或递炸鸡块——自然引出对方接话演一段两三句的实验室小剧场。',
  },
] as const;

export interface LabChatterPolicy {
  timezone: string;
  activeStartHour: number;
  activeEndHour: number;
  activeEndMinute: number;
  minGapMs: number;
  maxGapMs: number;
  quietAfterActivityMs: number;
  maxPerDay: number;
  photoProbability: number;
  povProbability: number;
}

export const DEFAULT_LAB_CHATTER_POLICY: LabChatterPolicy = {
  timezone: 'Asia/Shanghai',
  activeStartHour: 10,
  activeEndHour: 23,
  activeEndMinute: 30,
  minGapMs: 135 * 60_000, // 2h 15m
  maxGapMs: 270 * 60_000, // 4h 30m
  quietAfterActivityMs: 20 * 60_000,
  maxPerDay: 4,
  photoProbability: 0.65,
  povProbability: 0.7,
};

export function labChatterPolicyFromConfig(config: Pick<
  AmadeusConfig,
  | 'labChatterMinGapMinutes'
  | 'labChatterMaxGapMinutes'
  | 'labChatterMaxPerDay'
  | 'labChatterQuietMinutes'
  | 'labChatterActiveStartHour'
  | 'labChatterActiveEndHour'
  | 'labChatterActiveEndMinute'
  | 'labChatterPhotoProbability'
>): Partial<LabChatterPolicy> {
  const policy: Partial<LabChatterPolicy> = {};
  if (config.labChatterMinGapMinutes !== undefined) policy.minGapMs = config.labChatterMinGapMinutes * 60_000;
  if (config.labChatterMaxGapMinutes !== undefined) policy.maxGapMs = config.labChatterMaxGapMinutes * 60_000;
  const effectiveMin = policy.minGapMs ?? DEFAULT_LAB_CHATTER_POLICY.minGapMs;
  const effectiveMax = policy.maxGapMs ?? DEFAULT_LAB_CHATTER_POLICY.maxGapMs;
  if (effectiveMax < effectiveMin) policy.maxGapMs = effectiveMin;
  if (config.labChatterMaxPerDay !== undefined) policy.maxPerDay = config.labChatterMaxPerDay;
  if (config.labChatterQuietMinutes !== undefined) policy.quietAfterActivityMs = config.labChatterQuietMinutes * 60_000;
  if (config.labChatterActiveStartHour !== undefined) policy.activeStartHour = config.labChatterActiveStartHour;
  if (config.labChatterActiveEndHour !== undefined) policy.activeEndHour = config.labChatterActiveEndHour;
  if (config.labChatterActiveEndMinute !== undefined) policy.activeEndMinute = config.labChatterActiveEndMinute;
  if (config.labChatterPhotoProbability !== undefined) policy.photoProbability = config.labChatterPhotoProbability;
  return policy;
}

export interface LocalClockParts {
  dateKey: string;
  weekday: string;
  hour: number;
  minute: number;
  label: string;
}

let lastClockFormat: { timezone: string; formatter: Intl.DateTimeFormat } | undefined;

export function localClockParts(nowMs: number, timezone = 'Asia/Shanghai'): LocalClockParts {
  if (!lastClockFormat || lastClockFormat.timezone !== timezone) {
    const formatter = new Intl.DateTimeFormat('en-CA', {
      timeZone: timezone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      weekday: 'short',
      hour12: false,
    });
    lastClockFormat = { timezone, formatter };
  }
  const parts = lastClockFormat.formatter.formatToParts(new Date(nowMs));
  const get = (type: string): string => parts.find((p) => p.type === type)?.value ?? '';
  const hour = Number(get('hour')) % 24;
  const minute = Number(get('minute'));
  const dateKey = `${get('year')}-${get('month')}-${get('day')}`;
  const weekdayMap: Record<string, string> = {
    Mon: '周一', Tue: '周二', Wed: '周三', Thu: '周四', Fri: '周五', Sat: '周六', Sun: '周日',
  };
  const weekday = weekdayMap[get('weekday')] ?? get('weekday');
  const hh = String(hour).padStart(2, '0');
  const mm = String(minute).padStart(2, '0');
  return { dateKey, weekday, hour, minute, label: `${dateKey} ${weekday} ${hh}:${mm}` };
}

export function isWithinActiveHours(parts: LocalClockParts, policy: LabChatterPolicy): boolean {
  const totalMinutes = parts.hour * 60 + parts.minute;
  const startMinutes = policy.activeStartHour * 60;
  const endMinutes = policy.activeEndHour * 60 + policy.activeEndMinute;
  return totalMinutes >= startMinutes && totalMinutes <= endMinutes;
}

export function pickLabSpeaker(
  enabled: readonly LabPersona[],
  lastSpeakerId: string | undefined,
  random: () => number = Math.random,
): LabPersona | undefined {
  if (!enabled.length) return undefined;
  const pool = enabled.length > 1 && lastSpeakerId
    ? enabled.filter((speaker) => speaker.id !== lastSpeakerId)
    : [...enabled];
  const total = pool.reduce((sum, speaker) => sum + speaker.weight, 0);
  if (total <= 0) return pool[0];
  let target = random() * total;
  for (const speaker of pool) {
    target -= speaker.weight;
    if (target <= 0) return speaker;
  }
  return pool[pool.length - 1];
}

export function pickLabScene(
  lastSceneId: string | undefined,
  random: () => number = Math.random,
): LabChatterScene {
  const pool = lastSceneId
    ? LAB_CHATTER_SCENES.filter((scene) => scene.id !== lastSceneId)
    : [...LAB_CHATTER_SCENES];
  const index = Math.min(pool.length - 1, Math.floor(random() * pool.length));
  return pool[index] ?? LAB_CHATTER_SCENES[0]!;
}

export function buildLabChatterPrompt(input: {
  speaker: LabPersona;
  scene: LabChatterScene;
  clock: LocalClockParts;
  otherSpeakers: readonly LabPersona[];
  memberNames: readonly string[];
  hasSaul?: boolean;
  recentStatuses?: readonly PostedStatusRecord[];
  withPhoto?: 'pov' | 'character';
}): string {
  const otherAis = input.otherSpeakers.length
    ? input.otherSpeakers.map((s) => `${s.displayName}（可用 ${s.mentionTag}）`).join('、')
    : '暂无其他在线 AI 伙伴';
  const members = input.memberNames.length
    ? input.memberNames.map((name) => `@${name}`).join('、')
    : '群里的大家';
  const statusHint = input.recentStatuses?.length
    ? `研究所伙伴最近发过的公开动态（如果顺路可以拿来吐槽或接梗）：${input.recentStatuses.slice(-3).map((s) => `${s.displayName}「${s.caption}」`).join('；')}。`
    : undefined;
  const lines = [
    input.speaker.personaHint,
    '',
    `现在是主群「未来ガジェット研究所」的真实时间：${input.clock.label}（Asia/Shanghai）。群里安静了一会儿，你决定像真实同伴一样自己冒个泡。`,
    `群里在线的实验室伙伴：${otherAis}。`,
    `本群成员（可直接用对应 @称呼 呼唤对方）：${members}。`,
    ...(input.hasSaul ? [saulHint] : []),
    ...(statusHint ? [statusHint] : []),
    '',
    `本次场景灵感【${input.scene.title}】：${input.scene.direction}`,
    '',
  ];
  if (input.withPhoto) {
    const visualGuide = input.withPhoto === 'pov'
      ? `第一人称生活照（POV，像是随手拍眼前画面，不出现本人正脸），灵感参考：${input.speaker.povIdeas}`
      : `角色自然出镜抓拍（有生活氛围，非僵硬证件照），灵感参考：${input.speaker.characterIdeas}`;
    lines.push(
      `这次冒泡要**顺手发一张配图**，视觉方向：${visualGuide}。`,
      '请只返回一个 JSON 对象，不要附加解释或代码块标记：',
      '{',
      '  "text": "发到群里配这张图的自然中文聊天消息（1 到 3 句，约 35~120 字；可以自然带 1 个 @另一位AI 或 @某位群友，最多 1 个；不要旁白或 [react:...] 标签）",',
      '  "imagePrompt": "English anime visual novel style illustration prompt in Steins;Gate aesthetic matching the message (detailed lighting, candid everyday atmosphere, no text or watermark)"',
      '}',
    );
  } else {
    lines.push(
      '输出要求：',
      '- 直接输出要发到 WhatsApp 群里的一段自然中文聊天消息（1 到 3 句，约 35~120 字），不要输出 JSON、引号、前缀人名、动作旁白（如 *推眼镜*）或 [react:...] 标签。',
      '- 可以自然带 1 个 @（@另一位 AI 伙伴或 @某位群友），最多 1 个，避免同时 @ 好几个人显得刷屏；也不要捏造没发生过的私人经历。',
      '- 像《命运石之门》里真正鲜活的实验室成员一样说话，自然、有趣、带点互动感，让看到的人想接茬。',
    );
  }
  return lines.join('\n');
}

export function sanitizeChatterOutput(raw: string): string | undefined {
  const cleaned = raw
    .replace(/^["'「『]+|["'」』]+$/gu, '')
    .replace(/\[react:[^\]]*\]/giu, '')
    .replace(/^(?:Okabe|Kurisu|Mayuri|冈部|红莉栖|真由理)\s*[:：]\s*/iu, '')
    .trim();
  if (!cleaned || cleaned.length > 400) return undefined;
  if (/^\s*\{.*"version"\s*:\s*2/su.test(cleaned)) return undefined;
  return cleaned;
}

function parseChatterPhotoJson(raw: string): { text?: string; imagePrompt?: string } | undefined {
  const cleaned = raw.replace(/^```(?:json)?\s*|\s*```$/gu, '').trim();
  const match = /\{[\s\S]*\}/u.exec(cleaned);
  if (!match) return undefined;
  try {
    return JSON.parse(match[0]) as { text?: string; imagePrompt?: string };
  } catch {
    return undefined;
  }
}

export function resolveChatterMentions(input: {
  groupId?: string;
  text: string;
  speakerAccountId: string;
  personas?: readonly LabPersona[];
  companionE164s: Readonly<Record<string, string | undefined>>;
  members: readonly GroupMemberMention[];
  peers?: GroupAi[];
}): { message: string; wokeCompanion: boolean } {
  let out = input.text;
  let wokeCompanion = false;
  const personas = input.personas?.length ? input.personas : LAB_SPEAKERS;
  for (const persona of personas) {
    const tagWord = persona.mentionTag.replace(/^@/u, '');
    if (!tagWord) continue;
    const marker = new RegExp(`@${tagWord.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')}\\b`, 'giu');
    if (!marker.test(out)) continue;
    marker.lastIndex = 0;
    const e164 = persona.accountId !== input.speakerAccountId ? input.companionE164s[persona.accountId] : undefined;
    if (e164 && /^\+[1-9]\d{6,14}$/u.test(e164)) {
      out = out.replace(marker, `@${e164}`);
      wokeCompanion = true;
    } else {
      out = out.replace(marker, tagWord);
    }
  }
  const message = resolveGroupMemberMentions(out, input.members);
  const external = resolveAiMentions(message, input.peers ?? [], true, input.groupId, input.speakerAccountId);
  return { message: external.message, wokeCompanion: wokeCompanion || external.woke };
}

export interface LabChatterStateData {
  version: 1;
  lastActivityAt: number;
  nextEligibleAt: number;
  sentDateKey: string;
  sentCountToday: number;
  lastSpeakerId?: string;
  lastSceneId?: string;
}

function emptyChatterState(): LabChatterStateData {
  return {
    version: 1,
    lastActivityAt: 0,
    nextEligibleAt: 0,
    sentDateKey: '',
    sentCountToday: 0,
  };
}

export class LabChatterStateStore {
  constructor(private readonly filePath: string) {}

  read(): LabChatterStateData {
    try {
      const parsed = JSON.parse(readFileSync(this.filePath, 'utf8')) as Partial<LabChatterStateData>;
      return {
        version: 1,
        lastActivityAt: typeof parsed.lastActivityAt === 'number' && Number.isFinite(parsed.lastActivityAt) ? parsed.lastActivityAt : 0,
        nextEligibleAt: typeof parsed.nextEligibleAt === 'number' && Number.isFinite(parsed.nextEligibleAt) ? parsed.nextEligibleAt : 0,
        sentDateKey: typeof parsed.sentDateKey === 'string' ? parsed.sentDateKey : '',
        sentCountToday: typeof parsed.sentCountToday === 'number' && Number.isFinite(parsed.sentCountToday) && parsed.sentCountToday >= 0
          ? Math.floor(parsed.sentCountToday)
          : 0,
        ...(typeof parsed.lastSpeakerId === 'string' && parsed.lastSpeakerId ? { lastSpeakerId: parsed.lastSpeakerId } : {}),
        ...(typeof parsed.lastSceneId === 'string' && parsed.lastSceneId ? { lastSceneId: parsed.lastSceneId } : {}),
      };
    } catch {
      return emptyChatterState();
    }
  }

  write(state: LabChatterStateData): void {
    mkdirSync(dirname(this.filePath), { recursive: true });
    const tmp = `${this.filePath}.tmp-${process.pid}`;
    writeFileSync(tmp, JSON.stringify(state, null, 2) + '\n', { mode: 0o600 });
    renameSync(tmp, this.filePath);
  }
}

export interface LabChatterDeps {
  policy?: Partial<LabChatterPolicy>;
  stateStore?: LabChatterStateStore;
  now?: () => number;
  random?: () => number;
  readMainGroupId: () => Promise<string | undefined>;
  enabledSpeakers: () => LabPersona[];
  companionE164s: () => Promise<Record<string, string | undefined>>;
  groupMembers: (groupId: string) => GroupMemberMention[];
  peers?: (groupId: string, accountId: string) => Promise<GroupAi[]>;
  groupMemberNames: (groupId: string) => string[];
  recentStatuses?: () => PostedStatusRecord[];
  complete: Completer;
  generateImage?: ImageGenerator;
  directSenderFor?: (accountId: string) => WhatsAppDirectSender | undefined;
  send: (input: { groupId: string; speaker: LabPersona; message: string; idempotencyKey: string; image?: Buffer; nameCaption?: string }) => Promise<void>;
  markCompanionChain?: (groupId: string, depth: number) => void;
  log?: (message: string) => void;
}

export class LabChatterController {
  private readonly policy: LabChatterPolicy;
  private readonly now: () => number;
  private readonly random: () => number;
  private lastActivityAt = 0;
  private lastPersistedActivityAt = 0;
  private nextEligibleAt = 0;
  private sentDateKey = '';
  private sentCountToday = 0;
  private lastSpeakerId: string | undefined;
  private lastSceneId: string | undefined;

  constructor(private readonly deps: LabChatterDeps) {
    this.policy = { ...DEFAULT_LAB_CHATTER_POLICY, ...deps.policy };
    this.now = deps.now ?? (() => Date.now());
    this.random = deps.random ?? (() => Math.random());
    if (deps.stateStore) {
      const saved = deps.stateStore.read();
      this.lastActivityAt = saved.lastActivityAt;
      this.lastPersistedActivityAt = saved.lastActivityAt;
      this.nextEligibleAt = saved.nextEligibleAt;
      this.sentDateKey = saved.sentDateKey;
      this.sentCountToday = saved.sentCountToday;
      this.lastSpeakerId = saved.lastSpeakerId;
      this.lastSceneId = saved.lastSceneId;
    }
  }

  private persist(): void {
    if (!this.deps.stateStore) return;
    this.deps.stateStore.write({
      version: 1,
      lastActivityAt: this.lastActivityAt,
      nextEligibleAt: this.nextEligibleAt,
      sentDateKey: this.sentDateKey,
      sentCountToday: this.sentCountToday,
      ...(this.lastSpeakerId ? { lastSpeakerId: this.lastSpeakerId } : {}),
      ...(this.lastSceneId ? { lastSceneId: this.lastSceneId } : {}),
    });
    this.lastPersistedActivityAt = this.lastActivityAt;
  }

  noteGroupActivity(atMs = this.now()): void {
    if (atMs > this.lastActivityAt) {
      this.lastActivityAt = atMs;
      if (atMs - this.lastPersistedActivityAt >= 30_000) {
        this.persist();
      }
    }
  }

  private scheduleNextGap(fromMs: number): number {
    const span = Math.max(0, this.policy.maxGapMs - this.policy.minGapMs);
    const gap = this.policy.minGapMs + Math.round(this.random() * span);
    this.nextEligibleAt = fromMs + gap;
    return gap;
  }

  async tick(): Promise<{ action: 'sent' | 'skipped'; reason: string; speakerId?: string; sceneId?: string; withPhoto?: boolean }> {
    const nowMs = this.now();
    const clock = localClockParts(nowMs, this.policy.timezone);
    let dirty = this.lastActivityAt > this.lastPersistedActivityAt;
    if (this.sentDateKey !== clock.dateKey) {
      this.sentDateKey = clock.dateKey;
      this.sentCountToday = 0;
      dirty = true;
    }
    if (!isWithinActiveHours(clock, this.policy)) {
      if (dirty) this.persist();
      return { action: 'skipped', reason: 'outside_active_hours' };
    }
    if (this.sentCountToday >= this.policy.maxPerDay) {
      if (dirty) this.persist();
      return { action: 'skipped', reason: 'daily_cap_reached' };
    }
    if (this.nextEligibleAt === 0) {
      const gap = this.scheduleNextGap(nowMs);
      this.persist();
      this.deps.log?.(`lab chatter initial slot scheduled delay_ms=${gap}`);
      return { action: 'skipped', reason: 'initial_slot_scheduled' };
    }
    if (dirty) this.persist();
    if (nowMs < this.nextEligibleAt) {
      return { action: 'skipped', reason: 'waiting_for_next_slot' };
    }
    if (this.lastActivityAt > 0 && nowMs - this.lastActivityAt < this.policy.quietAfterActivityMs) {
      return { action: 'skipped', reason: 'group_recently_active' };
    }
    const groupId = await this.deps.readMainGroupId();
    if (!groupId || !/@g\.us$/u.test(groupId)) {
      return { action: 'skipped', reason: 'main_group_unavailable' };
    }
    const enabled = this.deps.enabledSpeakers();
    const speaker = pickLabSpeaker(enabled, this.lastSpeakerId, this.random);
    if (!speaker) {
      return { action: 'skipped', reason: 'no_enabled_speaker' };
    }
    const scene = pickLabScene(this.lastSceneId, this.random);
    const peers = await this.deps.peers?.(groupId, speaker.accountId) ?? [];
    const memberNames = this.deps.groupMemberNames(groupId);
    const otherSpeakers = enabled.filter((item) => item.id !== speaker.id);
    const recentStatuses = this.deps.recentStatuses?.() ?? [];
    const canAttachPhoto = Boolean(this.deps.generateImage && this.deps.directSenderFor?.(speaker.accountId));
    const wantPhoto = canAttachPhoto && this.random() < this.policy.photoProbability;
    const photoPerspective: 'pov' | 'character' | undefined = wantPhoto
      ? (this.random() < this.policy.povProbability ? 'pov' : 'character')
      : undefined;

    const prompt = buildLabChatterPrompt({
      speaker,
      scene,
      clock,
      otherSpeakers,
      memberNames,
      hasSaul: peers.some(peer => peer.id === 'saul' && peer.mention),
      recentStatuses,
      ...(photoPerspective ? { withPhoto: photoPerspective } : {}),
    });
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 45_000);
    let raw: string;
    try {
      raw = await this.deps.complete(prompt, controller.signal);
    } finally {
      clearTimeout(timeout);
    }

    let text: string | undefined;
    let imageBuf: Buffer | undefined;
    if (photoPerspective) {
      const parsed = parseChatterPhotoJson(raw);
      text = parsed?.text ? sanitizeChatterOutput(parsed.text) : sanitizeChatterOutput(raw);
      if (text && parsed?.imagePrompt?.trim() && this.deps.generateImage) {
        const imgAc = new AbortController();
        const imgTimer = setTimeout(() => imgAc.abort(), 120_000);
        try {
          imageBuf = await this.deps.generateImage(parsed.imagePrompt.trim(), imgAc.signal);
        } catch (error) {
          this.deps.log?.(`lab chatter image fallback to text speaker=${speaker.id} err=${error instanceof Error ? error.message : 'unknown'}`);
        } finally {
          clearTimeout(imgTimer);
        }
      }
    } else {
      text = sanitizeChatterOutput(raw);
    }

    if (!text) {
      const retryDelayMs = Math.min(10 * 60_000, this.policy.minGapMs);
      this.nextEligibleAt = nowMs + retryDelayMs;
      this.persist();
      this.deps.log?.(`lab chatter skipped reason=empty_or_invalid_output speaker=${speaker.id} scene=${scene.id} photo=${Boolean(photoPerspective)} retry_in_ms=${retryDelayMs}`);
      return { action: 'skipped', reason: 'empty_or_invalid_output' };
    }
    const companionE164s = await this.deps.companionE164s();
    const members = this.deps.groupMembers(groupId);
    const { message, wokeCompanion } = resolveChatterMentions({
      groupId, text,
      speakerAccountId: speaker.accountId,
      personas: enabled,
      companionE164s,
      peers: await this.deps.peers?.(groupId, speaker.accountId) ?? [],
      members,
    });
    if (wokeCompanion) {
      this.deps.markCompanionChain?.(groupId, 1);
    }
    const idempotencyKey = `lab-chatter:${groupId}:${clock.dateKey}:${this.sentCountToday + 1}:${speaker.id}`;
    // Keep the original names for photos when WhatsApp cannot map the phone tokens to group LIDs.
    await this.deps.send({ groupId, speaker, message, idempotencyKey, ...(imageBuf ? { image: imageBuf, nameCaption: text } : {}) });
    this.sentCountToday += 1;
    this.lastSpeakerId = speaker.id;
    this.lastSceneId = scene.id;
    this.lastActivityAt = nowMs;
    this.scheduleNextGap(nowMs);
    this.persist();
    this.deps.log?.(`lab chatter sent group=${groupId} speaker=${speaker.id} scene=${scene.id} photo=${Boolean(imageBuf)} woke_companion=${wokeCompanion}`);
    return { action: 'sent', reason: 'ok', speakerId: speaker.id, sceneId: scene.id, withPhoto: Boolean(imageBuf) };
  }
}

async function readWhatsAppAccountE164(accountId: string): Promise<string | undefined> {
  const stateDir = process.env.OPENCLAW_STATE_DIR?.trim() || '/home/node/.openclaw';
  const candidates = [
    `${stateDir}/credentials/whatsapp/${accountId}/creds.json`,
    `${stateDir}/whatsapp/${accountId}/creds.json`,
  ];
  for (const path of candidates) {
    try {
      const parsed = JSON.parse(await readFile(path, 'utf8')) as { me?: { id?: unknown } };
      const id = typeof parsed.me?.id === 'string' ? parsed.me.id : '';
      const digits = id.split(/[:@]/u)[0]?.replace(/^\+/u, '') ?? '';
      if (/^[1-9]\d{6,14}$/u.test(digits)) return `+${digits}`;
    } catch { /* try next path */ }
  }
  return undefined;
}

async function readMainGroupIdFromFile(path: string): Promise<string | undefined> {
  try {
    const raw = (await readFile(path, 'utf8')).trim();
    return /@g\.us$/u.test(raw) ? raw : undefined;
  } catch {
    return undefined;
  }
}

export function registerLabChatterService(api: OpenClawPluginApi, config: AmadeusConfig = configFor(api)): void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stopped = true;
  let cachedMainGroupId: string | undefined;
  const lifeStore = new LabLifeStateStore(config.labLifeStateFile);
  const chatterStateStore = new LabChatterStateStore(config.labChatterStateFile);

  const controller = new LabChatterController({
    policy: labChatterPolicyFromConfig(config),
    stateStore: chatterStateStore,
    readMainGroupId: async () => {
      cachedMainGroupId = await readMainGroupIdFromFile(config.labChatterGroupTargetFile);
      return cachedMainGroupId;
    },
    enabledSpeakers: () => discoverLabPersonas(api.config),
    companionE164s: async () => {
      const personas = discoverLabPersonas(api.config);
      const entries = await Promise.all(
        personas.map(async (speaker) => [speaker.accountId, await readWhatsAppAccountE164(speaker.accountId)] as const),
      );
      return Object.fromEntries(entries);
    },
    peers: (groupId, account) => groupAis(readExternalAis(config.externalAisFile), account, groupId),
    groupMembers: (groupId) => {
      try { return groupMemberWhatsAppMentions(config, groupId); } catch { return []; }
    },
    groupMemberNames: (groupId) => {
      try { return groupAddressing(config, groupId).map((r) => r.addressAs).filter(Boolean); } catch { return []; }
    },
    recentStatuses: () => lifeStore.recentStatuses(Date.now(), 12 * 60 * 60_000),
    complete: nineRouterCompleter(api.config, fetch, { temperature: 0.9, maxTokens: 1200 }),
    generateImage: nineRouterImageGenerator(api.config, fetch),
    directSenderFor: (accountId) => getWhatsAppDirectSender(accountId),
    send: async ({ groupId, speaker, message, idempotencyKey, image, nameCaption }) => {
      if (image) {
        const direct = getWhatsAppDirectSender(speaker.accountId);
        if (direct) {
          await direct.sendGroupImage(groupId, image, message, nameCaption);
          return;
        }
      }
      await (api.runtime.gateway as unknown as {
        request(method: string, params: Record<string, unknown>, options?: Record<string, unknown>): Promise<unknown>;
      }).request('send', {
        channel: 'whatsapp',
        agentId: speaker.agentId,
        to: groupId,
        accountId: speaker.accountId,
        message,
        idempotencyKey,
      }, { timeoutMs: 20_000 });
    },
    markCompanionChain: (groupId, depth) => {
      const store = ((globalThis as Record<string, unknown>).__amadeusCompanionChainV1 ??= new Map<string, number>()) as Map<string, number>;
      store.set(groupId, depth);
    },
    log: (message) => api.logger.info(`amadeus ${message}`),
  });

  api.on('before_dispatch', (event, hookContext) => {
    const conversationId = hookContext.conversationId ?? (event as { conversationId?: unknown }).conversationId;
    if (typeof conversationId === 'string' && cachedMainGroupId && conversationId === cachedMainGroupId) {
      controller.noteGroupActivity();
    }
  });

  api.registerService({
    id: 'amadeus-lab-chatter',
    async start() {
      if (config.labChatterMode !== 'deliver') {
        api.logger.info('amadeus lab chatter service is off');
        return;
      }
      cachedMainGroupId = await readMainGroupIdFromFile(config.labChatterGroupTargetFile);
      stopped = false;
      const pollMs = 5 * 60_000;
      const loop = async (): Promise<void> => {
        if (stopped) return;
        try {
          await controller.tick();
        } catch (error) {
          api.logger.warn(`amadeus lab chatter tick failed: ${error instanceof Error ? error.message : 'unknown'}`);
        }
        if (!stopped) {
          timer = setTimeout(() => { void loop(); }, pollMs);
          timer.unref?.();
        }
      };
      timer = setTimeout(() => { void loop(); }, 60_000);
      timer.unref?.();
    },
    stop() {
      stopped = true;
      if (timer) clearTimeout(timer);
      timer = undefined;
    },
  });
}
