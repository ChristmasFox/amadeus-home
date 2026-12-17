# Lab 自动部署

推送 main 后，GitHub 在云端运行 Lab source regression。较新的推送可以取消旧测试。Lab CD 只接受仓库所有者触发的 main push 结果，手动运行 CI 不能替代 push。

## GitHub 跨仓库调度

公开仓库的 lab-dispatch.yml 只向私有仓库发送源码 SHA 和 CI 运行 ID。调度任务在 GitHub 云端执行。M204 暂时离线时，已创建的 Lab CD 任务在 GitHub 排队。旧的签名 Webhook、M204 接收器和网关路由均已停用。

在 amadeus-home 的 Actions Secrets 设置 AMADEUS_OPS_DISPATCH。细粒度令牌只选 amadeus-ops，授予 Actions 读写和默认的 Metadata 读取。到期前轮换。凭据缺失或失效时，修复后重跑失败的 Dispatch Lab deployment，确认私有仓库收到相同 CI 运行 ID 的任务。不要同时开启 Webhook。

## 发布与恢复

私有仓库 ChristmasFox/amadeus-ops 的 Lab CD 使用 M204 专用 Runner。请求包含完整源码 SHA 和 Lab CI 运行 ID。Runner 独立查询 GitHub，校验来源、发起者、重跑人、分支、结果和最新 main。过期提交跳过。CI 失败或超时只由上次候选版本的 notify-owner.sh 写入 WhatsApp 发件箱。同一次运行按 run ID 和尝试序号去重。

成功任务调用固定提交的 lab-auto-release.py once。发布器在检出前加锁，预检后再次确认 main。只复用相同 SHA 的 CI 检查。无运行时变化时记录 ignored_no_lab_changes。部署仍执行备份、镜像验证、容器健康检查、按需冒烟和失败回滚。耗尽重试时保留失败状态，后续新提交可替代它。正式发版仍须单独授权。

在私有仓库 Actions 中重跑失败的 Lab CD，或手动运行 deploy.yml 并提供原始 push 的 sha 和 run_id。勾选 verify_only 只校验来源。禁止手动执行部署脚本的应用模式。

M204 使用用户级 launchd 管理 Runner，安装目录为 ~/.local/share/amadeus/ops-runner，使用该目录的 svc.sh status 检查服务。

## 上线核验

当 AGENTS.md 要求跟进至成功时，跟踪对应 main push 的 Lab CI 和私有 CD，轮询 `python3 scripts/lab-auto-release.py status`。若出现替代候选，跟进新候选并确认它包含本次改动。

- 有 Lab 运行时变更时，确认 `LAST_CANDIDATE_SHA` 包含本次改动，核对线上镜像版本、健康检查和冒烟结果。仅 `LAST_PROCESSED_MAIN_SHA` 前进不足以证明部署成功。
- 无 Lab 运行时变更时，在 `~/Library/Logs/Amadeus/lab-auto-release.log` 核实对应提交的 `ignored_no_lab_changes`，报告无需部署。
- 失败或回滚时先核对 Guardian 处理状态，避免并发修复。接手后查日志、修复、验证、推送并跟进至成功。遇阻报告原因和线上状态。
