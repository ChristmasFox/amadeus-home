**[Gate 已冻结](docs/GATE_FREEZE.md)**。旧 Goal、M2 恢复计划、Gate-Local 授权失效。用户明确解冻前停止 Gate 开发、维护、测试、验收、部署，以下流程不适用。

当次指令优先，沿用全局授权。

本地验证取最高级。L1 文档、小改动单项检查，L2 功能、修复相关回归，L3 发布、基建、迁移、故障或用户指定时完整验证。

1. 每任务独占 Orca 工作树和分支。在 main 先从最新 origin/main 建任务树再编辑。主树只集成，不动其他会话工作。
2. Lab 运行时先跑 `python3 scripts/lab-auto-release.py preflight`。审差异、过测试，仅提交本任务。串行同步、合并、推送并核实 origin/main。被抢先则同步复测，禁强推、夹带。
3. OpenClaw 仅由 `scripts/lab-auto-release.py` 从 origin/main 构建部署 `local/openclaw-amadeus:git-<sha>-<stamp>`，禁止手工构建、打标签或执行 `scripts/deploy-openclaw.sh --apply`。
4. [并发与验收](docs/LAB_CICD.md#上线核验)适用所有级别。各 AI 跟踪 CI、调度、CD 至真实上线或确认无需部署。被替代则跟踪包含自身改动的新版本，各自验收功能。
5. 引入者修复，公共或归属不明由该次推送者牵头。单人处理，其他 AI 监控，禁重复修复、重跑或转交 Guardian。遇阻报告原因、线上状态和未验项。
6. WhatsApp 实测串行，仅限【测试群】或主 Kurisu 与主人私聊。核准会话、账号和目标，存疑不发。消息最少、非敏感、不重复。核实投递和效果，报告 SHA、测试及验收结果。

Lab 外现有环境可按需部署、更新、重启相关服务。核对目标、恢复路径，留回滚副本，显式执行，验证线上版本、健康及功能。

授权外正式发版、晋级、其他外部写入、破坏性操作、其他数据变更及主机安全敏感操作须单独授权。文档、Goals、配置不构成授权。凭据、私钥、.env、私人及生产数据不得入库。
