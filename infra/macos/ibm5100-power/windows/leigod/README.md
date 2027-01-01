# IBM-5100 雷神控制

M204 通过 SSH 将一次操作发到 IBM-5100。需要 Windows Python 3.12、.NET Framework 编译器、已登录的桌面和已安装的雷神。暂停、退出及计时复查需要中文 OCR。使用现有的 Steam 安装清单进行校验。指定游戏运行时仍可查询和打开雷神。

## 安装引擎

在 M204 准备更新目录时，复制本目录的 Launcher.cs、run.ps1 和 worker.py，保留相对位置。另从 Amadeus Link 提交 `8effeccfe8202bb0789932639755e9629d27d9e6` 提取两份文件，放在它们旁边的 engine 子目录。下例中 LINK 是 Link 仓库路径，STAGE 是本次部署的暂存根目录。部署前从暂存的 windows 目录核对两份源码摘要，线上不依赖 Git 或工作树。

```sh
mkdir -p "$STAGE/windows/leigod/engine"
for file in control.ps1 Window.cs; do
  git -C "$LINK" show "8effeccfe8202bb0789932639755e9629d27d9e6:collector/src/booster/$file" > "$STAGE/windows/leigod/engine/$file" || exit 1
done
(cd "$STAGE/windows" && python3 -B -c 'import leigod; leigod.engine(leigod.BUNDLE / "engine")')
```

引擎和客户端程序版本均须通过校验。更新引擎时同步审核 leigod.py 的文件摘要及 worker.py 的结果映射。无需在 IBM 安装群友版、绑定设备或增加常驻服务。回滚时同时恢复 M204 的控制脚本和引擎文件。

## 使用

从部署目录下的 windows 运行。开发时加 `--engine` 指向 Link 的 collector/src/booster 目录，仍会核对摘要。

| 命令 | 行为 |
| --- | --- |
| `python3 leigod.py 578080 status` | 查询 PUBG 加速状态，省略操作或使用 inspect 也只读 |
| `python3 leigod.py 578080 launch` | 只启动雷神客户端 |
| `python3 leigod.py 578080 open` | 按需启动雷神并请求打开游戏详情 |
| `python3 leigod.py 578080 start --allow-time` | 允许使用已有时长，发起一次加速并验证 |
| `python3 leigod.py 578080 pause` | 当前目标和计时按钮均已确认时暂停 |
| `python3 leigod.py 0 status` | 查询当前加速状态，未指定目标游戏 |
| `python3 leigod.py 0 open` | 仅打开客户端 |
| `python3 leigod.py 0 pause` | 暂停当前计时，已经暂停则不点击 |
| `python3 leigod.py 0 exit` | 仅当已暂停时请求正常退出，复查客户端进程 |

暂停只点击一次。若界面文字未及时刷新，控制端会核对这次操作后同一进程和游戏的暂停计时请求、成功应答和停止加速事件，单独的断线记录不能确认暂停。退出前核实窗口身份并两次读取暂停后的界面。指定游戏运行、用户输入、遮挡或计时状态不明确时停止。退出请求后连续两次确认进程消失才返回 booster_exited，留在托盘会返回 paused_exit_unconfirmed。

打开详情和开始加速直接调用已验证的雷神程序，无需点击广告或加速按钮。detail_requested 只表示详情请求已送达。已确认目标正在加速时返回 accelerated，不再开始。目标有多个匹配项或其他游戏占线时停止。新操作仅凭当前进程新增的目标加速结果或线路数据确认。开始后会尝试清除自动加速参数，避免暂停后重新计时。reset_unconfirmed 表示已确认加速但未确认清除参数。结果不明时请本人核对计时，勿自动重试。

Windows 临时任务以无控制台程序为入口，查询使用普通权限，控制沿用原有的单次高权限任务。只回传固定状态。雷神画面、日志和账户信息留在本机。任务结束后注销并清理临时文件。原生链接可能唤起雷神界面，检测到用户输入后停止恢复焦点。不会购买时长、切换区服、处理登录或启动游戏。
