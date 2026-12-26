# 定期备份与恢复

每周日 04:20，`com.amadeus.homelab-backup` 将 Lab 的服务配置和数据库备份到 Avalon。`com.amadeus.homelab-backup-metrics` 每分钟上报最近运行结果和成功时间。Grafana 的 `BackupJobStale` 在最近成功时间超过八天或指标缺失时告警。

归档包含 OpenClaw、9Router、Immich、Emby、qBittorrent、File Browser、xiaoya 和 aria2 的指定 AppData，以及 CasaOS 服务配置。SQLite 使用备份 API 和完整性检查。Immich PostgreSQL 使用 `pg_dump -Fc` 并检查 `pg_restore --list`。File Browser 的 Bolt 文件使用 Btrfs 写时复制，并在隔离容器内打开副本。归档中的 `backup-manifest.json` 记录路径。

归档不包含 Avalon 影视、照片和下载文件，不包含 Mac 和 VPS 数据，也不包含缓存或旧备份。Avalon 是这些媒体的原始存储位置，因此本备份不保护媒体盘故障。不同服务的快照依次创建，不构成跨服务的同一时间点快照。

归档保存在 `/Volumes/Avalon/backups/homelab-periodic/`，使用 age 加密。私钥位于 `~/.config/amadeus/homelab-backup-age.key`，权限为 0600。将私钥安全地另存到独立设备。丢失私钥后无法解密备份。备份过程中，受限权限的临时目录会在 Mac 和 OrbStack 上短暂存放未加密数据。异常终止后需要检查临时目录。

脚本不删除旧备份。监控 Avalon 的可用空间，另行决定保留策略。每次运行结束后对归档进行完整解密和 tar 结构检查。归档检查不等于完整业务恢复演练。

## 检查备份

查看 `~/.local/state/amadeus/homelab-backup/status.json` 和 `~/Library/Logs/Amadeus/HomelabBackup/`。状态中的 `last_success` 为 Unix 秒时间。使用 `launchctl print gui/$(id -u)/com.amadeus.homelab-backup` 检查任务。

## 恢复到隔离目录

先确认有足够空间并选择一个空目录。以下命令只提取归档，不覆盖线上服务：

```sh
mkdir -m 700 /path/to/empty-restore-directory
age -d -i "$HOME/.config/amadeus/homelab-backup-age.key" /path/to/backup.tar.age | tar -xf - -C /path/to/empty-restore-directory
```

读取提取出的 `backup-manifest.json`。原始配置位于 `AppData/`，一致性 SQLite 副本位于 `sqlite/` 下的对应相对路径，File Browser 数据库位于 `bolt/`，PostgreSQL 转储位于 `immich-postgres.dump`。`casaos-apps.tar` 包含 CasaOS 应用配置。验证对应版本和服务配置后，再单独规划恢复到线上。

## 安装或更新

运行 `python3 scripts/install-periodic-homelab-backup.py --apply` 安装新任务。已有任务使用 `--apply --update` 更新运行脚本。更新会保留原脚本，并在备份运行时拒绝更新。安装前须先安全创建 age 私钥。所有源码、私钥和备份必须保持分离，私钥不得提交到 Git。

## Bitwarden 每日备份

已有 Homelab 任务用 `python3 scripts/install-periodic-homelab-backup.py --update --apply --daily-bitwarden` 加入每日计划。先停用旧的独立 Bitwarden 备份任务，保留其配置和历史归档。同一 LaunchAgent 在周日 04:20 执行全量备份，每日 08:35 处理 Bitwarden 08:00 生成的原生快照。每日任务成功后跳过当日重复触发，失败后可重新启动任务补传。手动执行 `--run` 只运行全量备份，`--bitwarden` 只运行每日备份。

每日包包含最近 24 小时内的原生快照、服务配置和 Compose 文件。加密后先在临时目录解密校验归档、身份证书和 SQLite 完整性，再保存到 `~/.local/state/amadeus/homelab-backup/daily/`。Avalon 副本目录为 `/Volumes/Avalon/backups/bitwarden/`。复制超时或不一致均报告失败，本地加密包保留，下次运行补传。归档不自动删除。恢复时先解密外层包，再按 Bitwarden Lite 原生归档格式在隔离环境恢复。不要把配置或解密文件提交到仓库。

每日仍生成可独立恢复的完整加密包。SSD 上的 `bitwarden-replicas.json` 保存两端的文件标识、大小及修改和状态变更时间。首次或索引损坏时逐字节核对全部副本，之后只比对新增或属性变化的文件。缺失会补传，冲突会报错且不覆盖。文件属性未变化的静默损坏需用 `--replicate --full` 核对，此命令也会补传缺失副本。

`bitwarden.json` 独立记录每日任务状态。每分钟上报的 job 为 `bitwarden-backup`。仅在 Avalon 副本核对通过后更新成功时间。失败沿用 ScheduledJobFailed，周备份的八天超期阈值不适用于每日包。
