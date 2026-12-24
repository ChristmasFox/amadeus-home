# Jev 意图看板

Grafana「02 核心业务（语音 · 生图 · 模型）」下的「Jev · 意图分类与路由」使用现有 Loki，UID 为 `amadeus-jev-intent`。分类耗时只统计分类成功的请求，路由取入口判定，心跳表示采集器最近成功写入的次数。首轮最多回填 6 小时的可用 Docker 日志。

在 M204 的 `nyannyan` OrbStack 来宾中，`amadeus-jev-observability.timer` 每分钟运行一次。把 `ninerouter/collect_jev.py` 与已部署的 `collect.py` 放在同一个 `/usr/local/libexec/amadeus-9router-observability` 目录，再安装同名 service 与 timer。采集游标在 `/var/lib/amadeus-jev-observability/until`。服务通过既有内部 Loki 写入路径发送白名单字段，不新增监听端口。看板 JSON 按仓库相对路径同步到 Grafana 的 dashboards 挂载，文件 provisioner 会轮询载入。

检查 `systemctl status amadeus-jev-observability.timer` 和 `journalctl -u amadeus-jev-observability.service`，并在 Loki 用 `{device="openclaw",component="jev-intent",source="runtime"}` 查分类事件。若要暂停，停用该 timer 即可。
