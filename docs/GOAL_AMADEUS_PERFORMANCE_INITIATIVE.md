# Amadeus-Home Performance Initiative

> 全域性能优化专项 Goal  
> Date: 2026-12-01  
> Scope: Entire Amadeus-Home monorepo  
> Performance principle: Model-Invariant Performance Engineering

## 1. Mission

在**不更换模型、不改变推理等级、不削弱 Kurisu 人格、不减少必要业务能力、不降低安全性和正确性**的前提下，最大程度降低 Amadeus-Home 全链路中可由工程控制的等待、重复工作和资源开销。

本专项不是增加功能或重构架构的理由。每项优化必须先有可复现的性能证据，再以最小改动验证收益。

**100x 是局部热点优化的探索目标，不是端到端性能承诺。** 对重复查询、缓存命中、快照读取、重复解析等路径，探索 10–100 倍提升；对完整交互，先建立基线，再根据模型等待占比设定现实目标。

## 2. Non-negotiable constraints

### 2.1 固定模型测试合同

所有涉及模型推理的性能基准、集成测试、回归测试和模型参与的端到端测试，只允许使用：

- Model ID: `gpt-6.1-terra`
- Thinking level: `low`

严格禁止：

- 使用任何其他模型作为对照、Judge、Summarizer、Embedding、Reranker、Compaction、Subagent 或辅助 Agent。
- 使用模型 Fallback、自动路由或隐式模型切换。
- 在测试链路中调用其他模型，即使它们只用于后台任务。
- 更换模型供应商、模型版本、推理等级或模型参数来制造性能提升。
- 修改 Kurisu 人格核心、SOUL、系统提示词或行为规则以缩短回复。

每次模型测试必须从实际出站请求或可信上游响应中验证模型 ID 和推理等级，不能只检查本地配置名称。无法证明实际请求为 `gpt-6.1-terra / low` 时，该样本无效并停止该测试批次。若该模型或 Low 参数不可用，测试失败关闭，不得 Fallback。

### 2.2 非模型测试

纯工程性能测试可以不调用模型，使用固定 Fixture、录制的脱敏响应、固定数据库快照和确定性模拟器。

测试环境必须隔离会触发其他模型的后台能力，例如自动摘要、Embedding、Compaction、定时 Agent、Heartbeat、图像生成、语音生成和自动研究任务。需要测量其**非模型部分**时，只能使用预制输入和确定性 Fixture。

### 2.3 功能、安全与产品边界

- 不降低身份认证、Owner 检查、权限校验和租户隔离。
- 不缓存有副作用的操作结果，例如下单、支付、转账、消息发送、配置修改和写操作。
- 不允许跨用户、跨会话、跨租户共享私有缓存。
- 不允许并行化破坏数据依赖、事务顺序、幂等性或授权边界。
- 不改变 DeliveryEnvelope v2、Session Isolation、Lab/Gate 隔离及现有业务语义。
- 不移除必要的确认、审核、审计和回滚步骤。
- 不为了吞吐量无限增加并发、重试或后台任务。
- 不将缓存过期数据伪装成实时数据。
- 不引入第二个 Lab Agent Runtime 或无证据的新基础设施。

本 Goal 定义工程要求，不授予生产环境修改、模型配置变更、密钥操作、网络变更、Gate Staging/Prod 发布或其他独立受控操作的权限。

## 3. Scope

覆盖整个仓库及其实际运行链路，先盘点、后按证据排序：

- Lab / OpenClaw / WhatsApp / Telegram
- `plugins/amadeus`、`plugins/pubg`
- `packages/identity`、`packages/pubg-domain`、`packages/presentation`
- Gate AI SDK 服务及其独立 Gateway / Worker / PostgreSQL 路径
- Product Radar
- Amadeus Image Service 的非模型处理链路
- 9Router 的网络、连接、请求转发和非模型处理链路
- MacHostAgent、NAS、VPS、HomeLab probes
- Operation Skuld、备份与恢复相关工具
- Monorepo 内共享 HTTP、数据库、文件、序列化和调度模块

Lab 与 Gate 继续保持独立 Agent Runtime、进程、数据、凭据、会话和权限边界。共享性能库必须是普通工程组件，不得成为跨产品数据或状态通道。

## 4. Performance model and measurement contract

### 4.1 End-to-end timeline

为一次请求建立可关联的 Trace：

1. Message ingress
2. Queue wait
3. Session load
4. Context preparation
5. Model request start / first byte / completion（固定模型测试才有）
6. Tool scheduling
7. Tool execution
8. Tool result processing
9. Final response preparation
10. Delivery start / acknowledgement

必须分离：

- **Model Wait**：固定模型服务端及网络等待，作为外部变量记录。
- **Non-Model Latency**：本项目可优化的调度、上下文准备、工具、数据库、网络、序列化和交付开销。
- **Critical Path**：真正决定响应完成时间的依赖链，不把并行任务耗时简单相加。

不要把模型输出 Token 数量、回答内容变化或服务端自然波动当作工程优化收益。

### 4.2 Required metrics

所有关键阶段至少记录 P50、P95、P99、min、max、样本量和错误率。

请求级指标：

- ingress latency
- queue wait
- session load
- context preparation
- model TTFT / total wait（仅固定模型测试）
- tool scheduling
- tool execution
- result processing
- delivery latency
- end-to-end latency
- first visible response

工具级指标：

- tool name / execution ID / trace ID
- duration / queue wait
- result bytes
- cache hit / miss
- singleflight join
- retry count
- success / error category

系统级指标：

- CPU、RSS、heap、GC、Event Loop Lag
- SQLite / PostgreSQL query duration、lock wait
- HTTP request count、connection reuse、DNS/TLS/connect timing（可观测时）
- file read count、serialization duration
- queue depth、concurrency、cache hit rate / eviction
- service startup time

默认不得记录原始 Prompt、聊天正文、凭据、Token、手机号、JID 或不必要的业务敏感字段。Benchmark 可以使用专用合成数据。

### 4.3 Statistical method

- 固定硬件、软件版本、容器、数据库快照、网络路径和并发配置。
- 先预热，再执行正式样本；预热样本单独记录，不混入正式结果。
- Before / after 使用相同场景、输入、数据和并发等级。
- 记录测试时间、Git SHA、配置指纹、环境指纹和模型验证证据。
- 同时报告绝对耗时和倍数，不只展示百分比。
- 对小样本明确标注不确定性，不夸大 P99。
- 区分 cold / warm、cache hit / miss、单请求 / 并发。
- 失败、超时、重试和错误响应必须纳入结果，不得只统计成功请求。

## 5. Workstreams

### WS0 — Performance observability and baseline

先实现低开销 Trace / Span 和统一 Benchmark Harness。

- 以单调时钟测量耗时。
- 跨异步任务传递 Trace ID 和 parent span。
- 记录关键路径、并发关系和阶段耗时。
- 提供低开销运行采样与完整 Benchmark 模式。
- 输出 JSONL 原始事件及机器可读汇总。
- 为模型测试建立严格的模型 ID / reasoning level 校验器。
- 建立其他模型调用为零的测试隔离与审计检查。

初期优先使用进程内追踪和 JSONL 导出，不为观测本身增加新的常驻服务。

**Deliverable:** 可复现的端到端与组件级性能基线，以及明确的 Top bottlenecks 列表。

### WS1 — Tool execution and Agent hot path

优先审计工具调用数量、依赖关系和模型往返次数。

- 识别独立只读工具，安全并行执行。
- 对有依赖的工具保留串行顺序。
- 对相同身份、相同参数、相同数据版本的并发读取实施 Singleflight。
- 将确定性的多步业务查询封装为复合工具，减少不必要的模型往返。
- 减少重复 identity resolution、重复状态查询和重复结果读取。
- 优化高频工具的注册和 Schema 准备路径。
- 低频工具继续采用发现机制，不盲目把所有工具 Schema 暴露给模型。
- 限制并发，防止上游 API、数据库或 M204 资源过载。
- 保留工具调用预算和现有安全边界。

工具并行必须有明确的 read-only / side-effect 分类及依赖描述；分类不清晰的工具默认不并行。

### WS2 — Cache and snapshot architecture

先建立统一进程内缓存抽象，只有基线证明必要时才考虑外部缓存基础设施。

能力：

- TTL cache
- get-or-load
- Singleflight
- explicit invalidation
- versioned keys
- bounded size / eviction
- cache metrics
- stale metadata

缓存 Key 必须包含必要的用户、租户、会话、权限和数据版本维度。

优先对象：

- 静态配置与 Schema
- 身份映射
- 主机、NAS、VPS 健康状态快照
- 可按更新时间确定版本的历史数据
- Product Radar 采集与解析结果
- 经审计确认适合缓存的只读查询

要求：

- TTL 与失效策略按数据语义配置。
- 用户要求最新值时提供明确的强制刷新路径。
- 过期快照明确标记 Stale 和采集时间。
- 缓存不可用时回退到安全的原始读取路径。
- 不缓存有副作用操作的结果，不因缓存命中跳过授权检查。
- 不允许私有数据跨用户或租户复用。

### WS3 — Database optimization

对 SQLite 与 PostgreSQL 分别审计，不混淆 Lab 和 Gate 数据边界。

SQLite：

- 使用 EXPLAIN QUERY PLAN 检查真实慢查询。
- 针对实测查询补充索引。
- 检查全表扫描、N+1 和重复查询。
- 评估 Prepared Statements 与连接生命周期。
- 检查 WAL、事务长度和锁等待。
- 对可安全合并的读取使用批量查询。
- 避免重复反序列化和数据转换。

PostgreSQL：

- 检查连接池、慢查询、执行计划和索引。
- 检查 N+1、重复 round trip 和事务范围。
- 在不改变语义的前提下进行批量读取。
- Schema 变更必须遵守既有迁移与备份策略。

禁止没有查询证据就增加索引或改变数据库参数。所有数据结构变更需评估兼容性和回滚。

### WS4 — HTTP, network and service communication

盘点所有 HTTP / RPC / SSH probe 路径：

- 连接池与 Keep-Alive 复用
- DNS 结果复用（遵循 TTL 和网络变化）
- TLS / TCP 连接建立开销
- 请求合并与去重
- 超时、取消和 AbortSignal 传播
- 有界并发
- 幂等请求的有限重试
- 响应体大小和解析开销
- 服务间不必要的多跳请求

重点检查 9Router、OpenClaw Plugin、Product Radar、VPS、NAS、Longbridge 和 HomeLab probes。

不得通过激进重试放大流量；不得缓存认证失败或权限拒绝结果为成功；不得绕过证书验证。

### WS5 — OpenClaw / Lab runtime

保持 OpenClaw 是 Lab 唯一 Agent Runtime。针对仓库锁定的 OpenClaw 版本和补丁做证据驱动审计：

- Session History / Transcript Projection
- Context assembly 的重复计算
- Workspace 文件读取和扫描
- Tool Schema 构建
- Tool lifecycle 和结果投影
- Queue 与并发
- Streaming Delta
- Delivery settlement
- Prompt Cache 稳定前缀与 Cache Key
- 重复模块初始化和序列化

保留 Tool Budget、Session Isolation、Prompt Cache Key、DeliveryEnvelope v2、WhatsApp account/session isolation 和 Memory 权限边界。

任何运行时 Patch 必须有版本与内容 Hash 锚定、幂等应用、失配时 fail closed、独立测试和回滚方式。没有证据不得修改 OpenClaw 核心路径。

Prompt Cache 只验证稳定前缀复用条件，不改变人格、规则、模型或推理等级。

### WS6 — Messaging and delivery

审计 WhatsApp / Telegram 的消息接收、队列、流式输出和最终交付：

- 尽早呈现第一个有效文本片段（平台能力允许时）。
- 将非关键后台工作移出用户响应关键路径。
- 复用已准备的附件元数据和已生成资源。
- 避免重复编码、重复读取和重复发送。
- 减少不必要的等待与 settlement 阻塞。
- 保持最终消息的幂等性和 DeliveryEnvelope v2 校验。

不得提前发送未完成或未经确认的最终内容，不得绕过最终交付边界。

语音、图像的模型生成不属于本专项模型测试范围；其非模型处理部分只能用固定 Fixture 测量。

### WS7 — Shared packages and independent services

逐一检查共享包和独立服务的真实热点：

- identity / pubg-domain / presentation
- plugins/amadeus / plugins/pubg
- Product Radar
- Amadeus Image Service 非模型路径
- 9Router 非模型网络和转发路径
- MacHostAgent / NAS / VPS / HomeLab probes
- Operation Skuld 与备份工具

重点是消除重复计算、重复聚合、重复 I/O、重复健康检查和后台任务对前台资源的竞争。共享包只能复用通用能力，不得造成 Lab/Gate 状态耦合。

## 6. Benchmark suite

### 6.1 Pure engineering benchmarks

不调用任何模型，使用确定性 Fixture 测量：

- cache hit / miss
- Singleflight 并发合并
- SQLite / PostgreSQL 查询
- HTTP keep-alive 与连接复用
- JSON parse / serialize
- 工具调度与并行执行
- Session fixture 读取
- DeliveryEnvelope 准备和交付模拟
- 文件读取与模块初始化
- CPU、内存、Event Loop Lag

### 6.2 Fixed-model integration benchmarks

唯一允许的模型为 `gpt-6.1-terra / low`。

建立固定输入场景，覆盖：

1. 普通文字回复
2. 单只读工具调用
3. 多个独立只读工具
4. 多步依赖工具
5. 重复查询 / cache hit
6. Memory 查询路径（仅非模型检索；不得调用其他模型）
7. 长会话历史读取
8. 大型工具结果处理
9. 多会话并发
10. WhatsApp 交付路径
11. Telegram 交付路径
12. 综合业务请求

建议每个场景预热 5 次、正式测量至少 20 次；若模型调用成本或可用性限制不允许，减少样本时必须标记统计置信度，不得伪造样本。

每个样本必须验证实际模型 ID 和 Low 推理等级。测试路由不得自动 Fallback。

### 6.3 Load and soak tests

逐级测试 1 / 4 / 8 / 16 个并发会话，具体上限先由 M204 资源基线决定。

记录：

- throughput
- P50 / P95 / P99
- queue wait
- error / timeout rate
- CPU / RSS / heap
- Event Loop Lag
- DB lock / pool wait
- HTTP concurrency
- cache hit / miss

压力测试只能使用固定模型。不得通过切换模型提高吞吐量。先以非模型 Fixture 完成高并发压力测试，再执行受控固定模型集成测试。

## 7. Phases and deliverables

### P0 — Baseline and model lock

- 盘点当前实际服务、配置和模型调用路径。
- 建立独立 Benchmark Profile，不改变生产模型配置。
- 验证模型 ID 与 Low 参数的实际出站证据。
- 禁止其他模型调用与自动 Fallback。
- 为非模型后台任务建立隔离或 Fixture 模式。
- 实现 Trace / Span 与基线采集。
- 建立固定场景和可重复数据集。
- 输出端到端、组件级和关键路径基线。

**Exit criteria:** 测试模型合同可验证；其他模型调用为零；主要请求路径可分解；基线可复现。

### P1 — Hot path

- 修复已证明的重复查询。
- 优化高频工具和调度。
- 对独立只读工具进行安全并行。
- 引入必要的 Singleflight。
- 降低结果处理与序列化开销。

**Exit criteria:** 对照基线证明关键路径缩短，业务结果和权限行为一致。

### P2 — Cache and database

- 实施有界缓存、失效和快照。
- 优化已证实的慢 SQL 与索引。
- 优化连接生命周期和批量查询。

**Exit criteria:** 报告 hit/miss 收益、数据新鲜度、失效正确性和回退行为。

### P3 — Network and runtime

- 优化连接复用、DNS/TLS/HTTP。
- 优化文件 I/O、模块初始化和 Event Loop。
- 优化消息交付非模型开销。

**Exit criteria:** 关键服务的非模型 P95 有可重复改善，错误率不升高。

### P4 — Concurrency and critical path

- 优化并发边界和后台任务调度。
- 并行独立任务，保留依赖顺序。
- 控制资源竞争和背压。

**Exit criteria:** 并发场景下吞吐提升、尾延迟受控、无数据竞态和重复副作用。

### P5 — Regression and acceptance

- 重跑全部固定场景。
- 对比基线与优化后数据。
- 检查模型锁、其他模型调用为零、人格与功能回归。
- 检查权限、缓存隔离、幂等、恢复和回滚。
- 输出最终报告与未解决瓶颈。

**Exit criteria:** 每项优化有数据、有正确性证据、有回滚方式；未达标项明确记录，不得包装成成功。

## 8. Acceptance criteria

### Model invariance

- 所有模型测试 100% 使用 `gpt-6.1-terra / low`。
- 实际模型身份和推理等级有证据。
- 其他模型调用数为 0。
- 不发生模型 Fallback。
- Kurisu 人格提示词和模型配置无未经授权的变化。

### Performance

- 所有优化以同一基线场景 Before / After 对比。
- 关键业务路径的非模型 P95，第一阶段目标至少降低 50%；以真实基线确认可行性。
- 适用的本地缓存命中读取，以 10–100 倍作为局部探索目标。
- 重复远程读取尽可能合并或转为有时效标记的本地快照。
- 独立任务消除不必要的串行等待。
- 完整端到端目标按模型等待占比设定；2–5 倍仅作为探索目标，不保证。
- 必须同时报告绝对耗时、倍率、样本量、P95 和错误率。

### Correctness and reliability

- 业务结果与权限语义一致。
- 缓存隔离、失效和 Stale 标记正确。
- 不产生重复订单、消息或写入。
- 并行执行遵守依赖和事务顺序。
- 不降低 Lab/Gate 隔离。
- 错误率和超时率不得因优化显著恶化。
- 所有运行时改动可回滚。

## 9. Repository artifacts

建议新增：

```text
docs/GOAL_AMADEUS_PERFORMANCE_INITIATIVE.md
docs/performance/
  methodology/
  baseline/
  reports/
scripts/performance/
  benchmark-runner.py
  benchmark-scenarios.json
  verify-model-lock.py
  compare-results.py
  collect-runtime-metrics.py
packages/performance/
  src/
    trace.ts
    span.ts
    metrics.ts
    cache.ts
    singleflight.ts
    benchmark.ts
```

这是建议布局，不代表必须新增所有文件。实施前先检查现有实现并复用，避免重复造轮子。

Benchmark 产物不得包含真实聊天正文、密钥、Token、私人 JID 或未经脱敏的业务数据。大型原始 Trace 应保留在本地受控目录；Git 只提交脱敏统计和可复现的方法说明。

## 10. Execution order and operating rules

1. 先读取仓库 `AGENTS.md` 与 `docs/ENGINEERING_POLICY.md`，再启动本 Goal。
2. 使用仓库现有开发工作树规则；不在只跟踪 main 的主工作树直接开发。
3. P0 只建立测量与隔离，不顺手优化业务代码。
4. 每个阶段只处理有数据支持的窄范围热点。
5. 变更前记录基线；变更后执行相同测试。
6. 使用 focused tests 和受影响的回归测试，不为本 Goal 复制一套通用发布门禁。
7. 不因本 Goal 自动执行生产部署、模型配置变更、网络变更或密钥操作。
8. 生产部署仍遵循仓库现有 Lab / Gate 发布策略和独立风险边界。
9. 当证据不足时记录未知，不推测性能收益。

## 11. Guiding principle

**在完全相同的模型、Low 推理等级、人格、输入、业务语义和安全约束下，让 Amadeus-Home 用尽可能少的工程等待完成同样的工作。**

100 倍不是端到端口号。它应落实到一个个可测量、可复现、可回滚的局部热点；每次提升都必须由数据证明。
