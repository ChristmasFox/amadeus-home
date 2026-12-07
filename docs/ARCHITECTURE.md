# Architecture

更新时间：2026-10-01（Amadeus image lifecycle 1.7.5 original-request context correction pending; production rolled back）

## Lab / Gate：产品与部署边界（2026-10-15）

Lab 与 Gate 是**两条都可开源的 Kurisu Agent 产品路线**，不是不同角色，也不以源码是否公开区分。

| 名称 | Agent / 接入 | 实例存储与授权 | 运行身份 |
| --- | --- | --- | --- |
| **Lab** | 自托管 OpenClaw、WhatsApp / Telegram、原生 Tools | SQLite、OpenClaw 会话/记忆、实例自有密钥 | 维护者实例位于 Mac mini；社区用户也可自行部署 |
| **Gate-Local** | AI SDK `ToolLoopAgent`、KOOK Gateway / Worker | 独立 PostgreSQL、独立 KOOK 多租户授权与模型凭据 | Mac mini 上独立 OrbStack 环境，M2 试用中 |
| **Gate-Staging** | Gate 的未来预发布实例 | 独立测试凭据、数据与机器人 | 按需启动 |
| **Gate-Prod** | Gate 未来的云端正式服务 | 与 Lab / Gate-Local 隔离的生产状态 | 尚未上线、云主机尚未选定 |

```mermaid
flowchart TB
  WA["WhatsApp / Telegram"] --> LAB["Lab · OpenClaw"]
  KO["KOOK"] --> GATE["Gate · AI SDK Agent"]
  LAB --> LP["原生 PUBG Plugin / SQLite Adapter"]
  GATE --> GP["授权后的公共 PUBG Tools / PostgreSQL Adapter"]
  LP --> CORE["依赖 @rine-kit/pubg-domain"]
  GP --> CORE
  CORE --> PRE["依赖 @rine-kit/presentation"]
```

**源码共享，部署独立：** 核心 PUBG 统计、时间和 Telemetry 语义集中在同一 Domain 源码；适用的事实展示契约由 Presentation 统一。Lab 和 Gate 可以拥有不同的 Agent、存储适配和界面风格，但不共享会话、记忆、用户数据、授权、模型密钥、服务或进程。

本仓库通过 `@rine-kit/pubg-domain` 和 `@rine-kit/presentation` 消费共享 API；这两个包的源码在独立的 rine-kit 仓库维护，不存在于本仓库的 `packages/` 目录。

Gate 从本地迁到云端不会改变产品身份；正式实例叫 Gate-Prod。获批准的切换完成后，必须停用 Gate-Local 中使用同一**正式 KOOK Bot** 的 Gateway/Worker，以免双活。测试版可使用独立 Bot 按需启动。**Gate-Prod 不是现有 `amadeus-gateway` VPS 的别名**；服务器未选定，命名不代表部署授权。

开发 Agent 的规范入口为根目录 [`AGENTS.md`](../AGENTS.md)。以下历史部署章节可能含旧时间点，当前运行状态应以 Git、实际运行环境和 `docs/CURRENT_TASK.md` 为准。

## Independent product versions and release identity

| Product | Version source | Release notes | Formal tag | Candidate identity |
| --- | --- | --- | --- | --- |
| Lab | Root `VERSION` | Root `RELEASE_NOTES.md` | `lab/vX.Y.Z` | Full Git SHA plus immutable image digest |
| Gate | `apps/pubg-saas/package.json.version` | `apps/pubg-saas/RELEASE_NOTES.md` | `gate/vX.Y.Z` | Git SHA plus immutable image digest, scoped to Gate-Local/Staging/Prod |

Both versions use standard SemVer and advance independently. Root
`package.json.version` remains Monorepo tooling metadata. A normal source commit
does not bump a product version; Lab candidates deploy from Git SHA + digest while
`VERSION` stays at the last formal release until Arthur approves `formal`. Historical
`v1.10.4` tags remain unchanged. Shared Domain and Presentation commits can
trigger both products' checks without forcing them to release together. The
Lab-compatible version command is `scripts/amadeus-version.sh`; Gate uses
`scripts/pubg-saas-version.sh`. Version validation does not create tags or
deploy either product.

Gate-Local, Gate-Staging and Gate-Prod promotions must retain the same
validated image digest; an environment promotion must not rebuild a different
artifact. Gateway, Worker and Migrator identities must be recorded together
with the schema version. Migration release plans require a precheck, protected
backup, idempotent application, and forward/backward compatibility review.
Recovery must account for writes made after migration; replacing the whole
PostgreSQL volume with an old snapshot is not the default rollback method.
These checks belong in `scripts/release-gate.sh` and a future reviewed
environment adapter, not in the paused M2 runtime. The CLI currently plans and
validates release metadata; it fails closed when no staging/production adapter
is configured.

## Worldline notification boundary

主动通知统一经过：业务事实 → capability adapter →
`WorldlineNotificationIntent` → deterministic theme policy → validated
`OwnerNotificationPresentation` → owner outbox / delivery policy。Domain 和
Product Radar generic core 不持有 Steins;Gate 词汇、transport destination 或
WhatsApp 语义；severity 与 significance 是两个独立字段。生产者清单见
`docs/PROACTIVE_NOTIFICATION_PRODUCERS.md`，正式词汇与映射见
`@rine-kit/presentation`。

当前持久化运行目标是本地 host profile 指定的 OrbStack CasaOS machine（M204 当前为 `example-node`）。OpenClaw 与 Product
Radar 使用可配置的 `amadeus_network`，主机、Mac control user、FashionSigLIP
端口和 Codex hook 路径由 `scripts/host-profile.sh` 统一解析；真实值在本机
`infra/host-profile.env`，不进入 Git。Operation Skuld 只做 readiness 和临时
恢复演练，本目标不执行 Mac mini cutover。

## Lab：自托管 OpenClaw 主链

\`\`\`text
Telegram / WhatsApp / future OpenClaw channel
       │ native channel transport and delivery
       ▼
OpenClaw 2026.9.4 / Kurisu workspace / current 9Router
       │ model-owned planning, session, memory, cron and final response
       ├──────────────────────────────┐
       ▼                              ▼
plugins/pubg                    plugins/amadeus
       │                              │
       ▼                              ├─ Product Radar HTTP service
@rine-kit/pubg-domain             ├─ media-organizer-adapter
       │                         ├─ Mac NAS fixed SSH commands
       ▼                         ├─ MacHostAgent / HomeLab service probes
official PUBG API + SQLite       ├─ KOOK API, current-session only
                                 ├─ KiwiVM + bounded read-only VPS SSH probes
                                 ├─ deterministic NASDAQ-100/S&P 500 market observer
                                 └─ WhatsApp owner outbox/delivery
\`\`\`

Identity 是共享的 native capability：`plugins/amadeus` 暴露工具，platform-neutral
`packages/identity` 持久化 canonical Person、可信 channel binding、群/全局 alias 和
provider-neutral external account。OpenClaw 只提供可信 channel/account/sender metadata；
`plugins/pubg` 在边界将 `provider=pubg` account 转换成 Domain 可理解的 player id/name，
`@rine-kit/pubg-domain` 不接触 Telegram/WhatsApp、昵称、手机号或 JID。

在 **Lab 自托管实例内部**，OpenClaw 是唯一 Agent runtime；没有 LangBot/Mastra/n8n 的替代 runtime、旧 facade、关键词路由、第二个 Lab planner 或业务 fallback。**Gate 是并列的独立 AI SDK Agent**，不是 Lab 内的第二编排器。Lab 的统计、权限、预览确认、状态转换和排序保持 deterministic。

### Gate：独立的 KOOK 小队服务

Gate 是独立 Node.js + Vercel AI SDK 应用：正常聊天直接生成自然回复，战绩问题由 `ToolLoopAgent` 选择经服务端授权的 PUBG 工具；授权、实际统计、证据和消息目的地始终由确定性代码控制，而不是由模型自主授予。Gate 的 KOOK Gateway、PostgreSQL、Worker、模型配置与生命周期开辟独立边界，不接入 Lab 的运行时或私人数据。

双方通过 `@rine-kit/pubg-domain`、适用的 `@rine-kit/presentation` 共享接口；分别构建、验收和发布，同一依赖版本变更不会自动更新另一实例。

Gate-Local 已完成 PostgreSQL 多租户、KOOK Gateway、Worker、队列、Agent 工具调用等本地实现，并处于 M2 真人试用阶段；维护者反馈基本 KOOK 交互正常，但**M2 完整验收尚未签署**，Gate-Prod 亦未上线。最新状态见 [`CURRENT_TASK.md`](CURRENT_TASK.md)，历史任务与约束见 `docs/PUBG_KOOK_SAAS_V0_1_GOAL.md`。

## DeliveryEnvelope v2 — 唯一用户交付合同

`plugins/amadeus/src/delivery-envelope.ts` 定义 `version=2`、runId、deliveryId、
sessionKey、channel、origin、silent 和有序 `text` / `voice` / `attachment` parts。
Attachment 有 `assetId`、MIME、fileName、`disposition: inline | document`，可带
经验证的 byteSize/SHA-256；不携带原始文件路径。Image attachment 可携带可选
`caption`，它是规范化、最多 1024 字符的纯用户可见 presentation，只允许 inline image；
不允许 routing/control/disposition/path 字段或 raw model/protocol JSON。

- Agent 只按严格 v2 JSON wire 输出 text/voice；`delivery-decoder.ts` 单次解码，raw
  serialization 被丢弃；缺键/多键/非法版本或状态 fail closed。用户要求的 JSON 是 text
  part 内容，不通过检测末尾 JSON 字符串来猜测。
- Pinned WhatsApp final `delivery.deliver()` 即使绕过 `preparePayload`，也会在最终适配器内重走同一
  typed preparation/ownership/route validation；malformed raw、control token 或遗留 marker/sentinel 形式不会
  作为可见文本发送。`before_prompt_build` 的可信 heartbeat/cron/internal origin 会更新尚未 settlement
  的 run，不能被较早创建的 provisional plan 降级成 external user。
- `delivery-runs.ts` 汇合当前 run 的结构化工具结果；普通 `image_generate` 的 inline
  图片和 `amadeus_image_upscale` 的 document 派生文件都经过权威 asset registry 与唯一
  settlement。按需超分默认 2×，当前请求明确指定 4× 时为 4×；2K/4K 是独立分辨率档位。
  `delivery-assets.ts` 验证 ready registry、canonical root、无 symlink、实际 MIME、size
  和 SHA-256。内部 heartbeat/cron/handoff/system runs silent。
- `ImageGenerationLifecycleCoordinator` 是 detached image task 的单一生命周期边界。
  同一个 version/digest-pinned OpenClaw 2026.9.4 integration 在
  `notifyMediaGenerationAsyncTaskStarted` 之后发 accepted，在
  `wakeMediaGenerationTaskCompletion(params)` 的 authoritative `status=ok|error` 发
  succeeded/failed；不解析 started receipt、completion prose 或 provider 错误。`before_dispatch` 只捕获
  有界的原始 WhatsApp/Telegram 文本（session TTL 5 分钟、最多 512 项）；accepted 时按 runtime taskId
  快照 context（最多 1024 项、TTL 30 分钟），并与不可信的模型生成 image prompt 分字段组合。requestLanguage
  只从原始 inbound 文本确定，不从可能被翻译的 taskLabel 推断。typed route
  来自原 task handle。taskId 状态有界（最多 1024 项），accepted 最多一次，succeeded/failed
  互斥；late failure 不显示，completion retry 使用 taskId 稳定的 deliveryId 和既有 ledger。
  Accepted 提示发送错误不会取消已经调度的生成任务。
- `image-generation-policy.ts` 在 OpenClaw `before_tool_call` 边界把模型输出的
  `image_generate.model` 覆盖重置为空字符串。OpenClaw 2026.9.4 对 hook 参数使用浅合并，
  仅省略字段不能清除原值；native tool 将空字符串视为无 override，随后解析运维配置的
  image capability/fallback。list/status 查询不改写。生命周期文本先取非空 `body`，再回退到
  normalized `content`，原始请求 context 按 session 及 channel/account/conversation 关联补取；
  用户文本只作语言/主题语境，不改变 task 或 delivery 身份。
- 成功只从 OpenClaw persisted `attachments[]` 导入 asset registry。CaptionEnricher 用已注册、
  已校验的实际生成图片调用 OpenClaw multimodal image-understanding API，最多带 480 字符
  原始请求上下文，并读取当前 Agent workspace 的 Kurisu `SOUL.md` 作为风格上下文；语义操作使用
  单一约 30 秒 wall-clock deadline、随剩余时间收紧的 provider timeout 和 bounded request context。
  清晰请求语言会被显式要求并校验；在同一 deadline 内最多重试一次语言错配或早期瞬态 provider error。
  输出规范化并拒绝 JSON/protocol；native caption 上限仍为 1024 字符。超时、模型错误、无效结果或
  语言仍不匹配时返回 omission reason 而不合成文案；caption 不会阻断图片 settlement。
- WhatsApp inline image+caption 通过同一次 `transport.sendMedia({ image, mimetype, caption })`
  原生发送成为一个图片气泡；没有独立的成功 caption text send。`disposition=document`
  仍走原 document/file primitive，不因 caption 支持降级。Telegram 复用同一个 typed caption
  contract，由 native `sendPhoto` 的 caption field 发送；document 仍走 `sendDocument`。
- Start/failure 的 typed semantic input 包含 task/session/channel 和 bounded original request context，
  context 仅为 untrusted language/subject data，不参与 runtime-owned routing、identity 或 delivery ownership。
  文本由当前 Kurisu persona 边界生成并按清晰请求语言校验；语义失败或语言仍错配时才使用本地
  确定性安全 fallback。image-generation Skill 规定同一当前用户意图最多调用一次 image_generate，
  prior lifecycle/failure quotation 不会自动重触发生图；并要求 accepted interim 的普通 Agent final reply silent，
  避免第二条 start acknowledgement。它们是有稳定 taskId key 的 typed lifecycle text notifications，不创建
  或绑定图片 asset；generation failure 不运行 CaptionEnricher、不暴露异常/stack/provider payload。
- `delivery-settlement.ts` 为 channel settlement 使用同一 ledger；重复 deliveryId 不重复发送。
  语音 part 通过同一 9Router `amadeus-tts` bridge，保留 Qwen3-TTS MLX local → Qwen Audio 3.1 → 3.0
  fallback；TTS 失败只用 envelope 中 typed text part。

Lifecycle coordinator、route map 与现有 delivery settlement ledger 是有界进程内状态，不是跨
OpenClaw restart 的持久 exactly-once journal；asset registry 本身保持持久。此前被接受的 1.7.4 baseline image 是
`local/openclaw-amadeus:git-628703c803e7-20260930184906`；其 owner Gates A–F attestation 是历史证据。
1.7.5 候选曾因 `taskLabel` 是模型生成的 image prompt 而非原始用户输入而回滚。最终 source
在 `before_dispatch` 捕获有界 inbound text、按 taskId 快照，并单独携带 runtime-derived requestLanguage；
当前已部署 `local/openclaw-amadeus:git-5444b3a94a82-20261001073247`，自动 gate 全部通过。证据见
`.agent/checkpoints/2026-10-01-amadeus-image-persona-1.7.5-final-release.md`。
## Presentation contract 与时间语义

`@rine-kit/presentation` 是跨能力的结构化用户输出边界，当前提供
`PubgMatchReview`、`PubgPeriodReview` 和 `OwnerNotification` 三类合同。合同先做运行时校验，
再交给 deterministic renderer；数字的 `null` 仍表示未知，事实段通过 `evidenceRefs` 追溯，
不得由 renderer 补成零或猜测成功。

时间分三层处理：输入瞬间保留 ISO instant，PUBG Domain 负责查询周期（默认北京时间 06:00 起始），
renderer 负责用户显示时间。默认同一显示日只显示 `HH:mm`，跨显示日显示
`YYYY-MM-DD HH:mm`；默认正文不泄漏实现时区名、`UTC+08`、`自然日` 或 `业务日` 等内部标签。
市场和 Telemetry 的统计周期可以保持各自的机器证据，但必须在 capability contract 中明确，不能
由全局人格或 workspace 规则解释。

`plugins/amadeus/src/index.ts` 只负责单一 plugin 的 bootstrap；每个 capability 在
`src/capabilities/<name>/register.ts` 注册，公共 lifecycle/工具包装在 `src/shared/`，业务实现
仍留在同一个 plugin 内，不拆成第二个 runtime 或 sender。

`plugins/amadeus/src/voice-reply-prompt.ts` 是经验证 modality 到 Skill 的窄例外：只在同一
WhatsApp `runId` 的可信入站 media fact 明确为 audio 时，将唯一权威
`skills/voice-reply/SKILL.md` 的正文追加到该轮 system context；typed/其他渠道不注入。
追踪仅保存 runId/expiry，TTL 10 分钟、上限 128，不保存 prompt、转录或媒体。这里不能构造
第二 planner、复制业务 Skill 正文、日志记录用户内容或修改 SOUL/全局 AGENTS。

## 原生插件边界

### PUBG

\`plugins/pubg\` 注册：

- \`pubg_resolve_players\`
- \`pubg_search_matches\`
- \`pubg_query_stats\`
- \`pubg_compare_stats\`
- \`pubg_get_match\`
- \`pubg_get_review_facts\`
- \`pubg_query_team_damage\`
- \`pubg_prefetch_telemetry\`
- \`pubg_telemetry_sync_report\`

`pubg_query_team_damage` 是周期队友动作/误伤的唯一批量 Telemetry use case：省略方向时返回
所有 `actor → victim`，指定 actor/victim 时返回单一方向；`source=MELEE` 和
`meleeKind=KICK|PUNCH` 由 Domain 确定性筛选。它自己刷新比赛并逐局确保 Telemetry，不能把
`pubg_search_matches` 的 Match API coverage 当作 Telemetry coverage；不可用对局返回
`partial` 和 `null`，不静默归零。

\`@rine-kit/pubg-domain\` 不导入 OpenClaw、Telegram、WhatsApp、LangBot 或旧 app。它接收
校验后的 platform-neutral selector，返回 status、coverage、asOf、metricVersion、
queryResolved 和 evidenceRefs。未绑定 sender 或缺少 PUBG account 时，plugin 返回明确
identity error，不静默使用默认队伍。

PUBG 的 `pubg_prefetch_telemetry` 是唯一的定时预取入口：每小时刷新玩家列表，增量获取 Match
详情，再对新对局/到期重试对局获取 Telemetry。持久化账本区分 cache hit、成功 fetch 和不可用，
因此 `cacheStatus=FETCHED` 才表示一次成功的官方抓取，底层 `cacheLookup=MISS` 只是说明抓取前
没有缓存，不等价于数据缺失；真正不可用才是 `UNAVAILABLE`。PUBG 工具输出同时提供
`dataUpdatedAt`。LLM 负责把“今天/昨天/复盘”等自然语言识别为结构化意图，Domain 接收
`relative_period` 后按 `Asia/Shanghai` 的 `06:00` 业务日确定性解析；Telemetry 复盘必须携带
当前新鲜 `pubg_search_matches` 的 `resultSetId`，旧结果不会被复用。每日 00:00 的
`pubg_telemetry_sync_report` 只汇总上一自然日并生成 owner outbox 的 D-mail payload；交互查询
仍使用 `06:00` 业务日。官方限流和端点规则以
[PUBG API Rate Limits](https://documentation.pubg.com/en/rate-limits.html) 为准。

### Amadeus

\`plugins/amadeus\` 是唯一多领域业务入口：

- \`amadeus_product_radar\`：显式结构化 watch lifecycle 和 statistics/context。
- \`amadeus_media_organize\`：只调用独立 adapter；同一会话保存 preview，execute 需要
  owner、previewId 和 \`confirm=true\`。
- \`amadeus_nas\`：固定命令 \`nas.status\`、\`nas.disk\`、owner-only \`nas.sleep\`；
  不接受任意 shell。
- \`amadeus_homelab_status\`：MacHostAgent 真实 macOS host、固定服务探针和独立 OpenWrt endpoint；读取为主，显式 owner/cron
  才能通知，不负责重启。
- \`amadeus_kook_group_members\`：只能读取当前 KOOK channel/guild，不主动推送。
- \`amadeus_notify_owner\`：不接受 channel/recipient 参数，接受已校验的
  \`owner_notification\` presentation 或 \`WorldlineNotificationIntent\`。Intent 的 theme 由
  deterministic policy 选择，severity 与 significance 分离；两者都只能写入 owner outbox，
  当前 delivery policy 才固定 WhatsApp owner。
- \`amadeus_vps_service_info\`、\`amadeus_vps_live_status\`、\`amadeus_vps_usage\`、
  \`amadeus_vps_system_status\`、\`amadeus_vps_services\`：只读 KiwiVM/API 与固定 SSH probe；
  不接受 endpoint、unit、shell、VPS 控制动作或通知目标。traffic state 保存在 \`/data\` 外部
  文件，失败返回 stale/error，不能把未知值归零。
- Identity tools：\`identity_resolve\`、\`identity_get_person\`、
  \`identity_bind_channel\`、\`identity_add_alias\`、\`identity_link_account\`、
  \`identity_list_candidates\`、\`identity_confirm_candidate\`。observed alias 只作为候选，
  必须经 Arthur 确认后才成为 authoritative binding。
- `amadeus_market_overview`、`amadeus_market_quote`、`amadeus_market_intraday`、
  `amadeus_market_session`、`amadeus_market_movers`：通过 Longbridge OpenAPI OAuth 2
  读取 `.IXIC.US`、`.NDX.US`、`.SPX.US`、`.DJI.US` 和显式 US equity 的公共行情；前收、涨跌、
  百分比、区间、方向和显示格式由确定性 domain/presentation 计算。 Longbridge trading-day/session
  是开收盘有效性的唯一依据；不可用时返回结构化失败，不发送旧值或假值。 OpenClaw cron 只触发
  检查，固定时钟不取代交易日事实，并只把有效结构化通知交给 owner outbox。

### Owner notification contract

Product Radar、Codex hook、媒体完成、HomeLab、市场和 PUBG 同步都使用同一 v1 event；新生产者
先提交 \`WorldlineNotificationIntent\`，再由确定性 policy 生成 presentation：

\`\`\`json
{
  "version": 1,
  "type": "owner_notification",
  "eventType": "business_event",
  "severity": "info",
  "significance": "notable",
  "theme": "worldline_observation",
  "eventKey": "stable-idempotency-key",
  "source": "business-source",
  "headline": "human headline",
  "facts": [
    { "label": "fact", "value": "value", "evidenceRefs": [] }
  ],
  "summary": "body",
  "occurredAt": "ISO-8601",
  "worldLineClosing": true
}
\`\`\`

事件不含 channel、recipient、bot token 或平台 ID。旧 outbox 中的 `title/message` 仅在读取重试时
做一次性内存兼容转换，新写入统一为上述合同。业务可以写
\`/DATA/AppData/openclaw/notifications/*.pending.json\`；OpenClaw worker 负责
WhatsApp owner 投递、合同渲染、长消息分段、sent marker 和幂等 retry。Telegram/KOOK 只作为聊天入口，
不作为 proactive target。

## 独立外部服务

- Product Radar 使用自己的 SQLite、changedetection 和 FashionSigLIP 配置，通过 HTTP 接收
  native plugin 的 structured request；不依赖 OpenClaw 进程回调。
- media-organizer-adapter 是独立 read-only container image，拥有明确的 downloads/media/
  backup mount；OpenClaw 不挂载媒体目录、不挂 Docker socket。
- NAS SSH key、Telegram/KOOK token、PUBG key/team、WhatsApp owner target 和 9Router
  credential 都在运行时 secret 文件或外部 env。
- KiwiVM VEID/API key、VPS read-only SSH key 和 known-hosts 文件都在运行时 secret；VPS
  SSH user 应使用受限 forced-command key，OpenClaw 容器不挂载通用 root SSH key。

## CasaOS 发布

canonical runtime 是 host profile 指定的 OrbStack CasaOS machine（M204 当前 `example-node`）：

- OpenClaw Compose：\`/var/lib/casaos/apps/openclaw/docker-compose.yml\`
- Product Radar Compose：\`/var/lib/casaos/apps/product-radar/docker-compose.yml\`
- OpenClaw AppData：\`/DATA/AppData/openclaw\`
- Identity SQLite：\`/DATA/AppData/openclaw/data/identity.sqlite\`；可选外部预设文件为
  \`/DATA/AppData/openclaw/data/identity-presets.json\`，生产 channel ID/JID 只留运行时数据。
- VPS traffic state：\`/DATA/AppData/openclaw/data/vps-usage-state.json\`；KiwiVM credentials、
  read-only SSH key 和 known-hosts 文件位于 \`/DATA/AppData/openclaw/secrets/\`，不进入 Git。
- 固定基础镜像：\`ghcr.io/openclaw/openclaw:2026.9.4\`，使用已核验 ARM64 digest
- provider：\`9router:20128/v1\`，默认 route \`nine_router/arthur-combo\`
- media adapter、Product Radar、changedetection 和 9Router 作为独立依赖保留

部署脚本的镜像策略是：

- \`--apply --build-auto\` 读取 CasaOS 当前容器的 immutable Git image tag，只构建受影响的
  OpenClaw 或 Product Radar 镜像；workspace、SOUL/AGENTS、config、Compose 和脚本改动不
  会触发镜像构建。
- \`--apply --no-build\` 复用现有两个镜像，并对镜像 source commit 做 stale check；若业务
  source 已经超出镜像，脚本 fail closed，要求改用选择性的 build 选项。
- \`--apply --build-openclaw\`、\`--apply --build-radar\` 是单镜像构建入口；\`--apply --build\`
  是保留的全量双镜像 release 入口，并执行完整验证。

无论是否构建，apply 的切换/验收顺序是：

1. Git clean、按受影响镜像执行定向验证和 secrets scan；全量 \`--build\` 额外执行完整
   build/typecheck/test。
2. 只构建并加载需要更新的 ARM64 immutable image，其他服务复用已加载 image。
3. 在仓库外备份 compose、config、secret、OpenClaw SQLite 和旧 app 状态。
4. 只验证现有 OpenClaw 运行时 secret 文件和 owner/Telegram 配置；旧 LangBot DB、旧
   app/data 和旧凭据只留在仓库外 checkpoint 用于审计/人工恢复，不参与运行时 fallback。
5. 新 compose/config 预检，确认两个 plugin 和两个 Skill 都已加载。
6. 使用 immutable image 在 CasaOS Compose 执行 `up -d --no-build`；已退休 runtime 不重新启动。
7. 检查 health、可用外部服务、NAS read-only SSH、channel status 和真实 WhatsApp owner outbox；保留回滚 checkpoint。

旧数据仅用于备份/审计/恢复，不作为运行时 fallback；未执行旧架构回滚演练。

## Voice I/O historical runtime boundary

先前的 OpenClaw TTS 接入与 WhatsApp 语音实测属于历史证据，不能作为本次源码切换
已在生产生效的证据。当前受控声学服务仍为 9Router `amadeus-tts` bridge；
WhatsApp ingress 的已验证 audio lease、失败 admission、typing 和 per-session queue
保留为 transport lifecycle，交付语义由上面的 v2 typed contract 独占。
