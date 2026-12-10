# 业务和 Avalon 存储面板

面板显示公网业务探测、VPS Reality 和订阅探测、Avalon 剩余空间、物理磁盘读写吞吐、操作次数和驱动报告的 I/O 错误。探测不可用与无数据分开显示；计数器每 60 秒采集一次，曲线使用三分钟速率。短促的活动可能被平均掉。

采集器通过 `diskutil info -plist` 查找 Avalon 的 APFS 物理存储，再从对应 `IOBlockStorageDriver` 读取计数器。多物理存储、无法确定设备或采集失败时标记不可用，不用零代替。采集不读取文件内容、不采集进程或路径。盘盒提供的错误计数可能不完整；没有错误不能证明磁盘健康。读写相关性不能证明异响的物理来源。

候选面板已在与线上相同版本的隔离 Grafana 中加载；各面板查询已在现有 VictoriaMetrics 中通过语法执行。上线后，Grafana 的资源记录包含八张具名业务卡片和六个存储或耗时面板；VictoriaMetrics 已收到 Avalon 的读写计数器，三分钟读写速率查询均有结果。物理磁盘上的短时读写不保证都能在一分钟采样曲线中看出。

## 上线与回滚

候选修改只需替换 Mac Host Agent 的 Python 文件，并在 Grafana 文件面板目录新建 `business-avalon-storage.json`，不修改 launchd 配置、Grafana 数据源或已有面板。先使用 `python3 scripts/deploy-avalon-dashboard.py --expected-sha <已审阅的线上脚本 SHA-256>` 预检；确认后加 `--apply`。脚本检查线上版本、Grafana 和目标路径，备份已安装文件并重启 `com.amadeus.machostagent`；主机检查失败时恢复备份。Grafana 文件提供器自动加载面板，仍需核对实际指标和面板。若上传面板失败，已通过健康检查的主机探针会保留，输出的检查点可用于恢复。

回滚时运行 `python3 scripts/deploy-avalon-dashboard.py --rollback-checkpoint <安装时输出的检查点>` 预检，加 `--apply` 恢复 Host Agent、重启 LaunchAgent 并移除新增面板文件。脚本会拒绝覆盖已发生变化的线上文件。若 Grafana 提供器设置了 `disableDeletion: true`，移除文件后还需通过 Grafana 删除已加载面板；已有其他面板和采集数据应保留。回滚属于线上更改，应先确认目标和检查点并取得授权。

异响出现时可记录时间，与读写曲线对照。若需要进程级定位，应另行做短时现场采样并注意其可能涉及文件路径和隐私；此面板本身不声称定位进程或物理部件。
