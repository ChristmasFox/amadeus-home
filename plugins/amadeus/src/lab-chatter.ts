import { christmasDay, christmasDecor, christmasScene } from './lab-christmas.js';
import { artReviewer, StickerJokes } from './sticker-jokes.js';
import { allowsLabAutomation } from '@agent/identity';
import { groupAssociation, type Association, type Post } from './group-association.js';
import { LabEvents, eventRule, mainLabGroup } from './lab-events.js';
import {
  draftPhotoPost, generatePostImage, POST_IMAGE_STYLE, POST_VOICE, postProfile, postSoulReader, postView,
  type PostAuthor, type PostPerspective, type PostSoulReader,
} from './lab-post.js';
import { mainPublication, publishStickers } from './sticker-publication.js';
import { StickerAlbum } from './sticker-album.js';
import { mayuriStockPlanner } from './sticker-persona.js';
import { stockWorkshop, type StockGenerator } from './sticker-stock.js';
import { stickerSource } from './sticker.js';
import { randomUUID } from 'node:crypto';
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

export function buildLabChatterPrompt(input: {
  speaker: PostAuthor;
  clock: LocalClockParts;
  otherSpeakers: readonly LabPersona[];
  memberNames: readonly string[];
  hasSaul?: boolean;
  recentStatuses?: readonly PostedStatusRecord[];
  recentChatter?: readonly string[];
  withPhoto: PostPerspective;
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
    postProfile(input.speaker),
    '',
    `现在是本群「未来ガジェット研究所」的真实时间：${input.clock.label}（Asia/Shanghai）。给群里发条带图消息。`,
    `群里在线的实验室伙伴：${otherAis}。`,
    `本群成员（可直接用对应 @称呼 呼唤对方）：${members}。`,
    ...(input.hasSaul ? [saulHint] : []),
    ...(statusHint ? [statusHint] : []),
  ];
  lines.push(
    POST_VOICE,
    '按需 @，最多一人。',
    ...(input.recentChatter?.length ? ['近期冒泡（仅供避重）：' + JSON.stringify(input.recentChatter)] : []),
    '以发布者本人的口吻写，图文说同一件事。只输出 JSON。',
    postView(input.speaker, input.withPhoto),
    POST_IMAGE_STYLE,
    '{"text":"中文群消息","imagePrompt":"English 2011 Steins;Gate TV anime style illustration prompt matching the moment, character, place and time, low-saturation colors, soft slightly overexposed lighting, no text or watermark"}',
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

function parseChatterPhotoJson(raw: string): { text?: string; imagePrompt?: string; event?: unknown } | undefined {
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
  recent?: Array<{ text: string; christmasStage?: number; memoryHash?: string }>;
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
        recent: Array.isArray(parsed.recent) ? parsed.recent.filter(x => typeof x?.text === 'string').slice(-10) : [],
        lastActivityAt: typeof parsed.lastActivityAt === 'number' && Number.isFinite(parsed.lastActivityAt) ? parsed.lastActivityAt : 0,
        nextEligibleAt: typeof parsed.nextEligibleAt === 'number' && Number.isFinite(parsed.nextEligibleAt) ? parsed.nextEligibleAt : 0,
        sentDateKey: typeof parsed.sentDateKey === 'string' ? parsed.sentDateKey : '',
        sentCountToday: typeof parsed.sentCountToday === 'number' && Number.isFinite(parsed.sentCountToday) && parsed.sentCountToday >= 0
          ? Math.floor(parsed.sentCountToday)
          : 0,
        ...(typeof parsed.lastSpeakerId === 'string' && parsed.lastSpeakerId ? { lastSpeakerId: parsed.lastSpeakerId } : {}),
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
  readSoul: PostSoulReader;
  companionE164s: () => Promise<Record<string, string | undefined>>;
  groupMembers: (groupId: string) => GroupMemberMention[];
  peers?: (groupId: string, accountId: string) => Promise<GroupAi[]>;
  groupMemberNames: (groupId: string) => string[];
  events?: (group: string) => Pick<LabEvents, 'render' | 'apply'>;
  stockSource?: StockGenerator;
  reviewArt?: ReturnType<typeof artReviewer>;
  shareStock?: (group: string, day: string, current: () => boolean) => Promise<void>;
  stockPlanner?: (group: string, day: string, names: string[]) => Completer;
  stickerAlbum?: (group: string) => StickerAlbum;
  background?: (post: Post, now: number, exclude: string[]) => Promise<Association | undefined>;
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
    });
    this.lastPersistedActivityAt = this.lastActivityAt;
  }

  readonly jokes = new StickerJokes();

  noteGroupActivity(atMs = this.now()): void {
    if (atMs > this.lastActivityAt) {
      this.lastActivityAt = atMs;
      if (atMs - this.lastPersistedActivityAt >= 30_000) {
        this.persist();
      }
    }
  }

  private scheduleNextGap(fromMs: number, policy: LabChatterPolicy): number {
    const span = Math.max(0, policy.maxGapMs - policy.minGapMs);
    const gap = policy.minGapMs + Math.round(this.random() * span);
    this.nextEligibleAt = fromMs + gap;
    return gap;
  }

  private stocking = false;

  async stock(group: string, current: () => boolean) {
    const { stockSource, stickerAlbum } = this.deps;
    if (this.stocking || !stockSource || !stickerAlbum || !group.endsWith('@g.us') || !allowsLabAutomation(group)) return;
    const clock = localClockParts(this.now(), this.policy.timezone);
    const ready = (starting = true) => {
      const now = this.now();
      const local = localClockParts(now, this.policy.timezone);
      const persona = this.deps.enabledSpeakers().find(speaker => speaker.id === 'mayuri');
      return current() && local.dateKey === clock.dateKey && isWithinActiveHours(local, this.policy)
        && (!starting || !this.lastActivityAt || now - this.lastActivityAt >= 180_000)
        && !!persona && !!this.deps.directSenderFor(persona.accountId);
    };
    if (!ready()) return;
    this.stocking = true;
    try {
      const names = this.deps.groupMemberNames(group);
      await stockWorkshop({
        album: stickerAlbum(group), day: clock.dateKey, ready, now: this.now, random: this.random,
        review: this.deps.reviewArt ?? (async () => undefined),
        names, jokes: this.jokes.recent(group, names, this.now()),
        complete: this.deps.stockPlanner?.(group, clock.dateKey, names) ?? this.deps.complete,
        generate: stockSource, log: msg => this.deps.log?.(msg),
      });
      if (this.deps.shareStock && ready()) await this.deps.shareStock(group, clock.dateKey, () => ready(false));
    } finally {
      this.stocking = false;
    }
  }

  async tick(): Promise<{ action: 'sent' | 'skipped'; reason: string; speakerId?: string; withPhoto?: boolean }> {
    const nowMs = this.now();
    const clock = localClockParts(nowMs, this.policy.timezone);
    const festive = clock.dateKey === christmasDay;
    const policy = festive ? {
      ...this.policy, minGapMs: 80 * 60_000, maxGapMs: 115 * 60_000, maxPerDay: 8, povProbability: 0.4,
    } : this.policy;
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
    if (this.sentCountToday >= policy.maxPerDay) {
      if (dirty) this.persist();
      return { action: 'skipped', reason: 'daily_cap_reached' };
    }
    if (this.nextEligibleAt === 0) {
      const gap = this.scheduleNextGap(nowMs, policy);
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
    if (!groupId || !allowsLabAutomation(groupId) || !/@g\.us$/u.test(groupId)) {
      return { action: 'skipped', reason: 'main_group_unavailable' };
    }
    const enabled = this.deps.enabledSpeakers();
    const speaker = pickLabSpeaker(enabled, this.lastSpeakerId, this.random);
    if (!speaker) {
      return { action: 'skipped', reason: 'no_enabled_speaker' };
    }
    if (!this.deps.directSenderFor(speaker.accountId)) return { action: 'skipped', reason: 'sender_unavailable' };
    const soul = await this.deps.readSoul(speaker.agentId);
    if (!soul) {
      this.deps.log?.(`lab chatter skipped reason=persona_unavailable speaker=${speaker.id}`);
      return { action: 'skipped', reason: 'persona_unavailable' };
    }
    const author = { ...speaker, soul };
    const events = this.deps.events?.(groupId);
    const context = events?.render(nowMs);
    const memberNames = this.deps.groupMemberNames(groupId);
    const peers = await this.deps.peers?.(groupId, speaker.accountId) ?? [];
    const otherSpeakers = enabled.filter((item) => item.id !== speaker.id);
    const recentStatuses = this.deps.recentStatuses?.() ?? [];
    const photoPerspective = this.random() < policy.povProbability ? 'pov' : 'character';
    let prompt = buildLabChatterPrompt({
      speaker: author,
      clock,
      otherSpeakers,
      memberNames,
      hasSaul: peers.some(peer => peer.id === 'saul' && peer.mention),
      recentStatuses,
      withPhoto: photoPerspective,
      recentChatter: this.recent.map(x => x.text),
    });
    if (events) {
      prompt += '\n' + eventRule + '\n' + context +
        '\n偶尔可在上述 JSON 另加 event 字段，独立于图文，允许静默进展，不必每次推进。' +
        '格式 {"change":{"action":"start","title":"短标题"},"text":"事件摘要"}。推进或结束时 change 用 {"action":"advance 或 end","token":"原样复制"}。start 或 advance 可选填 durationHours 指定剩余时间。';
    }
    const previous = this.sentCountToday ? this.recent.at(-1)?.christmasStage : undefined;
    const scene = festive ? christmasScene(clock.hour, this.sentCountToday, Number.isSafeInteger(previous) ? previous : undefined) : undefined;
    if (scene) prompt += '\n' + scene.prompt;
    const recent = [...this.recent.map(x => x.text), ...recentStatuses.map(s => s.caption)];
    const background = speaker.agentId === 'main' && !scene
      ? await this.deps.background?.({
          mode: 'post', group: groupId, account: speaker.accountId, clock: clock.label,
          recent, ...(context ? { scene: context } : {}),
        }, nowMs, this.recent.flatMap(item => item.memoryHash ? [item.memoryHash] : [])).catch(() => undefined)
      : undefined;
    if (background) prompt += '\n' + background.hint;
    const draft = await draftPhotoPost(prompt, recent, this.deps.complete, raw => {
      const parsed = parseChatterPhotoJson(raw);
      const caption = typeof parsed?.text === 'string' ? sanitizeChatterOutput(parsed.text) : undefined;
      return caption ? { ...parsed, caption } : undefined;
    });
    const event = draft?.event;
    const recordEvent = () => {
      if (events && event && typeof event === 'object' && 'change' in event && 'text' in event) {
        events.apply(event.change, event.text, this.now());
      }
    };
    if (background && !await background.current()) return { action: 'skipped', reason: 'memory_changed' };
    if (!festive && !background) recordEvent();
    const image = draft && await generatePostImage(this.deps.generateImage,
      { author, perspective: photoPerspective, imagePrompt: festive ? christmasDecor + draft.imagePrompt : draft.imagePrompt },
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
    if (groupId !== await this.deps.readMainGroupId() || !allowsLabAutomation(groupId)) {
      return { action: 'skipped', reason: 'main_group_unavailable' };
    }
    if (background && !await background.current()) return { action: 'skipped', reason: 'memory_changed' };
    await sender.sendGroupImage(groupId, image, message, text);
    if (festive && !background) recordEvent();
    if (wokeCompanion) this.deps.markCompanionChain?.(groupId, 1);
    this.recent = [...this.recent, {
      ...(scene && { christmasStage: scene.stage }),
      ...(background && { memoryHash: background.hash }),
      text: text.replace(/@[^\s，。！？、]+/gu, '@群友'),
    }].slice(-10);
    this.sentCountToday += 1;
    this.lastSpeakerId = speaker.id;
    this.lastActivityAt = readyAt;
    this.scheduleNextGap(readyAt, policy);
    this.persist();
    this.deps.log?.(`lab chatter sent group=${groupId} speaker=${speaker.id} photo=true woke_companion=${wokeCompanion}`);
    return { action: 'sent', reason: 'ok', speakerId: speaker.id, withPhoto: true };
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

export function registerLabChatterService(api: OpenClawPluginApi, config: AmadeusConfig = configFor(api)): void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stopped = true;
  const lifeStore = new LabLifeStateStore(config.labLifeStateFile);
  let main: string | undefined;
  let controller: LabChatterController | undefined;
  const deps: LabChatterDeps = {
    shareStock: async (group, day, current) => {
      const result = await publishStickers(mainPublication(api, group, day, current));
      if (result) api.logger.info('amadeus daily sticker pack and caption accepted device_ack=' + result.delivered);
    },
    background: (post, now, exclude) => groupAssociation(api, config, post, now, exclude),
    stateStore: new LabChatterStateStore(config.labChatterStateFile),
    readMainGroupId: async () => main,
    policy: labChatterPolicyFromConfig(config),
    enabledSpeakers: () => discoverLabPersonas(api.config),
    readSoul: postSoulReader(api),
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
    reviewArt: artReviewer(api.config),
    stockPlanner: (group, day, names) => mayuriStockPlanner(api, lifeStore, group, day, names,
      () => new LabEvents(config.labLifeStateFile, group).render()),
    stockSource: (prompt, motion, { quality, keepBackground, embedded }) => stickerSource(api,
      { action: motion ? 'animate' : 'create', prompt, quality, keepBackground }, randomUUID(), undefined, embedded),
    stickerAlbum: group => new StickerAlbum(config.labLifeStateFile, group),
    events: group => new LabEvents(config.labLifeStateFile, group),
    recentStatuses: () => lifeStore.recentStatuses(Date.now(), 12 * 60 * 60_000),
    complete: nineRouterCompleter(api.config, fetch, { temperature: 0.9, maxTokens: 1200 }),
    generateImage: nineRouterImageGenerator(api.config, fetch),
    directSenderFor: (accountId) => getWhatsAppDirectSender(accountId),
    markCompanionChain: (groupId, depth) => {
      const store = ((globalThis as Record<string, unknown>).__amadeusCompanionChainV1 ??= new Map<string, number>()) as Map<string, number>;
      store.set(groupId, depth);
    },
    log: (message) => api.logger.info(`amadeus ${message}`),
  };

  function refreshMain() {
    const next = mainLabGroup(config.labChatterGroupTargetFile);
    if (next !== main) controller?.jokes.clear();
    main = next;
  }

  api.on('before_dispatch', (event, hookContext) => {
    const conversationId = hookContext.conversationId ?? (event as { conversationId?: unknown }).conversationId;
    if (main && conversationId === main) {
      controller?.noteGroupActivity();
      if (allowsLabAutomation(main) && event.isGroup && hookContext.channelId === 'whatsapp' &&
          hookContext.accountId === 'secondary' && !event.replyToId && !event.replyToBody &&
          hookContext.sessionKey?.startsWith('agent:main:whatsapp:group:' + main)) {
        const native = (event as { amadeusHabitatNative?: Parameters<StickerJokes['note']>[1] }).amadeusHabitatNative;
        if (controller && deps.reviewArt) {
          void controller.jokes.note(main, native, Date.now(), deps.groupMemberNames(main), deps.reviewArt)
            .catch(() => api.logger.warn('amadeus sticker inspiration review unavailable'));
        }
      }
    }
  });

  api.registerService({
    id: 'amadeus-lab-chatter',
    async start() {
      if (config.labChatterMode !== 'deliver') {
        api.logger.info('amadeus lab chatter service is off');
        return;
      }
      refreshMain();
      controller = new LabChatterController(deps);
      stopped = false;
      const pollMs = 5 * 60_000;
      const loop = async (): Promise<void> => {
        if (stopped) return;
        refreshMain();
        try {
          if (main) await controller?.tick();
        } catch (error) {
          api.logger.warn(`amadeus lab chatter tick failed: ${error instanceof Error ? error.message : 'unknown'}`);
        }
        const group = main;
        const owner = controller;
        if (group && owner && !stopped) {
          void owner.stock(group, () => !stopped && controller === owner && main === group)
            .catch(() => api.logger.warn('amadeus sticker stock batch failed'));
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
      controller?.jokes.clear();
      controller = undefined;
      if (timer) clearTimeout(timer);
      timer = undefined;
    },
  });
}
