"""Windows F10 capture tray. Configure first with python -m clips.capture --setup."""

from __future__ import annotations

import argparse
import base64
import ctypes
import getpass
import ipaddress
import json
import os
import re
import socket
import sqlite3
import subprocess
import threading
import time
from datetime import datetime
from pathlib import Path, PureWindowsPath

from . import capture_obs, ingest_wire, startup
from .capture_queue import Queue, Sender

LABELS = {
    "idle": ("#778899", "F10 保存 OBS 回放"),
    "saving": ("#e59422", "正在保存，请等 OBS 落盘"),
    "scanning": ("#e59422", "正在检查回放目录，请勿关机"),
    "connecting": ("#3278cc", "正在连接 Avalon"),
    "upload": ("#3278cc", "正在上传，请勿关机"),
    "checking": ("#3278cc", "已传完，等 Avalon 校验"),
    "safe": ("#22994e", "全部入库，可以关机"),
    "review": ("#c32f3b", "未确认 OBS 原片，可能漏录。请核对回放目录"),
    "offline": ("#c32f3b", "无法传输，请检查局域网和共享。将自动重试"),
    "rejected": ("#c32f3b", "尚未验收，请检查原片和 M204。将自动重试"),
    "key_busy": ("#c32f3b", "F10 被占用，仍在补传，稍后自动重试热键"),
    "broken": ("#c32f3b", "队列或回放目录异常，请勿关机"),
}


def validate(config: dict) -> None:
    smb_server(config)
    host = ipaddress.IPv4Address(config["host"])
    first, second, *_ = host.packed
    if not (first == 10 or first == 172 and 16 <= second < 32 or first == 192 and second == 168):
        raise ValueError("需要家庭内网地址")
    if not all(re.fullmatch(r"[a-zA-Z0-9_-]{1,64}", config[k]) for k in ("drop", "replies")):
        raise ValueError("仅填写共享名")
    if "staging_share" in config and not re.fullmatch(r"[a-zA-Z0-9_-]{1,64}", config["staging_share"]):
        raise ValueError("暂存共享名无效")
    if config["drop"].lower() == config["replies"].lower():
        raise ValueError("需要两个独立共享")
    if not 1 <= config["port"] <= 65535:
        raise ValueError("端口超出范围")
    ingest_wire.validate_tracks(config["tracks"])


def share(host: str, name: str) -> PureWindowsPath:
    return PureWindowsPath(f"\\\\{host}\\{name}")


def smb_server(config: dict) -> str:
    if "smb_name" not in config:
        return config["host"]
    name = config["smb_name"]
    if not isinstance(name, str) or not re.fullmatch(r"[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?\.local", name):
        raise ValueError("共享主机名必须是单个 .local 主机名")
    return name


def check_target(config: dict) -> None:
    host = config["host"]
    server = smb_server(config)
    check_route(host)
    if server != host:
        addresses = socket.getaddrinfo(server, 445, type=socket.SOCK_STREAM)
        if {entry[4][0] for entry in addresses} != {host}:
            raise OSError("共享主机名与家庭网卡地址不一致")


def check_route(host: str) -> None:
    script = f"""
    $ErrorActionPreference = 'Stop'
    $route = Find-NetRoute -RemoteIPAddress '{ipaddress.IPv4Address(host)}' | Where-Object {{ $_.NextHop }}
    $cards = (Get-NetAdapter -Physical | Where-Object Status -eq 'Up').ifIndex
    if ($route.NextHop -ne [IPAddress]::Any.ToString() -or $route.InterfaceIndex -notin $cards) {{ exit 1 }}
    """
    hidden = subprocess.STARTUPINFO()
    hidden.dwFlags |= subprocess.STARTF_USESHOWWINDOW
    hidden.wShowWindow = subprocess.SW_HIDE
    subprocess.run(["powershell.exe", "-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-Command", script],
                   startupinfo=hidden,
                   creationflags=subprocess.CREATE_NO_WINDOW, timeout=10, check=True,
                   stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)


def setup(state: Path) -> None:
    from tkinter import Tk, filedialog

    import win32crypt

    root = Tk()
    root.withdraw()
    folder = filedialog.askdirectory(title="选择 OBS 的本机专用回放目录", mustexist=True)
    root.destroy()
    if not folder:
        raise SystemExit(1)
    config = {
        "folder": folder,
        "host": input("M204 家庭网卡的 IPv4 地址 > ").strip(),
        "drop": input("可写投递共享名 [ClipsDrop] > ").strip() or "ClipsDrop",
        "replies": input("只读回执共享名 [ClipsReplies] > ").strip() or "ClipsReplies",
        "port": int(input("OBS WebSocket 端口 [4455] > ") or "4455"),
        "tracks": {"mix": 0, "game": 1, "chat": 2, "mic": 3},
    }
    validate(config)
    password = getpass.getpass("OBS WebSocket 密码 > ")
    if not password:
        raise ValueError("需要开启 OBS 身份验证")
    secret = win32crypt.CryptProtectData(password.encode(), "Amadeus OBS", None, None, None, 0)
    config["obs"] = base64.b64encode(secret).decode()
    state.mkdir(exist_ok=True, parents=True)
    ingest_wire.publish(state / "settings.json", config)
    print("已保存。请核对 OBS 音轨顺序。")


def diagnose(config: dict, password: str) -> bool:
    try:
        ready = capture_obs.running(config["port"], password)
        print("OBS 回放缓冲区已启动。" if ready else "OBS 回放缓冲区未启动，请先在 OBS 中启动。")
    except (OSError, ValueError, KeyError, TypeError):
        print("OBS 无响应或验证失败，请检查本机 WebSocket、端口和密码。")
        ready = False
    host = config["host"]
    try:
        check_target(config)
    except (OSError, subprocess.SubprocessError):
        print("未确认主机名或家庭网卡直连，停止检查共享。请核对内网地址、路由和 Tailscale。")
        return False
    print("系统选择了直连的家庭网卡。")
    try:
        with socket.create_connection((host, 445), timeout=4):
            print("M204 的 SMB 端口可达。")
    except OSError:
        print("无法连接 SMB 端口 445。请确认 M204 在线、文件共享已开启且局域网允许访问。")
        return False
    for role, label in (("drop", "投递"), ("replies", "回执")):
        try:
            with os.scandir(share(smb_server(config), config[role])) as entries:
                next(entries, None)
            print(label + "目录可列出。")
        except OSError:
            print(label + "目录打不开。请核对共享名、Windows 登录凭据与目录权限。")
            ready = False
    print("本次只读检查不验证写入权限。请用非私人画面试存，收到入库回执后再关机。")
    return ready


def tray(state: Path, config: dict, password: str) -> None:
    from ctypes import wintypes

    import pystray
    import websocket
    import win32api
    import win32event
    from PIL import Image
    from .transfer_view import Panel, badge

    mutex = win32event.CreateMutex(None, False, r"Local\AmadeusClipsTray")
    if win32api.GetLastError() == 183:
        raise SystemExit(startup.STOP)
    folder = Path(config["folder"])
    if not folder.is_absolute() or folder.drive.startswith("\\"):
        raise ValueError("回放目录不可用")
    if ctypes.windll.kernel32.GetDriveTypeW(folder.anchor) != 3:
        raise ValueError("需要本机固定磁盘")
    queue = Queue(state, folder, "gaming", config["tracks"])
    host = smb_server(config)
    staging = (Path(share(host, config["staging_share"])) / "AmadeusClipsStaging"
               if "staging_share" in config else None)
    sender = Sender(queue, Path(share(host, config["drop"])), Path(share(host, config["replies"])),
                    staging=staging, check_route=lambda: check_target(config))
    finished = threading.Event()
    wake = threading.Event()
    panel = Panel(queue, wake, finished)
    display_lock = threading.Lock()
    last = ""
    transfer = "upload"
    fatal = False
    key_busy = False

    def refresh() -> None:
        nonlocal last
        with display_lock:
            status = "broken" if fatal else "key_busy" if key_busy else queue.status()
            if status == "upload":
                status = "checking" if transfer == "checking" else "upload"
            if status == last:
                return
            color, label = LABELS[status]
            icon.icon, icon.title = badge(status, color), label
            if status in {"review", "rejected", "broken", "key_busy"}:
                icon.notify(label, "Amadeus")
            last = status

    def save(key: str) -> None:
        try:
            queue.save(key, lambda: capture_obs.request(config["port"], password))
        except (OSError, ValueError, KeyError, websocket.WebSocketException):
            pass
        wake.set()
        refresh()

    def hotkeys() -> None:
        nonlocal fatal, key_busy
        user = ctypes.windll.user32
        while not user.RegisterHotKey(None, 1, 0x4000, 0x79):
            key_busy = True
            refresh()
            if finished.wait(5):
                return
        key_busy = False
        armed, until = None, 0
        undo = user.RegisterHotKey(None, 2, 0x4002, 0x79)
        try:
            ingest_wire.publish(state / "hotkeys.json", {"pid": os.getpid(), "save": True, "undo": bool(undo)})
        except OSError:
            pass
        if not undo:
            icon.notify("Ctrl + F10 已被占用，可从传输列表删除录像", "Avalon")
        msg = wintypes.MSG()
        try:
            while user.GetMessageW(ctypes.byref(msg), None, 0, 0) > 0:
                if msg.message == 0x0312:
                    if msg.wParam == 2:
                        row = queue.latest_press()
                        if not row or queue.deleting(row["key"]):
                            icon.notify("最近 5 分钟没有可撤销的 F10 录像", "Avalon")
                            continue
                        if armed == row["key"] and time.monotonic() <= until:
                            armed = None
                            try:
                                queue.discard([row["key"]])
                                wake.set()
                                icon.notify("已提交撤销，等待 Avalon 确认", "Avalon")
                            except (ValueError, OSError):
                                icon.notify("无法撤销，请检查收藏标记或传输列表", "Avalon")
                        else:
                            armed, until = row["key"], time.monotonic() + 5
                            stamp = datetime.fromisoformat(row["requested"]).astimezone().strftime("%H:%M:%S")
                            icon.notify(f"5 秒内再按 Ctrl + F10 删除 {stamp} 的两端原片", "Avalon")
                        continue
                    armed = None
                    key = queue.press()
                    wake.set()
                    refresh()
                    threading.Thread(target=save, args=(key,), daemon=True).start()
        finally:
            if undo:
                user.UnregisterHotKey(None, 2)
            user.UnregisterHotKey(None, 1)
            fatal = True
            refresh()

    def monitor() -> None:
        nonlocal fatal
        while not finished.wait(0.45):
            try:
                queue.scan()
            except (ValueError, OSError):
                pass
            except sqlite3.Error:
                fatal = True
                refresh()
                return
            refresh()

    def upload() -> None:
        nonlocal transfer
        while not finished.is_set():
            wake.clear()
            rows = queue.outstanding()
            results = []
            for row in rows:
                try:
                    result = sender.send(row)
                    results.append(result)
                    if result == "protected":
                        icon.notify("录像有收藏标记，已保留", "Avalon")
                    elif result == "discarded":
                        icon.notify("已删除所选录像，成片保留", "Avalon")
                except (OSError, subprocess.SubprocessError):
                    results.append("offline")
                    break
                except (ValueError, KeyError, TypeError, IndexError):
                    results.append("rejected")
            transfer = next((s for s in ("rejected", "offline", "upload", "checking") if s in results), "upload")
            refresh()
            wake.wait(5 if transfer in {"offline", "rejected"} else 0.65)

    def resolve() -> None:
        for row in queue.outstanding():
            if row["status"] != "review":
                continue
            stamp = "目录补扫"
            if row["requested"]:
                stamp = datetime.fromisoformat(row["requested"]).astimezone().strftime("%m-%d %H:%M:%S")
            text = f"{stamp} 尚未确认原片。已核对目录并接受可能漏录？此操作不能恢复录像。"
            if ctypes.windll.user32.MessageBoxW(None, text, "Amadeus", 0x134) == 6:
                queue.resolve(row["key"])
                wake.set()
            return

    def quit_tray() -> None:
        finished.set()
        icon.stop()

    def worker(target) -> None:
        try:
            target()
        finally:
            if not finished.is_set():
                icon.stop()

    def calibrate() -> None:
        from .capture_queue import measure_loop
        measure_loop(sender, finished)

    def cleanup() -> None:
        from . import local_retention
        local_retention.run(queue, sender, state, finished)

    def start(icon: pystray.Icon) -> None:
        try:
            icon.visible = True
            for target in (hotkeys, monitor, upload, cleanup, calibrate):
                threading.Thread(target=worker, args=(target,), daemon=True).start()
        except Exception:
            icon.stop()
            raise

    icon = pystray.Icon("Amadeus", Image.new("RGB", (32, 32), "orange"), "正在检查回放",
                        pystray.Menu(pystray.MenuItem("传输列表", panel.open, default=True),
                                     pystray.Menu.SEPARATOR,
                                     pystray.MenuItem("打开回放目录", lambda: os.startfile(folder)),
                                     pystray.MenuItem("核对未确认按键", resolve),
                                     pystray.MenuItem("立即重试", wake.set),
                                     pystray.MenuItem("退出并保留队列", quit_tray)))
    icon.run(setup=start)
    intentional = finished.is_set()
    finished.set()
    mutex.Close()
    raise SystemExit(startup.STOP if intentional else 1)


def main() -> None:
    parser = argparse.ArgumentParser(description="Amadeus OBS 回放助手")
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--check", action="store_true", help="只读检查 OBS、直连网卡和两个共享")
    mode.add_argument("--setup", action="store_true", help="配置回放目录及共享")
    mode.add_argument("--tray", action="store_true", help=argparse.SUPPRESS)
    mode.add_argument("--enable-startup", action="store_true", help="启用当前用户登录自启")
    mode.add_argument("--disable-startup", action="store_true", help="取消当前用户登录自启")
    args = parser.parse_args()
    if os.name != "nt":
        parser.error("托盘仅在 Windows 上运行")
    state = Path(os.environ["LOCALAPPDATA"]) / "AmadeusClips"
    if args.disable_startup:
        startup.register(False)
        return
    if args.setup:
        setup(state)
        return
    if not (args.tray or args.check or args.enable_startup):
        startup.watch(state)
        return
    try:
        config = json.loads((state / "settings.json").read_text("utf-8"))
        validate(config)
        import win32crypt

        password = win32crypt.CryptUnprotectData(base64.b64decode(config["obs"]), None, None, None, 0)[1].decode()
        if args.check:
            raise SystemExit(0 if diagnose(config, password) else 1)
        if args.enable_startup:
            startup.register(True)
            return
        tray(state, config, password)
    except (OSError, ValueError, KeyError, ImportError, sqlite3.Error):
        if not args.tray:
            print("启动失败。检查依赖、回放目录及配置。")
        raise


if __name__ == "__main__":
    main()
