# IBM-5100 电源服务

M204 的用户级 LaunchAgent 只监听本机回环 TCP 18816。它按需执行短时 SSH 或从 en0 发送一次局域网唤醒包。Windows 不需要额外服务。启动服务本身不会操作电脑。

## 谁可以操作

只有主人从 WhatsApp 主群、测试群或与主 Kurisu 的私聊直接发送的单条纯文本才可授权。群成员原有的只读查询不受影响。两个电源工具都没有参数，模型只能选择开机或正常关机。转发、引用、语音、含糊的目标以及模型判断失败均不执行。

唤醒请求发出后，插件最多等两分钟，用只读监控的新样本判断是否上线，回执仅发回原会话。网关重启会中断等待，不会重新执行电源操作。唤醒依赖网卡供电和固件设置。关机可能中断当前工作，请先保存文件。

## 部署

1. 以配置了 SSH 别名 `IBM-5100` 的用户安装。核对别名、专用私钥、已登记的主机指纹和 Windows 账户的本机关机权限。私钥留在 M204。
2. 在 M204 建立 `~/Library/Application Support/Amadeus/ibm5100-power`，权限设为 700。更新前备份原有脚本和 plist。将 `power.py` 放入该目录。
3. 在目录内准备权限为 600 的 `mac` 和 `key` 文件。前者写入已核对的 IBM-5100 有线网卡 MAC，使用连续 12 位十六进制字符。后者使用独立生成的 32 字节随机值，编码为 64 位小写十六进制字符串。两端按字符串的 ASCII 字节签名。
4. 在 OrbStack 的 `/DATA/AppData/openclaw/secrets/ibm5100-power-key` 安全保存同一密钥副本。属主为容器运行账户，权限 600。Lab 部署会将该文件只读挂载到 `/run/secrets/ibm5100_power_key`。容器必须能通过 `host.docker.internal:18816` 访问宿主回环。不要公开监听端口，也不要让请求经过代理。
5. 将示例 plist 的 `__HOME__` 替换为当前用户主目录绝对路径，安装到 `~/Library/LaunchAgents/com.amadeus.ibm5100-power.plist`。用 `launchctl bootstrap "gui/$(id -u)" "$HOME/Library/LaunchAgents/com.amadeus.ibm5100-power.plist"` 加载。用 `launchctl print "gui/$(id -u)/com.amadeus.ibm5100-power"` 查看状态。
6. 回滚时用 `launchctl bootout "gui/$(id -u)/com.amadeus.ibm5100-power"` 停用，撤回挂载或恢复上版文件并重新加载。保留去重数据库。

## 请求与审计

仅支持空正文 POST 到 `/v1/wake` 和 `/v1/shutdown`。头字段 `X-Timestamp` 为 Unix 秒，`X-Request-Id` 为消息唯一的 64 位小写十六进制摘要。用换行依次连接时间、请求 ID 和路径，末尾不加换行。`X-Signature` 为 HMAC-SHA256 小写十六进制值。时差最多 30 秒。

服务在操作前将请求 ID、时间、路径和状态记入同目录的 `audit.sqlite3`，后续请求清理超过 90 天的记录。进程中断留下的待定请求也会去重。并发或 30 秒内的新操作返回 busy。不要自动重试结果不明的命令。

SSH 已确认目标在线时跳过唤醒。唤醒包发出只说明本机已经发送。关机在同一 SSH 连接内核对主机名，再请求正常关机，不强制关闭程序。应用可能阻止关机。以监控数据另行判断可达性，网络中断无法证明已经关机。
