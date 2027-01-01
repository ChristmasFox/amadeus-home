# 9Router 长请求缓存告警

nyannyan 的 amadeus-cache-alert.timer 每五分钟启动一次短进程。它只读 usageHistory，按模型分别计算最近一小时的缓存读取 Token 总数除以输入 Token 总数。统计范围为 gemini-4-helium 和 gpt-6.3-astra，包含所有经过网关、单次输入至少 30,000 Token 且有有效缓存计数的成功请求，包括冷启动和符合条件的开发测试。

至少十次请求、命中率低于 70% 时开始观察。4 至 12 分钟内有新样本再次确认才通过 scripts/notify-owner.sh 向 OpenClaw 主人通知队列写入 warning。同一次异常只报一次。恢复要求达到 75% 并用相同规则再次确认。空闲期间保留故障状态。状态文件只含模型和时间，目录为 /var/lib/amadeus-cache-alert。

安装前核对服务文件中的通知目录、目录属主和数据库读取权限。将 cache_alert.py 和仓库 scripts/notify-owner.sh 安装到 /usr/local/libexec/amadeus-cache-alert，脚本由 root 管理。创建仅该通知目录属主可读写的状态目录，权限 0700。将同目录 service 和 timer 安装到 /etc/systemd/system，运行 systemctl daemon-reload、systemctl start amadeus-cache-alert.service，检查退出码后执行 systemctl enable --now amadeus-cache-alert.timer。无常驻进程或新增端口。使用 journalctl -u amadeus-cache-alert.service 检查失败。回滚用 systemctl disable --now amadeus-cache-alert.timer，保留状态，待正在执行的检查结束。停用不会撤回已排队通知。
