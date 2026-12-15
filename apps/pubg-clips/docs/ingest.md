# 用 F10 保存 OBS 回放并确认入库

Windows 端只适用于一台游戏电脑和一个 Windows 账户。按 F10 后，托盘会显示保存、上传和验收进度。等它显示 **全部入库，可以关机** 再关机。退出助手不会清空队列，也不会替你关机。私人通知不能代替托盘确认。

## 准备 M204

1. 准备 Python 3.11 以上、FFmpeg 和 ffprobe。给接收进程一个私有的本机 `state` 目录。把 `inbox` 和 `library` 建在 Avalon 的同一个卷上，三个目录互不包含。不要用软链接。
2. 从 `diskutil info -plist /Volumes/Avalon` 读取 `VolumeUUID`。把它填到主机配置的 `volume_id`，保持原大小写。实盘必须指定。省略该参数只用于临时目录测试。
3. 在 `inbox` 下建 `drop` 和 `replies`。只向这台电脑的独立 SMB 账户开放下面两个共享。关闭访客、离线文件缓存和其他写入路径。限制 SMB 仅走家庭网卡和配对设备。给暂存空间设配额，预留至少两份录像和额外 256 MiB。
4. 接收进程需要读取投递文件、写入回执、独占私库。让 `replies` 新文件继承可供该 SMB 账户读取的组或 ACL。接收程序为回执设置 `0640`。从 Windows 验证投递区可写，回执区能读取且不能创建、改写、删除或重命名任何文件。回执依赖这些权限和可信 SMB 连接。请先确认权限再使用绿灯判断。
5. 按[主说明](../README.md)启动主机接收循环。保留同一份 `state`。如需嵌入，循环调用 `clips.ingest.receive(state, inbox, library, volume_id=volume_id)`，三个目录参数传 `pathlib.Path`。每轮调用 `events(state)` 可重读全部事件，用 `key` 去重。

| Windows 共享名 | 对应目录 | Windows 的权限 |
| --- | --- | --- |
| `ClipsDrop` | `inbox/drop` | 列出、读写、创建及重命名投递文件 |
| `ClipsReplies` | `inbox/replies` | 只读 |
| 不共享 | `library`、`state`、`inbox` 本身 | 无 |

接收端在挂载或 UUID 不符时停止。本机工作目录、私库和回执均不得对投递账户开放写入。磁盘离线时保留 Windows 队列，先恢复正确卷和两个共享，再恢复接收。不要在空挂载点重建目录。

## 设置 Windows

1. 在本机固定磁盘上建一个空的专用目录。让 OBS 的回放缓冲区写入这里。选 MKV，关闭覆盖同名文件和自动分目录。建议 1080p60、60 秒。想给开场多留一段时可延长到 120 秒。启用回放缓冲区并启动它。
2. 设置录制音轨，依次为混音、游戏、队友和麦克风。若实际顺序不同，完成安装后编辑 `%LOCALAPPDATA%\AmadeusClips\settings.json` 的 `tracks`。填文件中的音频流序号，从 0 开始。没有的角色删掉。重新运行设置程序会恢复默认顺序。
3. 在 OBS 的工具菜单开启 WebSocket v5 身份验证，限制为本机访问。取消 OBS 和其他程序里的 F10 绑定。助手用 [RegisterHotKey](https://learn.microsoft.com/windows/win32/api/winuser/nf-winuser-registerhotkey) 接管 F10，并在本机请求 [SaveReplayBuffer](https://raw.githubusercontent.com/obsproject/obs-websocket/master/docs/generated/protocol.md)。
4. 用 Windows 资源管理器登录两个共享，凭据留在 Windows。记录 M204 家庭网卡的固定内网 IPv4 地址。助手只接受同一物理局域网的私网地址。传输前用 [Find-NetRoute](https://learn.microsoft.com/powershell/module/nettcpip/find-netroute) 检查直连路由和物理网卡，活动期间定期复查。路由异常就等候重试。系统防火墙仍需限制 SMB 的出站网卡，防止传输中网络切换。
5. 在 Windows 安装带 `py` 启动器和 Tk 的 Python 3.11 以上。把整个 `apps/pubg-clips` 目录放在本机可写目录，保留 `windows` 与 `clips` 的相对位置。双击 `windows\setup.cmd`。它在本目录创建虚拟环境、安装 `windows\requirements.txt` 中的依赖并提示输入配置。只填写共享名。OBS 密码由 Windows DPAPI 保护，配置与队列放在 `%LOCALAPPDATA%\AmadeusClips`。不要分享这个目录。
6. 双击 `windows\check.cmd`。程序用 [GetReplayBufferStatus](https://github.com/obsproject/obs-websocket/blob/master/docs/generated/protocol.md#getreplaybufferstatus) 读取缓冲区状态，检查本机路由、SMB 端口与两个目录的可读性。检查不触发保存，不修改任何共享、路由或防火墙。
7. 新安装运行完 `windows\setup.cmd` 会启用登录自启并启动助手。升级已有安装时，从原托盘退出，备份旧程序，把新包解压到原安装目录，保留 `.venv`。双击 `windows\startup.cmd`，沿用原设置、凭据及队列。若曾手动添加旧版启动快捷方式，先将旧快捷方式移出启动目录。

## 登录启动与异常恢复

当前用户的启动目录只有一个由助手管理的 `AmadeusClips.lnk`。登录桌面后，守护进程启动托盘，托盘负责 F10 和上传，OBS 及回放缓冲区仍需开启。重复启动会退出多余实例。没有新增系统服务、端口或计划任务。

进程崩溃，或热键、扫盘、上传线程意外结束时，守护进程等待 5 秒再试，连续失败逐次加倍，最长 5 分钟。稳定运行 5 分钟后重置等待时间。退出码和重试间隔保存在 `%LOCALAPPDATA%\AmadeusClips\restart.log`。卡死但未退出或守护进程本身退出时，不能靠此机制恢复。

选“退出并保留队列”会同时停止守护，手动运行 `windows\start.cmd` 或下次登录时恢复。在安装目录执行 `windows\startup.cmd off` 取消后续登录自启，已有进程仍需从托盘退出。回退前先停用自启、退出，再恢复旧程序。

## M204 在 Windows 网络里消失时

先用 `windows\check.cmd` 检查固定家庭地址。这个检查不依赖“网络”列表或主机名，不能单凭列表为空就认定是 Tailscale。

| 结果 | 优先排查 |
| --- | --- |
| 网卡直连失败 | 检查 M204 地址是否变化、两机是否在同一家庭子网、是否受访客网络隔离，以及 Tailscale 或其他虚拟网卡是否接管了该目的地址。程序不会回退到远程路径 |
| 端口不可达 | 确认 M204 在线且已开启 SMB 文件共享，检查家庭网卡之间的访问策略。保留系统防火墙 |
| 端口正常，只有共享打不开 | 从 Windows 资源管理器使用与助手相同的地址和共享名重新验证账户与目录权限 |
| 固定地址通过，名字或“网络”列表失败 | 先排查名称解析和设备发现。助手可继续使用固定家庭地址 |
| 两个目录均能列出 | 还要验证投递区可写、回执区只读和 M204 验收进程。自检通过不代表录像已到达 |

## 试存和恢复

先用不含私人内容的画面试存。按一次 F10，看到绿色后在 M204 从 `catalog(state, library)` 列出的私库路径打开原片。再断开家庭网络存一段，检查本机有 MKV 且没有绿灯。重启助手，恢复网络。确认两段都有回执，摘要与 Windows 的 `Get-FileHash` 相同。

| 状态 | 处理 |
| --- | --- |
| 正在保存、检查目录 | 等待文件关闭。按键发生在精彩动作之后，回放只含按键之前的画面。 |
| 正在上传、等 Avalon 校验 | 保留本机文件和路径。断线时助手自动重试，可从托盘立即重试。 |
| 未确认原片 | 打开回放目录核对。上次仍在保存时再次按键，第二次不会重复发出请求。OBS 中断、多个新文件或事件丢失也会要求核对。确认接受可能漏录后，用托盘的**核对未确认按键**逐项处理。此操作会结束尚未入库的请求，不会删除暂存块或已入库原片。 |
| 尚未验收 | 检查容量、M204 接收进程、共享权限及 MKV 完整性。不要手写回执。 |
| 全部入库，可以关机 | 每项已接受的录像都匹配服务端回执，本轮目录已补扫。下次按键立即撤销绿灯。 |

助手持久记录按键后才请求 OBS 保存。独立保存的 MKV 在两次目录扫描稳定且 Windows 允许排除写入者后上传。OBS 保存事件只给出路径，助手只在同一请求得到成功响应、事件路径和唯一新文件时采用请求时间。丢失事件或独立补扫的素材仍入库，时间不可信。计算摘要和分块传输时，助手会在块与块之间登记新的按键。单次网络写入阻塞时，登记也会延后。

助手估算 M204 的 UTC 减 Windows 的 UTC，误差取握手往返时间的一半。首次握手等待超过 2 秒时，助手会重新发起一次。时差绝对值加误差超过 3 秒或握手缺失时，`timing_trusted` 为假。自动选段还要求误差不超过 1 秒。

断网或路由失效时，Windows 会保留未确认的上传。恢复连接后，助手会补报传输中断或 OBS 未确认保存。即使离线期间已手动核对未确认按键，下次连接仍会补报。M204 按采集编号和原因去重。已经验收的原片以回执为准。每条通知只使用固定原因，不含文件名、路径或错误原文。

单段上限 8 GiB、1 小时，按 8 MiB 分块。M204 验证已到达的块并写进度。收到提交标记后，从投递区复制到私库暂存目录，核对每块、总长度和整片 SHA-256，检查视频开头与末秒能否解码。缺轨会标记 `audio_check`，这里不判断静音，也不做全片解码。

私库目录原子发布后，接收端在 SQLite 同一事务记入索引和入库事件，再写只读回执。进程在发布后中止时，下次接收会核验私库清单和原片，补登记并恢复回执。同编号内容冲突时保留原片并报错。回执绑定设备、编号、字节数、SHA-256 和入库时间。发送端不会清理源文件。暂存块也会保留，应按容量单独安排清理。只在已确认回执、私库与备份后处理暂存数据。

## 离线复验

在 `apps/pubg-clips` 运行以下命令。测试只用临时目录和合成录像。

```sh
python3.11 -m unittest discover -s tests -p 'test_capture*.py'
python3.11 -m unittest discover -s tests -p 'test_ingest*.py'
```

这些测试模拟 OBS 消息和中断，使用真实文件、SQLite、FFmpeg 和 ffprobe。实机仍需确认 Windows 热键、文件锁、托盘、共享 ACL、网络路径和实际断电恢复。
