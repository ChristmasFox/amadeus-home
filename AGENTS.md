**[Gate 已冻结](docs/GATE_FREEZE.md)**。旧 Goal、M2 恢复计划、Gate-Local 授权失效。用户明确解冻前停止 Gate 开发、维护、测试、验收、部署，以下流程不适用。

当次指令优先，沿用全局授权。

自动分级，混合取最高级。

- L1 文档、小改动，单项检查。
- L2 功能、修复，相关回归测试。
- L3 CI/CD、部署、Guardian、基础设施、数据迁移等高风险变更，以及用户要求上线验证、WhatsApp 实测或故障接手，完整验证并[跟进至成功](docs/LAB_CI_WEBHOOK.md#上线核验)。

1. 涉及 Lab 运行时先跑 `python3 scripts/lab-auto-release.py preflight`。在任务工作树审差异、过测试，仅提交本任务，保留其他会话工作。
2. 同步、合并、推送并核实 origin/main。已在 main 直接推送，禁强推、夹带。
3. OpenClaw 仅由 `scripts/lab-auto-release.py` 从 origin/main 构建部署 `local/openclaw-amadeus:git-<sha>-<stamp>`，禁止手工构建、打标签或执行 `scripts/deploy-openclaw.sh --apply`。
4. L1/L2 确认该 SHA 的 push 触发 Lab CI 即可结束。报告 SHA、本地测试、CI 链接和待验证状态。未触发须排查。
5. CI/CD 失败由 Guardian 优先处理，仅经受控入口提交修复和重跑。勿并发修复。未触发或无法恢复时开发 AI 接手。
6. 部署成功后按需仅在 WhatsApp【测试群】实测相关功能。用 Gateway sessions.list 和 TEST_GROUP_IDS 核对唯一群标识及发送账号，存疑不发。消息最少、非敏感、不重复，核实并汇报投递和功能结果。

Lab 外现有环境可按需部署、更新、重启相关服务。核对目标、恢复路径，留回滚副本，显式执行，验证线上版本、健康及功能。

授权外正式发版、晋级、其他外部写入、破坏性操作、其他数据变更及主机安全敏感操作须单独授权。文档、Goals、配置不构成授权。凭据、私钥、.env、私人及生产数据不得入库。
