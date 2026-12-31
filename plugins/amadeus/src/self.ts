import { readFileSync } from 'node:fs';
import type { OpenClawPluginApi } from 'openclaw/plugin-sdk/core';
import { textResult } from 'openclaw/plugin-sdk/tool-results';
import { Type, type Static } from 'typebox';
import { Value } from 'typebox/value';
import { ownerRouting } from './config.js';
import { isOwnerDirectSession, ownerLookups, type OwnerDependencies } from './dm-digest.js';

const version = Type.String({ pattern: '^\\d+\\.\\d+\\.\\d+$' });
const notes = Type.Array(Type.String({ maxLength: 256, pattern: '^[^\\r\\n]+$' }), { maxItems: 8 });
const manifest = Type.Object({
  version,
  revision: Type.String({ pattern: '^[0-9a-f]{40}$' }),
  builtAt: Type.String({ pattern: '^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}Z$' }),
  changes: notes,
  releases: Type.Array(Type.Object({ version, notes }, { additionalProperties: false }), { maxItems: 3 }),
}, { additionalProperties: false });

function readBuild(path: string): Static<typeof manifest> | undefined {
  try {
    const data: unknown = JSON.parse(readFileSync(path, 'utf8'));
    if (Value.Check(manifest, data) && Number.isFinite(Date.parse(data.builtAt))) return data;
  } catch {
    return undefined;
  }
}

const name = 'amadeus_self';
const sections = ['overview', 'environment', 'version', 'changelog', 'capabilities', 'health'] as const;
const parameters = Type.Object({ section: Type.Union(sections.map(section => Type.Literal(section))) }, { additionalProperties: false });

const personal: Record<string, string> = {
  web_search: '联网搜索', web_fetch: '读取网页', image_generate: '生成图片', amadeus_web_image: '搜图',
  amadeus_image_upscale: '放大图片', amadeus_animation: '制作无声短动画', amadeus_sticker: '制作静态或动态贴纸', amadeus_delegate: '委托真由理创作',
  amadeus_status_photo: '在主群重发自己24小时内的动态原图',
  pubg_check_updates: '检查 PUBG 对局更新', pubg_search_matches: '搜索 PUBG 对局', pubg_query_stats: '查询 PUBG 战绩', pubg_get_review_facts: '复盘 PUBG',
  steam_game_info: '查询 Steam 游戏', steam_get_profile: '查询 Steam 资料', steam_get_playtime: '查询 Steam 时长',

  memory_search: '搜索记忆', amadeus_remember: '管理记忆', amadeus_market_quote: '查询行情',
  amadeus_habitat_status: '查询家居状态（客厅空调无法回读）', amadeus_habitat_command: '家居控制（仅限本轮明确指令）',
  amadeus_ibm5100_games: '查询本机 Steam 安装和更新进度', amadeus_ibm5100_launch: '启动本机 Steam 游戏',
  amadeus_ibm5100_prepare: '按委托顺序组合游戏电脑和雷神操作', amadeus_ibm5100_close: '请求游戏正常退出',
  amadeus_ibm5100_boost_status: '检查指定游戏的雷神加速状态', amadeus_ibm5100_boost: '打开雷神、加速、暂停计时或退出已暂停的客户端',
  amadeus_ibm5100_wake: '唤醒游戏电脑', amadeus_ibm5100_shutdown: '请求游戏电脑正常关机',
  amadeus_ibm5100_snapshot: '查询游戏电脑现状', amadeus_ibm5100_catalog: '查看游戏电脑指标', amadeus_ibm5100_history: '查询游戏电脑历史',
  amadeus_macos_host_status: '查询 Mac 状态', amadeus_homelab_status: '查询家庭服务', amadeus_vps_report: '查询 VPS 报告',
  amadeus_nas: '管理 NAS', luckin_search_shops: '搜索咖啡门店', luckin_confirm_order: '确认咖啡订单（需授权）',
};

type Turn = { tools: string[]; model: string | undefined; catalog: string[] };
const turnKey = Symbol.for('amadeus.self.turns.v1');
const host = globalThis as typeof globalThis & { [turnKey]?: Map<string, Turn> };
const turns = host[turnKey] ??= new Map<string, Turn>();
const turnId = (sessionKey: string, runId: string) => JSON.stringify([sessionKey, runId]);

export function registerSelf(api: OpenClawPluginApi, deps: OwnerDependencies & { manifestPath?: string } = {}) {
  const owner = ownerLookups(api, deps);
  const build = readBuild(deps.manifestPath ?? '/opt/amadeus/self.json');
  const topology = build ? 'Mac mini M204 (macOS) → OrbStack → OpenClaw 容器' : undefined;
  const current = build && { version: build.version, revision: build.revision, builtAt: build.builtAt };
  const recent = build && (build.changes.length ? build.changes : build.releases.find(r => r.version === build.version)?.notes);
  const verified = (session: string, account: string | undefined, sender: string | undefined) => {
    if (account !== ownerRouting(api).ownerWhatsappAccountId || !session.startsWith(`agent:main:whatsapp:${account}:direct:`)) return false;
    const digits = owner.getSync();
    return isOwnerDirectSession(session, digits)
      && /^(?:whatsapp:)?\+?([1-9]\d{6,14})(?:@s\.whatsapp\.net)?$/u.exec(sender ?? '')?.[1] === digits;
  };

  function ownerTurn(ctx: {
    agentId?: string; sessionKey?: string; trigger?: string; channel?: string; accountId?: string; senderId?: string;
    inputProvenance?: { kind: string; sourceSessionKey?: string; sourceTool?: string };
  }) {
    const meta = ctx as { amadeusSenderIsOwner?: boolean };
    const origin = ctx.inputProvenance;
    return ctx.agentId === 'main' && ctx.trigger === 'user'
      && ctx.channel === 'whatsapp' && meta.amadeusSenderIsOwner === true
      && (!origin || (origin.kind === 'external_user' && !origin.sourceSessionKey && !origin.sourceTool))
      && !!ctx.sessionKey && verified(ctx.sessionKey, ctx.accountId, ctx.senderId);
  }

  api.on('before_prompt_build', (_event, ctx) => {
    if (!ownerTurn(ctx)) return;
    const facts = ['以下是内部运行信息。仅在被问及自身时使用，能力以本轮授权工具为准，详情可查 amadeus_self。'];
    if (current) facts.push(`Amadeus Lab ${current.version} @ ${current.revision.slice(0, 12)}，Lab 配置为 ${topology}。`);
    if (ctx.modelId) facts.push(`本轮 WhatsApp 模型为 ${ctx.modelId}。`);
    if (recent?.length) facts.push(`近期变化（不代表当前授权）有${recent.slice(0, 2).join('、')}。`);
    return { appendSystemContext: facts.join('\n') };
  });

  api.on('before_prompt_build', (_event, ctx) => {
    const { sessionKey, runId, toolAuthority } = ctx;
    if (!sessionKey || !runId) return;
    const id = turnId(sessionKey, runId);
    turns.delete(id);
    if (!ownerTurn(ctx) || !toolAuthority?.allows(name)) return;
    const meta = ctx as { amadeusCatalogToolNames?: string[]; amadeusDirectToolNames?: string[] };
    const tools = (meta.amadeusDirectToolNames ?? Object.keys(personal)).filter(tool => toolAuthority.allows(tool));
    const catalog = toolAuthority.allows('tool_search') ? meta.amadeusCatalogToolNames ?? [] : [];
    turns.set(id, { tools, model: ctx.modelId, catalog });
    if (turns.size > 128) turns.delete(turns.keys().next().value!);
  }, { requiresToolAuthority: true });

  api.on('agent_end', (event, ctx) => {
    const run = event.runId ?? ctx.runId;
    if (ctx.sessionKey && run) turns.delete(turnId(ctx.sessionKey, run));
  });

  api.registerTool(ctx => {
    const session = ctx.sessionKey;
    if (!session || ctx.agentId !== 'main' || ctx.messageChannel !== 'whatsapp' || ctx.senderIsOwner !== true
      || !verified(session, ctx.agentAccountId, ctx.requesterSenderId)) return null;
    const run = (ctx as { amadeusHabitatRunId?: string }).amadeusHabitatRunId;
    return {
      name, label: 'Kurisu 自身信息', catalogMode: 'direct-only', parameters,
      description: '只读查询自身概况、运行环境、当前产品版本与构建、近期更新、能力或健康状态。构建时间不代表部署时间。',
      async execute(_id, raw) {
        const turn = run && turns.get(turnId(session, run));
        if (!turn || !Value.Check(parameters, raw) || !verified(session, ctx.agentAccountId, ctx.requesterSenderId)) {
          return textResult('unavailable', { status: 'unavailable' });
        }
        const model = turn.model ?? ctx.activeModel?.modelId ?? null;
        const view = {
          overview: { agent: 'Kurisu', product: 'Amadeus Lab', current, model, recent },
          environment: { configuredTopology: topology, channel: ctx.messageChannel, model, platform: process.platform, arch: process.arch, openclaw: api.runtime.version },
          version: current,
          changelog: build && { changesSinceRelease: build.changes, releases: build.releases },
          capabilities: {
            direct: turn.tools.map(tool => ({ tool, description: personal[tool] })),
            viaToolSearch: turn.catalog.map(tool => ({ tool, description: personal[tool] })),
            coverage: '仅列本轮工具，具体操作仍需授权，外部服务状态以调用结果为准。',
          },
          health: { plugin: 'running', manifest: build ? 'loaded' : 'unknown', externalServices: 'unverified' },
        };
        const data = view[raw.section] ?? { status: 'unknown' };
        return textResult(JSON.stringify(data), data);
      },
    };
  }, { name });
}
