# Lab 自动部署

每次推送 main 都触发 Lab source regression。同一分支较新的推送取消旧测试。手动运行不会代替 push 结果。正式发版仍须单独授权。

GitHub 仓库 Webhook 仅订阅 workflow_run。网关 Caddy 将 /hooks/lab-ci 转发到 M204 的 Tailscale 地址 TCP 18941。接收器只接受网关来源，验证原始请求的 HMAC-SHA256 签名、仓库、工作流 ID、分支、事件和结论。只有成功完成的 main push 才唤醒发布任务。发布器从 origin/main 拉取代码，按待部署 SHA 独立查询 GitHub API，成功并通过本地预检后再次核对 main。无运行时差异不部署。

## M204 运维

- launchd 管理 com.amadeus.lab-ci-webhook。接收器使用 Python 标准库，空闲阻塞等待连接。私有目录 ~/.config/amadeus/lab-ci-webhook 存放 receiver.py 和 secret，权限分别限本人读取，密钥与 GitHub 配置同步轮换。更新时先备份，再复制 scripts/lab-ci-webhook.py 并重启接收器。
- ~/Library/LaunchAgents 下的接收器配置指定 LAB_HOOK_BIND、LAB_GATEWAY_PEER 和 LAB_HOOK_KEY（密钥文件路径）。仅网关使用现有 HTTPS 端口，无额外公网端口。
- com.amadeus.lab-auto-release 按需启动，不设 StartInterval 或 RunAtLoad。日志在 ~/Library/Logs/Amadeus 下的 lab-ci-webhook.log 和 lab-auto-release.log。用 `python3 scripts/lab-auto-release.py status` 查候选状态。
- 漏通知可在 GitHub Webhook Recent Deliveries 重发成功完成的事件，或等下次 push。接收器已受理过的同一次运行会去重。如已受理但唤醒或查询失败，可执行 `launchctl kickstart gui/$(id -u)/com.amadeus.lab-auto-release` 重试。CI 失败请修复推送或重跑原 push 任务。
- 回滚时停用仓库 Webhook，恢复原发布任务 plist 并重新加载，卸载接收器，移除 Caddy 中对应路由并验证后 reload。保留其他站点及发布状态。
