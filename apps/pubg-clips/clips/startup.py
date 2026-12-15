"""Per-user Windows startup and recovery for the interactive replay tray."""

import logging
import subprocess
import sys
import time
from logging.handlers import RotatingFileHandler
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
DESCRIPTION = "AmadeusClips OBS replay tray"
STOP = 73  # Only an explicit exit (or an already running tray) stops supervision.


def configure(link: Path, shortcut, exe: Path, root: Path, enable: bool) -> None:
    if link.exists() and shortcut.Description != DESCRIPTION:
        raise ValueError("启动项目重名，请先检查用户启动目录")
    if not enable:
        link.unlink(missing_ok=True)
        return
    if not exe.is_file() or str(root).startswith("\\\\"):
        raise ValueError("需要本机 Python 和助手目录")
    shortcut.TargetPath = str(exe)
    shortcut.WorkingDirectory = str(root)
    shortcut.Arguments = "-E -m clips.capture"
    shortcut.Description = DESCRIPTION
    shortcut.Save()


def register(enable: bool) -> None:
    from win32com.client import Dispatch
    from win32com.shell import shell, shellcon

    folder = shell.SHGetFolderPath(0, shellcon.CSIDL_STARTUP, None, 0)
    link = Path(folder) / "AmadeusClips.lnk"
    shortcut = Dispatch("WScript.Shell").CreateShortcut(str(link))
    exe = Path(sys.executable).with_name("pythonw.exe")
    configure(link, shortcut, exe, ROOT, enable)
    print("已启用当前用户登录自启。" if enable else "已取消登录自启。")


def supervise(run) -> None:
    delay = 5
    while True:
        start = time.monotonic()
        try:
            code = run()
        except OSError:
            code = "launch_failed"
        if code == STOP:
            return
        if time.monotonic() - start >= 300:
            delay = 5
        logging.getLogger(__name__).warning("exit=%s retry_seconds=%d", code, delay)
        time.sleep(delay)
        delay = min(300, delay * 2)


def watch(state: Path) -> None:
    import win32api
    import win32event

    mutex = win32event.CreateMutex(None, False, r"Local\AmadeusClipsWatch")
    try:
        if win32api.GetLastError() == 183:
            return
        state.mkdir(parents=True, exist_ok=True)
        handler = RotatingFileHandler(state / "restart.log", maxBytes=65536, backupCount=1)
        handler.setFormatter(logging.Formatter("%(asctime)s %(message)s"))
        logging.getLogger(__name__).addHandler(handler)
        cmd = [sys.executable, "-E", "-m", "clips.capture", "--tray"]
        supervise(lambda: subprocess.call(cmd, cwd=ROOT))
    finally:
        mutex.Close()
