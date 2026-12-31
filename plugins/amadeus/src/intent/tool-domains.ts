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
      'amadeus_cloud_pc',
      'amadeus_ibm5100_wake',
      'amadeus_ibm5100_shutdown',
      'amadeus_ibm5100_games',
      'amadeus_ibm5100_launch',
      'amadeus_ibm5100_prepare',
      'amadeus_ibm5100_close',
      'amadeus_ibm5100_boost_status',
      'amadeus_ibm5100_boost',
      'amadeus_collector_claim',
      'amadeus_collector_query',
      'amadeus_collector_revoke',
      'amadeus_collector_devices',
      'amadeus_collector_history',
      'amadeus_vps_live_status',
      'amadeus_vps_usage',
      'amadeus_vps_subscription_overview',
    ],
    promptHint: '前置意图判定：本轮为运维请求。主群全员可直接互查游戏电脑，集体设备状态用采集器查询，无需 @，主人电脑是 IBM-5100，简称 IBM。用 amadeus_collector_devices 发现设备和指标，query 读当前，history 读历史。按语义判断本人、群友、多人或整个实验室成员的电脑。集体状态默认 query 全部并列对比，保留缺测和时间，不能只答 IBM。只问方法不调用。claim 仅接受发言人明确申请绑定本人电脑且同一条带唯一码，无需原生 @；revoke 仅限本人原生 @ 解除自己的绑定，采集器绑定全程在本主群和本人电脑完成。申请受理时必须在本群文字回复工具返回的六位公开核对号，它仅供比对，不具备授权能力。只让本人在电脑核对一致后点确认，无需私聊，不索取登录验证码。区分 M204 Mac、IBM-5100 游戏电脑和 VPS，目标不清先问。IBM-5100 当前用 snapshot，历史用 catalog 选指标后查 history。群友本人控制自己绑定电脑只用 amadeus_cloud_pc，主群或本人私聊，无需提及，按原话选 action，一次即可，切勿指定他人或改用 IBM。群友委托准备吃鸡等指定游戏、开机加速启动同一游戏或重试近期准备任务，只调用一次 prepare，默认加速，不另发 wake、library 或 launch。以下仅适用于主人 IBM。先用 games 查本机 Steam 安装、待更新和下载进度，没有待更新标记不能证明是最新版本。明确要求持续跟踪正在下载的游戏时，先查 games 再用 watchAppId 追踪唯一目标。主人明确只要求更新游戏，用 prepare 指定 game、update=only、boost=false，不另行开机或启动。明确要求更新后启动才用 update=before_launch，不要求加速则 boost=false。其他情况省略 update。主人明确要求现在为回家玩指定游戏做好准备或开机后启动游戏，传入游戏名或别名 game 及是否加速 boost，直接用 prepare 一次，离线也可用，无需先查游戏库或单独开机。回家准备默认包含雷神加速，明确不用加速或仅要求开机后启动则跳过加速。普通闲聊、仅表达打算不执行。单独操作先查 games，唯一匹配 appId 后选 launch、close、boost_status 或 boost。雷神仅打开游戏页用 boost 的 open，开始加速用 start，暂停加速计时用 pause，目标不明先问。关闭游戏不能关机。仅限主人亲自明确要求时操作，有歧义先问。收到请求回执不代表电源状态变化。',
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
