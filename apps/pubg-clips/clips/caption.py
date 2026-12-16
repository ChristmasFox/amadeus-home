"""One short owner-facing caption, based only on events in the final cut."""

from datetime import date

from .telemetry import instant


def caption(day: str, edit: dict, matches: list[dict]) -> str:
    when = date.fromisoformat(day)
    events = {e["id"]: e for match in matches for e in match["events"]}
    pairs = []
    kinds = set()
    for shot in edit["shots"]:
        personal = [events[key] for key in dict.fromkeys(shot["evidence"])
                    if key in events and events[key]["actor"] == "self"]
        kinds.update(e["kind"] for e in personal)
        times = sorted(instant(e["at"]) for e in personal if e["kind"] == "kill")
        pairs.extend((b - a).total_seconds() for a, b in zip(times, times[1:]))
    if pairs and 0.1 <= min(pairs) <= 8:
        gap = min(pairs)
        lines = (
            f"等等，两次淘汰才隔了 {gap:.1f} 秒？我又核了一遍时间。……好吧，这段确实漂亮。",
            f"两次淘汰间隔 {gap:.1f} 秒。先声明，我倒回去看第二遍是为了核对数据。第三遍……算了。",
        )
    elif "revive" in kinds:
        lines = ("你把队友扶起来那段，我留了。谁规定高光只能看淘汰数的？",
                 "这次我投救队友那段一票。少一个人，后面的实验条件可就全变了。")
    elif "kill" in kinds or "knock" in kinds:
        lines = ("好吧，这次 F10 按得挺准的。趁我还没改口，自己看。",
                 "我有个假说，你按 F10 的时候嘴角肯定翘起来了。要反驳的话，先把这段看完。")
    else:
        lines = ("喏，回放给你留好了。要是你和队友各执一词，就拿这个当证据吧。",
                 "先把声音打开。画面是一份证据，队里的反应嘛……也值得研究。")
    return f"{when.month} 月 {when.day} 日 · PUBG 每日精选\n\n{lines[when.toordinal() % len(lines)]}"
