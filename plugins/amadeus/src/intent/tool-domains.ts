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
      'pubg_get_review_facts',
      'pubg_compare_stats',
      'pubg_query_team_damage',
      'amadeus_pubg_weapon_mastery',
    ],
    promptHint: '前置意图判定：本轮为 PUBG 战绩查询，核心 pubg_* 工具已直接展开，可直接调用。全队战绩用 pubg_query_stats 的 operation=report。全队复盘用 pubg_query_stats，team=true，operation=review，metrics=["matches"]。自定义事件组合、时间窗内的前后关系和按维度分组统计用 pubg_aggregate_telemetry，追问保留范围和条件，仅修改用户指定部分。常规战术问题用 operation=analysis，无筛选项填 phase=0、weapon=ALL、minDistance=0、maxDistance=3000，按用户日期选择相对周期，分模式看群友打法和冠军差距。完整复盘按工具指引深入分析，结合补查验证不同解释，自然地聊群友配合。单项追问直答。追问重新按原范围取证，具体场景再查对局。单局冠军当前段位用 opponents 和 ranks=true。没有证据就指出缺什么，能验证的部分照答，可据数据提出战术假设，明确区分观察和推断，保留群内口吻，别猜沟通、视野、动机或作弊。',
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
      'amadeus_vps_live_status',
      'amadeus_vps_usage',
      'amadeus_vps_subscription_overview',
    ],
    promptHint: '前置意图判定：本轮为 HomeLab / 宿主机 / VPS 状态查询，核心运维工具已直接展开。',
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
