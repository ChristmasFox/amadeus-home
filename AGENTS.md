# 仓库工作规则

## 常规开发与自动部署

以下流程已获用户长期授权，无需逐次确认。当次用户指令优先。

1. 在当前任务工作树开发，检查差异并通过相关测试。只提交本任务改动，保留其他会话的工作。涉及 Lab 运行时先运行 `python3 scripts/lab-auto-release.py preflight`。
2. 需要合入 `main` 时，自动同步远端、合并并推送到 `origin/main`，核实远端包含目标提交。已在 `main` 上则直接推送。禁止强推或夹带无关提交。
3. OpenClaw 只由 `scripts/lab-auto-release.py` 从 `origin/main` 构建和部署 `local/openclaw-amadeus:git-<sha>-<stamp>`。禁止手动构建、打标签或执行 `scripts/deploy-openclaw.sh --apply`。
4. 推送后轮询 `python3 scripts/lab-auto-release.py status` 直至完成。确认 `LAST_CANDIDATE_SHA` 对应版本包含本次改动，核对线上版本、健康状态和冒烟结果。若候选被替代，跟进新版本。仅 `LAST_PROCESSED_MAIN_SHA` 前进不能证明部署成功。无 Lab 变更时在 `~/Library/Logs/Amadeus/lab-auto-release.log` 核实该提交的 `ignored_no_lab_changes` 并报告无需部署。
5. 失败或回滚时查日志，修复任务范围内的问题，重新验证、推送并跟进至成功。确有阻塞时说明原因和线上状态。
6. 部署成功后可按需实发验证相关功能，仅限 WhatsApp【测试群】。用 Gateway `sessions.list` 和 `TEST_GROUP_IDS` 核对唯一群标识及发送账号，无法确认就不发。使用最少的非敏感测试消息，避免重复发送，核实投递及功能结果并汇报。

## 授权边界

正式发版、其他部署或晋级、其他外部写入、破坏性操作、其他数据变更和主机安全敏感操作仍需单独授权。其他文档、Goals 和配置不构成授权。变更前核实目标和恢复路径，使用适用的显式执行选项。凭据、私钥、`.env`、私人及生产数据不得入库。
