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
import sqlite3
import subprocess
import threading
import time
from datetime import datetime
from pathlib import Path, PureWindowsPath

from . import capture_obs, ingest_wire
from .capture_queue import Queue, Sender

LABELS = {
    "idle": ("#778899", "F10 保存 OBS 回放"),
    "saving": ("#e59422", "正在保存，请等 OBS 落盘"),
    "scanning": ("#e59422", "正在检查回放目录，请勿关机"),
    "upload": ("#3278cc", "正在上传，请勿关机"),
    "checking": ("#3278cc", "已传完，等 Avalon 校验"),
    "safe": ("#22994e", "全部入库，可以关机"),
    "review": ("#c32f3b", "未确认 OBS 原片，可能漏录。请核对回放目录"),
    "offline": ("#c32f3b", "无法传输，请检查局域网和共享。将自动重试"),
    "rejected": ("#c32f3b", "尚未验收，请检查原片和 M204。将自动重试"),
    "broken": ("#c32f3b", "队列或回放目录异常，请勿关机"),
}


def validate(config: dict) -> None:
    host = ipaddress.IPv4Address(config["host"])
    first, second, *_ = host.packed
    if not (first == 10 or first == 172 and 16 <= second < 32 or first == 192 and second == 168):
        raise ValueError("需要家庭内网地址")
    if not all(re.fullmatch(r"[a-zA-Z0-9_-]{1,64}", config[k]) for k in ("drop", "replies")):
        raise ValueError("仅填写共享名")
    if config["drop"].lower() == config["replies"].lower():
        raise ValueError("需要两个独立共享")
    if not 1 <= config["port"] <= 65535:
        raise ValueError("端口超出范围")
    ingest_wire.validate_tracks(config["tracks"])


def share(host: str, name: str) -> PureWindowsPath:
    return PureWindowsPath(f"\\\\{host}\\{name}")


def check_route(host: str) -> None:
    script = """
    $ErrorActionPreference = 'Stop'
    $route = Find-NetRoute -RemoteIPAddress '%s' | Where-Object { $_.NextHop }
    $cards = (Get-NetAdapter -Physical | Where-Object Status -eq 'Up').ifIndex
    if ($route.NextHop -ne [IPAddress]::Any.ToString() -or $route.InterfaceIndex -notin $cards) { exit 1 }
    """ % ipaddress.IPv4Address(host)
    subprocess.run(["powershell.exe", "-NoProfile", "-NonInteractive", "-Command", script],
                   creationflags=subprocess.CREATE_NO_WINDOW, timeout=10, check=True,
                   stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)


def setup(state: Path) -> None:
    import win32crypt
    from tkinter import Tk, filedialog

    root = Tk()
    root.withdraw()
    folder = filedialog.askdirectory(title="选择 OBS 的本机专用回放目录", mustexist=True)
    root.destroy()
    if not folder:
        return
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
    print("已保存。核对 OBS 音轨顺序后运行 windows\\start.cmd。")


def tray(state: Path, config: dict) -> None:
    import pystray
    import win32crypt
    import win32event
    import win32api
    import websocket
    from ctypes import wintypes
    from PIL import Image, ImageDraw

    mutex = win32event.CreateMutex(None, False, r"Local\AmadeusClipsTray")
    if win32api.GetLastError() == 183:
        raise ValueError("助手已运行")
    folder = Path(config["folder"])
    if not folder.is_absolute() or folder.drive.startswith("\\"):
        raise ValueError("回放目录不可用")
    if ctypes.windll.kernel32.GetDriveTypeW(folder.anchor) != 3:
        raise ValueError("需要本机固定磁盘")
    password = win32crypt.CryptUnprotectData(base64.b64decode(config["obs"]), None, None, None, 0)[1].decode()
    queue = Queue(state, folder, "gaming", config["tracks"])
    host = config["host"]
    sender = Sender(queue, Path(share(host, config["drop"])), Path(share(host, config["replies"])))
    finished = threading.Event()
    wake = threading.Event()
    display_lock = threading.Lock()
    last = ""
    transfer = "upload"
    fatal = False

    def refresh() -> None:
        nonlocal last
        with display_lock:
            status = "broken" if fatal else queue.status()
            if status == "upload":
                status = transfer
            if status == last:
                return
            color, label = LABELS[status]
            image = Image.new("RGBA", (64, 64))
            ImageDraw.Draw(image).ellipse((3, 3, 61, 61), fill=color, outline="white", width=3)
            icon.icon, icon.title = image, label
            if status in {"review", "offline", "rejected", "broken", "safe"}:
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
        nonlocal fatal
        user = ctypes.windll.user32
        if not user.RegisterHotKey(None, 1, 0x4000, 0x79):
            fatal = True
            refresh()
            user.MessageBoxW(None, "F10 已占用。取消冲突快捷键后重启。", "Amadeus", 16)
            return
        msg = wintypes.MSG()
        try:
            while user.GetMessageW(ctypes.byref(msg), None, 0, 0) > 0:
                if msg.message == 0x0312:
                    key = queue.press()
                    wake.set()
                    refresh()
                    threading.Thread(target=save, args=(key,), daemon=True).start()
        finally:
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
        route_checked = -15.0
        while not finished.is_set():
            wake.clear()
            rows = queue.outstanding()
            results = []
            for row in rows:
                try:
                    if time.monotonic() - route_checked > 15:
                        check_route(config["host"])
                        route_checked = time.monotonic()
                    results.append(sender.send(row))
                except (OSError, subprocess.SubprocessError):
                    results.append("offline")
                    route_checked = -15.0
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

    def start(icon: pystray.Icon) -> None:
        icon.visible = True
        for target in (hotkeys, monitor, upload):
            threading.Thread(target=target, daemon=True).start()

    icon = pystray.Icon("Amadeus", Image.new("RGB", (32, 32), "orange"), "正在检查回放",
                        pystray.Menu(pystray.MenuItem("打开回放目录", lambda: os.startfile(folder)),
                                     pystray.MenuItem("核对未确认按键", resolve),
                                     pystray.MenuItem("立即重试", wake.set),
                                     pystray.MenuItem("退出并保留队列", lambda: icon.stop())))
    icon.run(setup=start)
    finished.set()
    mutex.Close()


def main() -> None:
    parser = argparse.ArgumentParser(description="Amadeus OBS 回放助手")
    parser.add_argument("--setup", action="store_true", help="配置回放目录及共享")
    args = parser.parse_args()
    if os.name != "nt":
        parser.error("托盘仅在 Windows 上运行")
    state = Path(os.environ["LOCALAPPDATA"]) / "AmadeusClips"
    if args.setup:
        setup(state)
        return
    try:
        config = json.loads((state / "settings.json").read_text("utf-8"))
        validate(config)
        tray(state, config)
    except (OSError, ValueError, KeyError, ImportError, sqlite3.Error):
        ctypes.windll.user32.MessageBoxW(None, "启动失败。检查依赖、回放目录及配置，确认未重复运行。", "Amadeus", 16)
        raise


if __name__ == "__main__":
    main()
