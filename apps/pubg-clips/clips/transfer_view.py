"""Windows tray artwork and on-demand local transfer list."""

import threading
from datetime import datetime

PHASES = {
    "connecting": "正在连接 Avalon",
    "deleting": "等待删除",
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
    elif status in {"scanning", "checking", "saving", "connecting"}:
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
    name = item.name
    if item.phase == "review":
        try:
            name = datetime.fromisoformat(name).astimezone().strftime("未生成录像    %Y-%m-%d  %H:%M:%S")
        except ValueError:
            pass
    return name, PHASES[item.phase], progress, stamp


def review_keys(items, selection):
    selected = set(selection)
    return [item.key for item in items if item.phase == "review" and item.key in selected]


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
        from tkinter import messagebox, ttk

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
        tk.Label(bottom, text="Ctrl / Shift 多选，右键删除录像",
                 fg="#495c75", bg="#f3f6fb", font=(font, 9)).pack(side="left")
        ttk.Button(bottom, text="立即重试", command=self.wake.set).pack(side="right")
        style = ttk.Style(root)
        style.configure("Treeview", rowheight=36, font=(font, 10), borderwidth=0)
        style.configure("Treeview.Heading", font=(font, 10, "bold"))
        table = ttk.Treeview(root, columns=("file", "phase", "size", "time"), show="headings", selectmode="extended")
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

        def update_button(event=None):
            keys = review_keys(previous or (), table.selection())
            clear.configure(state="normal" if keys else "disabled",
                            text=f"删除需核对记录 ({len(keys)})" if keys else "删除需核对记录")

        def remove(event=None):
            keys = review_keys(self.queue.transfers(), table.selection())
            if not keys:
                return
            if messagebox.askyesno("删除需核对记录",
                    f"已核对回放目录，确认移除选中的 {len(keys)} 条需核对记录？\n"
                    "可能存在漏录。不会删除本地或 Avalon 录像，也不会取消上传。",
                    parent=root, default=messagebox.NO):
                for key in keys:
                    self.queue.resolve(key)
                self.wake.set()

        clear = ttk.Button(bottom, text="删除需核对记录", command=remove, state="disabled")
        clear.pack(side="right", padx=8)
        table.bind("<<TreeviewSelect>>", update_button)
        table.bind("<Delete>", remove)

        def selected():
            ids = set(table.selection())
            return [i for i in self.queue.transfers() if i.key in ids]

        def discard():
            items = selected()
            if not items or any(i.phase in {"review", "cancel", "deleting"} for i in items):
                return
            names = "\n".join(i.name for i in items[:6])
            if len(items) > 6:
                names += "\n…"
            if messagebox.askyesno("删除录像", f"确定删除这 {len(items)} 条录像？\n\n{names}\n\n"
                    "将永久删除 Windows 和 Avalon 原片及暂存，保留已生成的成片。离线时会在重连后执行。",
                    parent=root, default=messagebox.NO, icon="warning"):
                try:
                    self.queue.discard([i.key for i in items])
                    self.wake.set()
                except (ValueError, OSError):
                    messagebox.showwarning("无法删除", "请检查收藏标记、设备配对及当前录像状态。", parent=root)

        menu = tk.Menu(root, tearoff=False)
        menu.add_command(label="删除录像…", command=discard)
        menu.add_command(label="删除需核对记录…", command=remove)

        def popup(event):
            key = table.identify_row(event.y)
            if not key:
                return
            if key not in table.selection():
                table.selection_set(key)
            rows = selected()
            review = review_keys(rows, table.selection())
            ok = rows and not review and all(i.phase not in {"cancel", "deleting"} for i in rows)
            menu.entryconfigure(0, state="normal" if ok else "disabled")
            menu.entryconfigure(1, state="normal" if review and len(review) == len(rows) else "disabled")
            menu.tk_popup(event.x_root, event.y_root)

        table.bind("<Button-3>", popup)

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
                    update_button()
            root.after(450 if root.state() == "normal" else 180, tick)

        tick()
        root.mainloop()
