# 温度和功耗辅助进程

在 Apple Silicon 构建机运行 `./build.sh "$stage/sensors"`。需要 Python 3.10+、curl 和 tar。脚本下载并校验 .NET 8 运行时、Roslyn、.NET Framework 4.8 参考程序集、LibreHardwareMonitor 0.9.6 及许可文件。默认缓存位于 `~/.cache/amadeus/sensors`，可用 `AMADEUS_SENSOR_CACHE` 更改。构建时先用合成传感器数据验证读数选择、缺失值、双显卡和小数点格式，再输出 x64 GUI 程序和依赖。安装时保留整个输出目录，包括许可文件。

Windows 端需要 .NET Framework 4.8。Rust 采集器以匿名管道接收 `sensors/AmadeusSensors.exe` 的标准输出，每两秒一行，依次为 CPU 温度（℃）、CPU 封装功率（W）、GPU 功率（W）。零代表缺失。关闭读取端后，辅助进程在下次写入时退出。直接双击不会采样。

CPU 读数需要已安装的 PawnIO 和当前进程的驱动访问权限。辅助进程不会安装驱动或请求提权。安装驱动后需重新启动采集器。AMD 或 NVIDIA GPU 功率来自驱动提供的 GPU Package，未提供时留空。多卡优先使用显存容量最大的适配器，容量并列时不输出 GPU 功率。该字段可能反映芯片或整板功率，不能用来推算整机耗电。
