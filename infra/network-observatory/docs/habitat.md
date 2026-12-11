# Habitat 家居控制监控

在 Network Observatory 的 **05 家庭自动化 → 01 家居控制（Habitat）** 面板查看服务、HA 入口、HA API 依赖和指标采集状态。请求图按操作和结果分组。延迟图显示 Habitat 服务的 P50、P95，包含往返 HA 和回读状态的时间。WhatsApp 请求到回复以及未来的语音采集和播放时间不包含在服务延迟中。

## 检查和通知

Alloy 每 30 秒通过 OrbStack 私有入口检查 Habitat 的 `/healthz`、抓取 `/metrics`，并访问 HA 的 `/manifest.json`。HA 清单验证网页入口，Habitat 就绪还检查已认证的 HA API。探针不会触发实体动作。采集只保留已列出的 Habitat 指标，以及操作类别、结果和直方图桶等固定标签。面板和告警不记录设备名称、房间、账号、凭据或聊天内容。

Grafana 将多个失效信号合并为同一条 `HabitatUnavailable`。探针失败、HA API 不就绪或指标抓取失败持续两分钟会告警。探针或依赖指标缺失五分钟后进入同样的两分钟等待。现有 Grafana 通知策略将告警和恢复都交给 alert bridge。桥接器沿用现有 owner outbox、去重和持续故障提醒机制，通过 Lab 的 WhatsApp 账号发送给已配置的 owner。若 Grafana、OpenClaw 或 WhatsApp 本身停机，这条通知链路也会受影响。

## 发布和回滚

1. 确认 Habitat 和 HA 已启动，并校验告警桥接器现场源码基线。按[现有桥接器更新流程](fault-reminders-business-health.md#发布与回滚)部署新的告警文案。
2. 运行 `python3 infra/network-observatory/scripts/deploy-habitat-observability.py probes` 查看预检。确认后用 `--apply` 合入 Habitat 的 Alloy 配置块。脚本保留其他 Alloy 目标，并等待 HA 和 Habitat 的四个健康信号。
3. 运行同一命令的 `grafana` 阶段预检，再用 `--apply` 部署规则和面板。Habitat 使用独立的面板 provisioner。脚本会验证已有 Grafana 配置挂载和运行目标。
4. 回滚时先对 `grafana` 运行 `--remove --apply`，再对 `probes` 执行相同操作。回滚仅删除未被其他变更修改过的 Habitat 配置。应用及回滚会在 Observatory 数据目录保留配置检查点。

只更新 Habitat 面板时，在 `grafana` 阶段使用 `--update-dashboard-from <线上面板文件的 SHA-256>` 预检，再加 `--apply`。脚本核对旧文件并保存检查点，由 Grafana 的文件轮询载入新版。

运行桥接器单元测试和 `python3 infra/network-observatory/tests/grafana_candidate_rule_probe.py` 验证同一事件重复投递的去重，以及 Grafana 的故障和恢复如何写入隔离 outbox。实际 WhatsApp 演练由部署负责人统一执行。
