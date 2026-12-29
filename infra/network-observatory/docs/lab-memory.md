# Lab 主群记忆监控

插件只记录固定枚举，M204 上现有的 studio_metrics.py 每分钟汇总一次 OpenClaw 日志。Grafana 面板 UID 为 lab-memory，告警 UID 为 lab-memory-pipeline。沿用 ScheduledJobFailed 和 amadeus-alert-bridge，通知正文通过 job 区分任务。

| job 后缀 | 检查范围 | 异常条件 |
| --- | --- | --- |
| daily | 每日重置窗口、补偿、选取、来源核验、持久化回执 | 最近一次失败或 23 分钟没有完成巡检 |
| index | 主群文件、来源、内容版本、分块向量完整性和搜索管理器 | 最近一次失败或 6 分钟无心跳 |
| facts | 大库逐条向量准备，小库单页可用即通过 | 10 分钟内未就绪 |
| digest | 群聊摘要生成和持久化，汇总各群 | 10 分钟内失败 |
| write | 每日整理提交长期记录 | 10 分钟内失败 |
| lookup | 在线向量检索，含超时与降级 | 10 分钟内失败 |
| recall、post | 回复联想和主动冒泡的模型调用与返回协议 | 10 分钟内失败 |

每分钟求值，异常持续一分钟进入告警。按次任务无请求时无需心跳。正常弃答、无新重置或没有可写事实都允许。事件窗口恢复表示近期没有再观测到故障，需结合下一次成功事件判断实际可用性。提示词、账号、消息、记忆正文和向量均不进入指标。

上线先更新 M204 已安装的采集脚本并保留旧副本，确认插件新版上线且三个后台任务都有心跳后再放入 Grafana 面板和告警文件。回滚时通过 Grafana provisioning 的 deleteRules 移除该 UID，确认后再撤回面板与采集器。隔离验证运行 tests/test_studio_metrics.py、tests/test_availability_metricsql.py 和 tests/grafana_candidate_rule_probe.py。

通知桥只为 subsystem=lab-memory 的 ScheduledJobFailed 按 job 映射中文文案。持续提醒沿用首次影响说明。按次调用在十分钟内未再出现失败时只报解除，暂停规则等原因解除时也不宣称恢复。

索引巡检仅在校验文件来源、版本、分块向量和检索器后输出记忆条数与分块数。采集器把同一分钟最后一次的两个计数写为 lab_memory_snapshot。索引恢复通知只采用最近三分钟、与最新成功巡检时间戳相同的一对计数。覆盖率指有向量的分块占比，不能衡量聊天内容收录率或召回准确率。读取超时或数据不完整时省略数字。
