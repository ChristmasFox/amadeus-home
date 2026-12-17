# 给 Lab 新功能接入主人通知

先在[通知来源清单](PROACTIVE_NOTIFICATION_PRODUCERS.md)查找同类事件。主动通知只投递到已配置的 WhatsApp 主人私聊。Steam 群动态和日报共用[标题与主题样式](../plugins/amadeus/src/notification-layout.ts)，仍走原群聊入口。主动查询的回复和媒体文件投递沿用各自的入口。

## 选择入口

| 事件来源 | 接入方式 |
| --- | --- |
| 插件能力或定时报告 | 参照[行情报告](../plugins/amadeus/src/market/presentation.ts)构造 `worldline_notification_intent`。把意图或已转换的 `owner_notification` 原样交给 [`amadeus_notify_owner`](../plugins/amadeus/src/capabilities/notification/register.ts)。定时任务设置 `--no-deliver`，避免重复投递。 |
| 插件后台事件 | 参照[流量保护](../plugins/amadeus/src/shared/lifecycle.ts)，调用 `notifier.notify(ownerEvent(adaptWorldlineNotification(intent)))`。 |
| 外部脚本 | 调用 [`scripts/notify-owner.sh`](../scripts/notify-owner.sh)，显式指定事件键、来源、标题、摘要、级别、重要性、主题和配置中的队列位置。需要感知写入失败时使用 `--strict`。 |
| 监控告警 | 在 [Grafana 桥](../infra/network-observatory/alert-bridge/alert_bridge.py)登记告警文案和恢复条件。沿用桥的指纹、持续提醒和解除流程。 |

每个事件只走一个入口。不要自行写队列文件、指定收件人或调用 Gateway 发送。工具只接受主人或受信任的 cron 上下文。

## 写标题和正文

```text
Amadeus △ 备份校验延迟

*「世界线偏移」* 昨晚的备份仍在校验。完成前请保留上一份副本。

- 已校验：8
- 待校验：2
```

- `headline` 只写单行的对象和结果，例如「Lab 候选部署成功」。优先写手机锁屏上需要看到的信息。不要手写品牌、状态符号、主题或分段编号。
- 首行用空格分隔 Amadeus、状态符号和标题。D-Mail 固定使用一个 ✉，例如 `Amadeus ✉ M204 晨报`，不叠加状态符号。其他主题的普通信息 `info` 省略符号，成功或恢复 `success` 用 ✓，预警 `warning` 用 △，失败 `error` 用 ✕。Grafana 持续提醒用 ↻，演练用 ◇。
- 标题后空一行。正文第一行用 WhatsApp 加粗的日式直角引号主题，例如 `*「世界线观测」*`。主题后留一个空格，同行接摘要或首条事实。只有落款时另起一段。长消息每段保留标题、编号和主题。
- `significance` 表示影响程度，取 `minor`、`notable`、`major` 或 `critical`。主题由共享策略根据 `kind` 等字段选择。常见的 `scheduled_report` 对应 D-Mail，`source_degraded` 对应世界线偏移，成功的 `source_recovered` 对应世界线收束。脚本直接传相应的 `--theme dmail`、`worldline_divergence` 或 `worldline_convergence`。
- `summary` 先写结果，再写影响和必要操作。恢复时说清已验证的范围。不要重复标题或粘贴日志、凭据、个人信息。
- 按重要性排列 `facts`，每项给出 `label`、标量或空值 `value` 和 `evidenceRefs` 数组。缺测请明确说明，保留真实的零值。需要时再附 `links`。
- 用 ISO 时间填写事件发生时间 `occurredAt`。有独立采样时间才传 `dataUpdatedAt`。渲染器依次输出摘要、事实、链接、更新时间，省略空段。仅在需要落款时设 `worldLineClosing: true`。

## 防止重发和漏发

用 `source` 标识来源，用 `eventType` 标识事件类型。为同一次业务事件生成稳定的 `eventKey`，例如 `backup:run-42:delayed`。重试沿用原键，恢复另用 `backup:run-42:recovered`。定时报告按业务日期和时段生成键。新增定时报告时，在 `scheduledReportEventKeys` 登记时区和计划时间，测试手动运行不会占用定时键。

`queued` 表示等待投递。脚本退出成功也不代表已送达。需要确认时检查相同事件键的 `.sent.json`。由 Gateway 接管的待发事件不要另建键重发。

## 在本地预览

在仓库根目录运行以下命令。它只读临时队列，打印上面的示例，不连接 Gateway。

```bash
(
  set -eu
  fixture="$(mktemp -d)"
  trap 'rm -rf "$fixture"' EXIT
  bash scripts/notify-owner.sh --strict --outbox-dir "$fixture" \
    --source storage --event-key backup:run-42:delayed \
    --severity warning --significance major --theme worldline_divergence \
    --headline '备份校验延迟' --summary '昨晚的备份仍在校验。完成前请保留上一份副本。' \
    --facts-json '[{"label":"已校验","value":8},{"label":"待校验","value":2}]'
  cd plugins/amadeus
  pnpm exec tsx -e '
    import { readFileSync } from "node:fs";
    import { ownerEvent, renderOwnerMessage } from "./src/owner.ts";
    console.log(renderOwnerMessage(ownerEvent(JSON.parse(readFileSync(process.argv[1], "utf8")))));
  ' "$fixture"/*.pending.json
)
```

提交前更新来源清单。新增生产者类别时同步 `@rine-kit/presentation` 的 `WORLDLINE_PRODUCER_REGISTRY` 和仓库架构检查。为新来源测试最终文案、重复事件和失败恢复。运行 `pnpm test:notify-owner`、`pnpm test:architecture` 和 `pnpm --filter @agent/amadeus-plugin exec tsx --test tests/owner.test.ts tests/grafana-owner-integration.test.ts`。
