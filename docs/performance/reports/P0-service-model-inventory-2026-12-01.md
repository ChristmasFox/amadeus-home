# P0 全仓服务与模型路径盘点

盘点日期：2026-12-01  
代码基线：`e7fae7b31d0a0e8c245c167b5808f9f2c8e1f8fa`  
证据类型：仓库源代码、部署模板与仓库文档静态盘点；另只读核验 Lab 容器状态和挂载配置的非敏感字段，未读取 Gate 配置或进程。

## 运行边界

- 操作员已澄清 Lab 正常运行、只有 Gate 停用。部署前服务盘点只读检查 Lab 容器健康状态和挂载配置白名单字段；固定模型请求从本机一次性 profile 经 9Router 发出并受审计。随后性能钩子沿 Lab main 候选路径部署；标准候选 smoke 在隔离的 group-shaped session 中通过现有 `nine_router/arthur-combo` 路由，不含 WhatsApp delivery，也不计入固定模型性能证据。Lab 当前为 running/healthy、WhatsApp linked/running/connected；Trace mode 关闭，模型/persona 配置未改。Gate 配置和进程未读取或改变。
- 其他本机或独立服务的当前运行状态没有在本轮核实；仓库声明、部署模板和历史记录都不等同于实时健康证据。
- 因而表中的“代码路径”只说明服务具备哪些调用路径；没有列出任何未经当前运行态证据确认的模型 ID、密钥、容器状态或活动请求。

## 服务目录

| 服务/边界 | 源码与部署入口 | 代码中可达的模型/后台路径 | 本轮状态证据 |
| --- | --- | --- | --- |
| Lab / OpenClaw | `infra/docker/casaos/openclaw`、`integrations/openclaw`、`plugins/amadeus`、`plugins/pubg` | 主 agent 由 OpenClaw provider 配置；当前挂载配置白名单字段显示 `nine_router/arthur-combo` 主路由、Qwen compaction 与 Qwen embedding 路径。Amadeus 插件另有 owner DM digest 直连 9Router 和图片生命周期 `subagent.complete` 路径。 | 候选镜像 `local/openclaw-amadeus:git-45671b68bc9b-20261201124656`，容器 running/healthy，WhatsApp linked/running/connected；Trace mode off。标准候选 smoke 走 `arthur-combo`，不计入 fixed-model 样本。独立 fixed-model profile 的真实请求证据见 P0 readiness 与样本记录。 |
| Gate / PUBG SaaS | `apps/pubg-saas/src/gateway.ts`、`public-sync-worker.ts`、CasaOS Gate-Local 模板 | `MODEL_BASE_URL` / `MODEL_ID` / `MODEL_API_KEY` 构造 public agent；同一 agent model 可供记忆意图分类和 auto-learn consolidation 使用。独立 `GATE_MEMORY_EMBEDDING_*` provider 可供检索和索引 worker 使用；embedding 可由 `GATE_MEMORY_EMBEDDING_ENABLED=0` 显式关闭。 | Gate 停用；本轮没有读取 env、连接 PostgreSQL 或运行 worker。源码默认值不能证明部署 feature flags。 |
| Gate memory admin worker | `apps/pubg-saas/src/gate-memory-admin.ts` | 管理任务在需要 embedding 时单独创建 embedding provider；不是固定模型 profile 的一部分。 | 未运行；Gate 停用。 |
| Product Radar | `apps/product-radar`、`infra/docker/casaos/product-radar` | 周期 feed 扫描、SQLite、Changedetection webhook；similarity watch 可请求本机 FashionSigLIP 图像 embedding，并以 Sharp 特征作恢复路径。不是对话 LLM。 | 本轮未查看运行态；部署模板和 README 仅提供代码路径证据。 |
| FashionSigLIP sidecar | `apps/fashion-siglip/server.py`、Product Radar README | 本机 Apple MPS 上的 `Marqo/marqo-fashionSigLIP` 图像 embedding 服务；Product Radar 通过本机 HTTP 调用。 | 本轮未启动或采样。 |
| Amadeus Image Service | `apps/amadeus-image-service` | 本机 Real-ESRGAN 显式图片放大与资产登记；由 OpenClaw 工具发起，非对话模型。 | 本轮未启动或采样。 |
| Qwen Image Lab | `apps/qwen-image-service`、`infra/macos/qwen-image-*` | 本机 Qwen-Image/Fun-Acc 图片生成与编辑；单活动任务、受控 profile。 | 本轮未启动或采样；不进入 fixed-model profile。 |
| Qwen3-TTS | `apps/qwen3-tts-service`、`infra/macos/qwen3-tts-*` | 本机 Qwen3-TTS 主路由，代码还声明 Qwen Audio 3.1/3.0 fallback 路径。 | 本轮未启动或采样；不进入 fixed-model profile。 |
| PUBG Intelligence Lab | `apps/pubg-intelligence-lab` | 可选研究模型由 `PUBG_INTELLIGENCE_AI_*` 或受保护外部配置注入；配置完整但未指定 model ID 时源码默认 `google/gemini-2.5-flash`。 | 独立研究应用；本轮未启动或读取外部配置，不可纳入 P0 模型基准。 |
| media-organizer-adapter | 外部注册服务；本仓库没有可重建源码/compose | 独立执行媒体扫描、preview、文件操作和验证；Amadeus 插件只负责调用与 same-session preview policy。 | 不可重建；本轮不连接。只有 Amadeus 宿主编排 fixture 基线，adapter 内部与 I/O 无样本。 |

## 固定模型 profile 的隔离检查

仓库中的 `scripts/performance/build-openclaw-fixed-model-profile.mjs` 与 verifier 将 profile 锁定到 `openai/gpt-6.1-terra / low`、空 fallback、单 provider/单模型与 loopback broker；关闭 proactive compaction、memory search、`memory-core`、heartbeat、cron、image/audio/media routes；拒绝非白名单插件，并拒绝通过 `sessions_spawn` 派生 agent。profile 和进程级 sandbox 已通过本机 fake upstream 的 synthetic-only 测试。

合成证据证明**生成配置与本机隔离机制**按固定条件工作。另一个本机隔离 fixed-model profile 经 9Router 取得了 `gpt-6.1-terra / low` 的一组请求/响应，并由进程级 broker 核验目标别名、精确请求预算和 0 次辅助模型调用；它没有证明 Lab Agent 的真实运行请求、Lab 配置下的 9Router combo 目标解析或任一 Lab egress。当前 Lab 配置快照显示 combo/Qwen 路由，不能直接作为 fixed-model profile 使用。单靠配置 verifier 不能证明 Lab 插件未触发隐藏调用。

## 后台调用触发点与 P0 影响

- OpenClaw 默认记忆、compaction、heartbeat、cron、voice/image/media routes 是独立辅助路径；固定 profile 必须显式关闭，不能依赖部署缺省值。
- Amadeus owner DM digest 在对应 session reset 路径可经 9Router completion；图片生成生命周期消息可调用 runtime subagent completion。这些行为属于 Amadeus 插件内部，`plugins.allow: ["amadeus"]` 本身不会禁用它们。
- Gate auto-learn scheduler 可使用 public agent model 做记忆整理；Gate memory index/retrieval 可使用单独 embedding provider。Gate 停用期间无法验证线上 feature flags 或有无排队任务。
- Product Radar scheduler 可触发相似商品扫描；未命中向量缓存时可能访问 FashionSigLIP sidecar。此本机视觉模型不参与 fixed-model benchmark。
- Qwen Image、Qwen3-TTS、Real-ESRGAN 与 PUBG Intelligence Lab 是独立 model-backed 服务，不属于 P0 固定模型样本；fixed profile 应保持其路由关闭，engineering benchmark 只用确定性 fixture。

## 未满足的 P0 证据

1. Lab 容器 healthy 且已只读读取配置白名单字段，但缺队列、服务调用计数与实时插件钩子证据；Gate 停用，缺其运行态及 PostgreSQL 路径证据。
2. 尚无真实 `gpt-6.1-terra / low` 出站请求和可信上游响应配对证据；不能证明目标模型实际可用或 reasoning level 被实际序列化。
3. 9Router combo 的内部模型解析、fallback 和任何隐藏辅助请求仍未在运行时验证。
4. Gate memory model/embedding 的部署 feature flags 与积压索引任务未知；不将源码配置路径当作活动状态。
5. media-organizer-adapter 没有本仓库可重建运行时；scan、preview、execute 的真实传输、文件 I/O、校验和通知时间未知。

本盘点扩大了静态 P0 覆盖面。候选发布更新了 Lab OpenClaw 镜像并按发布流程执行了重启；未改模型/persona 配置、未连接数据库，也未向真实 WhatsApp 收件人发送测试消息。候选 chat smoke 使用 `arthur-combo`，不是 fixed-model 样本。当前 P0 已有隔离真实模型 egress 证据和运行时插件注册证据，但 Trace mode 关闭，仍需安全隔离的 Gateway fixed-model profile 与可关联阶段测量，才能评估 Exit criteria；Gate 未启动、检查或改变。
