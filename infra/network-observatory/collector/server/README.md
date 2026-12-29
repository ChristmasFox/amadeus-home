# M204 采集接收服务

仅依赖 Python 3.11+ 标准库。在本目录运行 `python3 -B -m unittest -v`，测试使用临时数据库、随机凭据和两个回环端口。生产进程运行 `python3 -I -B collector.py`。数据库目录由服务用户独占并持久化，容器重建时保留。不要将数据库、密钥或请求体提交入库。

| 配置 | 默认值与用途 |
|---|---|
| `AMADEUS_COLLECTOR_TOKEN` | 未设置时读取 `/run/secrets/amadeus_collector_token`。与 Lab 共享的独立随机密钥，32–256 个非空白可打印 ASCII 字符。 |
| `AMADEUS_COLLECTOR_DB` | 当前目录的 `collector.sqlite3`，生产环境指向可写持久卷。 |
| `COLLECTOR_CATALOG` | 仓库中的 `ibm5100/games.json`。容器内需指定只读挂载路径，数字编号 0 表示未知。 |
| `COLLECTOR_PUBLIC_HOST`、`COLLECTOR_PUBLIC_PORT` | 本机回环、19283，仅接受设备接口。经受保护的中继接入 HTTPS 网关。 |
| `COLLECTOR_PRIVATE_HOST`、`COLLECTOR_PRIVATE_PORT` | 本机回环、19284，仅供 Lab 私网调用。禁止映射至公网或转发到 VPS。 |

所有请求使用 POST、`Content-Type: application/json`、`Authorization: Bearer …`。单次请求体最多 4096 字节。HTTPS 网关只放行下列设备路由，禁记 Authorization 和请求体，限制请求大小、并发、速率和超时。两端口独立限流，各自每分钟最多 600 次、同时最多 12 个请求，每个设备每分钟最多 90 次，每个申请人每分钟最多 8 次认领。超过限制可能返回 429 或关闭连接。每个设备每秒最多保留一次上报。

## 绑定与查询

设备密钥由 Windows 随机生成并保留，传输格式为 64 位小写十六进制。服务端保存设备密钥和用户标识的 SHA-256 摘要。群里只用短码，持有短码只能申请绑定。确认时应核对 Kurisu 回复的申请人和六位数字。

1. `/v1/pair` 提交 `{}`，返回 pending 和十分钟有效的 `code`。重复调用保持当前状态，不延长有效期。`/v1/status` 提交 `{}` 查询状态。
2. Lab 从可信发送者信息确定 `personId`，用内部密钥调用 `/internal/claim`，传入 `personId` 和 `code`。返回 claimed 和六位字符串 `challenge`。同一人同一码可重试。每人和每台设备只能拥有一个待确认或已确认关系。
3. 电脑调用 `/v1/confirm`，传入当前 `challenge` 和布尔值 `accept`。同意后进入 bound，短码失效。拒绝后返回新的 pending 短码。逾期后重新申请。
4. `/v1/push` 只接收 bound 设备的 `metrics` 数字字典。允许的字段和单位见 `collector.py` 中的 `LIMITS`。不接受进程名、路径、地址、游戏截图或额外字段。仅保存最近一次样本，超过十分钟查询不返回，后台每分钟清理过期行和样本。
5. Lab 调用 `/internal/query` 只传当前 `personId`。结果包括 `state`，有数据时包含 `metrics` 和接收后经过的整数秒 `ageSeconds`。没有数据不能判定电脑关机。
6. Lab 调用 `/internal/revoke` 传当前 `personId`，或设备调用 `/v1/reset` 提交 `{}`，均移除绑定和样本。重新绑定需要新的申请及本机确认。

成功返回 HTTP 200。参数错误返回 400，认证失败 401，未知路径或短码不可用 404，绑定冲突 409，正文过大 413，限流 429，存储暂时不可用 503。设备接口不提供远控指令。

## 接入 Lab

在 OrbStack 的 Lab 主机使用 compose.yaml。准备只允许服务账户访问的持久目录 COLLECTOR_DATA_DIR，并将 COLLECTOR_UID、COLLECTOR_GID 设为可读共享密钥的账户。COLLECTOR_TOKEN_FILE 指向独立随机密钥文件，建议 64 位小写十六进制、权限 0600。同一个文件以只读方式挂载到 OpenClaw 的 /run/secrets/amadeus_collector_token。未配置密钥时插件不提供工具。密钥、数据库和隧道配置都留在仓库外。

用 `docker compose config --quiet` 检查配置。服务由 Compose 管理，CPU 上限半核，内存上限 64 MiB。设备端口 19283 仅发布到 Lab 主机回环，19284 仅在 amadeus_network 内通过 collector 服务名访问。升级前保存旧文件和 SQLite 一致性备份。回滚时停止新容器，恢复旧文件和必要的数据库备份，再用原配置启动。

VPS 上的 Caddy 复用 HTTPS 443。将两个 frpc 片段分别合入 Lab 和 VPS 的已认证客户端配置，使用相同的高强度 COLLECTOR_TUNNEL_KEY，独立于 API 密钥。两端应属于相同 FRP 用户。Lab 客户端需要能访问本机回环端口，VPS 侧的 frpc 访问端只绑定回环 19283。若 VPS 只有 frps，需要单独运行受 systemd 管理的 frpc 访问端，增加一个轻量进程。不把内部端口加进公网允许列表。

分别执行 `frpc verify -c 文件名`，设置 COLLECTOR_HOST 为安装包对应的独立域名，再用 `caddy validate --adapter caddyfile --config Caddyfile.example` 检查。上线前核实 DNS、证书和密钥挂载，检查 /internal/query 在公网返回 404，再通过本人确认验证绑定、上报、查询和撤销。撤回时先移除 Caddy 路由和隧道，再停接收容器，保留数据库和密钥。
