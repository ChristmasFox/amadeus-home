import { createHash } from 'node:crypto';
import { mkdir, readdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { OpenClawPluginApi, OpenClawPluginToolContext } from 'openclaw/plugin-sdk/core';
import type { OwnerNotificationPresentation } from '@rine-kit/presentation';
import { assertValid, renderOwnerNotification, validateOwnerNotificationPresentation, WORLDLINE_THEME_LABELS } from '@rine-kit/presentation';
import { notificationHeader, withNotificationBody } from './notification-layout.js';
import { readRequiredFile, type AmadeusConfig } from './config.js';

export interface OwnerEvent extends OwnerNotificationPresentation {
  version: 1;
}

interface LegacyOwnerEvent {
  eventKey: string;
  source: string;
  title?: string;
  message: string;
  occurredAt?: string;
}

export function isTrustedOwnerContext(context: OpenClawPluginToolContext): boolean {
  const sessionKey = context.sessionKey?.trim() ?? '';
  return context.senderIsOwner === true || sessionKey.startsWith('cron:') || sessionKey.includes(':cron:');
}

function hasExplicitManualCronMarker(context: OpenClawPluginToolContext): boolean {
  return /(?:^|:)run:manual:/u.test(context.sessionKey?.trim() ?? '');
}

type ScheduledReportPeriod = 'morning' | 'evening' | 'open' | 'close';
interface ScheduledReportEventKeyRule {
  prefix: string;
  pattern: RegExp;
  timeZone: string;
  minutesByPeriod: Partial<Record<ScheduledReportPeriod, number>>;
}

const scheduledReportEventKeys: readonly ScheduledReportEventKeyRule[] = [
  {
    prefix: 'vps-report', pattern: /^vps-report:(\d{4}-\d{2}-\d{2}):(morning|evening)$/u,
    timeZone: 'Asia/Shanghai', minutesByPeriod: { morning: 9 * 60 + 30, evening: 21 * 60 + 30 },
  },
  {
    prefix: 'market-indices', pattern: /^market-indices:(\d{4}-\d{2}-\d{2}):(open|close)$/u,
    timeZone: 'America/New_York', minutesByPeriod: { open: 9 * 60 + 30, close: 16 * 60 },
  },
  {
    prefix: 'mac-host-report', pattern: /^mac-host-report:(\d{4}-\d{2}-\d{2}):(morning|evening)$/u,
    timeZone: 'Asia/Shanghai', minutesByPeriod: { morning: 9 * 60 + 30, evening: 23 * 60 },
  },
];

function isCronSession(context: OpenClawPluginToolContext): boolean {
  const sessionKey = context.sessionKey?.trim() ?? '';
  return sessionKey.startsWith('cron:') || sessionKey.includes(':cron:');
}

function isWithinScheduledWindow(rule: ScheduledReportEventKeyRule, date: string, period: string, now: Date): boolean {
  const scheduledMinute = rule.minutesByPeriod[period as ScheduledReportPeriod];
  if (scheduledMinute === undefined) return false;
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: rule.timeZone,
    year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(now);
  const values = Object.fromEntries(parts.map((part) => [part.type, part.value]));
  if (`${values.year}-${values.month}-${values.day}` !== date) return false;
  const currentMinute = Number(values.hour) * 60 + Number(values.minute);
  const offsetFromSchedule = currentMinute - scheduledMinute;
  // Allow a short scheduling delay while preventing an off-schedule manual run
  // from consuming the daily idempotency key.
  return offsetFromSchedule >= -10 && offsetFromSchedule <= 45;
}

function idFor(eventKey: string): string {
  return createHash('sha256').update(eventKey).digest('hex').slice(0, 40);
}

function clean(value: string, max: number): string {
  return value.replace(/[\u0000\r]/gu, '').trim().slice(0, max);
}

function legacyPresentation(item: Record<string, unknown>): OwnerNotificationPresentation {
  const eventKey = clean(String(item.eventKey ?? ''), 256);
  const source = clean(String(item.source ?? ''), 128);
  const title = clean(String(item.title ?? ''), 200);
  const message = clean(String(item.message ?? ''), 16_000);
  const occurredAt = clean(String(item.occurredAt ?? new Date().toISOString()), 64);
  if (!eventKey || !source || !message) throw new Error('owner notification requires eventKey, source, and message');
  const hasClosing = /El Psy Kongroo\.\s*$/u.test(message);
  const summary = message.replace(/\s*El Psy Kongroo\.\s*$/u, '').trim();
  return assertValid(validateOwnerNotificationPresentation({
    type: 'owner_notification',
    eventType: source,
    severity: 'info',
    significance: 'notable',
    theme: 'worldline_observation',
    eventKey,
    source,
    headline: title || source,
    facts: [],
    ...(summary ? { summary } : {}),
    occurredAt,
    ...(hasClosing ? { worldLineClosing: true } : {}),
  }));
}

function normalizeStructured(value: unknown): OwnerEvent {
  if (!value || typeof value !== 'object') throw new Error('invalid owner notification');
  const item = value as Record<string, unknown>;
  const candidate = item.type === 'owner_notification'
    ? value
    : item.presentation && typeof item.presentation === 'object'
      ? item.presentation
      : undefined;
  if (candidate) {
    const presentation = assertValid(validateOwnerNotificationPresentation(candidate));
    return { version: 1, ...presentation };
  }
  throw new Error('invalid owner notification: structured presentation required');
}

function normalizePending(value: unknown): OwnerEvent {
  if (!value || typeof value !== 'object') return normalizeStructured(value);
  const item = value as Record<string, unknown>;
  if (item.type === 'owner_notification' || (item.presentation && typeof item.presentation === 'object')) {
    return normalizeStructured(value);
  }
  return { version: 1, ...legacyPresentation(item) };
}

export async function enqueueOwnerEvent(event: OwnerEvent, outboxDir: string): Promise<'queued' | 'already-pending' | 'already-sent'> {
  const normalized = normalizeStructured(event);
  await mkdir(outboxDir, { recursive: true, mode: 0o700 });
  const id = idFor(normalized.eventKey);
  const pending = join(outboxDir, `${id}.pending.json`);
  const gatewayOwned = join(outboxDir, `${id}.gateway-owned.pending.json`);
  const sent = join(outboxDir, `${id}.sent.json`);
  for (const [path, result] of [[pending, 'already-pending'], [gatewayOwned, 'already-pending'], [sent, 'already-sent']] as const) {
    try { await readFile(path); return result; } catch { /* continue */ }
  }
  const temporary = join(outboxDir, `.${id}.${process.pid}.${Date.now()}.tmp`);
  await writeFile(temporary, `${JSON.stringify(normalized)}\n`, { encoding: 'utf8', mode: 0o600 });
  try {
    await rename(temporary, pending);
  } catch (error) {
    try { await readFile(pending); } catch { throw error; }
  }
  return 'queued';
}

async function hasFile(path: string): Promise<boolean> {
  try {
    await readFile(path);
    return true;
  } catch {
    return false;
  }
}

async function markSent(event: OwnerEvent, outboxDir: string): Promise<void> {
  const id = idFor(event.eventKey);
  const target = join(outboxDir, `${id}.sent.json`);
  if (await hasFile(target)) return;
  const temporary = join(outboxDir, `.${id}.${process.pid}.${Date.now()}.sent.tmp`);
  await writeFile(temporary, `${JSON.stringify(event)}\n`, { encoding: 'utf8', mode: 0o600 });
  try {
    await rename(temporary, target);
  } catch (error) {
    if (!(await hasFile(target))) throw error;
  }
}

function ownerHeader(event: OwnerEvent, formalRelease: boolean): string {
  const title = event.headline.replace(/\s+/gu, ' ').trim();
  const part = event.eventKey.match(/:part:(\d+\/\d+)$/u);
  const suffix = part ? ` (${part[1]})` : '';
  const base = suffix && title.endsWith(suffix) ? title.slice(0, -suffix.length) : title;
  if (event.source === 'grafana-alerting') {
    const alert = base.match(/^Amadeus · (.+?) · ([🔴🟠🔔🟢🧪🔁]) (.+)$/u);
    if (alert) {
      const [, category, icon, subject] = alert;
      const status = icon === '🧪' ? 'drill' : icon === '🔁' ? 'reminder' : event.severity;
      return notificationHeader(subject + suffix, category!, status);
    }
  }
  let subject = base
    .replace(/^Amadeus (?:[•·] |(?=v?\d|候选世界线 · ))/u, '')
    .replace(/^\*D-Mail · IBM-5100\* /u, 'IBM-5100 ');
  for (const label of Object.values(WORLDLINE_THEME_LABELS)) {
    if (subject === label) subject = '';
    const start = `${label} · `;
    const end = ` · ${label}`;
    if (subject.startsWith(start)) subject = subject.slice(start.length);
    if (subject.endsWith(end)) subject = subject.slice(0, -end.length);
  }
  subject = subject.replace(/^[🖥☁🔧⚠🔔🟢🟠🔴]\uFE0F? /u, '');
  return notificationHeader((subject || event.source) + suffix, formalRelease ? undefined : WORLDLINE_THEME_LABELS[event.theme], event.severity);
}

export function renderOwnerMessage(event: OwnerEvent): string {
  // Recovery alerts share the release source but have separate event keys.
  const formalRelease = event.source === 'amadeus-release' && event.theme === 'worldline_convergence'
    && /^amadeus-release:\d+\.\d+\.\d+(?::part:\d+\/\d+)?$/u.test(event.eventKey);
  const header = ownerHeader(event, formalRelease);
  const rendered = renderOwnerNotification({ ...event, headline: header }, { now: event.occurredAt });
  if (formalRelease) return rendered;
  const body = rendered.slice(header.length).trimStart();
  return withNotificationBody(header, event.summary ? body : body.replace(/^- /u, ''));
}

function splitMessage(message: string, limit = 2_800): string[] {
  if (message.length <= limit) return [message];
  const chunks: string[] = [];
  let remaining = message;
  while (remaining.length > limit) {
    let cut = remaining.lastIndexOf('\n', limit);
    if (cut < Math.floor(limit * 0.55)) cut = limit;
    chunks.push(remaining.slice(0, cut).trim());
    remaining = remaining.slice(cut).trimStart();
  }
  if (remaining) chunks.push(remaining);
  return chunks;
}

type NotificationUnit =
  | { kind: 'summary'; value: string }
  | { kind: 'fact'; value: OwnerNotificationPresentation['facts'][number] };

function eventFromUnits(event: OwnerEvent, units: NotificationUnit[], index: number, total: number): OwnerEvent {
  const summary = units.filter((unit): unit is Extract<NotificationUnit, { kind: 'summary' }> => unit.kind === 'summary').map((unit) => unit.value).join('\n');
  const facts = units.filter((unit): unit is Extract<NotificationUnit, { kind: 'fact' }> => unit.kind === 'fact').map((unit) => unit.value);
  const part: OwnerNotificationPresentation = {
    type: 'owner_notification',
    eventType: event.eventType,
    severity: event.severity,
    significance: event.significance,
    theme: event.theme,
    eventKey: `${event.eventKey}:part:${index + 1}/${total}`,
    source: event.source,
    headline: `${event.headline} (${index + 1}/${total})`,
    facts,
    ...(index === total - 1 && event.links?.length ? { links: event.links } : {}),
    ...(summary ? { summary } : {}),
    ...(event.dataUpdatedAt ? { dataUpdatedAt: event.dataUpdatedAt } : {}),
    occurredAt: event.occurredAt,
    ...(index === total - 1 && event.worldLineClosing ? { worldLineClosing: true } : {}),
  };
  return { version: 1, ...assertValid(validateOwnerNotificationPresentation(part)) };
}

export function notificationParts(event: OwnerEvent): OwnerEvent[] {
  const rendered = renderOwnerMessage(event);
  if (rendered.length <= 2_800) return [event];
  const units: NotificationUnit[] = [
    ...(event.summary ? splitMessage(event.summary, 2_000).map((value) => ({ kind: 'summary' as const, value })) : []),
    ...event.facts.map((value) => ({ kind: 'fact' as const, value })),
  ];
  if (!units.length) return [event];

  const groups: NotificationUnit[][] = [];
  let current: NotificationUnit[] = [];
  for (const unit of units) {
    const candidate = [...current, unit];
    const renderedCandidate = eventFromUnits(event, candidate, groups.length, units.length);
    if (current.length && renderOwnerMessage(renderedCandidate).length > 2_800) {
      groups.push(current);
      current = [unit];
    } else {
      current = candidate;
    }
  }
  if (current.length) groups.push(current);

  return groups.map((group, index) => eventFromUnits(event, group, index, groups.length));
}

interface GatewayRuntime {
  request(method: string, params: Record<string, unknown>, options?: Record<string, unknown>): Promise<unknown>;
}

function gatewayOwnsDelivery(error: unknown): boolean {
  if (!(error instanceof Error) || error.name !== 'GatewayClientRequestError') return false;
  if (!('gatewayCode' in error) || error.gatewayCode !== 'UNAVAILABLE' || !('details' in error)) return false;
  const details = error.details;
  return details !== null && typeof details === 'object' && 'code' in details && details.code === 'OUTBOUND_DELIVERY_QUEUED';
}

async function heldPendingNames(path: string | undefined): Promise<Set<string>> {
  if (!path) return new Set();
  const content = await readFile(path, 'utf8');
  if (Buffer.byteLength(content, 'utf8') > 1_000_000) throw new Error('owner hold manifest is too large');
  const parsed: unknown = JSON.parse(content);
  if (!parsed || typeof parsed !== 'object' || !('version' in parsed) || parsed.version !== 1 || !('held' in parsed) || !Array.isArray(parsed.held)) {
    throw new Error('invalid owner hold manifest');
  }
  const names = parsed.held;
  if (names.length > 10_000 || names.some((name: unknown) => typeof name !== 'string' || !/^[A-Za-z0-9_-][A-Za-z0-9._-]*\.pending\.json$/u.test(name))) {
    throw new Error('invalid owner hold manifest entries');
  }
  return new Set(names);
}

export class OwnerNotifier {
  private targetPromise: Promise<string> | undefined;
  private draining = false;
  private lastPendingName: string | undefined;

  constructor(private readonly api: OpenClawPluginApi, private readonly config: AmadeusConfig) {}

  private async target(): Promise<string> {
    this.targetPromise ??= (async () => {
      const value = await readRequiredFile(this.config.ownerTargetFile, 'WhatsApp owner target');
      if (!/^whatsapp:\+?[0-9A-Za-z._:@-]+$/u.test(value) && !/^\+?[0-9][0-9 .()-]{5,31}$/u.test(value)) {
        throw new Error('WhatsApp owner target has an invalid format');
      }
      return value;
    })().catch((error: unknown) => {
      this.targetPromise = undefined;
      throw error;
    });
    return this.targetPromise;
  }

  private async send(event: OwnerEvent): Promise<unknown> {
    const target = await this.target();
    const runtime = this.api.runtime.gateway as unknown as GatewayRuntime;
    // A failed send is cached by the gateway under its idempotency key. Do not
    // consume that key during startup before the target listener is available.
    const status = await runtime.request('channels.status', {}, { timeoutMs: 5_000, scopes: ['operator.read'] }) as {
      channelAccounts?: { whatsapp?: Array<{ accountId?: string; linked?: boolean; running?: boolean; connected?: boolean }> };
    } | undefined;
    const accounts = status?.channelAccounts?.whatsapp;
    const matches = Array.isArray(accounts) ? accounts.filter((account) => account.accountId === this.config.ownerWhatsappAccountId) : [];
    if (matches.length !== 1 || matches[0]?.linked !== true || matches[0]?.running !== true || matches[0]?.connected !== true) {
      throw new Error('owner WhatsApp account is not ready');
    }
    return runtime.request('send', {
      channel: 'whatsapp',
      agentId: 'main',
      to: target,
      accountId: this.config.ownerWhatsappAccountId,
      message: renderOwnerMessage(event),
      idempotencyKey: event.eventKey,
    }, { timeoutMs: 20_000 });
  }

  async notify(event: OwnerEvent): Promise<{ status: 'sent' | 'queued'; detail?: string }> {
    if (this.config.ownerNotificationDeliveryEnabled === false) {
      throw new Error('owner notification delivery is disabled by migration-safe runtime policy');
    }
    const parts = notificationParts(normalizeStructured(event));
    let queued = 0;
    let sent = 0;
    let gatewayOwned = false;
    for (const part of parts) {
      const id = idFor(part.eventKey);
      if (await hasFile(join(this.config.notificationOutboxDir, `${id}.sent.json`))) continue;
      if (await hasFile(join(this.config.notificationOutboxDir, `${id}.gateway-owned.pending.json`))) {
        queued += 1;
        gatewayOwned = true;
        continue;
      }
      if (await hasFile(join(this.config.notificationOutboxDir, `${id}.pending.json`))) {
        queued += 1;
        continue;
      }
      try {
        await this.send(part);
        try { await markSent(part, this.config.notificationOutboxDir); } catch (error) {
          this.api.logger.warn(`amadeus owner sent marker failed: ${error instanceof Error ? error.message : String(error)}`);
        }
        sent += 1;
      } catch (error) {
        await enqueueOwnerEvent(part, this.config.notificationOutboxDir);
        if (gatewayOwnsDelivery(error)) {
          await rename(join(this.config.notificationOutboxDir, `${id}.pending.json`), join(this.config.notificationOutboxDir, `${id}.gateway-owned.pending.json`));
          gatewayOwned = true;
          this.api.logger.warn('amadeus owner notification handed to gateway queue; delivery remains unconfirmed');
        }
        queued += 1;
      }
    }
    return queued > 0
      ? { status: 'queued', detail: gatewayOwned ? 'Gateway owns delivery; delivery remains unconfirmed' : 'WhatsApp delivery will be retried by OpenClaw' }
      : { status: 'sent', ...(sent === 0 ? { detail: 'already delivered' } : {}) };
  }

  async drain(limit = 20): Promise<number> {
    if (this.config.ownerNotificationDeliveryEnabled === false || this.draining) return 0;
    this.draining = true;
    try {
      await mkdir(this.config.notificationOutboxDir, { recursive: true, mode: 0o700 });
      let held: Set<string>;
      try {
        held = await heldPendingNames(this.config.notificationHoldFile);
      } catch (error) {
        this.api.logger.warn(`amadeus owner hold manifest unavailable; pending delivery stopped: ${error instanceof Error ? error.message : String(error)}`);
        return 0;
      }
      const pendingNames = (await readdir(this.config.notificationOutboxDir)).filter((name) => name.endsWith('.pending.json') && !name.endsWith('.gateway-owned.pending.json') && !held.has(name)).sort();
      const lastPendingName = this.lastPendingName;
      const next = lastPendingName === undefined ? 0 : pendingNames.findIndex((name) => name > lastPendingName);
      const start = next < 0 ? 0 : next;
      const names = [...pendingNames.slice(start), ...pendingNames.slice(0, start)].slice(0, limit);
      let sent = 0;
      for (const name of names) {
        this.lastPendingName = name;
        const pending = join(this.config.notificationOutboxDir, name);
        try {
          const event = normalizePending(JSON.parse(await readFile(pending, 'utf8')) as unknown);
          const sentPath = join(this.config.notificationOutboxDir, name.replace(/\.pending\.json$/u, '.sent.json'));
          if (await hasFile(sentPath)) {
            await rename(pending, sentPath);
            continue;
          }
          await this.send(event);
          await rename(pending, sentPath);
          sent += 1;
        } catch (error) {
          if (gatewayOwnsDelivery(error)) {
            await rename(pending, pending.replace(/\.pending\.json$/u, '.gateway-owned.pending.json'));
            this.api.logger.warn('amadeus owner notification handed to gateway queue; delivery remains unconfirmed');
            continue;
          }
          this.api.logger.warn(`amadeus owner notification retry failed: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
      return sent;
    } finally {
      this.draining = false;
    }
  }
}

export function ownerEvent(input: OwnerNotificationPresentation): OwnerEvent {
  return normalizeStructured(input);
}

export function ownerEventForContext(
  input: OwnerNotificationPresentation,
  context: OpenClawPluginToolContext,
  now = new Date(),
): OwnerEvent {
  const event = ownerEvent(input);
  for (const scheduled of scheduledReportEventKeys) {
    const match = event.eventKey.match(scheduled.pattern);
    if (!match) continue;
    if (
      isCronSession(context)
      && !hasExplicitManualCronMarker(context)
      && isWithinScheduledWindow(scheduled, match[1]!, match[2]!, now)
    ) return event;
    return { ...event, eventKey: `${scheduled.prefix}:manual:${now.toISOString()}:${match[2]}` };
  }
  return event;
}
