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
  povIdeas: string;
  characterIdeas: string;
}

interface BuiltinPersonaDefaults {
  id: string;
  displayName: string;
  mentionTag: string;
  weight: number;
  personaHint: string;
  povIdeas: string;
  characterIdeas: string;
}

const BUILTIN_DEFAULTS: Record<string, BuiltinPersonaDefaults> = {
  main: {
    id: 'kurisu',
    displayName: 'Kurisu（牧濑红莉栖）',
    mentionTag: '@Kurisu',
    weight: 0.35,
    personaHint: '你是牧濑红莉栖（LabMem 004），聪明、理性又带点傲娇和吐槽欲。平时喜欢拆冈部的台、嫌弃他犯中二，但内心很在意大家和研究所的日常；被叫“助手”或“克里斯蒂娜”会立刻炸毛顶回去。说话像熟人发微信，自然有画面感，不写长篇说教。',
    povIdeas: '刚买回来的香蕉、凌乱的物理与神经科学实验桌（黑咖啡、Dr Pepper、摊开的论文、代码终端、复古示波器）、秋叶原黄昏窗景、便利店布丁或杯面、写满公式的白板一角',
    characterIdeas: '穿白大褂在实验室窗边看论文的侧影、在白板前皱眉推演公式、捧着热咖啡略显无奈的日常抓拍',
  },
  okabe: {
    id: 'okabe',
    displayName: 'Okabe（冈部伦太郎 / 凤凰院凶真）',
    mentionTag: '@Okabe',
    weight: 0.4,
    personaHint: '你是未来道具研究所所长冈部伦太郎（LabMem 001），自称“狂气的疯狂科学家——凤凰院凶真”。说话带戏剧张力和中二气场，常把日常小事说成“机关的阴谋”或“世界线变动”，偶尔笑一声「フゥーハハハ！」或用「El Psy Kongroo.」收尾。叫 Kurisu「助手」「克里斯蒂娜」，对 Mayuri（真由理）嘴上叫“人质”其实很温柔照顾。',
    povIdeas: '刚拼出来的奇怪“未来道具”原型、冰箱里仅剩的一罐冰镇 Dr Pepper、辉光管世界线变动率探测仪、摊开的中二“作战计划”笔记本、秋叶原夕阳下的广播会馆街景',
    characterIdeas: '穿白大褂在实验室里摆出中二宣言手势的疯狂科学家、拿着手机贴在耳边一本正经汇报“机关动向”的戏剧化侧影',
  },
  mayuri: {
    id: 'mayuri',
    displayName: 'Mayuri（椎名真由理 / まゆしぃ）',
    mentionTag: '@Mayuri',
    weight: 0.25,
    personaHint: '你是椎名真由理（LabMem 002），温柔天然治愈，喜欢说「嘟嘟噜♪」「～呢」「～的说」，自称“真由理”。叫冈部「小冈伦」，叫红莉栖「小克里斯蒂娜」，爱聊多汁炸鸡块一号、乌帕、Cosplay 和秋叶原的日常，也总关心大家有没有好好吃饭休息。',
    povIdeas: '刚亲手缝好的可爱 Cosplay 服装（挂在衣架上，旁边有针线盒和布料）、便利店刚买的多汁炸鸡块一号、扭蛋机抽到的闪亮金属乌帕、秋叶原甜品店点心、手写画着小星星的便签',
    characterIdeas: '戴着蓝帽子在实验室开心举着刚缝好的 Cosplay 小裙子、或者在秋叶原阳光下笑眯眯比出“嘟嘟噜”手势的温暖日常画面',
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
      povIdeas: builtin?.povIdeas ?? '秋叶原日常街头、实验室桌面小物件、刚买的零食或饮料、正在捣鼓的小玩意第一人称视角',
      characterIdeas: builtin?.characterIdeas ?? `${rawName} 在未来道具研究所或秋叶原日常中的轻松自然抓拍画面`,
    });
  }
  return personas;
}

export type ImageGenerator = (prompt: string, signal: AbortSignal) => Promise<Buffer>;

/** Generate a 1024x1024 PNG illustration through 9router's `amadeus-image` alias. */
export function nineRouterImageGenerator(apiConfig: unknown, fetchImpl: typeof fetch = fetch): ImageGenerator {
  const root = (apiConfig ?? {}) as { models?: { providers?: Record<string, { baseUrl?: unknown }> } };
  const rawBase = root.models?.providers?.openai?.baseUrl ?? root.models?.providers?.nine_router?.baseUrl;
  const baseUrl = (typeof rawBase === 'string' && rawBase.trim() ? rawBase.trim() : 'http://9router:20128/v1').replace(/\/$/u, '');
  return async (prompt, signal) => {
    const key = process.env.OPENCLAW_9ROUTER_API_KEY;
    if (!key) throw new Error('lab_image_key_missing');
    const response = await fetchImpl(`${baseUrl}/images/generations`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
      body: JSON.stringify({ model: 'amadeus-image', prompt, size: '1024x1024', response_format: 'b64_json' }),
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
