"""Windows tray artwork and on-demand local transfer list."""

import threading
from datetime import datetime

PHASES = {
    "saving": "正在保存", "queued": "等待上传", "preparing": "校验原片",
    "sending": "正在传输", "checking": "等待验收", "offline": "断线重试",
    "accepted": "已入库", "review": "需核对", "rejected": "验收异常", "cancel": "正在取消",
}


def badge(status, color):
    from PIL import Image, ImageDraw

    image = Image.new("RGBA", (128, 128))
    draw = ImageDraw.Draw(image)
    draw.rounded_rectangle((4, 4, 123, 123), 32, fill="#13213a", outline="#e5f0ff", width=6)
    draw.rounded_rectangle((13, 13, 114, 114), 25, fill=color)
    if status == "safe":
        draw.line([(29, 63), (53, 87), (100, 37)], "white", 16, joint="curve")
    elif status in {"offline", "broken", "rejected", "review", "key_busy"}:
        draw.rounded_rectangle((55, 24, 73, 73), 7, "white")
        draw.ellipse((54, 83, 74, 103), "white")
    elif status in {"scanning", "checking", "saving"}:
        draw.ellipse((25, 25, 103, 103), outline="white", width=10)
        draw.line([(64, 39), (64, 65), (84, 76)], "white", 10)
    elif status == "idle":
        draw.polygon([(46, 28), (46, 99), (101, 64)], "white")
    else:
        draw.polygon([(64, 21), (24, 63), (53, 63), (53, 86),
                      (75, 86), (75, 63), (104, 63)], "white")
        draw.rounded_rectangle((29, 93, 99, 103), 4, "white")
    return image.resize((64, 64), Image.Resampling.LANCZOS)


def values(item):
    size = f"{item.total / 2**20:.1f} MiB" if item.total else "—"
    progress = "—"
    if item.total and (item.sent or item.phase in ("sending", "checking", "accepted")):
        percent = item.sent * 100 // item.total
        progress = f"{percent}%   ·   {item.sent / 2**20:.1f} / {size}"
    elif item.total:
        progress = size
    stamp = datetime.fromisoformat(item.stored).astimezone().strftime("%m-%d  %H:%M:%S") if item.stored else "—"
    return item.name, PHASES[item.phase], progress, stamp


class Panel:
    def __init__(self, queue, wake, finished):
        self.queue, self.wake, self.finished = queue, wake, finished
        self.show = threading.Event()
        self.thread = None

    def open(self):
        self.show.set()
        if not self.thread or not self.thread.is_alive():
            self.thread = threading.Thread(target=self.run, daemon=True)
            self.thread.start()

    def run(self):
        import tkinter as tk
        from tkinter import ttk

        root = tk.Tk()
        root.withdraw()
        root.title("Avalon · 录像传输")
        root.geometry("906x454")
        root.minsize(820, 330)
        root.configure(bg="#f3f6fb")
        font = "Microsoft YaHei UI"
        top = tk.Frame(root, bg="#12213b", padx=22, pady=15)
        top.pack(fill="x")
        tk.Label(top, text="Avalon   /   录像传输", fg="white", bg="#12213b",
                 font=(font, 14, "bold")).pack(side="left")
        summary = tk.Label(top, fg="#8de1fa", bg="#12213b", font=(font, 11))
        summary.pack(side="right")
        bottom = tk.Frame(root, bg="#f3f6fb", padx=16, pady=12)
        bottom.pack(side="bottom", fill="x")
        tk.Label(bottom, text="显示待处理和最近 50 条入库记录   ·   关机前请确认托盘绿灯",
                 fg="#495c75", bg="#f3f6fb", font=(font, 9)).pack(side="left")
        ttk.Button(bottom, text="立即重试", command=self.wake.set).pack(side="right")
        style = ttk.Style(root)
        style.configure("Treeview", rowheight=36, font=(font, 10), borderwidth=0)
        style.configure("Treeview.Heading", font=(font, 10, "bold"))
        table = ttk.Treeview(root, columns=("file", "phase", "size", "time"), show="headings")
        for col, title, width in zip(table["columns"], ("录像文件", "状态", "传输进度", "入库时间"),
                                     (345, 105, 236, 160)):
            table.heading(col, text=title, anchor="w")
            table.column(col, width=width, anchor="w", stretch=col == "file")
        scrollbar = ttk.Scrollbar(root, command=table.yview)
        table.configure(yscrollcommand=scrollbar.set)
        scrollbar.pack(side="right", fill="y")
        table.pack(fill="both", expand=True)
        for tag, color in (("accepted", "#087253"), ("pending", "#1256ad"), ("alert", "#b12b36")):
            table.tag_configure(tag, foreground=color)
        root.protocol("WM_DELETE_WINDOW", root.withdraw)
        previous = None

        def tick():
            nonlocal previous
            if self.finished.is_set():
                root.destroy()
                return
            if self.show.is_set():
                self.show.clear()
                root.deiconify()
                root.lift()
            if root.state() == "normal":
                items = self.queue.transfers()
                if previous != items:
                    previous = items
                    pending = sum(i.phase != "accepted" for i in items)
                    summary.config(text=f"待处理 {pending}    /    已入库 {len(items) - pending}")
                    existing = set(table.get_children())
                    for index, item in enumerate(items):
                        tag = "accepted" if item.phase == "accepted" else "pending"
                        if item.phase in {"review", "offline", "rejected"}:
                            tag = "alert"
                        if item.key in existing:
                            existing.remove(item.key)
                            table.move(item.key, "", index)
                        else:
                            table.insert("", index, iid=item.key)
                        table.item(item.key, values=values(item), tags=(tag,))
                    if existing:
                        table.delete(*existing)
            root.after(450 if root.state() == "normal" else 180, tick)

        tick()
        root.mainloop()
