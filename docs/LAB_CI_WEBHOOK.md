# Lab 自动部署

每次推送 main 都触发 Lab source regression。同一分支较新的推送取消旧测试。手动运行不会代替 push 结果。正式发版仍须单独授权。

GitHub 仓库 Webhook 仅订阅 workflow_run。网关 Caddy 将 /hooks/lab-ci 转发到 M204 的 Tailscale 地址 TCP 18941。接收器只接受网关来源，验证原始请求的 HMAC-SHA256 签名、仓库、工作流 ID、分支、事件和结论。只有成功完成的 main push 才唤醒发布任务。发布器从 origin/main 拉取代码，按待部署 SHA 独立查询 GitHub API，成功并通过本地预检后再次核对 main。无运行时差异不部署。

Lab CI 在构建插件时用 tsc 完成类型检查。同一轮只运行一次共享 Identity 测试。候选部署只复用当前 SHA 在 Lab CI 中通过的 PUBG 和 Amadeus 类型检查、单元测试及图片路由测试。本机仍构建插件，执行本地预检、密钥检查、镜像验证、容器健康检查和按改动选择的冒烟测试。正式发布和完整验证保留全部本地检查。投递、图片策略和双语语音测试由 test:model-capability-adapter 统一执行。

Lab 自动部署只更新 OpenClaw。常规 CI 不运行 Product Radar 的类型检查、回归测试、单独部署测试或旧双镜像迁移测试。修改相关历史代码时可以单独运行这些测试。

## CI 失败通知

main 的 Lab CI 失败或超时时，接收器用 `notify-owner.sh` 写入 Amadeus 发件箱，由 OpenClaw 按已有配置通过 WhatsApp 通知所有者。事件键 `lab-ci:<run_id>:<run_attempt>` 区分重跑，并对同一次尝试去重。取消、手动运行和其他分支不发告警。通知包含提交号和运行链接，不转发日志。

接收器返回 202 表示已受理，WhatsApp 送达情况以发件箱记录为准。入队失败返回 503，恢复后可在 GitHub 的 Recent Deliveries 重发对应事件。没有空闲轮询。

## M204 运维

- launchd 管理 com.amadeus.lab-ci-webhook。接收器使用 Python 标准库，空闲阻塞等待连接。私有目录 ~/.config/amadeus/lab-ci-webhook 存放 receiver.py、notify-owner.sh 和 secret，仅本人可读，密钥与 GitHub 配置同步轮换。更新时先备份，再将 scripts/lab-ci-webhook.py 复制为 receiver.py，同步 scripts/notify-owner.sh，确认 launchd 的 PATH 包含 orb、bash 和 python3，再重启接收器。
- ~/Library/LaunchAgents 下的接收器配置指定 LAB_HOOK_BIND、LAB_GATEWAY_PEER 和 LAB_HOOK_KEY（密钥文件路径）。仅网关使用现有 HTTPS 端口，无额外公网端口。
- com.amadeus.lab-auto-release 按需启动，不设 StartInterval 或 RunAtLoad。日志在 ~/Library/Logs/Amadeus 下的 lab-ci-webhook.log 和 lab-auto-release.log。用 `python3 scripts/lab-auto-release.py status` 查候选状态。
- 漏通知可在 GitHub Webhook Recent Deliveries 重发成功完成的事件，或等下次 push。接收器已受理过的同一次运行会去重。如已受理但唤醒或查询失败，可执行 `launchctl kickstart gui/$(id -u)/com.amadeus.lab-auto-release` 重试。CI 失败请修复推送或重跑原 push 任务。
- 回滚时停用仓库 Webhook，恢复原发布任务 plist 并重新加载，卸载接收器，移除 Caddy 中对应路由并验证后 reload。保留其他站点及发布状态。
