**[Gate 已冻结](docs/GATE_FREEZE.md)**。旧 Goal、M2 恢复计划、Gate-Local 授权失效。用户明确解冻前停止 Gate 开发、维护、测试、验收、部署，以下流程不适用。

长期授权，当次指令优先。按全局授权，各模块开发、构建、测试、调试、联调、必要软件安装更新及环境配置免确认。

1. 本工作树审差异、过测试，仅提交本任务，保留其他会话工作。涉及 Lab 运行时先跑 `python3 scripts/lab-auto-release.py preflight`。
2. 同步、合并、推送 origin/main 并核实提交，已在 main 直接推送。禁强推、夹带。
3. OpenClaw 仅由 `scripts/lab-auto-release.py` 从 origin/main 构建部署 `local/openclaw-amadeus:git-<sha>-<stamp>`，禁止手工构建、打标签或执行 `scripts/deploy-openclaw.sh --apply`。
4. 推送后跟进 Lab CI，轮询 `python3 scripts/lab-auto-release.py status`。核实 LAST_CANDIDATE_SHA 含改动、线上版本、健康和冒烟结果，跟进替代候选。仅 LAST_PROCESSED_MAIN_SHA 前进不算成功。无 Lab 变更须在 ~/Library/Logs/Amadeus/lab-auto-release.log 核实该提交 ignored_no_lab_changes 并报告无需部署。
5. 失败或回滚查日志、修复、验证、推送至成功。遇阻报告原因和线上状态。
6. 部署成功后按需仅在 WhatsApp【测试群】实测相关功能。用 Gateway sessions.list 和 TEST_GROUP_IDS 核对唯一群标识及发送账号，存疑不发。消息最少、非敏感、不重复，核实并汇报投递和功能结果。

Lab 外现有环境可按需部署、更新、重启相关服务。核对目标、恢复路径，留回滚副本，显式执行，验证线上版本、健康及功能。

授权外正式发版、晋级、其他外部写入、破坏性操作、其他数据变更及主机安全敏感操作须单独授权。文档、Goals、配置不构成授权。凭据、私钥、.env、私人及生产数据不得入库。
