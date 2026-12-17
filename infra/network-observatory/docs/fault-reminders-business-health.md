# 持续告警与业务健康检查

## 持续故障提醒

桥接器将每次故障的状态保存在 outbox 的 `.grafana-reminders` 目录。Grafana 在同一个通知分组周期内可能合并多次状态变化，导致恢复消息里的开始时间与首报不同。桥接器按告警指纹和事件时间核对状态。同一指纹下，恢复会终止恢复时间之前的提醒，新故障也会替代旧计时。迟到的恢复不会取消更新的故障。桥接器重启时从记录重建时间顺序，重复投递不会重置计时。

VPS 的 40 GB 预警由 Grafana 的 `VpsDailyUsageWarn` 发送。桥接器按上海自然日去重，拒绝补发旧日期的预警，不为它安排四小时提醒。Lab 保留熔断快照中的 warning 记录供查询。50 GB 保护、解除和操作失败仍按原有路径通知。

默认间隔为四小时。`M204AvalonDiskLow` 沿用通知策略的 720 小时间隔。前一条通知仍在 pending 或由网关接管但未确认时，桥接器不再排入下一条提醒。若桥接器看到队列积压，在前一条消息标记为 sent 后会重新等待一个完整间隔。桥接器重启后读取持久化状态；故障恢复后停止生成新提醒。已经排队或已经交给网关的提醒不能保证在恢复时撤回。网关的 sent 标记不是手机收件确认。

启用提醒需要目录 outbox。设置 `ALERT_BRIDGE_REMINDER_STATE_DIR=/outbox/.grafana-reminders`。该目录必须为私有目录，且只能被一个桥接器实例持有。安装时要求当前没有活动告警和待发送消息，避免已有事件进入新状态机。现有 pending 和 sent 文件不被迁移或删除。

## 业务检查

| 目标 | 检查 | 从失败到进入通知路由的估计 |
| --- | --- | --- |
| Emby 公网入口 | HTTPS 公共信息接口返回版本字段 | 约 3.5 至 4.5 分钟 |
| Bitwarden 公网入口 | HTTPS 配置接口返回 200、JSON 内容类型、版本号及关闭注册标志，不跟随跳转。无需登录，不读取密码条目。 | 约 3.5 至 4.5 分钟 |
| Immich 公网入口 | HTTPS ping 返回 `pong` | 约 3.5 至 4.5 分钟 |
| VPS DERP 公网入口 | HTTPS `generate_204` 返回 204 | 约 3.5 至 4.5 分钟 |
| VPS Reality | 独立客户端经主用节点访问 HTTPS 204 目标，单轮最多 3 次 | 下轮采样加重试耗时，失败指标提交后每 10 秒求值 |
| VPS 订阅服务 | 读取本机私有订阅地址，检查 HTTPS 状态和响应格式 | 下轮采样加重试耗时，失败指标提交后每 10 秒求值 |
| Reality 主备异常、探针通知积压 | 两条规则独立判断，异常持续 6 分钟 | 从首次异常上报起约 6.5 至 7.5 分钟 |
| Reality 和订阅探针 | 探针时间戳缺失或超过十分钟 | 约 11 至 12 分钟 |
| 三项公网黑盒目标的数据消失 | 每个目标五分钟无采样 | 约 6.5 至 7.5 分钟 |

时间包含采样和规则等待，不保证 WhatsApp 的送达时间。公网 Emby 和 Immich 检查证明接口响应，不证明登录、媒体读取或播放成功。DERP 检查覆盖公网 HTTPS 路由和 DERP 响应。Reality 检查覆盖实际节点的连接和出站请求。订阅地址只在内存中使用，不写入日志、指标或仓库。

## M204 主备切换

现有五分钟探针独立检查主用。单轮连续失败 3 次时，先上报主用故障，Grafana 保留原来的 WhatsApp 告警和恢复通知。在启用主备的 M204 上，探针只操作本机 Mihomo 的「Reality 自动切换」选择组。当前组先验证 Reality-β，再验证仅支持 TCP 的 TLS/WebSocket。仅 HTTPS 返回 204 的节点可以接管。探针也兼容此前的双节点和四节点组。切换后再次通过整个组验证。失败时检查并恢复原选择，再尝试下一条。全部不可用时保留原选择并报告。控制器失联或组成员不符时停止改选。

主用首次恢复时 Grafana 会解除主用故障告警。回切需要主用连续三轮首次拨测成功并通过实际节点检查。在这段观察期内，如果当前备用也连续三次失败，探针会尝试组内其他备用。没有可用备用时保留原选择并报告，主用恢复轮数继续累计。手动重复运行不会加快回切。

### 哪些情况会通知

| 情况 | 触发和投递方式 |
| --- | --- |
| 主用或订阅在一轮内连续三次失败 | Grafana 的 `VPSRealityProbeFailed`、`VPSSubscriptionProbeFailed` 分别告警，经告警桥接器投递。主用告警不随备用接管而解除。 |
| 探针停报 | `VPSRealityProbeStale` 监测主用与订阅的整轮上报时间。它不能单独发现主备状态指标停报。 |
| 主备切换或控制器检查持续异常 | Grafana 的 `VPSRealitySwitchError` 监测 `m204_vps_reality_switch_error`，最新值持续大于 0 达 6 分钟时告警。 |
| 本机未交给 Lab 的主备通知持续积压 | Grafana 的 `VPSRealityNoticePending` 监测 `m204_vps_reality_notice_pending`，最新值持续大于 0 达 6 分钟时告警。 |
| 切至备用、回切、切换失败、控制器异常、检查恢复 | M204 探针直接写入 Lab 的 WhatsApp owner outbox，连续相同异常只报一次。主用首次失败且指标上报失败时，探针也会尝试将主用故障写入队列。 |

探针每 5 分钟运行一次。切换结果由探针立即尝试投递，写入 outbox 失败时用原事件键在下一轮重试。Grafana 的两条持续告警每分钟求值一次，等待 6 分钟让探针先重试。若下一轮已恢复，Grafana 不再发持续告警。只切到备用且切换验证成功不会触发切换异常告警。

两条规则各自读取最近 10 分钟内的最新样本。明确上报 0 后解除对应告警。没有样本时保留上次状态，避免把指标停报当作恢复。正常采集时，从首次上报异常到告警桥接器收到首报通常约 6.5 至 7.5 分钟。两条规则使用默认的 `amadeus-alert-bridge` 路由，各自发送 WhatsApp 首报、每 4 小时的持续提醒和解除通知。探针的即时通知仍独立发送。

- `m204_vps_reality_active_slot` 仅供观测。0 表示主用，1 表示第一条备用，-1 表示未知。TLS 固定上报 3。仅旧版四节点组使用 2 表示备用二。
- `m204_vps_reality_switch_error` 为 1 表示本轮切换或控制器检查异常。
- `m204_vps_reality_notice_pending` 只统计尚未写入 outbox 的本机通知。进入 outbox 后由 OpenClaw 负责发送，已有的 `OwnerOutboxStuck` 监控队列下游积压。两个环节都正常也不能证明手机已收件。

### 启用与回退

在[服务端和本机配置](../../vps/proxy/README.md)就绪后，运行 `python3 infra/macos/manage-vps-reality-probe.py enable-failover` 可预览文件更新计划。获授权后加 `--apply` 才会检查选择组、拨测和 outbox 接口并更新探针，保留原有作业和周期。其输出的备份号可用于 `python3 infra/macos/manage-vps-reality-probe.py restore --restore 备份号 --apply`。恢复旧探针后再按私有部署记录回退客户端和服务端。

已有三条 Reality 规则的环境先按下文更新桥接器，再运行 `python3 scripts/deploy-business-observability.py reality` 预检。脚本核对原规则文件、Grafana 挂载、规则标识和两项指标。获授权后加 `--apply` 保存检查点并仅重启 Grafana，检查健康状态和完整规则集合。恢复时用 `python3 scripts/deploy-business-observability.py reality --rollback-checkpoint <checkpoint>` 预检，确认后加 `--apply`。回退会显式删除新增的两个规则标识并恢复原文件。全新环境通过下文的 `rules` 阶段一次安装全部规则。

## 验证结果

`infra/network-observatory/tests/test_reality_metricsql.py` 在独立 VictoriaMetrics 中检查两个指标的缺失、异常、恢复和来源隔离。`grafana_candidate_rule_probe.py` 使用隔离网络、临时 Grafana 和通知队列，将主备告警等待时间缩短至 20 秒，校验真实 webhook 首报和解除文案。桥接器单元测试通过模拟时钟验证独立的 4 小时提醒。以上测试均不向真实收件人发消息。

隔离 VictoriaMetrics 验证了指标缺失、失败和恢复查询。与线上相同版本的 Alloy 在隔离配置中检查了三个公网接口，并对错误响应体返回失败。桥接器和 OpenClaw 消费代码在临时队列中验证了首报、重复提醒、重复 webhook、重启和恢复。另用与线上一致的桥接器代码、隔离提醒状态和真实 outbox 加速了提醒时间，用户确认在 WhatsApp 收到首报、提醒和恢复三条演练消息。这个演练没有等待实际四小时，也没有使用生产桥接器的状态目录。

从加密备份恢复的 Immich PostgreSQL 已导入无外网连接的临时数据库。核心表检查通过，隔离的 Immich 和 Redis 服务以空媒体目录启动成功。9Router 使用备份中的数据库、环境和 CasaOS Compose 配置，在无网络临时容器中启动并通过健康检查。OpenClaw 使用恢复出的配置及九个通过完整性检查的 SQLite 数据库，在无网络的临时容器中通过健康检查；两个未备份的挂载使用空目录占位，镜像服务令牌来自当前机器，26 个非普通归档项被跳过。这些演练使用当前机器上已有的同版本镜像，不证明镜像或令牌在灾难后仍可取得，也不证明 Avalon 媒体数据、被跳过的归档项或真实消息发送能恢复。

## 发布与回滚

先运行 `python3 infra/macos/manage-vps-reality-probe.py install` 查看计划。运行相同命令并加 `--apply` 后，launchd 每五分钟执行探针。`disable --apply` 停止任务并保留已安装文件。

按 `bridge`、`probes`、`rules` 顺序运行 `python3 scripts/deploy-business-observability.py <stage>` 预检。确认结果后在对应命令末尾加 `--apply`。脚本检查现场文件、服务和指标，保存检查点，失败时尝试恢复。它不会覆盖线上 Alloy 的其他配置。发布前先运行隔离测试，确认所用工作树中的候选文件正确。

更新已启用提醒的桥接器时，先取得当前运行文件的 SHA-256，再使用 `bridge --update-expected-sha <sha256>` 预检。加 `--apply` 后脚本保留现有提醒状态，在重新构建前给旧镜像加独立的回退标签，并将其写入检查点。预检要求没有活动告警和待发送消息。回退预检会核对旧镜像是否仍在本地且 ID 一致，镜像缺失时会在写入前停止。

回滚时先还原 `rules`，再还原 `probes`，最后按需还原 `bridge`。使用 `python3 scripts/deploy-business-observability.py <stage> --rollback-checkpoint <checkpoint>` 预检，在命令末尾加 `--apply` 执行。桥接器回滚要求没有活动告警和待发送通知。提醒状态目录会保留，旧桥接器不会使用它。各阶段的检查点路径由发布命令输出。

`python3 scripts/verify-live-reminder-chain.py` 默认只显示计划。加 `--apply` 后会向真实 outbox 写入三条带演练标记的消息。运行前确认 WhatsApp 收件人，运行后由收件人确认。隔离恢复脚本同样需要显式 `--apply`，会创建并清理临时容器和卷。

当前没有独立于 M204 和 WhatsApp 的备用监督或通知渠道。备份媒体覆盖和私钥的独立设备副本不在本次范围内。
