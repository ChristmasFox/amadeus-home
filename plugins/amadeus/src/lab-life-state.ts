import { structured } from './intent/structured.js';
import { allowGroupBackground } from './intent/group-memory.js';
import { getIntentCoordinator, turnMeaning } from './intent/coordinator.js';
import { GROUP_CHAT_MODEL } from './thinking-level.js';
import { sessionEvents, eventRule } from './lab-events.js';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { OpenClawPluginApi } from 'openclaw/plugin-sdk/core';
import { configFor, type AmadeusConfig } from './config.js';
import { localClockParts } from './lab-chatter.js';
import { PHOTO_TTL, savePhoto, statusRoute } from './status-photo.js';

export const STATUS_TTL_MS = PHOTO_TTL;
export const STATUS_HISTORY_MS = 7 * STATUS_TTL_MS;

export interface PostedStatusRecord {
  id: string;
  agentId: string;
  accountId: string;
  displayName: string;
  postedAt: number;
  caption: string;
  imageSummary?: string;
  photo?: ReturnType<typeof savePhoto>;
  perspective: 'pov' | 'character' | 'text';
}

export interface DailyPersonaState {
  dateKey: string;
  mood: string;
  currentActivity: string;
  scheduleHint: string;
}

export interface LabLifeStateData {
  version: 1;
  daily: Record<string, DailyPersonaState>;
  statuses: PostedStatusRecord[];
}

function emptyState(): LabLifeStateData {
  return { version: 1, daily: {}, statuses: [] };
}

export class LabLifeStateStore {
  constructor(private readonly filePath: string) {}

  read(nowMs = Date.now()): LabLifeStateData {
    return this.load(nowMs, STATUS_TTL_MS);
  }

  private load(nowMs: number, maxAgeMs: number): LabLifeStateData {
    try {
      const parsed = JSON.parse(readFileSync(this.filePath, 'utf8')) as Partial<LabLifeStateData>;
      const daily = parsed.daily && typeof parsed.daily === 'object' ? parsed.daily : {};
      const statuses = Array.isArray(parsed.statuses)
        ? parsed.statuses.filter((item): item is PostedStatusRecord =>
          Boolean(item && typeof item.agentId === 'string' && typeof item.caption === 'string' && typeof item.postedAt === 'number' && nowMs - item.postedAt <= maxAgeMs))
        : [];
      return { version: 1, daily, statuses };
    } catch {
      return emptyState();
    }
  }

  private write(state: LabLifeStateData): void {
    mkdirSync(dirname(this.filePath), { recursive: true });
    const tmp = `${this.filePath}.tmp-${process.pid}`;
    writeFileSync(tmp, JSON.stringify(state, null, 2) + '\n', { mode: 0o600 });
    renameSync(tmp, this.filePath);
  }

  getDaily(agentId: string, dateKey: string, nowMs = Date.now()): DailyPersonaState | undefined {
    const entry = this.read(nowMs).daily[agentId];
    return entry?.dateKey === dateKey ? entry : undefined;
  }

  setDaily(agentId: string, dailyState: DailyPersonaState, nowMs = Date.now()): void {
    const state = this.load(nowMs, STATUS_HISTORY_MS);
    state.daily[agentId] = dailyState;
    this.write(state);
  }

  saveStatusImage(group: string, record: PostedStatusRecord, image: Buffer) {
    return savePhoto(this.filePath, group, record, image);
  }

  recordStatus(record: PostedStatusRecord, nowMs = Date.now()): void {
    const state = this.load(nowMs, STATUS_HISTORY_MS);
    state.statuses.push(record);
    if (state.statuses.length > 48) state.statuses = state.statuses.slice(-48);
    this.write(state);
  }

  recentStatuses(nowMs = Date.now(), maxAgeMs = STATUS_TTL_MS): PostedStatusRecord[] {
    return this.load(nowMs, Math.min(maxAgeMs, STATUS_HISTORY_MS)).statuses;
  }
}

export function agentIdFromSessionKey(sessionKey: unknown): string | undefined {
  if (typeof sessionKey !== 'string') return undefined;
  const match = /^agent:([^:]+):/u.exec(sessionKey);
  return match?.[1];
}

export function renderLifeStatePromptContext(input: {
  agentId: string;
  isGroup: boolean;
  canResend?: boolean;
  state: LabLifeStateData;
  nowMs?: number;
  timezone?: string;
}): string | undefined {
  const nowMs = input.nowMs ?? Date.now();
  const tz = input.timezone ?? 'Asia/Shanghai';
  const entry = input.state.daily[input.agentId];
  const daily = entry && entry.dateKey === localClockParts(nowMs, tz).dateKey ? entry : undefined;
  const ownStatuses = input.state.statuses.filter((s) => s.agentId === input.agentId && nowMs - s.postedAt <= STATUS_TTL_MS);
  const peerStatuses = input.isGroup
    ? input.state.statuses.filter((s) => s.agentId !== input.agentId && nowMs - s.postedAt <= 12 * 60 * 60_000)
    : [];

  if (!daily && !ownStatuses.length && !peerStatuses.length) return undefined;

  const lines: string[] = ['## 你的今日状态与近期 WhatsApp 动态（24小时内）'];
  if (daily) {
    lines.push(`- 今日心情：${daily.mood}`);
    lines.push(`- 今天在忙/研究的事：${daily.currentActivity}`);
    if (daily.scheduleHint) lines.push(`- 今日节奏：${daily.scheduleHint}`);
  }
  if (ownStatuses.length) {
    lines.push('- 你自己近期发过的 WhatsApp 动态（Status）：');
    for (const s of ownStatuses.slice(-4)) {
      const t = localClockParts(s.postedAt, tz);
      const hhmm = `${String(t.hour).padStart(2, '0')}:${String(t.minute).padStart(2, '0')}`;
      const img = s.imageSummary ? `（配图：${s.imageSummary}）` : '';
      const key = input.canResend && s.photo && nowMs - s.postedAt < STATUS_TTL_MS ? ' 原图编号=' + s.photo.key : '';
      lines.push(`  - [${hhmm}] 「${s.caption}」${img}${key}`);
    }
    if (input.canResend) lines.push('群友明确要求把你自己的动态图片发到本群时，调用一次 amadeus_status_photo，key 填对应原图编号。默认取最新一条。不要用 image_generate 重画，不要透露编号。');
    lines.push('（注意：如果对方引用或提到上面某条图片/文案来回复你，那就是在回复你自己发的 WhatsApp 动态，直接以发动态本人的身份自然接话，不要装作不知道。）');
  }
  if (peerStatuses.length) {
    lines.push('- 研究所其他伙伴最近发过的公开动态（聊天时可自然顺口提起或吐槽）：');
    for (const s of peerStatuses.slice(-4)) {
      const t = localClockParts(s.postedAt, tz);
      const hhmm = `${String(t.hour).padStart(2, '0')}:${String(t.minute).padStart(2, '0')}`;
      const img = s.imageSummary ? `（配图：${s.imageSummary}）` : '';
      lines.push(`  - [${hhmm}] ${s.displayName}：「${s.caption}」${img}`);
    }
  }
  return lines.join('\n');
}

export function registerLabLifeStatePrompt(api: OpenClawPluginApi, config: AmadeusConfig = configFor(api)): void {
  const store = new LabLifeStateStore(config.labLifeStateFile);
  api.on('before_prompt_build', (event, context) => {
    const channel = context.channel ?? context.messageProvider;
    if (channel !== 'whatsapp') return;
    const agentId = agentIdFromSessionKey(context.sessionKey);
    if (!agentId) return;
    const isGroup = typeof context.sessionKey === 'string' && /:group:/u.test(context.sessionKey);
    const snippet = renderLifeStatePromptContext({
      agentId,
      isGroup,
      state: store.read(),
      canResend: Boolean(statusRoute(config, context.sessionKey)),
    });
    const events = sessionEvents(config, context.sessionKey);
    if (events) {
      const build = (records: string) => {
        const prepend = [
          snippet,
          records ? '研究所日常记录（仅供参考）：\n' + records : undefined,
        ].filter(Boolean).join('\n\n');
        return {
          appendSystemContext: [
            eventRule,
            '本群聊天有实质进展才可用 amadeus_remember，scope=public，text 填事件摘要，event 填 {"action":"start","title":"短标题"} 或 {"action":"advance","token":"原样复制"}，结束用 end。不要填顶层 action。只追问就自然回答。',
          ].join('\n'),
          ...(prepend ? { prependContext: prepend } : {}),
        };
      };
      const id = (context as { amadeusMessageId?: string }).amadeusMessageId;
      if (context.sessionKey && !allowGroupBackground(getIntentCoordinator(), context.sessionKey, id)) return build('');
      const memory = context.sessionKey && id ? turnMeaning(context.sessionKey, id)?.memory : undefined;
      if (memory?.value === 'recall' && memory.probability >= 0.8 && memory.confidence >= 0.75)
        return events.recall(event.prompt, structured(api.config, GROUP_CHAT_MODEL)).then(build);
      return build(events.render());
    }
    if (!snippet) return undefined;
    return isGroup ? { prependContext: snippet } : { appendSystemContext: snippet };
  });
}
