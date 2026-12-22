# M204 贴纸工坊

M204 的用户级 LaunchAgent `top.nyannyan.amadeus-sticker-service` 登录后常驻，仅监听本机回环端口 18796。OpenClaw 通过 OrbStack 的 `host.docker.internal` 调用。鉴权后只接受排版选项和图片字节，每次执行一个渲染子进程，模型随抠图进程退出释放。原图、收藏和投递仍由 Lab 管理。工坊不保存请求。

## 安装与恢复

在 M204 登录用户下使用原生 Python 3.11。运行目录为 `~/Library/Application Support/Amadeus/StickerService`，权限 700。首次迁移从旧镜像的 `/opt/amadeus/stickers` 提取 ISNet，从 `/usr/share/fonts/truetype/{wqy,arphic}` 提取字体，按 `assets.sha256` 放入该目录下的 `assets/`。恢复时从受保护的备份还原 assets、token 和 wheels，勿提交到仓库。安装会核对哈希，缺模型时直接停止。

在本目录执行

```sh
python3 manage.py install
bash provision-client.sh
python3 manage.py status
```

安装按锁文件复用虚拟环境，优先使用本地 wheels。只有缺包时才访问包源。渲染回归、协议测试和真实推理通过后切换 current，启动失败自动恢复上一版。首次安装或恢复时同步专用凭据到 OrbStack，已存在且不一致时停止。Lab 只读挂载凭据，候选版切换前检查连接。服务代码单独安装，修改工坊时先部署兼容版本，再升级客户端。

## 故障处理

用 `python3 manage.py stop` 和 `python3 manage.py start` 停启，`python3 manage.py rollback` 交换 current 与 previous。工坊离线时新渲染会失败，已收藏的贴纸仍可直接使用。首次迁移也可通过 Lab 原有候选版回滚流程恢复内置渲染的旧镜像。

## 字体和选稿

原有三套字体与七套新增字体放在 assets 下。新增资源取自 Google Fonts 的 ofl 目录，按下列规则恢复，最终以 assets.sha256 校验为准。对 DotGothic16、LiuJianMaoCao、MaShanZheng、YuseiMagic、ZCOOLKuaiLe、ZCOOLQingKeHuangYou、ZhiMangXing，将字体名转小写作为目录名，从该目录取原名加 `-Regular.ttf` 和 `OFL.txt`，分别保存为原名加 `.ttf` 与 `.txt`。另五款直接读取 macOS 系统字体，不复制。Lab 构建和工坊启动都不下载字体。

静态和动态使用同一套排版。创作者可以独立指定字体、颜色、描边、阴影、字号、倾角、弧度和位置。左右排版按从上到下、从右到左分列。自动选稿最多六张，先检查字体覆盖，再记录选中稿件的实际字体与位置。只改字时沿用已有设计。字号随版面缩小，动图所有帧共用同一张文字图层。
