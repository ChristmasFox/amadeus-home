import type { ToolDomainKind } from './schema.js';

export type ToolDomainSpec = Readonly<{
  directTools: readonly string[];
  promptHint?: string;
}>;

export const TOOL_DOMAIN_SPECS: Readonly<Record<ToolDomainKind, ToolDomainSpec>> = {
  none: {
    directTools: [],
    promptHint: '前置意图判定：本轮为普通对话，除非明确缺少实时事实，否则无需调用工具探索。',
  },
  pubg: {
    directTools: [
      'pubg_query_stats',
      'pubg_search_matches',
      'pubg_get_match',
      'pubg_get_period_review',
      'pubg_aggregate_telemetry',
      'pubg_check_updates',
      'pubg_get_review_facts',
      'pubg_compare_stats',
      'pubg_query_team_damage',
      'amadeus_pubg_weapon_mastery',
    ],
    promptHint: 'PUBG：全队用 pubg_query_stats，team=true。战绩 operation=report；复盘用 review、metrics=["matches"]；战术用 analysis，无筛选填 phase=0、weapon=ALL、minDistance=0、maxDistance=3000。单局冠军当前段位用 opponents、ranks=true。自定义事件、时间窗、分组用 pubg_aggregate_telemetry。追问只改指定条件，歧义影响结论先问清。问现状刷新或用 pubg_check_updates 确认未变；刷新失败先说明时效。单项直答，复盘按模式比较群友打法与冠军，补查验证假设。保留群内口吻，分清事实和推断，别猜沟通、视野、动机或作弊。',
  },
  steam: {
    directTools: [
      'steam_get_profile',
      'steam_get_playtime',
      'steam_get_recent_games',
      'steam_get_owned_games',
      'steam_get_achievements',
      'steam_friends_status',
    ],
    promptHint: '前置意图判定：本轮为 Steam 查询，核心 steam_* 工具已直接展开，可直接调用。',
  },
  market: {
    directTools: [
      'amadeus_market_overview',
      'amadeus_market_quote',
      'amadeus_market_intraday',
      'amadeus_market_session',
      'amadeus_market_movers',
    ],
    promptHint: '前置意图判定：本轮为市场行情查询，核心 amadeus_market_* 工具已直接展开，可直接调用。',
  },
  web_search: {
    directTools: ['web_search', 'web_fetch', 'amadeus_web_image'],
    promptHint: '前置意图判定：本轮需要联网检索或抓图，web_search / web_fetch / amadeus_web_image 已直接展开。',
  },
  homelab_ops: {
    directTools: [
      'amadeus_homelab_status',
      'amadeus_macos_host_status',
      'amadeus_macos_host_processes',
      'amadeus_ibm5100_snapshot',
      'amadeus_ibm5100_catalog',
      'amadeus_ibm5100_history',
      'amadeus_ibm5100_wake',
      'amadeus_ibm5100_shutdown',
      'amadeus_ibm5100_games',
      'amadeus_ibm5100_launch',
      'amadeus_vps_live_status',
      'amadeus_vps_usage',
      'amadeus_vps_subscription_overview',
    ],
    promptHint: '前置意图判定：本轮为运维请求。区分 M204 Mac、IBM-5100 游戏电脑和 VPS，目标不清先问。游戏电脑当前用 snapshot，历史用 catalog 选指标后查 history。先用 games 查本机 Steam 安装、待更新和下载进度，没有待更新标记不能证明是最新版本。启动时按游戏名选唯一匹配的 appId，有歧义先问。只有主人本人本轮明确要求且对应工具可用时才可启动游戏或开关机。收到请求回执不代表电源状态变化。',
  },
  media_nas: {
    directTools: ['amadeus_nas', 'amadeus_media_organize'],
    promptHint: '前置意图判定：本轮为 NAS 或媒体整理请求，amadeus_nas / amadeus_media_organize 已直接展开。',
  },
  memory: {
    directTools: ['memory_search', 'memory_get', 'amadeus_remember'],
    promptHint: '前置意图判定：本轮涉及记忆检索或记录，memory_search / memory_get / amadeus_remember 已直接展开。',
  },
  art: {
    directTools: ['amadeus_sticker', 'image_generate', 'amadeus_animation', 'amadeus_image_upscale'],
  },
};

export function directToolsForDomain(domain: ToolDomainKind): readonly string[] {
  return TOOL_DOMAIN_SPECS[domain].directTools;
}

export function promptHintForDomain(domain: ToolDomainKind): string | undefined {
  return TOOL_DOMAIN_SPECS[domain].promptHint;
}
