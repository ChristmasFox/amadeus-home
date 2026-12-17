# Lab 自动部署

推送 main 后，GitHub 在云端运行 Lab source regression。较新的推送可以取消旧测试。Lab CD 只接受仓库所有者触发的 main push 结果，手动运行 CI 不能替代 push。

## 选择一个调度入口

- GitHub 直连模式使用 lab-dispatch.yml。在 amadeus-home 的 Actions Secrets 设置 AMADEUS_OPS_DISPATCH。细粒度令牌只选 amadeus-ops，只授予 Actions 读写和默认的 Metadata 读取。令牌到期前需轮换。确认私有工作流收到请求后停用旧 Webhook。
- 无令牌时使用签名 Webhook。GitHub 将 workflow_run 交给网关，M204 的 com.amadeus.lab-ci-webhook 校验 HMAC、仓库、分支、工作流、触发人与重跑人，再用本机 gh 转交私有工作流。返回 202 表示请求已交给 GitHub，未确认时返回 503。接收器离线期间的漏投可在 Recent Deliveries 补发。没有定时轮询。
- 只启用一个入口。令牌失效时直连会报错，不会自行恢复旧入口。恢复旧入口前先确认签名接收器可用。

## 发布与恢复

私有仓库 ChristmasFox/amadeus-ops 的 Lab CD 使用 M204 专用 Runner。请求包含完整源码 SHA 和 Lab CI 运行 ID。Runner 独立查询 GitHub，校验来源、发起者、重跑人、分支、结果和最新 main。过期提交跳过。CI 失败或超时只由上次候选版本的 notify-owner.sh 写入 WhatsApp 发件箱。同一次运行按 run ID 和尝试序号去重。

成功任务调用固定提交的 lab-auto-release.py once。发布器在检出前加锁，预检后再次确认 main。只复用相同 SHA 的 CI 检查。无运行时变化时记录 ignored_no_lab_changes。部署仍执行备份、镜像验证、容器健康检查、按需冒烟和失败回滚。耗尽重试时保留失败状态，后续新提交可替代它。正式发版仍须单独授权。

在私有仓库 Actions 中重跑失败的 Lab CD，或手动运行 deploy.yml 并提供原始 push 的 sha 和 run_id。勾选 verify_only 只校验来源。禁止手动执行部署脚本的应用模式。

M204 使用用户级 launchd 管理 Runner，安装目录为 ~/.local/share/amadeus/ops-runner，使用该目录的 svc.sh status 检查服务。发布日志在 ~/Library/Logs/Amadeus/lab-auto-release.log。运行 python3 scripts/lab-auto-release.py status，核对 LAST_CANDIDATE_SHA、运行镜像和健康检查。切勿把 Runner 配置、凭据或生产日志提交到仓库。
