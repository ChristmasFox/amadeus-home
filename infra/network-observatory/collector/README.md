# Amadeus Collector

Windows x64 用户级采集器。Rust 负责硬件计数器、游戏识别、帧时间、设备身份和 HTTPS 上报。可选的 [C# 传感器进程](sensors/README.md) 读取温度和功耗。程序不开放端口，不接收远程控制命令，不包含 IBM 电源或 Steam 控制组件。

## 使用

1. 双击[安装包](installer/README.md)，阅读采集范围，选择获取设备码。
2. 在 WhatsApp 主群原生 @Kurisu，并说明要绑定自己的电脑，附上唯一的设备码。短码有效期十分钟。转发、引用、代绑和未验证身份无法办理。
3. 收到 Kurisu 对本人消息的回复后，回电脑点确定。核对六位确认码，号码和申请人都正确才同意。拒绝后可重新打开管理窗口。
4. 在主群 @Kurisu 询问本人性能或解除绑定。群内回复对群成员可见。开始菜单也可以解除绑定。

身份保存在当前 Windows 用户的 DPAPI 加密文件中。覆盖安装保留身份。重装系统、切换用户或换机后，先在主群解除旧绑定，再重新申请。只有已绑定的设备会启动后台采集。每两秒采样，通常每六秒左右上报一份最新值，失败后退避。接收服务只保留最近一份，超过十分钟不再返回。超过三十秒的样本标为过期。没有读数不能推断电脑已关机。

CPU 负载、内存、GPU、显存和网络流量使用 Windows 计数器。多卡优先选专用显存最大的适配器。GPU 温度和功率取决于驱动。CPU 温度、功耗需要 PawnIO 及读取权限。程序不安装驱动，也不修改权限。只有当前台程序匹配[共享游戏目录](../ibm5100/games.json)时才尝试用 PresentMon 采集。用户缺少 ETW 权限时可能只有游戏编号，没有帧率。切换焦点后停止该次帧采集。上报不含窗口标题、进程名、PID 或路径。

## IBM 对照

IBM 专用 v4 使用同一份 Rust 代码，通过 `--ibm-stream` 只向本机监控服务提供硬件数值，保留局域网、桌面采集和控制链路。群友安装包不负责升级 IBM 专用服务。安装程序检测到旧版后不增加登录启动项，开始菜单入口执行约十二秒的本地检测。测试版使用保留的无效域名，同样只启用本地检测。不要将测试包分发给群友。

在 IBM 的临时目录放入解包后的 amadeus-collector.exe、sensors 目录和 compare.py，通过非交互 SSH 运行 `python -I compare.py`。脚本读取旧版回环指标，检查容量和数值范围，输出五组对照数据。采样窗口未同步，负载和速率需人工对照。不启动游戏或 PresentMon。检测结束后移除临时副本。

## 开发

在 macOS 上使用 Rust 1.101、Python 3.11+ 和 MinGW-w64。构建命令见安装包文档。服务器配置见[接收服务](server/README.md)。

```sh
cargo fmt --check
cargo test --locked
cargo clippy --locked --all-targets -- -D warnings
cargo clippy --locked --target x86_64-pc-windows-gnu --all-targets -- -D warnings
(cd server && python3 -B -m unittest -v)
```

Rust 跨进程测试通过 Python 测试夹具向两个临时 HTTP 端口发送真实请求。回放帧率可用 `cargo run --locked -- --replay 42 < capture.csv`，将 42 换成目标 PID。输入为 PresentMon v1 CSV。取最近两秒最活跃的交换链，按 Present 间隔计算 FPS。十秒内满 100 帧才计算 P99 和最慢 1% 帧的平均间隔对应的 FPS。
