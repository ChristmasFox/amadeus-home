import { readFile } from 'node:fs/promises';
import type { OpenClawPluginApi } from 'openclaw/plugin-sdk/core';
import { configFor, type AmadeusConfig } from './config.js';
import { nineRouterCompleter, type Completer } from './dm-digest.js';
import { groupAddressing, groupMemberWhatsAppMentions, resolveGroupMemberMentions, type GroupMemberMention } from './identity.js';

export type LabSpeakerId = 'okabe' | 'kurisu' | 'mayuri';

export interface LabSpeakerProfile {
  id: LabSpeakerId;
  agentId: 'main' | 'okabe' | 'mayuri';
  accountId: 'secondary' | 'okabe' | 'mayuri';
  displayName: string;
  mentionTag: string;
  weight: number;
  personaHint: string;
}

export const LAB_SPEAKERS: readonly LabSpeakerProfile[] = [
  {
    id: 'okabe',
    agentId: 'okabe',
    accountId: 'okabe',
    displayName: 'Okabe（冈部伦太郎 / 凤凰院凶真）',
    mentionTag: '@Okabe',
    weight: 0.4,
    personaHint: '你是未来道具研究所所长冈部伦太郎（LabMem 001），自称“狂气的疯狂科学家——凤凰院凶真”。说话带戏剧张力和中二气场，常把日常小事说成“机关的阴谋”或“世界线变动”，偶尔笑一声「フゥーハハハ！」或用「El Psy Kongroo.」收尾。叫 Kurisu「助手」「克里斯蒂娜」，对 Mayuri（真由理）嘴上叫“人质”其实很温柔照顾。',
  },
  {
    id: 'kurisu',
    agentId: 'main',
    accountId: 'secondary',
    displayName: 'Kurisu（牧濑红莉栖）',
    mentionTag: '@Kurisu',
    weight: 0.35,
    personaHint: '你是牧濑红莉栖（LabMem 004），聪明、理性又带点傲娇和吐槽欲。平时喜欢拆冈部的台、嫌弃他犯中二，但内心很在意大家和研究所的日常；被叫“助手”或“克里斯蒂娜”会立刻炸毛顶回去。说话像熟人发微信，自然有画面感，不写长篇说教。',
  },
  {
    id: 'mayuri',
    agentId: 'mayuri',
    accountId: 'mayuri',
    displayName: 'Mayuri（椎名真由理 / まゆしぃ）',
    mentionTag: '@Mayuri',
    weight: 0.25,
    personaHint: '你是椎名真由理（LabMem 002），温柔天然治愈，喜欢说「嘟嘟噜♪」「～呢」「～的说」，自称“真由理”。叫冈部「小冈伦」，叫红莉栖「小克里斯蒂娜」，爱聊多汁炸鸡块一号、乌帕、Cosplay 和秋叶原的日常，也总关心大家有没有好好吃饭休息。',
  },
] as const;

export interface LabChatterScene {
  id: string;
  title: string;
  direction: string;
}

export const LAB_CHATTER_SCENES: readonly LabChatterScene[] = [
  {
    id: 'future-gadget-lab',
    title: '未来道具研究所经典日常',
    direction: '聊《命运石之门》未来道具研究所里的经典梗或新脑洞——比如电话微波炉（暂定）、凝胶香蕉、IBN 5100、冰箱里的 Dr Pepper 失踪案、多汁炸鸡块一号、或者给新未来道具编号——顺手拉一位群友或另一位 AI 评理、背锅或接梗。',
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
    direction: '直接用《命运石之门》剧里的相处节奏向另一位 AI 伙伴（@Okabe / @Kurisu / @Mayuri 之一）开一句话——比如吐槽、喊人、立宣言或递炸鸡块——自然引出对方接话演一段两三句的实验室小剧场。',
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
};

export interface LocalClockParts {
  dateKey: string;
  weekday: string;
  hour: number;
  minute: number;
  label: string;
}

export function localClockParts(nowMs: number, timezone = 'Asia/Shanghai'): LocalClockParts {
  const date = new Date(nowMs);
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    weekday: 'short',
    hour12: false,
  }).formatToParts(date);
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
  enabled: readonly LabSpeakerProfile[],
  lastSpeakerId: LabSpeakerId | undefined,
  random: () => number = Math.random,
): LabSpeakerProfile | undefined {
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
  speaker: LabSpeakerProfile;
  scene: LabChatterScene;
  clock: LocalClockParts;
  otherSpeakers: readonly LabSpeakerProfile[];
  memberNames: readonly string[];
}): string {
  const otherAis = input.otherSpeakers.length
    ? input.otherSpeakers.map((s) => `${s.displayName}（可用 ${s.mentionTag}）`).join('、')
    : '暂无其他在线 AI 伙伴';
  const members = input.memberNames.length
    ? input.memberNames.map((name) => `@${name}`).join('、')
    : '群里的大家';
  return [
    input.speaker.personaHint,
    '',
    `现在是主群「未来ガジェット研究所」的真实时间：${input.clock.label}（Asia/Shanghai）。群里安静了一会儿，你决定像真实同伴一样自己冒个泡。`,
    `群里在线的实验室伙伴：${otherAis}。`,
    `本群成员（可直接用对应 @称呼 呼唤对方）：${members}。`,
    '',
    `本次场景灵感【${input.scene.title}】：${input.scene.direction}`,
    '',
    '输出要求：',
    '- 直接输出要发到 WhatsApp 群里的一段自然中文聊天消息（1 到 3 句，约 35~120 字），不要输出 JSON、引号、前缀人名、动作旁白（如 *推眼镜*）或 [react:...] 标签。',
    '- 可以自然带 1 个 @（@另一位 AI 伙伴或 @某位群友），最多 1 个，避免同时 @ 好几个人显得刷屏；也不要捏造没发生过的私人经历。',
    '- 像《命运石之门》里真正鲜活的实验室成员一样说话，自然、有趣、带点互动感，让看到的人想接茬。',
  ].join('\n');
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

export function resolveChatterMentions(input: {
  text: string;
  speakerAccountId: string;
  companionE164s: Readonly<Record<string, string | undefined>>;
  members: readonly GroupMemberMention[];
}): { message: string; wokeCompanion: boolean } {
  let out = input.text;
  let wokeCompanion = false;
  const companionTags: Array<{ marker: RegExp; accountId: string; fallback: string }> = [
    { marker: /@okabe\b/giu, accountId: 'okabe', fallback: 'Okabe' },
    { marker: /@mayuri\b/giu, accountId: 'mayuri', fallback: 'Mayuri' },
    { marker: /@kurisu\b/giu, accountId: 'secondary', fallback: 'Kurisu' },
  ];
  for (const { marker, accountId, fallback } of companionTags) {
    if (!marker.test(out)) continue;
    marker.lastIndex = 0;
    const e164 = accountId !== input.speakerAccountId ? input.companionE164s[accountId] : undefined;
    if (e164 && /^\+[1-9]\d{6,14}$/u.test(e164)) {
      out = out.replace(marker, `@${e164}`);
      wokeCompanion = true;
    } else {
      out = out.replace(marker, fallback);
    }
  }
  out = resolveGroupMemberMentions(out, input.members);
  return { message: out, wokeCompanion };
}

export interface LabChatterDeps {
  policy?: Partial<LabChatterPolicy>;
  now?: () => number;
  random?: () => number;
  readMainGroupId: () => Promise<string | undefined>;
  enabledSpeakers: () => LabSpeakerProfile[];
  companionE164s: () => Promise<Record<string, string | undefined>>;
  groupMembers: (groupId: string) => GroupMemberMention[];
  groupMemberNames: (groupId: string) => string[];
  complete: Completer;
  send: (input: { groupId: string; speaker: LabSpeakerProfile; message: string; idempotencyKey: string }) => Promise<void>;
  markCompanionChain?: (groupId: string, depth: number) => void;
  log?: (message: string) => void;
}

export class LabChatterController {
  private readonly policy: LabChatterPolicy;
  private readonly now: () => number;
  private readonly random: () => number;
  private lastActivityAt = 0;
  private nextEligibleAt = 0;
  private sentDateKey = '';
  private sentCountToday = 0;
  private lastSpeakerId: LabSpeakerId | undefined;
  private lastSceneId: string | undefined;

  constructor(private readonly deps: LabChatterDeps) {
    this.policy = { ...DEFAULT_LAB_CHATTER_POLICY, ...deps.policy };
    this.now = deps.now ?? (() => Date.now());
    this.random = deps.random ?? (() => Math.random());
  }

  noteGroupActivity(atMs = this.now()): void {
    if (atMs > this.lastActivityAt) this.lastActivityAt = atMs;
  }

  private scheduleNextGap(fromMs: number): void {
    const span = Math.max(0, this.policy.maxGapMs - this.policy.minGapMs);
    const gap = this.policy.minGapMs + Math.round(this.random() * span);
    this.nextEligibleAt = fromMs + gap;
  }

  async tick(): Promise<{ action: 'sent' | 'skipped'; reason: string; speakerId?: LabSpeakerId; sceneId?: string }> {
    const nowMs = this.now();
    const clock = localClockParts(nowMs, this.policy.timezone);
    if (this.sentDateKey !== clock.dateKey) {
      this.sentDateKey = clock.dateKey;
      this.sentCountToday = 0;
    }
    if (!isWithinActiveHours(clock, this.policy)) {
      return { action: 'skipped', reason: 'outside_active_hours' };
    }
    if (this.sentCountToday >= this.policy.maxPerDay) {
      return { action: 'skipped', reason: 'daily_cap_reached' };
    }
    if (this.nextEligibleAt === 0) {
      // On cold start, pick an initial randomized delay (15%..50% of minGap) so restarts don't immediately spam.
      const warmup = Math.round(this.policy.minGapMs * (0.15 + this.random() * 0.35));
      this.nextEligibleAt = nowMs + warmup;
      return { action: 'skipped', reason: 'initial_warmup_scheduled' };
    }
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
    const memberNames = this.deps.groupMemberNames(groupId);
    const otherSpeakers = enabled.filter((item) => item.id !== speaker.id);
    const prompt = buildLabChatterPrompt({ speaker, scene, clock, otherSpeakers, memberNames });
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 45_000);
    let raw: string;
    try {
      raw = await this.deps.complete(prompt, controller.signal);
    } finally {
      clearTimeout(timeout);
    }
    const text = sanitizeChatterOutput(raw);
    if (!text) {
      this.scheduleNextGap(nowMs);
      return { action: 'skipped', reason: 'empty_or_invalid_output' };
    }
    const companionE164s = await this.deps.companionE164s();
    const members = this.deps.groupMembers(groupId);
    const { message, wokeCompanion } = resolveChatterMentions({
      text,
      speakerAccountId: speaker.accountId,
      companionE164s,
      members,
    });
    if (wokeCompanion) {
      this.deps.markCompanionChain?.(groupId, 1);
    }
    const idempotencyKey = `lab-chatter:${groupId}:${clock.dateKey}:${this.sentCountToday + 1}:${speaker.id}`;
    await this.deps.send({ groupId, speaker, message, idempotencyKey });
    this.sentCountToday += 1;
    this.lastSpeakerId = speaker.id;
    this.lastSceneId = scene.id;
    this.lastActivityAt = nowMs;
    this.scheduleNextGap(nowMs);
    this.deps.log?.(`lab chatter sent group=${groupId} speaker=${speaker.id} scene=${scene.id} woke_companion=${wokeCompanion}`);
    return { action: 'sent', reason: 'ok', speakerId: speaker.id, sceneId: scene.id };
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

function enabledLabSpeakersFromConfig(apiConfig: unknown): LabSpeakerProfile[] {
  const accounts = (apiConfig as {
    channels?: { whatsapp?: { accounts?: Record<string, { enabled?: boolean } | undefined> } };
  } | undefined)?.channels?.whatsapp?.accounts ?? {};
  return LAB_SPEAKERS.filter((speaker) => {
    if (speaker.accountId === 'secondary') return accounts.secondary?.enabled !== false;
    return accounts[speaker.accountId]?.enabled === true;
  });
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

  const controller = new LabChatterController({
    readMainGroupId: async () => {
      cachedMainGroupId = await readMainGroupIdFromFile(config.labChatterGroupTargetFile);
      return cachedMainGroupId;
    },
    enabledSpeakers: () => enabledLabSpeakersFromConfig(api.config),
    companionE164s: async () => {
      const entries = await Promise.all(
        LAB_SPEAKERS.map(async (speaker) => [speaker.accountId, await readWhatsAppAccountE164(speaker.accountId)] as const),
      );
      return Object.fromEntries(entries);
    },
    groupMembers: (groupId) => {
      try { return groupMemberWhatsAppMentions(config, groupId); } catch { return []; }
    },
    groupMemberNames: (groupId) => {
      try { return groupAddressing(config, groupId).map((r) => r.addressAs).filter(Boolean); } catch { return []; }
    },
    complete: nineRouterCompleter(api.config, fetch, { temperature: 0.9, maxTokens: 1200 }),
    send: async ({ groupId, speaker, message, idempotencyKey }) => {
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
