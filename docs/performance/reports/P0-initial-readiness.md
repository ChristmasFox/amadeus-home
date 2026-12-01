# P0 初始测量就绪度

采集日期：2026-12-01  
基线源码：e7fae7b31d0a0e8c245c167b5808f9f2c8e1f8fa

全仓静态服务与模型路径盘点见 `P0-service-model-inventory-2026-12-01.md`。该盘点结合仓库静态路径与 Lab 当前只读快照，区分代码可达路径、配置文件内容和实际请求运行态；未将源代码默认值推断为当前配置。

## 当前证据

操作员已澄清：Lab 正常运行，只有 Gate 停用。P0 源码已沿仓库 main 候选路径部署：Lab OpenClaw 1.17.4 运行镜像 `local/openclaw-amadeus:git-45671b68bc9b-20261201124656`，容器 healthy，WhatsApp linked/running/connected，Amadeus 插件注册通过。保护点为 `/DATA/AppData/openclaw/data/deploy-recovery/amadeus-openclaw-20261201124656`，前一镜像为 `local/openclaw-amadeus:git-fa9713d69fb6-20261201075622`。Lab 模型和 persona 配置未改。曾有一次只用于采集的 Compose override 暂时开启 Amadeus sampled trace；采集后已移除 override 并恢复原 Compose 定义，Lab sampled trace mode 关闭，容器当前 healthy。Gate 保持停用且未检查或启动。

在不读取 Lab 配置/会话、不改 Lab 配置、不重启 Lab 的前提下，新增一组隔离 Gateway 固定模型测量：临时 HOME/state/workspace、临时 loopback Gateway、固定 profile、无 channel/tool/delivery；进程树网络策略只允许本机审计 broker 和该临时 Gateway 端口。5 次预热与 20 次正式调用均经本机 9Router，25/25 实际请求/响应为 `gpt-6.1-terra / low`，路由别名 `cx/gpt-6.1-terra` 匹配，辅助调用 0、fallback 0，严格 broker egress 审计通过。采集到 25 条与 Gateway agent 请求关联的 `model.wait` trace。采集代码为 `adadb914bedb5470f57a54509d20f4e563434367`，工作树 clean。20 次正式样本 Gateway agent CLI 耗时 min/P50/P95/P99/max 为 6,031.387/6,935.877/23,362.611/24,487.977/24,487.977 ms；上游往返为 5,580.373/6,504.994/22,716.422/24,037.399/24,037.399 ms；逐样本上游外耗时 P50/P95 为 422.483/610.925 ms，上游等待占总时长的配对比例中位数 94.027%。Gateway model.wait hook P50/P95 为 6,508/22,720 ms，TTFB P50/P95 为 6,358/22,653 ms。P99 在 n=20 时为最大值，标记不稳定。机器结果见 `baseline/fixed-model-nine-router-gateway-2026-12-01.json`，完整脱敏汇总与原始 trace 留在私有系统临时目录。

这是 Gateway `agent` RPC 的合成请求路径：没有 channel ingress、message dispatch、工具执行或 delivery。实际 trace 只出现 25 条相关联的 `model.wait`；`message.received_hook`、`queue.wait`、`context.preparation`、`tool.execution`、`agent.total` 和 `delivery.transport_send` 均未出现。Gateway agent CLI 外部耗时减去上游往返不等同纯非模型业务时间。一次先行正式批次因 runner 外层时限误设为 150 秒，在完成 18/25 后被截断，整批未纳入分布；修正时限后的完整批次才作为基线。Amadeus 插件内 global-fetch audit 记录为 0；目标 profile 的全部模型流量由严格 broker 观察并受进程树网络白名单约束。

再增加一组隔离 Gateway 媒体扫描链路样本：5 次预热、20 次正式样本，使用唯一可选工具 `amadeus_media_organize` 的 `scan` action；媒体 adapter URL 指向 sandbox 允许的本机 loopback fixture，由 fixture 返回合成候选信息。50/50 个模型请求与响应均通过 9Router，实际为 `gpt-6.1-terra / low`，辅助调用与 fallback 均为 0；25 次扫描请求全部命中 fixture，无意外请求，sandbox 退出码为 0。20 个正式样本中，Gateway agent CLI 耗时 P50/P95 为 23.124/40.837 秒，上游往返为 22.451/40.177 秒，上游外耗时为 660/715 ms，配对上游等待占比中位数为 97.09%。真实 Amadeus 工具和 Trace 阶段已贯通：`tool.execution` P50/P95 12/15 ms，`media.organize.scan` 3.855/5.208 ms，`media.adapter.scan` 3.799/5.123 ms。模型等待占主要时长；这些 adapter stage 数值仅代表 loopback fixture 的传输与编排，不代表真实 adapter 或磁盘 I/O。采集结果见 `baseline/fixed-model-nine-router-gateway-media-scan-fixture-2026-12-01.json`；原始 JSONL 和汇总留在私有临时目录。该场景没有 channel ingress、真实文件操作、用户通知或 Gate；未修改、重启或发送消息到 Lab。

另以隔离临时 HOME/state 验证 OpenClaw 2026.9.4 官方 `diagnostics-otel` exporter。插件通过 OpenClaw 官方安装流程安装，状态为 enabled/loaded，`trustedOfficialInstall=true`；实验 runner 在检查此信任状态后才启动 Gateway。配置只导出 trace，`captureContent=false`，OTLP HTTP protobuf receiver 绑定 `127.0.0.1`，sandbox 只开放到临时 Gateway、模型审计 broker、synthetic scan fixture 和该 receiver 的 loopback 连接。没有向 Lab 安装或启用插件。

这组 5 次预热 + 20 次正式样本仍通过 9Router 固定模型合同：50/50 请求与响应均为 `gpt-6.1-terra / low`，route alias `cx/gpt-6.1-terra` 匹配，辅助调用 0、fallback 0，25 次 scan 全部命中本机 synthetic fixture。Exporter 收到 51 个请求，拒收 0 个，解码 262 个 span、137 个 trace group，其中 125 条 parent link 可在收集到的 span 中解析。官方阶段计数覆盖 25 轮（含 5 次预热）：context assembled 25、RPC dispatch/handler/response 各 25、run/harness 各 25、model call 50、model usage 25、tool execution 25；context assembled span 是 0 ms instant event，不作为阶段耗时。正式样本 Gateway agent CLI P50/P95 为 24.591/42.755 秒，上游模型往返为 23.842/42.075 秒，上游外耗时为 653/742 ms；`tool.execution` P50/P95 为 12/14 ms，媒体 fixture scan stage P50/P95 约 3.9/4.9 ms。错误为 0。P99 在 n=20 时等于最大值，不稳定。

Exporter 自身 core spans 内 parent links 可解析；Amadeus 自定义 trace 与官方 OpenTelemetry trace ID 没有重合，因此两套 trace 仍未合并为一条跨插件 trace。该运行没有 channel ingress，也未启用 OTel metrics；队列等待指标、真实 Lab 消息路径、实际 media adapter、文件系统 I/O 和交付均未测。该 OTel 运行额外启用了 instrumentation，且模型上游延迟有波动，不能与之前无 exporter 的 Gateway scan fixture 基线做前后性能比较。脱敏汇总见 `baseline/fixed-model-nine-router-gateway-media-scan-otel-2026-12-01.json`，span ID、原始日志和审计 JSONL 留在权限受限的系统临时目录。

操作员同意继续受控验收，要求不影响 Lab 使用，并允许必要时重启。固定模型 `openclaw-agent-exec` 在临时 HOME/工作区运行，合成输入为 `Reply with the single word OK.`，不注册工具。首次按 30 秒 CLI 超时采集 5 次预热和 20 次正式样本时，有 3 次没有配对上游响应证据（1 次预热、2 次正式），严格模型锁使整批失败并作废。将**隔离 runner**超时提高到 90 秒后，第二批 5 次预热和 20 次正式样本全部完成：25/25 请求与响应配对，实际模型 `gpt-6.1-terra / low`、9Router alias `cx/gpt-6.1-terra` 均匹配，辅助模型调用 0、fallback 0，manifest 与 child summary 对账通过。

20 次正式样本中，单次 `agent exec` 总耗时 min/P50/P95/P99/max 为 7,337.611/8,140.077/16,978.357/31,654.785/31,654.785 ms；broker 上游往返为 5,575.369/6,677.511/15,722.756/30,393.280/30,393.280 ms。逐样本相减后的上游外耗时 P50/P95 为 1,286.706/2,062.197 ms；上游等待占逐样本比例的中位数约 83.36%。这是 `agent exec` 冷进程、无工具、无 channel 的隔离场景；上游外耗时包含 CLI 启动和响应处理，不等同完整的非模型业务耗时。P99 在 n=20 时等于最大值，标记不稳定。早先的直接 9Router 探针约 8.33 秒返回，不纳入正式分布。密钥未显示或写入文件，也未使用官方 OpenAI 直连凭据。机器可读结果见 `baseline/fixed-model-nine-router-agent-exec-2026-12-01.json`。

本地 OpenClaw 2026.9.4 文档 `plugins/amadeus/node_modules/openclaw/docs/gateway/config-extensions.md` 说明插件代码变化需要 Gateway restart。性能包、插件和 runner 的 focused build/tests 已通过；`pnpm test:performance` 为 41 项全通过，候选完整 build/typecheck/回归及 live smoke 也通过。首个候选因漏建 `@agent/performance` 而在切换前失败；修复 `build:amadeus` 依赖顺序后，第二个候选成功。候选切换按授权重启了 Lab Gateway；追踪当时关闭，没有采集生产会话。候选验收通过正常发布 smoke，使用现有 `nine_router/arthur-combo`，不计入固定模型基线。标准发布脚本发送 owner notification；Gateway 启动还执行了积压的 2026-11-30 PUBG daily review 并标记为 `sent`。没有向真实 WhatsApp 收件人发送测试消息，也没有触碰 Gate。

只读检查 Lab 配置得到 OpenClaw `2026.9.4`，默认入口为 `nine_router/arthur-combo`，默认 `thinkingDefault` 为 `low`，OpenClaw 显式 fallback 数量为 0，heartbeat 周期为 `0m`，没有 agent 级模型覆盖。9Router combo 内部解析到的模型、实际出站推理参数和 fallback 行为仍未知。该维护者实例配置不是 P0 固定模型 profile，不能用于证明 `gpt-6.1-terra / low`。

进一步的白名单配置盘点发现，Lab 的 `agents.defaults.compaction.model` 指向 `nine_router/Qwen/qwen-plus`；`compaction.enabled` 未显式设置，而 OpenClaw 2026.9.4 schema 默认启用自动 compaction。`memory.search` 指定 `openai-compatible` provider 和 `Qwen/qwen3.7-text-embedding-flash`，`memory-core` 插件当前启用；`memory.search.enabled` 未显式设置。OpenClaw 配置没有 `cron` 段，agent 列表为空，8 个插件入口均启用。因而当前 Lab 除主路由 combo 外还包含 compaction 与 embedding 辅助模型路径；禁止拿这份配置执行 P0 固定模型样本，也没有触发这些路径。

Lab 配置没有显式 `diagnostics` 段；OpenClaw 2026.9.4 schema 缺省启用 diagnostics。Trace 开启后的 live probe 发现，宿主没有向 Amadeus 插件服务上下文提供可选的 `internalDiagnostics` capability，运行日志为 `performance trace diagnostic stream unavailable`。因此 Amadeus 订阅服务没有收到 core queue、context assembly、dispatch 或 transport-delivery 事件；OpenClaw 插件 SDK 文档将该 capability 标为可选并用于可信 diagnostics exporter。不能通过假设 `diagnostics.enabled` 就认为 Amadeus 插件能访问这些事件，也不应绕过该信任边界。当前 Lab 默认主路由是 `nine_router/arthur-combo`，另有 Qwen compaction 与 embedding 路径；没有用这个组合配置执行固定模型性能样本，也没有改写模型配置。

新增了可复用的 Trace/Span、JSONL benchmark harness 和模型证据校验器；候选镜像已包含 Lab 插件阶段钩子与 internal-diagnostics service。合成插件集成测试验证了脱敏、私有文件权限、发送结果计时和模型锁接线；候选 live smoke 验证插件可注册，但没有开启 Trace，也没有真实 Gateway 阶段样本。仓库原有局部基准仍使用不同的输入、入口和输出格式，不能直接组成全域基线。

已完成一个不依赖运行服务的 Lab 组件基线：对插件中的 resultBytes helper 使用固定 138,200 字符合成结果，5 次预热、100 次正式测量，错误 0/100；P50 0.131542 ms、P95 0.188459 ms、P99 0.285292 ms。CPU、RSS、heap 与 GC 数值见同目录 machine-readable 结果。Event Loop Lag 只有 1 个观测点，标记为无效。该结果只证明这个序列化辅助函数的局部成本，不用于推断完整交互瓶颈。

另完成 OpenClaw 2026.9.4 钩子与 internal-diagnostics v2 合成基线：固定生命周期 3 组独立运行，每组 5 次预热、1,000 次测量，合计 3,000 次，错误 0。每次运行先在 macOS `sandbox-exec` 下探测 loopback 并确认返回 `EPERM`，再禁止整个 benchmark 进程树的入站、出站和 bind 网络。每次调用覆盖 ingress、context、插件模型钩子、核心 model-call start/completion、tool、queue wait、dispatch、agent、首个 payload 启动和 transport send result，并把安全 span 写入私有 JSONL；三组 P50/P95/P99 中位数为 0.062042/0.096708/0.119292 ms。详细运行 ID、CPU/内存/GC 统计和指纹见同目录结果。Event Loop Lag 每组只有 9 个观测点，仍标记为无效。它测的是合成 callback 与 trace 写入开销，不是实际消息链路时延。

Lab 的 OpenClaw 2026.9.4 插件钩子提供 trace context、模型时长/TTFB/字节数、工具时长、有效模型配置和 agent 结束状态。代码中的 internal-diagnostics service 设计为订阅核心模型调用开始/完成/失败、model failover、queue wait、context 字符数、dispatch 时长和 transport delivery 起止/结果，并传入 `includePrivateData: false`。但 live Gateway 未向 Amadeus service context 提供可选的 `internalDiagnostics` capability，因此这部分订阅没有启动；无 trace context 的核心模型事件也无法通过该服务得到关联。该 service 已进入当前候选镜像，但只证明插件注册成功，不证明宿主授予了该 capability。Lab sampled trace mode 曾由一次性 Compose override 临时开启，现已恢复原 Compose 并关闭；当时只观察到部分 public hooks，没有真实 message ingress、queue、context assembly、dispatch 或 transport delivery 样本。隔离 Gateway 的合成 agent RPC 只验证了相关联的 `model.wait`，不能替代真实消息链路。OpenClaw 官方 `diagnostics-otel` exporter 已在隔离 Gateway 验证官方安装信任、core 阶段 span 导出和父子关联；这不代表它已在 Lab 启用，也没有给 Lab channel ingress 提供样本。Amadeus 插件把 `message_sent` 记录为 `delivery.send_result`；core diagnostic delivery 记录 connector 发送结果，两者都不代表用户已收到或已读。`agent_end` 到 outbound send 的真实 trace 关联尚未在 Lab 运行时验证。session/history 读取、出站 reasoning 参数、网络连接分段和用户侧交付确认仍缺实测证据。

之后操作员授权采集一条普通 Lab WhatsApp 消息。短时 sampled trace override 使用 100% 抽样率、只写阶段 span 的容器临时目录；没有配置 exporter，也没有记录正文。该窗口中的 trace 文件仍为空，操作员报告 Kurisu 未回复。采样期间 WhatsApp 查询为 linked/running/connected，容器 healthy；日志统计有一条 timeout 和一条 error，但旧容器在恢复原 Compose 时被替换，无法把它们可靠关联到该消息。采样 override 随即移除，容器按原始 Compose 重建并恢复 healthy，WhatsApp 仍为 linked/running/connected，Trace 环境变量已清除。容器重启与消息时间重合可能导致这次请求没有处理，但没有证据确认根因；此消息没有形成可用 ingress/agent/delivery 样本，内容未进入基线文件。

只读查询确认当前 Lab `channels.whatsapp.pluginHooks.messageReceived=true`；因此不能用 WhatsApp 默认关闭 plugin hook 来解释空 trace。OpenClaw SDK 类型文档注明 inbound `message_received` 与 agent hooks 会带 `runId`，但该候选版 Amadeus `message_received` handler 只接受原生 `traceId`，会在没有该字段时提前退出。另一个实际关联缺口是 `after_tool_call` 未使用 `before_tool_call` 已按 `toolCallId` 保存的 trace link。P0 分支已对这两处做局部观测修正：用带进程作用域的 SHA-256 派生 ingress trace ID，并在结束工具钩子从原映射取回 trace ID/correlation；不会把正文、run ID 或工具参数写入 trace。Amadeus 插件 TypeScript typecheck 已通过。修正未合并/部署到 Lab，也尚无新 live 样本；运行镜像仍为既有候选版。上述 trace 缺口不能解释 Kurisu 未回复，原因仍未确认。

新增 fixed-model profile 配置预检脚本，并以合成配置验证合法 profile 通过；当前 Lab 类型的 combo/Qwen 路由、utility/image/PDF/voice/subagent 辅助路由、compaction memory flush、非官方 provider endpoint、额外 provider 模型、媒体模型、内部后台 hook 和非白名单插件会失败，错误输出只包含违规代码。该脚本没有改写或应用 Lab 配置，也不能替代真实运行时审计。

固定模型 loopback egress broker 和 sandbox runner 已加入。固定模型命令通过父进程 broker 向单一 upstream 转发，子进程树只能连接该 loopback TCP 端口；其他 loopback 端口、bind、入站、Unix socket 与 Mach lookup 都被拒绝，子进程继承策略。broker 在场景看到响应前核验响应 model，并记录脱敏请求/响应证据；runner 按预热和正式样本核对精确模型请求预算，父进程复核证据和 child summary。合成 fake upstream 测试验证配置、隔离与多样本审计；真实 9Router 运行补充了 25 条固定模型请求/响应及上游耗时证据。真实样本来自临时 profile，不加载 Lab 配置、会话或凭据。

该 OpenClaw `agent exec` 固定 profile 运行产生空的插件 hook trace 文件：在这个 headless embedded execution 路径中，没有观察到注册的 agent 阶段钩子事件。插件的 callback、脱敏与 `untraced` 行为由独立合成 hook 测试覆盖。候选版 Gateway 已注册 Amadeus 插件。Lab sampled trace probe 在 2026-12-01 14:30 UTC 捕获到一组没有 `message.received_hook` 的运行事件，共 14 个 span、2 个 trace group：`context.preparation` 1、`model.wait` 4、`model.effective_config` 1、`agent.total` 1 位于 correlated group；另有 7 个 `tool.execution` span 落在单独的 untraced group，无法关联到该 agent trace。没有 `queue.wait`、`context.assembled`、`message.dispatch` 或 transport-delivery span。该时间点与已配置的自动任务时段重合，但事件源无法由这组样本确认；模型路由不符合固定模型合同，所有模型耗时均不纳入性能分布。WhatsApp 状态在短暂容器重建后仍为 linked/running/connected，容器 healthy；未向真实 WhatsApp 收件人发送测试消息，Gate 未检查或启动。一次性 trace 文件权限为 `0600`，留在 Lab 容器临时目录。

新增媒体整理宿主编排 fixture：以确定性 in-process adapter 与 notifier 覆盖 `scan → preview → execute → owner notification`，在工程 profile、网络禁用、并发 1 下运行 20 次 warmup 和 1,000 次正式样本，错误 0。端到端宿主编排 P50/P95/P99 为 0.014458/0.026625/0.037667 ms；scan、preview、execute 以及通知各 stage 的测量值见 `baseline/media-organize-fixture-2026-12-01.json`。另用模拟 OpenClaw 工具注册与钩子验证媒体阶段写入同一 trace、挂在工具父 span 下，并以哈希执行 ID 与 `tool.execution` 关联。该注册测试不代表 Lab 运行时验证。fixture 只测 Amadeus 编排与 trace 开销；没有调用真实 adapter、扫描或移动文件、发送通知，也没有测量网络与磁盘 I/O，所以这些微秒级结果不能代表用户实际整理耗时。Lab 当前没有 `media-organizer-adapter` 容器，`/var/lib/casaos/apps/media-organizer-adapter` Compose 目录缺失，只有 `/DATA/AppData/media-organizer-adapter` 状态目录存在；本轮未启动或恢复该消费者，也未读写媒体文件。Event Loop Lag 仅有 4 个采样点，标记无效。

## 瓶颈排序

当前没有足够的正式样本证明任一代码热点是 Top 瓶颈。先把下面的未知项列为测量缺口，不将代码审阅猜测写成性能结论：

1. Lab 消息队列等待与 agent 执行耗时的占比未知；模型时长需和本地阶段分开。
2. Lab session/history 读取、context 组装、工具调度和工具执行的 P50/P95/P99 未采集。
3. WhatsApp/Telegram 首个可见响应和 transport send result 的时延未通过真实请求关联到 trace；OpenClaw hook 不证明用户侧收到或已读。
4. 非模型组件的真实负载输入、缓存命中/未命中、并发配置与系统资源快照尚未固定。
5. 固定模型隔离 `agent exec` 基线已通过 5 次预热 + 20 次正式样本验证：25 个请求/响应均为 `gpt-6.1-terra / low`，目标路由别名匹配，辅助调用与 fallback 均为 0。该 headless profile 没有产生 hook trace。
6. 固定模型隔离 Gateway agent RPC 已完成 5 次预热 + 20 次正式样本；只含 `model.wait` 的 CLI 场景不含 WhatsApp ingress、队列、context 或交付。另完成 Gateway 经真实 `amadeus_media_organize` scan tool 调用本机 synthetic fixture 的 5+20 样本，确认工具阶段 trace 可关联；模型请求/响应 50/50 合同有效。两者都不是 Lab 的真实消息链路。
7. 媒体宿主 fixture 和 Gateway loopback scan fixture 均已测量，但 Lab 的 adapter 容器与 Compose 目录仍缺失。实际 adapter、filesystem traversal/read/move/verify、存储挂载和真实通知仍无性能样本。
8. Gate 当前停用，Gate/PostgreSQL 路径本轮不产生性能样本；恢复运行后再单独建立基线。

## 本阶段结论

这是一份局部组件基线与测量缺口记录，不是完整性能基线报告，也不声称 P0 已通过。固定模型合同、严格进程 egress 审计、隔离 `agent exec`、Gateway agent RPC、Gateway media scan fixture 和官方 diagnostics exporter 隔离验证均有证据。合成媒体场景证明真实 Amadeus tool handler 与 scan trace 可关联，但 adapter 是 loopback fixture。官方 exporter 已验证能在隔离 Gateway 导出 context/model/tool 等 core spans；Lab 的 live hook trace 仍没有可用的真实 channel ingress，工具 span 与 agent trace 也未关联，宿主 internal diagnostics capability 缺失，queue 和真实 delivery 仍不可见。一次授权的真实消息采样未记录 span，且用户报告 Kurisu 未回复；重启重合只是可能原因，尚无证据定论。真实 adapter 与磁盘 I/O 仍无样本。当前证据仍不足以开始 P1 代码优化。下一步需在 Lab 稳定后补齐 ingress/queue/context/delivery 样本，并找回或安全恢复 adapter 与存储挂载后测量真实整理组件；Gate 保持停用且不触碰。
