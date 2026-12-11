import { readFile } from 'node:fs/promises';
import type { OpenClawPluginApi } from 'openclaw/plugin-sdk/core';
import { configFor, type AmadeusConfig } from './config.js';
import { nineRouterCompleter, type Completer } from './dm-digest.js';
import { groupMemberWhatsAppMentions, type GroupMemberMention } from './identity.js';
import { localClockParts, type LocalClockParts } from './lab-chatter.js';
import { LabLifeStateStore, STATUS_EVENT_HISTORY_MS, type DailyPersonaState, type PostedStatusRecord } from './lab-life-state.js';
import { pickLabStatusEvent, type LabStatusEvent } from './lab-status-events.js';
import {
  discoverLabPersonas,
  getWhatsAppDirectSender,
  nineRouterImageGenerator,
  type ImageGenerator,
  type LabPersona,
  type WhatsAppDirectSender,
} from './lab-personas.js';

export interface LabStatusPolicy {
  timezone: string;
  activeStartHour: number;
  activeStartMinute: number;
  activeEndHour: number;
  activeEndMinute: number;
  minGapMs: number;
  maxGapMs: number;
  maxPerAgentPerDay: number;
  povProbability: number;
}

export const DEFAULT_LAB_STATUS_POLICY: LabStatusPolicy = {
  timezone: 'Asia/Shanghai',
  activeStartHour: 9,
  activeStartMinute: 30,
  activeEndHour: 23,
  activeEndMinute: 0,
  minGapMs: 120 * 60_000, // 2h between Lab statuses
  maxGapMs: 240 * 60_000, // 4h between Lab statuses
  maxPerAgentPerDay: 2,
  povProbability: 0.7,
};

function withinStatusWindow(clock: LocalClockParts, policy: LabStatusPolicy): boolean {
  const mins = clock.hour * 60 + clock.minute;
  const start = policy.activeStartHour * 60 + policy.activeStartMinute;
  const end = policy.activeEndHour * 60 + policy.activeEndMinute;
  return mins >= start && mins <= end;
}

function parseJsonBlock<T>(raw: string): T | undefined {
  const cleaned = raw.replace(/^```(?:json)?\s*|\s*```$/gu, '').trim();
  const match = /\{[\s\S]*\}/u.exec(cleaned);
  if (!match) return undefined;
  try {
    return JSON.parse(match[0]) as T;
  } catch {
    return undefined;
  }
}

export function buildDailyLifeStatePrompt(persona: LabPersona, clock: LocalClockParts): string {
  return [
    persona.personaHint,
    '',
    `今天是 ${clock.dateKey}（${clock.weekday}，Asia/Shanghai）。请为自己设定今天的公开日常状态（绝对不要涉及任何私人聊天隐私）。`,
    '只返回一个 JSON 对象，字段如下：',
    '{"mood":"简短中文心情，15字以内","currentActivity":"今天主要在研究/折腾/忙什么，25字以内","scheduleHint":"上午/下午/晚上的简短节奏，35字以内"}',
  ].join('\n');
}

export function buildStatusPostPrompt(input: {
  persona: LabPersona;
  daily: DailyPersonaState;
  clock: LocalClockParts;
  perspective: 'pov' | 'character';
  event: LabStatusEvent;
  recentPosts: readonly PostedStatusRecord[];
}): string {
  const visualDirection = input.perspective === 'pov'
    ? '第一人称视角生活照，像是本人随手拍的眼前画面，不出现本人正脸'
    : '本人在事件现场自然出镜，抓拍当时的动作和神情';
  const recentPosts = input.recentPosts.slice(-6).map(({ caption, imageSummary }) => ({ caption, imageSummary }));
  return [
    input.persona.personaHint,
    '',
    `现在是 ${input.clock.label}（Asia/Shanghai）。`,
    `今天的心情是「${input.daily.mood}」，原本在忙「${input.daily.currentActivity}」，这些只作背景。`,
    `这条 WhatsApp 动态要写的虚构日常事件：${input.event.scene}`,
    '保留事件里发生的变化或被你注意到的细节。用你的语气挑一个具体瞬间随手说一句，可以是意外、好笑、得意或安静的观察。口头禅只在这个场景自然时用。只用虚构的公开日常，不引用私人聊天。',
    `配图视角：${visualDirection}。配图要和文案讲同一件事，拍下有辨识度的动作、物件或结果。光线和构图跟着地点、时段和动作走。`,
    ...(recentPosts.length ? [
      `近期已发动态（仅作为避重参考）：${JSON.stringify(recentPosts)}`,
      '换一个拍摄主体、场面和文案写法，避免改写最近的动态。',
    ] : []),
    '',
    '只返回一个 JSON 对象，不要附加任何解释或代码块标记：',
    '{',
    '  "caption": "配图的一句简短中文朋友圈/动态碎碎念（10~45字，自然像活人，不要[react:...]标签或旁白）",',
    '  "imageSummary": "一句话中文概括这张图画了什么（供你自己事后记得发过什么图，25字以内）",',
    '  "imagePrompt": "English anime visual novel style illustration prompt in Steins;Gate aesthetic (detailed lighting, candid everyday atmosphere, no text or watermark)"',
    '}',
  ].join('\n');
}

export function buildStatusJidList(input: {
  members: readonly GroupMemberMention[];
  ownerTarget?: string | undefined;
  selfJid?: string | undefined;
}): string[] {
  const jids = new Set<string>();
  for (const member of input.members) {
    const digits = member.e164.replace(/\D/gu, '');
    if (/^[1-9]\d{6,14}$/u.test(digits)) jids.add(`${digits}@s.whatsapp.net`);
  }
  if (input.ownerTarget) {
    const digits = input.ownerTarget.replace(/^whatsapp:/iu, '').replace(/\D/gu, '');
    if (/^[1-9]\d{6,14}$/u.test(digits)) jids.add(`${digits}@s.whatsapp.net`);
  }
  if (input.selfJid && /@s\.whatsapp\.net$/u.test(input.selfJid)) {
    jids.add(input.selfJid);
  }
  return [...jids];
}

export interface LabStatusDeps {
  policy?: Partial<LabStatusPolicy>;
  now?: () => number;
  random?: () => number;
  store: LabLifeStateStore;
  discoverPersonas: () => LabPersona[];
  readMainGroupId: () => Promise<string | undefined>;
  readOwnerTarget: () => Promise<string | undefined>;
  groupMembers: (groupId: string) => GroupMemberMention[];
  senderFor: (accountId: string) => WhatsAppDirectSender | undefined;
  complete: Completer;
  generateImage: ImageGenerator;
  log?: (message: string) => void;
}

export class LabStatusController {
  private readonly policy: LabStatusPolicy;
  private readonly now: () => number;
  private readonly random: () => number;
  private nextEligibleAt = 0;
  private lastAgentId: string | undefined;

  constructor(private readonly deps: LabStatusDeps) {
    this.policy = { ...DEFAULT_LAB_STATUS_POLICY, ...deps.policy };
    this.now = deps.now ?? (() => Date.now());
    this.random = deps.random ?? (() => Math.random());
  }

  private scheduleNextGap(fromMs: number): void {
    const span = Math.max(0, this.policy.maxGapMs - this.policy.minGapMs);
    this.nextEligibleAt = fromMs + this.policy.minGapMs + Math.round(this.random() * span);
  }

  private async ensureDailyState(persona: LabPersona, clock: LocalClockParts, nowMs: number): Promise<DailyPersonaState> {
    const existing = this.deps.store.getDaily(persona.agentId, clock.dateKey, nowMs);
    if (existing) return existing;
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), 45_000);
    try {
      const raw = await this.deps.complete(buildDailyLifeStatePrompt(persona, clock), ac.signal);
      const parsed = parseJsonBlock<{ mood?: string; currentActivity?: string; scheduleHint?: string }>(raw);
      const daily: DailyPersonaState = {
        dateKey: clock.dateKey,
        mood: parsed?.mood?.trim() || '还不错，有点小期待',
        currentActivity: parsed?.currentActivity?.trim() || '在研究所捣鼓日常实验和闲聊',
        scheduleHint: parsed?.scheduleHint?.trim() || '白天按节奏忙活，傍晚放松一下',
      };
      this.deps.store.setDaily(persona.agentId, daily, nowMs);
      return daily;
    } finally {
      clearTimeout(timer);
    }
  }

  async postForPersona(persona: LabPersona, nowMs = this.now()): Promise<{ ok: boolean; reason: string; id?: string; caption?: string }> {
    const sender = this.deps.senderFor(persona.accountId);
    if (!sender) return { ok: false, reason: 'sender_unavailable' };
    const mainGroupId = await this.deps.readMainGroupId();
    const members = mainGroupId ? this.deps.groupMembers(mainGroupId) : [];
    const ownerTarget = await this.deps.readOwnerTarget();
    const statusJidList = buildStatusJidList({ members, ownerTarget, selfJid: sender.selfJid() });
    if (!statusJidList.length) return { ok: false, reason: 'no_status_audience' };

    const clock = localClockParts(nowMs, this.policy.timezone);
    const daily = await this.ensureDailyState(persona, clock, nowMs);
    const perspective: 'pov' | 'character' = this.random() < this.policy.povProbability ? 'pov' : 'character';

    const history = this.deps.store.recentStatuses(nowMs, STATUS_EVENT_HISTORY_MS);
    const event = pickLabStatusEvent(history, this.random);

    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), 45_000);
    let raw: string;
    try {
      raw = await this.deps.complete(buildStatusPostPrompt({ persona, daily, clock, perspective, event, recentPosts: history }), ac.signal);
    } finally {
      clearTimeout(timer);
    }
    const parsed = parseJsonBlock<{ caption?: string; imageSummary?: string; imagePrompt?: string }>(raw);
    const caption = parsed?.caption?.replace(/\[react:[^\]]*\]/giu, '').trim();
    if (!caption) return { ok: false, reason: 'empty_caption' };

    let imageBuf: Buffer | undefined;
    const imagePrompt = parsed?.imagePrompt?.trim();
    if (imagePrompt) {
      const imgAc = new AbortController();
      const imgTimer = setTimeout(() => imgAc.abort(), 120_000);
      try {
        imageBuf = await this.deps.generateImage(imagePrompt, imgAc.signal);
      } catch (error) {
        this.deps.log?.(`lab status image fallback to text agent=${persona.agentId} err=${error instanceof Error ? error.message : 'unknown'}`);
      } finally {
        clearTimeout(imgTimer);
      }
    }

    const content = imageBuf
      ? { image: imageBuf, mimetype: 'image/png', caption }
      : { text: caption, backgroundColor: '#1f2937', font: 1 };
    const result = await sender.sendStatus(content, statusJidList);
    const id = result?.key?.id ?? `status-${nowMs}`;
    this.deps.store.recordStatus({
      id,
      agentId: persona.agentId,
      accountId: persona.accountId,
      displayName: persona.displayName,
      postedAt: nowMs,
      caption,
      eventId: event.id,
      eventCategory: event.category,
      ...(imageBuf && parsed?.imageSummary?.trim() ? { imageSummary: parsed.imageSummary.trim() } : {}),
      perspective: imageBuf ? perspective : 'text',
    }, nowMs);
    this.deps.log?.(`lab status posted agent=${persona.agentId} perspective=${imageBuf ? perspective : 'text'} audience=${statusJidList.length} id=${id}`);
    return { ok: true, reason: 'ok', id, caption };
  }

  async tick(): Promise<{ action: 'sent' | 'skipped'; reason: string; agentId?: string }> {
    const nowMs = this.now();
    const clock = localClockParts(nowMs, this.policy.timezone);
    if (!withinStatusWindow(clock, this.policy)) {
      return { action: 'skipped', reason: 'outside_active_hours' };
    }
    if (this.nextEligibleAt === 0) {
      const warmup = Math.round(this.policy.minGapMs * (0.2 + this.random() * 0.4));
      this.nextEligibleAt = nowMs + warmup;
      return { action: 'skipped', reason: 'initial_warmup_scheduled' };
    }
    if (nowMs < this.nextEligibleAt) {
      return { action: 'skipped', reason: 'waiting_for_next_slot' };
    }
    const personas = this.deps.discoverPersonas().filter((p) => Boolean(this.deps.senderFor(p.accountId)));
    if (!personas.length) return { action: 'skipped', reason: 'no_ready_persona' };

    const todayStatuses = this.deps.store.recentStatuses(nowMs).filter((s) => localClockParts(s.postedAt, this.policy.timezone).dateKey === clock.dateKey);
    const eligible = personas.filter((p) => {
      const count = todayStatuses.filter((s) => s.agentId === p.agentId).length;
      return count < this.policy.maxPerAgentPerDay;
    });
    if (!eligible.length) return { action: 'skipped', reason: 'daily_cap_reached' };

    const pool = eligible.length > 1 && this.lastAgentId
      ? eligible.filter((p) => p.agentId !== this.lastAgentId)
      : eligible;
    const chosen = pool[Math.min(pool.length - 1, Math.floor(this.random() * pool.length))]!;
    const res = await this.postForPersona(chosen, nowMs);
    this.scheduleNextGap(nowMs);
    if (!res.ok) return { action: 'skipped', reason: res.reason, agentId: chosen.agentId };
    this.lastAgentId = chosen.agentId;
    return { action: 'sent', reason: 'ok', agentId: chosen.agentId };
  }
}

async function readTrimmedFile(path: string): Promise<string | undefined> {
  try {
    const value = (await readFile(path, 'utf8')).trim();
    return value || undefined;
  } catch {
    return undefined;
  }
}

export function registerLabStatusService(api: OpenClawPluginApi, config: AmadeusConfig = configFor(api)): void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stopped = true;
  const store = new LabLifeStateStore(config.labLifeStateFile);
  const controller = new LabStatusController({
    store,
    discoverPersonas: () => discoverLabPersonas(api.config),
    readMainGroupId: async () => {
      const raw = await readTrimmedFile(config.labChatterGroupTargetFile);
      return raw && /@g\.us$/u.test(raw) ? raw : undefined;
    },
    readOwnerTarget: () => readTrimmedFile(config.ownerTargetFile),
    groupMembers: (groupId) => {
      try { return groupMemberWhatsAppMentions(config, groupId); } catch { return []; }
    },
    senderFor: (accountId) => getWhatsAppDirectSender(accountId),
    complete: nineRouterCompleter(api.config, fetch, { temperature: 0.9, maxTokens: 1200 }),
    generateImage: nineRouterImageGenerator(api.config, fetch),
    log: (message) => api.logger.info(`amadeus ${message}`),
  });

  api.registerService({
    id: 'amadeus-lab-status',
    async start() {
      if (config.labStatusMode !== 'deliver') {
        api.logger.info('amadeus lab status service is off');
        return;
      }
      stopped = false;
      const pollMs = 10 * 60_000;
      const loop = async (): Promise<void> => {
        if (stopped) return;
        try {
          await controller.tick();
        } catch (error) {
          api.logger.warn(`amadeus lab status tick failed: ${error instanceof Error ? error.message : 'unknown'}`);
        }
        if (!stopped) {
          timer = setTimeout(() => { void loop(); }, pollMs);
          timer.unref?.();
        }
      };
      timer = setTimeout(() => { void loop(); }, 90_000);
      timer.unref?.();
    },
    stop() {
      stopped = true;
      if (timer) clearTimeout(timer);
      timer = undefined;
    },
  });
}
