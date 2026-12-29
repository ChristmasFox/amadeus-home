# Windows x64 用户安装包

在 Apple Silicon 的 collector 目录构建。需要 Python 3.11、curl、Rust 工具链及其 Windows GNU 目标、MinGW-w64、NSIS 3 和 7z。脚本从 Cargo 元数据读取版本，校验 PresentMon 2.6.1、传感器依赖和两个无控制台程序的格式。构建完成后自动解压，逐文件核对安装包中的内容。

```sh
brew install mingw-w64 makensis p7zip
rustup target add x86_64-pc-windows-gnu
AMADEUS_COLLECTOR_HOST=collector.example.invalid python3 installer/build.py --output /tmp/AmadeusCollector.exe
```

示例地址以 .invalid 结尾，生成仅供本地检测的安装包，禁用联网绑定和登录自启，正式打包时将其换成实际的 HTTPS 接收域名。构建脚本只接受不带端口、路径和协议的域名。输出文件必须位于仓库外且尚不存在。构建不签名，不发布安装包。

## 安装和维护

- 程序安装到当前用户的 `%LOCALAPPDATA%\Programs\AmadeusCollector`，设备身份单独保存在 `%LOCALAPPDATA%\AmadeusCollector\state`。
- 双击安装包后，已绑定设备恢复采集，新设备进入绑定流程。开始菜单中的 Amadeus Collector 可打开管理界面。加 `/S` 可静默安装或升级。
- 重复安装同版会修复程序。高版本覆盖升级，低版本拒绝安装。升级前先关闭管理窗口，安装程序会通知后台实例退出。
- 检测到旧版 IBM 服务或桌面登录项时，保留旧版并禁止新版自动启动。要单独对照硬件读数，可通过非交互 SSH 执行对照脚本。
- 从 Windows 已安装的应用中卸载。默认保留设备身份。选择解绑时如果服务器不可达，卸载会中止。静默卸载始终保留设备身份。

## 实机验收

在测试账户依次检查首装、同版修复、升级、禁止降级、登录启动、保留绑定重装和主动解绑。每次都应只有一个后台实例，不出现控制台。另在有旧版的 IBM 上确认没有新登录项，旧服务持续运行。构建时的解包校验不能代替这些运行时检查。
