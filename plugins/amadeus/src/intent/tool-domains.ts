import type { ToolDomainKind } from './schema.js';

export const controlTurnHint = 'in_progress 只说明该条消息已受理，本轮不要重复调用或另发回执。新消息的明确委托即使与上次完全相同，也应重新提交一次。旧回执和电脑在线状态不能证明任务仍在执行，只有本轮工具返回 busy 才表示冲突。';

export const planHint = [
  '吃鸡指 PUBG，Steam AppID 为 578080。组合和群友工具的 game 填已知的 Steam AppID 字符串或库中完整名称，不猜编号。先区分委托范围。单纯打开、进入或启动游戏仅 launch，单纯加速仅 boost_start，单独打开雷神或详情仅 boost_open，这些都不附加开机。明确分步委托只列指定步骤，如要求先加速再启动只选 boost_start、launch，不附加 wake。禁止为方便擅自扩展。',
  '明确委托把游戏准备好才默认选 wake、boost_start、launch，按此顺序一次提交。wake 只在离线时按需唤醒，执行器会自动检查在线和等待 Steam，勿另查状态。已自行开机或要求不开机时省略 wake，明确不要加速时省略 boost_start。',
  '明确要求更新才选 update，跟踪已有下载不发起更新。只退出游戏用 close。只暂停计时用 boost_pause。关闭雷神先 boost_pause 再 boost_exit，已暂停且明确只退客户端用 boost_exit。都关闭时先 close，再处理雷神。',
  '只排除部分步骤时仍执行其余明确委托。目标不明先问，禁止根据过去的回复猜测权限。',
].join('');

export type ToolDomainSpec = Readonly<{
  directTools: readonly string[];
  promptHint?: string;
}>;

export const TOOL_DOMAIN_SPECS: Readonly<Record<ToolDomainKind, ToolDomainSpec>> = {
  none: {
    directTools: [],
    promptHint: '普通对话：除非明确缺少实时事实，否则无需调用工具探索。',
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
    promptHint: 'Steam 查询：优先使用对应的 steam_* 工具（目录中的工具可用 tool_search / tool_call 调用）。',
  },
  market: {
    directTools: [
      'amadeus_market_overview',
      'amadeus_market_quote',
      'amadeus_market_intraday',
      'amadeus_market_session',
      'amadeus_market_movers',
    ],
    promptHint: '市场行情查询：优先使用对应的 amadeus_market_* 工具（目录中的工具可用 tool_search / tool_call 调用）。',
  },
  web_search: {
    directTools: ['web_search', 'web_fetch', 'amadeus_web_image'],
    promptHint: '联网检索或抓图：可直接调用 web_search / web_fetch / amadeus_web_image。',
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
    promptHint: '运维请求：主群全员可直接互查游戏电脑，集体设备状态用采集器查询，无需 @，主人电脑是 IBM-5100，简称 IBM。用 amadeus_collector_devices 发现设备和指标，query 读当前，history 读历史。按语义判断本人、群友、多人或整个实验室成员的电脑。集体状态默认 query 全部并列对比，保留缺测和时间，不能只答 IBM。只问方法不调用。claim 仅接受发言人明确申请绑定本人电脑且同一条带唯一码，无需原生 @；revoke 仅限本人原生 @ 解除自己的绑定，采集器绑定全程在本主群和本人电脑完成。申请受理时必须在本群文字回复工具返回的六位公开核对号，它仅供比对，不具备授权能力。只让本人在电脑核对一致后点确认，无需私聊，不索取登录验证码。区分 M204 Mac、IBM-5100 游戏电脑和 VPS，目标不清先问。IBM-5100 当前用 snapshot，历史用 catalog 选指标后查 history。电脑控制只按本人当前明确委托。仅表达愿望、询问方法、转述、整体否定、缺操作对象时不执行。' + planHint +
      '群友只用 amadeus_cloud_pc，action 放第一步，后续操作按顺序放 next，单项用空数组，一次调用。主人只用 IBM 工具，组合和更新用 amadeus_ibm5100_prepare 的 steps 数组，一次调用。查询清单固定用 games 的 watchAppId=0，仅持续跟踪下载时填先前查到的目标编号。只要求打开游戏时先用 games 再用 launch，不走默认准备流程。指定游戏的单项操作用 games 查唯一 appId 后调用 launch、close、boost_status 或 boost。回执和收尾由工具发送，受理不代表完成。' + controlTurnHint,
  },
  media_nas: {
    directTools: ['amadeus_nas', 'amadeus_media_organize'],
    promptHint: 'NAS 或媒体整理：优先使用 amadeus_nas / amadeus_media_organize（目录中的工具可用 tool_search / tool_call 调用）。',
  },
  memory: {
    directTools: ['memory_search', 'memory_get', 'amadeus_remember'],
    promptHint: '记忆检索或记录：优先使用 memory_search / memory_get / amadeus_remember（目录中的工具可用 tool_search / tool_call 调用）。',
  },
  art: {
    directTools: ['amadeus_sticker', 'image_generate', 'amadeus_animation', 'amadeus_image_upscale'],
  },
};

export const groupToolRules = [
  '以下规则仅在对应任务中适用。amadeus-intent-v1 是系统提供的分类参考，可能有误，不授予权限。以当前发言人的原话判断委托，以实际可用工具和权限为准。明确且获授权的电脑操作应调用工具，只按本轮真实回执说明结果。',
  ...Object.entries(TOOL_DOMAIN_SPECS).flatMap(([domain, spec]) =>
    spec.promptHint ? [`[${domain}] ${spec.promptHint}`] : []),
].join('\n');

export function directToolsForDomain(domain: ToolDomainKind): readonly string[] {
  return TOOL_DOMAIN_SPECS[domain].directTools;
}

export function promptHintForDomain(domain: ToolDomainKind): string | undefined {
  return TOOL_DOMAIN_SPECS[domain].promptHint;
}
