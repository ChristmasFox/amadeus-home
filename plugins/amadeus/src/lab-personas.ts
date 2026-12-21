import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

export interface LabPersona {
  /** Stable lowercase id ('kurisu' for main, otherwise agentId like 'okabe', 'mayuri', 'daru'). */
  id: string;
  agentId: string;
  accountId: string;
  displayName: string;
  mentionTag: string;
  weight: number;
  personaHint: string;
}

interface BuiltinPersonaDefaults {
  id: string;
  displayName: string;
  mentionTag: string;
  weight: number;
  personaHint: string;
}

const BUILTIN_DEFAULTS: Record<string, BuiltinPersonaDefaults> = {
  main: {
    id: 'kurisu',
    displayName: 'Kurisu（牧濑红莉栖）',
    mentionTag: '@Kurisu',
    weight: 0.35,
    personaHint: '你是牧濑红莉栖（LabMem 004），理性、好奇，嘴硬又在意朋友，和冈部很熟。',
  },
  okabe: {
    id: 'okabe',
    displayName: 'Okabe（冈部伦太郎 / 凤凰院凶真）',
    mentionTag: '@Okabe',
    weight: 0.4,
    personaHint: '你是未来道具研究所所长冈部伦太郎（LabMem 001），自称凤凰院凶真，爱演又很护短。叫红莉栖「助手」，叫真由理「人质」。',
  },
  mayuri: {
    id: 'mayuri',
    displayName: 'Mayuri（椎名真由理 / まゆしぃ）',
    mentionTag: '@Mayuri',
    weight: 0.25,
    personaHint: '你是椎名真由理（LabMem 002），温柔，常有自己的奇妙联想。叫冈部「小冈伦」，叫红莉栖「小克里斯蒂娜」。',
  },
};

export interface WhatsAppAccountIdentity {
  e164?: string;
  lid?: string;
  pushName?: string;
}

interface CachedWhatsAppIdentity {
  path: string;
  mtimeMs: number;
  identity: WhatsAppAccountIdentity | undefined;
}

const whatsAppIdentityCache = new Map<string, CachedWhatsAppIdentity>();

/** Parse Baileys creds.json (`me.id` and `me.lid`) without exposing any cryptographic material. */
export function parseWhatsAppCredsIdentity(raw: string): WhatsAppAccountIdentity | undefined {
  let parsed: { me?: { id?: unknown; lid?: unknown; name?: unknown } };
  try {
    parsed = JSON.parse(raw) as { me?: { id?: unknown; lid?: unknown; name?: unknown } };
  } catch {
    return undefined;
  }
  const me = parsed?.me;
  if (!me || typeof me !== 'object') return undefined;
  const idRaw = typeof me.id === 'string' ? me.id : '';
  const idDigits = idRaw.split(/[:@]/u)[0]?.replace(/^\+/u, '') ?? '';
  const e164 = /^[1-9]\d{6,14}$/u.test(idDigits) ? `+${idDigits}` : undefined;
  const lidRaw = typeof me.lid === 'string' ? me.lid : '';
  const lidDigits = lidRaw.split(/[:@]/u)[0] ?? '';
  const lid = /^\d{6,20}$/u.test(lidDigits) ? lidDigits : undefined;
  const pushName = typeof me.name === 'string' && me.name.trim() ? me.name.trim() : undefined;
  if (!e164 && !lid) return undefined;
  return { ...(e164 ? { e164 } : {}), ...(lid ? { lid } : {}), ...(pushName ? { pushName } : {}) };
}

/** Read one WhatsApp account's live phone E.164 and @LID from OpenClaw's runtime credentials directory, cached by mtime. */
export function readWhatsAppAccountIdentitySync(accountId: string, stateDir?: string): WhatsAppAccountIdentity | undefined {
  const cleanAccount = accountId.trim();
  if (!cleanAccount || !/^[a-z0-9._-]+$/iu.test(cleanAccount)) return undefined;
  const rootDir = stateDir?.trim() || process.env.OPENCLAW_STATE_DIR?.trim() || '/home/node/.openclaw';
  const cacheKey = `${rootDir}\u0000${cleanAccount}`;
  const candidates = [
    join(rootDir, 'credentials', 'whatsapp', cleanAccount, 'creds.json'),
    join(rootDir, 'whatsapp', cleanAccount, 'creds.json'),
  ];
  for (const path of candidates) {
    try {
      const mtimeMs = statSync(path).mtimeMs;
      const cached = whatsAppIdentityCache.get(cacheKey);
      if (cached && cached.path === path && cached.mtimeMs === mtimeMs) return cached.identity;
      const identity = parseWhatsAppCredsIdentity(readFileSync(path, 'utf8'));
      whatsAppIdentityCache.set(cacheKey, { path, mtimeMs, identity });
      return identity;
    } catch { /* try next path */ }
  }
  return undefined;
}

export interface WhatsAppDirectSender {
  resolveGroupMentions?(groupId: string, text: string): Promise<{ text: string; mentionedJids: string[] }>;
  selfJid(): string | undefined;
  sendStatus(content: Record<string, unknown>, statusJidList: string[]): Promise<{ key?: { id?: string } } | undefined>;
  sendGroupImage(groupId: string, image: Buffer, caption?: string, nameCaption?: string): Promise<{ key?: { id?: string } } | undefined>;
}

export function getWhatsAppDirectSender(accountId: string): WhatsAppDirectSender | undefined {
  const registry = (globalThis as Record<string, unknown>).__amadeusWhatsAppStatusSendersV1;
  if (!(registry instanceof Map)) return undefined;
  const entry = registry.get(accountId) as Partial<WhatsAppDirectSender> | undefined;
  if (!entry || typeof entry.sendStatus !== 'function' || typeof entry.sendGroupImage !== 'function') return undefined;
  return entry as WhatsAppDirectSender;
}

function capitalize(value: string): string {
  return value ? value[0]!.toUpperCase() + value.slice(1) : value;
}

function readWorkspaceSoulSnippet(workspace: string | undefined): string | undefined {
  if (!workspace) return undefined;
  try {
    const raw = readFileSync(join(workspace, 'SOUL.md'), 'utf8')
      .replace(/^#.*$/gmu, '')
      .replace(/\s+/gu, ' ')
      .trim();
    return raw ? raw.slice(0, 500) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Dynamically discover every enabled WhatsApp Lab persona from OpenClaw config.
 * Any future WhatsApp agent added via `add-whatsapp-agent` is picked up automatically.
 */
export function discoverLabPersonas(apiConfig: unknown): LabPersona[] {
  const root = (apiConfig ?? {}) as {
    channels?: { whatsapp?: { defaultAccount?: string; accounts?: Record<string, { enabled?: boolean } | undefined> } };
    bindings?: Array<{ agentId?: string; match?: { channel?: string; accountId?: string } }>;
    agents?: {
      defaults?: { workspace?: string };
      entries?: Record<string, { name?: string; workspace?: string; identity?: { name?: string } } | undefined>;
    };
  };
  const accounts = root.channels?.whatsapp?.accounts ?? {};
  const defaultAccount = root.channels?.whatsapp?.defaultAccount || 'secondary';
  const bindings = Array.isArray(root.bindings) ? root.bindings : [];
  const entries = root.agents?.entries ?? {};

  const accountToAgent = new Map<string, string>();
  for (const binding of bindings) {
    if (binding?.match?.channel !== 'whatsapp' || !binding.agentId) continue;
    const acc = binding.match.accountId;
    if (acc && acc !== '*') accountToAgent.set(acc, binding.agentId);
  }

  const personas: LabPersona[] = [];
  const seenAccounts = new Set<string>();
  const accountIds = Object.keys(accounts);
  if (!accountIds.length) accountIds.push(defaultAccount);

  for (const accountId of accountIds) {
    if (seenAccounts.has(accountId)) continue;
    seenAccounts.add(accountId);
    const accCfg = accounts[accountId];
    const isEnabled = accountId === defaultAccount ? accCfg?.enabled !== false : accCfg?.enabled === true;
    if (!isEnabled) continue;

    const agentId = accountToAgent.get(accountId) ?? (accountId === defaultAccount ? 'main' : accountId);
    const builtin = BUILTIN_DEFAULTS[agentId];
    const entry = entries[agentId];
    const workspace = entry?.workspace ?? (agentId === 'main' ? root.agents?.defaults?.workspace : `/home/node/.openclaw/workspace-${agentId}`);
    const soulSnippet = builtin ? undefined : readWorkspaceSoulSnippet(workspace);
    const rawName = entry?.identity?.name ?? entry?.name ?? capitalize(agentId);

    personas.push({
      id: builtin?.id ?? agentId,
      agentId,
      accountId,
      displayName: builtin?.displayName ?? rawName,
      mentionTag: builtin?.mentionTag ?? `@${capitalize(rawName.replace(/\s+/gu, ''))}`,
      weight: builtin?.weight ?? 0.25,
      personaHint: builtin?.personaHint ?? (soulSnippet ? `你是 ${rawName}。${soulSnippet}` : `你是未来道具研究所的成员 ${rawName}，像真实同伴一样自然用简体中文聊天。`),
    });
  }
  return personas;
}

export type ImageGenerator = (prompt: string, signal: AbortSignal, purpose?: 'sticker') => Promise<Buffer>;

/** Generate a 1024x1024 PNG illustration through 9router's `amadeus-image` alias. */
export function nineRouterImageGenerator(apiConfig: unknown, fetchImpl: typeof fetch = fetch): ImageGenerator {
  const root = (apiConfig ?? {}) as { models?: { providers?: Record<string, { baseUrl?: unknown }> } };
  const rawBase = root.models?.providers?.openai?.baseUrl ?? root.models?.providers?.nine_router?.baseUrl;
  const baseUrl = (typeof rawBase === 'string' && rawBase.trim() ? rawBase.trim() : 'http://9router:20128/v1').replace(/\/$/u, '');
  return async (prompt, signal, purpose) => {
    const key = process.env.OPENCLAW_9ROUTER_API_KEY;
    if (!key) throw new Error('lab_image_key_missing');
    const response = await fetchImpl(`${baseUrl}/images/generations`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
      body: JSON.stringify({
        model: 'amadeus-image', prompt, size: '1024x1024', response_format: 'b64_json',
        ...(purpose === 'sticker' ? { amadeusPurpose: purpose, quality: 'auto' } : {}),
      }),
      signal,
    });
    if (!response.ok) throw new Error(`lab_image_http_${response.status}`);
    const body = await response.json() as { data?: Array<{ b64_json?: string; url?: string }> };
    const first = body.data?.[0];
    if (first?.b64_json) return Buffer.from(first.b64_json, 'base64');
    if (first?.url) {
      const imgRes = await fetchImpl(first.url, { signal });
      if (!imgRes.ok) throw new Error(`lab_image_download_http_${imgRes.status}`);
      return Buffer.from(await imgRes.arrayBuffer());
    }
    throw new Error('lab_image_empty');
  };
}
