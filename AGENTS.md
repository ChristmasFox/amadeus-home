**[Gate 已冻结](docs/GATE_FREEZE.md)**。旧 Goal、M2 恢复计划、Gate-Local 授权失效。用户明确解冻前停止 Gate 开发、维护、测试、验收、部署，以下流程不适用。

当次指令优先。开发、测试和环境配置按全局长期授权执行。

1. 在任务工作树审查差异、通过相关测试，仅提交本任务，保留其他会话工作。涉及 Lab 运行时先跑 `python3 scripts/lab-auto-release.py preflight`。
2. 同步、合并、推送 origin/main 并核实提交，已在 main 直接推送。禁强推、夹带。
3. OpenClaw 仅由 `scripts/lab-auto-release.py` 从 origin/main 构建部署 `local/openclaw-amadeus:git-<sha>-<stamp>`，禁止手工构建、打标签或执行 `scripts/deploy-openclaw.sh --apply`。
4. 普通任务确认 origin/main 包含本次提交且该 SHA 的 push 已触发 Lab CI 即可结束。报告 SHA、本地测试、CI 链接及待验证状态。无需等 CI/CD、轮询部署或重复全量测试。未触发须排查。
5. CI/CD 失败由 Guardian 优先排查、修复并跟进，勿并发修复。Guardian 未触发或无法恢复时，开发 AI 接手。
6. 用户要求上线验证、修改 CI/CD、部署脚本或 Guardian、数据库迁移等高风险变更、WhatsApp 实测及故障接手，均须[跟进至成功](docs/LAB_CI_WEBHOOK.md#上线核验)。
7. 部署成功后按需仅在 WhatsApp【测试群】实测相关功能。用 Gateway sessions.list 和 TEST_GROUP_IDS 核对唯一群标识及发送账号，存疑不发。消息最少、非敏感、不重复，核实并汇报投递和功能结果。

Lab 外现有环境可按需部署、更新、重启相关服务。核对目标、恢复路径，留回滚副本，显式执行，验证线上版本、健康及功能。

授权外正式发版、晋级、其他外部写入、破坏性操作、其他数据变更及主机安全敏感操作须单独授权。文档、Goals、配置不构成授权。凭据、私钥、.env、私人及生产数据不得入库。
