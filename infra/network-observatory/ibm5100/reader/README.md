# IBM-5100 只读查询服务

在运行监控库和 OpenClaw 的 OrbStack 虚拟机中保留 `reader/compose.yaml`、`reader/reader.py` 和上一级的 `games.json`。从 reader 目录运行 `docker compose config --quiet` 和 `docker compose up -d --force-recreate`。用 `docker compose ps` 检查健康状态。回滚时恢复以上文件并重建，首次安装可用 `docker compose down` 撤回。

容器在两个现有 Docker 网络内监听 TCP 8080，限制为半核和 64 MiB，不发布主机端口，无持久数据。仅接受本机回环和 Docker DNS 唯一解析的 openclaw 容器。会话授权由 Lab 插件负责。可在 openclaw 容器内用 `node -e 'fetch("http://ibm5100-reader:8080/snapshot").then(r=>r.json()).then(x=>console.log(x.status))'` 验证。

- `GET /catalog` 列出近 90 天存在过的指标，不带 ibm5100_ 前缀。
- `GET /snapshot` 使用最近 10 秒内最后一次探测，仅读同一抓取时间的指标。unreachable 表示采集失败，无法据此判定关机。no_data 表示没有新探测。paused_game 是上次暂停的游戏。
- `GET /history?metrics=reachable,game_id&start=...&end=...&buckets=1` 按 Unix 秒取左闭右开区间，最多 24 小时、8 个指标、24 桶。每桶按实际样本数统计，空缺不补零。游戏分布按样本计数，探测周期约 2 秒。存储异常或超过读取上限时返回 HTTP 503。

在 reader 目录运行 `python3 -B -m unittest -v` 测试。

主群通过内部设备目录取得已绑定设备的随机代号。只读路径 `/devices/<alias>/history` 沿用相同的时间、指标和输出限制，按独立的 group_pc 序列和实例精确读取。代号不来自聊天参数。
