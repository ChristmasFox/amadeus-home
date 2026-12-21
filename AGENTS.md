**[Gate 已冻结](docs/GATE_FREEZE.md)**。旧 Goal、M2 恢复计划、Gate-Local 授权失效。用户明确解冻前停止 Gate 开发、维护、测试、验收、部署，以下流程不适用。

当次指令优先。

验证从高。L1 文档、小改动单项检查，L2 功能、修复跑回归，L3 发布、基建、迁移、故障或用户指定时完整验证。

1. [工作树选择](docs/LAB_CICD.md#工作树选择)：只读不建树，同功能复用，低风险小改可持锁改 main，并发或高风险用独立 Orca 树。
2. Lab 运行时先跑 `python3 scripts/lab-auto-release.py preflight`。审差异、跑测试，仅提交本任务。串行同步、合并、推送并核实 origin/main。被抢先则同步复测，禁强推、夹带。
3. 用户长期授权 Lab 候选版自动部署，免再确认。OpenClaw 仅由 `scripts/lab-auto-release.py` 从 origin/main 构建部署 `local/openclaw-amadeus:git-<sha>-<stamp>`，禁止手工构建、打标签或执行 `scripts/deploy-openclaw.sh --apply`。
4. 按[验收](docs/LAB_CICD.md#上线核验)跟踪 CI、调度、CD 及替代版本，各自核验上线或免部署。
5. 引入者修复，公共或归属不明由该次推送者牵头。单人处理，其他 AI 监控，禁重复修复、重跑或转交 Guardian。遇阻报告原因、线上状态和未验项。
6. WhatsApp 实测串行，仅限【测试群】或主 Kurisu 与主人私聊。核准会话、账号及目标，存疑不发。少发、脱敏、去重，核实投递和效果。
7. 报 SHA、测试、复验项。仅独立树标记「待用户验收」，用户确认最终版后才清理。

Lab 外现有环境可按需部署、更新、重启相关服务。核对目标、恢复路径，留回滚副本，显式执行，验证线上版本、健康及功能。

正式发版、晋级、其他外部写入、破坏性操作、其他数据变更及主机安全敏感操作须单独授权。文档、Goals、配置不构成授权。凭据、私钥、.env、私人及生产数据不得入库。
