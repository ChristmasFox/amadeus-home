# Gate 产品线冻结决定

**2026-12-14 起生效，长期冻结。** Gate 是面向 KOOK 小队的多租户 PUBG SaaS。现有改动经一次性审查后归档到 `main`。此后停止投入，只有用户明确要求解冻才恢复工作。没有自动恢复日期。

## 工作范围

- 停止 Gate 的需求、开发、修复、依赖跟进、性能优化、测试、基准评估和真人验收。历史报告中的未通过项保留为当时的记录，不再列入待办或阻塞 Lab。
- 冻结 `apps/pubg-saas/`、`infra/pubg-saas/` 及 Gate 专用的 KOOK 接入、记忆、9Router、数据迁移和发布配置。保留源码、测试、历史记录和回退资料。
- Gate-Local、M2、Gate-Staging 和 Gate-Prod 均停止候选构建、部署、迁移、晋级、正式发版和云端筹备。不启动环境，不发 KOOK 测试消息，不触发专用 CI。
- 2026-10-15 的 M2 暂停后恢复计划和 2026-10-17 的 Gate-Local 长期部署授权均已失效。旧 Goal、命令示例、本机授权文件和审计编号都不能恢复这些权限。解冻后如需变更运行环境，须重新核实目标、授权和恢复路径。

## 如何确认冻结生效

`python3 scripts/devctl.py configure status` 应返回 `GATE_AUTO_STATUS=frozen`，`bash scripts/release-gate.sh plan` 应返回 `GATE_RELEASE=FROZEN`。这两项检查只读。当前版本拒绝重新启用本地部署授权、解除 M2 暂停和执行 Gate 发布。旧工作树与旧脚本不继承这些保护，不得用来绕过冻结。

## 与 Lab 的边界

Lab 继续按[仓库工作规则](../AGENTS.md)开发、验证和自动部署。Lab 使用的 PUBG、9Router、独立研究工具与共享 `@rine-kit/*` 依赖正常维护，无需为 Gate 补同步、兼容改造、回归或发版。通用发布检查和安全检查继续执行。

冻结本身不改变运行中服务的状态，不删除主机、数据库、备份或凭据。继续隔离两边的用户、权限、会话、记忆与数据。该决定优先于下列历史资料中的工作计划和操作步骤。

- [应用和信任边界](../apps/pubg-saas/README.md)
- [部署和恢复资料](../infra/pubg-saas/README.md)
- [消息路径与记忆](LAB_GATE_REPLY_PATH.md)
- [发布边界](RELEASE_ENGINEERING.md)
