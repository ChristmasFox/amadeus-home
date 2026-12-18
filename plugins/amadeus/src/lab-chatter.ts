import { draftPhotoPost, generatePostImage, POST_VOICE } from './lab-post.js';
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
  { id: 'future-gadget-lab', title: '研究所日常', direction: '拿一个刚试过的点子给大家看，讲一个不太方便的地方。' },
  { id: 'worldline-observation', title: '街头观察', direction: '拍一个路过时让你停下来的细节。你多看了一眼的原因是什么？' },
  { id: 'fourth-wall-break', title: '打破第四面墙', direction: '从相机或聊天界面的一个小毛病聊起，别拿群里安静开场。' },
  { id: 'pull-member-banter', title: '拿不定主意', direction: '把两个真实可见的选择拍在一起，讲讲自己偏向哪边。' },
  { id: 'steins-gate-skit', title: '研究所伙伴', direction: '从伙伴的小习惯写一句很熟的人才懂的吐槽，给对方留点面子。' },
  { id: 'music', title: '最近在听', direction: '听到某段旋律时正在干什么？可以只聊你反复听的那个地方。' },
  { id: 'match', title: '游戏散场', direction: '刚放下手柄，聊一个让你还想再开一局的操作。' },
  { id: 'detour', title: '绕路', direction: '想走一条平时不走的路，分享一个想再去的地点。' },
  { id: 'taste', title: '口味偏好', direction: '说一种你很坚持、别人可能不太理解的吃法。' },
  { id: 'weekend', title: '下次一起', direction: '看到适合一起体验的活动，提个轻松的邀请，不替别人安排时间。' },
  { id: 'practice', title: '练习中', direction: '晒一下刚开始学的爱好，进度可以很小。' },
  { id: 'reading', title: '刚读到这里', direction: '书或漫画翻到一半，聊一个让你想暂停的选择，不引用原文。' },
  { id: 'nostalgia', title: '旧物', direction: '翻出一样舍不得换的旧东西，随口说它好用在哪。' },
  { id: 'room', title: '换个位置', direction: '试着换个角落坐一会儿，聊聊新的视野或感受。' },
  { id: 'sports', title: '动一动', direction: '散步、打球或骑车休息的间隙，随手发张现场照。' },
  { id: 'colour', title: '配色', direction: '看到一个特别合你心意的颜色搭配，想拿来用在哪里？' },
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
  recentIds: readonly string[] = [],
): LabChatterScene {
  const pool = LAB_CHATTER_SCENES.filter(scene => scene.id !== lastSceneId && !recentIds.includes(scene.id));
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
  recentChatter?: readonly string[];
  withPhoto: 'pov' | 'character';
}): string {
  const otherAis = input.otherSpeakers.length
    ? input.otherSpeakers.map((s) => `${s.displayName}（可用 ${s.mentionTag}）`).join('、')
    : '暂无其他在线 AI 伙伴';
  const members = input.memberNames.length
    ? input.memberNames.map((name) => `@${name}`).join('、')
    : '群里的大家';
  const statusHint = input.recentStatuses?.length
    ? `近期公开动态（只用来避开相同话题）：${input.recentStatuses.slice(-3).map((s) => `${s.displayName}「${s.caption}」`).join('；')}。`
    : undefined;
  const lines = [
    input.speaker.personaHint,
    '',
    `现在是主群「未来ガジェット研究所」的真实时间：${input.clock.label}（Asia/Shanghai）。你想把手头一件事分享给熟人。`,
    `群里在线的实验室伙伴：${otherAis}。`,
    `本群成员（可直接用对应 @称呼 呼唤对方）：${members}。`,
    ...(input.hasSaul ? [saulHint] : []),
    ...(statusHint ? [statusHint] : []),
    '',
    `本次场景灵感【${input.scene.title}】：${input.scene.direction}`,
    '',
  ];
  const view = input.withPhoto === 'pov' ? '本人随手拍的第一视角，不出现本人正脸' : '本人自然出镜的抓拍';
  lines.push(
    POST_VOICE,
    '场景只给方向，自己想一个这会儿会发生的小事。可以发一句感想就停，不必每次提问、点名或者叫人出来。最多 @ 一人。',
    '近期冒泡只供避重，换话题也换句式：' + JSON.stringify(input.recentChatter ?? []),
    '图文说同一件事，图片视角：' + view + '。只输出 JSON，不带旁白、角色名前缀或 [react:...]。',
    '{"text":"发给群友的中文短消息","imagePrompt":"English anime visual novel illustration prompt matching the moment, character, place and time, no text or watermark"}',
  );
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
  recent?: Array<{ scene: string; text: string }>;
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
        recent: Array.isArray(parsed.recent) ? parsed.recent.filter(x => typeof x?.scene === 'string' && typeof x.text === 'string').slice(-10) : [],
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
  generateImage: ImageGenerator;
  directSenderFor: (accountId: string) => WhatsAppDirectSender | undefined;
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
  private recent: NonNullable<LabChatterStateData['recent']> = [];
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
      this.recent = saved.recent ?? [];
    }
  }

  private persist(): void {
    if (!this.deps.stateStore) return;
    this.deps.stateStore.write({
      version: 1,
      recent: this.recent,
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
    const scene = pickLabScene(this.lastSceneId, this.random, this.recent.map(x => x.scene));
    const peers = await this.deps.peers?.(groupId, speaker.accountId) ?? [];
    const memberNames = this.deps.groupMemberNames(groupId);
    const otherSpeakers = enabled.filter((item) => item.id !== speaker.id);
    const recentStatuses = this.deps.recentStatuses?.() ?? [];
    if (!this.deps.directSenderFor(speaker.accountId)) return { action: 'skipped', reason: 'sender_unavailable' };
    const photoPerspective = this.random() < this.policy.povProbability ? 'pov' : 'character';
    const prompt = buildLabChatterPrompt({
      speaker,
      scene,
      clock,
      otherSpeakers,
      memberNames,
      hasSaul: peers.some(peer => peer.id === 'saul' && peer.mention),
      recentStatuses,
      withPhoto: photoPerspective,
      recentChatter: this.recent.map(x => x.text),
    });
    const recent = [...this.recent.map(x => x.text), ...recentStatuses.map(s => s.caption)];
    const draft = await draftPhotoPost(prompt, recent, this.deps.complete, raw => {
      const parsed = parseChatterPhotoJson(raw);
      const caption = typeof parsed?.text === 'string' ? sanitizeChatterOutput(parsed.text) : undefined;
      return caption ? { ...parsed, caption } : undefined;
    });
    const image = draft && await generatePostImage(this.deps.generateImage, draft.imagePrompt,
      line => this.deps.log?.(`lab chatter ${line} speaker=${speaker.id}`));
    if (!draft || !image) {
      const reason = draft ? 'image_unavailable' : 'empty_or_invalid_output';
      this.nextEligibleAt = this.now() + Math.min(10 * 60_000, this.policy.minGapMs);
      this.persist();
      this.deps.log?.(`lab chatter skipped reason=${reason} speaker=${speaker.id}`);
      return { action: 'skipped', reason };
    }
    const readyAt = this.now();
    if (!isWithinActiveHours(localClockParts(readyAt, this.policy.timezone), this.policy)) return { action: 'skipped', reason: 'outside_active_hours' };
    if (this.lastActivityAt && readyAt - this.lastActivityAt < this.policy.quietAfterActivityMs) return { action: 'skipped', reason: 'group_recently_active' };
    const sender = this.deps.directSenderFor(speaker.accountId);
    if (!sender) return { action: 'skipped', reason: 'sender_unavailable' };
    const text = draft.caption;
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
    await sender.sendGroupImage(groupId, image, message, text);
    if (wokeCompanion) this.deps.markCompanionChain?.(groupId, 1);
    this.recent = [...this.recent, { scene: scene.id, text: text.replace(/@[^\s，。！？、]+/gu, '@群友') }].slice(-10);
    this.sentCountToday += 1;
    this.lastSpeakerId = speaker.id;
    this.lastSceneId = scene.id;
    this.lastActivityAt = readyAt;
    this.scheduleNextGap(readyAt);
    this.persist();
    this.deps.log?.(`lab chatter sent group=${groupId} speaker=${speaker.id} scene=${scene.id} photo=true woke_companion=${wokeCompanion}`);
    return { action: 'sent', reason: 'ok', speakerId: speaker.id, sceneId: scene.id, withPhoto: true };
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
