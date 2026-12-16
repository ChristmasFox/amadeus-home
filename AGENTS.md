# 仓库工作规则

**[Gate 已冻结](docs/GATE_FREEZE.md)**。旧 Goal、M2 恢复计划与 Gate-Local 授权失效。用户明确解冻前，停止 Gate 开发、维护、测试、验收和部署。下述流程不适用于 Gate。

## 常规开发与自动部署

已获长期授权，无需逐次确认。当次指令优先。

1. 在当前任务工作树开发，审查差异并通过相关测试。只提交本任务改动，保留其他会话工作。涉及 Lab 运行时先运行 `python3 scripts/lab-auto-release.py preflight`。
2. 合入 `main` 时自动同步、合并、推送 `origin/main` 并核实目标提交。已在 `main` 则直接推送。禁止强推或夹带无关提交。
3. OpenClaw 只由 `scripts/lab-auto-release.py` 从 `origin/main` 构建和部署 `local/openclaw-amadeus:git-<sha>-<stamp>`。禁止手动构建、打标签或执行 `scripts/deploy-openclaw.sh --apply`。
4. 推送后轮询 `python3 scripts/lab-auto-release.py status`。确认 `LAST_CANDIDATE_SHA` 含改动，核对线上版本、健康和冒烟结果，跟进替代候选。仅 `LAST_PROCESSED_MAIN_SHA` 前进不足以证明部署成功。无 Lab 变更时在 `~/Library/Logs/Amadeus/lab-auto-release.log` 核实该提交的 `ignored_no_lab_changes` 并报告无需部署。
5. 失败或回滚时查日志、修复、验证、推送并跟进至成功。遇阻说明原因和线上状态。
6. 部署成功后仅可在 WhatsApp【测试群】按需实测相关功能。用 Gateway `sessions.list` 和 `TEST_GROUP_IDS` 核对唯一群标识及发送账号，无法确认就不发。消息最少、非敏感、不重复，核实并汇报投递和功能结果。

## 开发长期授权

遵循全局主机说明中的开发长期授权。所有模块的开发、构建、测试、调试、联调及必要的软件安装、更新和环境配置均无需重复询问，不限于录像流程。Gate 的冻结状态不变。

## 部署长期授权

用户已授权按任务需要在 Lab 以外的现有环境中部署、更新和重启相关服务，无需逐次确认。部署前核对目标和恢复路径，保留可回滚副本，使用适用的显式执行选项。部署后验证线上版本、健康和相关功能。Lab 仍按上述自动部署流程执行，Gate 继续冻结。

## 授权边界

上述授权范围以外的正式发版、晋级、其他外部写入、破坏性操作、其他数据变更和主机安全敏感操作仍需单独授权。文档、Goals 和配置不构成授权。凭据、私钥、`.env`、私人及生产数据不得入库。
