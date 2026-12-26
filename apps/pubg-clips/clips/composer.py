"""One private, validated arrangement per Shanghai day. Perform it against the final cuts."""
import fcntl
import json
import logging
from pathlib import Path
import subprocess
import tempfile
import wave

from . import ingest_wire, score, source, vision

PROMPT = """为这期游戏实战剪辑设计原创器乐和镜头节奏。禁止借用现成旋律。只返回 JSON 对象。
bpm 取128至176整数，root 取0至11，mode 取 minor,dorian,phrygian。
chords 为8个调内根音级数(0至6)，a 和 b 各为16个八分音符的原创对比乐句
(0至13为音级，-1休止，至少4种音高)，kick 为一小节16分音符中底鼓落点数组(0至15共3到7个不同位置)。
band 取 rock,orchestra,electro,breaks。leads 为各段建议保留的交战前秒数数组(整数3到12)，
连杀和投掷物多留铺垫，单纯补枪少留。避免与最近的节奏、主旋律和编制重复。
输入按镜头列出动作及相对秒数。动作含种类、是否补枪、提前投掷毫秒、提前开火毫秒。"""
BANDS = {"rock": [0, 34, 48, 30, 29], "orchestra": [0, 43, 49, 61, 40],
         "electro": [0, 38, 89, 81, 80], "breaks": [0, 33, 50, 27, 62]}
SCALES = {"minor": (0, 2, 3, 5, 7, 8, 10), "dorian": (0, 2, 3, 5, 7, 9, 10),
          "phrygian": (0, 1, 3, 5, 7, 8, 10)}
FAILURES = (EOFError, wave.Error, ValueError, KeyError, TypeError, OSError, subprocess.SubprocessError)


def validate(p):
    if not isinstance(p, dict) or p["band"] not in BANDS or p["mode"] not in SCALES:
        raise ValueError("invalid_band")
    for key, n, low, high in (("bpm", 1, 128, 176), ("root", 1, 0, 11), ("chords", 8, 0, 6),
                              ("a", 16, -1, 13), ("b", 16, -1, 13), ("kick", None, 0, 15)):
        seq = [p[key]] if n == 1 else p[key]
        if (not isinstance(seq, list) or not (len(seq) == n if n else 3 <= len(seq) <= 7)
                or any(type(i) is not int or not low <= i <= high for i in seq)):
            raise ValueError("invalid_part")
    if (p["a"] == p["b"] or any(len(set(p[k]) - {-1}) < 4 for k in ("a", "b"))
            or len(set(p["kick"])) != len(p["kick"])):
        raise ValueError("invalid_variation")


def enabled(home, date):
    return bool(getattr(home, "compose_from", None) and date >= home.compose_from)


def reserved(root, day):
    path = root / (day + ".wav")
    if not path.is_file() or path.is_symlink():
        return None
    with wave.open(str(path)) as wav:
        if (wav.getnchannels() not in (1, 2) or wav.getsampwidth() != 2
                or not 10 <= wav.getnframes()/wav.getframerate() <= 240):
            raise ValueError("invalid_reservation")
    return {"wav": source.digest(path), "bpm": score.BPM, "lead": {}, "band": "encore"}


def arrangement(home, report, edit, generate):
    day = report["day"]
    root = home.state / "arrangements"
    path = root / (day + ".json")
    try:
        pin = reserved(root, day)
        if pin:
            return pin
        if not generate and not path.exists():
            return None
        root.mkdir(mode=0o700, parents=True, exist_ok=True)
        with (root / ".lock").open("a") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            if path.exists():
                p = ingest_wire.read_json(path)
                validate(p)
                if not isinstance(p["lead"], dict) or any(type(v) is not int or not 3 <= v <= 12
                                                          for v in p["lead"].values()):
                    raise ValueError("invalid_direction")
                return p
            if not generate:
                return None
            history = []
            for item in sorted(root.glob("????-??-??.json"), reverse=True)[:7]:
                prev = ingest_wire.read_json(item)
                history.append({k: prev[k] for k in ("a", "band", "bpm", "kick")})
            events = {e["id"]: [e["kind"], bool(e.get("knock_id")), e.get("throw_ms"), e.get("attack_ms")] for m in report["matches"] for e in m["events"]}
            groups = [[[events[u], round((f-s["at_frame"])/60, 1)]
                       for u, f in zip(s["evidence"], s["event_frames"])] for s in edit["shots"]]
            prompt = PROMPT + json.dumps(dict(recent=history, shots=groups))
            raw = vision._ask(home.vision_machine, [vision._text(prompt)])
            validate(raw)
            p = {k: raw[k] for k in ("a", "b", "bpm", "band", "chords", "mode", "root", "kick")}
            if any(p["a"] == old["a"] for old in history):
                raise ValueError("repeated_motif")
            if history:
                last = history[0]
                if p["bpm"] == last["bpm"]:
                    p["bpm"] += 6 if p["bpm"] <= 170 else -6
                if p["band"] == last["band"]:
                    p["band"] = list(BANDS)[(list(BANDS).index(p["band"])+1) % len(BANDS)]
                if sorted(p["kick"]) == sorted(last["kick"]):
                    p["kick"] = [(i+2) % 16 for i in p["kick"]]
            leads = raw.get("leads")
            p["lead"] = {}
            if isinstance(leads, list) and len(leads) == len(groups):
                for s, n in zip(edit["shots"], leads):
                    if s["evidence"] and type(n) is int and 3 <= n <= 12:
                        p["lead"][s["evidence"][0]] = n
            ingest_wire.publish(path, p)
            return p
    except FAILURES as exc:
        logging.warning("daily arrangement fallback %s", type(exc).__name__)
        return None


def performance(p, edit):
    validate(p)
    frames = edit["frames"] * 800
    step = 720000 / p["bpm"]
    scale = SCALES[p["mode"]]
    notes = []

    def pitch(degree):
        return 54 + p["root"] + scale[degree % 7] + 12 * (degree // 7)

    def play(pos, instrument, key, strength, length):
        on = round(pos * step)
        if 0 <= on < frames:
            notes.extend([[on, instrument, key, strength], [round((pos+length)*step), instrument, key, 0]])

    hits = [(s["accent_frame"] if s["accent_frame"] is not None else s["event_frames"][0])*800/step
            for s in edit["shots"] if s["event_frames"] or s["accent_frame"] is not None]
    bars = frames / (16 * step)
    for bar in range(int(bars)+1):
        start = bar*16
        phase = bar / bars
        drop = any(start <= t < start+16 for t in hits)
        sparse = (phase < .12 or .46 <= phase < .56) and not drop
        strong = phase > .78 or .21 <= phase < .46 or drop
        degree = p["chords"][bar % 8]
        for third in (0, 2, 4):
            play(start, 2, pitch(degree+third)-12, 65 if sparse else 78, 15.6)
        for k in ([0, 10] if sparse else p["kick"]):
            play(start+k, 0, 36, 115 if strong else 98, .85)
            play(start+k, 1, pitch(degree)-24, 101, .95)
        if not sparse:
            for k in ([8] if .46 <= phase < .65 else [4, 12]):
                play(start+k, 0, 38, 106, .8)
            for k in range(0, 16, 1 if strong and bar % 4 == 3 else 2):
                play(start+k, 0, 46 if k == 14 else 42, 55 if k%4 else 82, .8)
            if strong:
                for k in (0, 3, 6, 10, 12):
                    for interval in (0, 7):
                        play(start+k, 3, pitch(degree)-12+interval, 82, 1.6)
        phrase = p["b" if (bar//4)%2 or phase > .78 else "a"]
        for i in range(8):
            n = phrase[(bar%2)*8+i]
            if n >= 0 and (not sparse or i%2 == 0):
                play(start+2*i, 4, pitch(n), 88 if i%2 == 0 else 74, 1.7)
        if bar%4 == 3 and not sparse:
            for j in range(3):
                play(start+13+j, 0, 47-j*2, 85+10*j, .8)
    for t in hits:
        play(t, 0, 49, 91, 3)
    return dict(programs=BANDS[p["band"]], frames=frames, notes=sorted(notes))


def perform(path, p, edit):
    song = performance(p, edit)
    with tempfile.TemporaryDirectory(dir=path.parent) as tmp:
        raw = Path(tmp) / "raw.wav"
        subprocess.run(["/usr/bin/swift", str(Path(__file__).with_name("ensemble.swift")), str(raw)],
                       input=json.dumps(song).encode(), capture_output=True, check=True, timeout=90)
        subprocess.run(["ffmpeg", "-nostdin", "-v", "error", "-y", "-i", str(raw),
                        "-af", "highpass=f=32,acompressor=threshold=0.1:ratio=2:attack=20:release=100,"
                        "volume=4,alimiter=limit=0.88:level=false:latency=1", str(path)],
                       capture_output=True, check=True, timeout=45)
    if path.stat().st_size < song["frames"] * 4:
        raise ValueError("short_performance")


def soundtrack(folder, p, edit, fallback, reservation=None):
    path = folder / "rejoin.wav"
    try:
        if "wav" in p:
            if not reservation or p["wav"] != source.digest(reservation):
                raise ValueError("changed_reservation")
            with wave.open(str(reservation)) as wav:
                ratio = wav.getnframes() * 60 / (wav.getframerate() * edit["frames"])
            # Leave short edits at native tempo. Adapt the tail for longer timelines.
            speed = min(1, max(.85, ratio))
            subprocess.run(["ffmpeg", "-nostdin", "-v", "error", "-stream_loop", "-1",
                            "-i", str(reservation), "-af", f"atempo={speed},aresample=48000",
                            "-t", str(edit["frames"]/60), "-ac", "2", str(path)],
                           capture_output=True, check=True, timeout=45)
            return path, "reserved"
        perform(path, p, edit)
        return path, "ensemble"
    except FAILURES as exc:
        logging.warning("virtual instrument fallback %s", type(exc).__name__)
        path.unlink(missing_ok=True)
    # Preserve the cut grid even if the system bank is unavailable.
    with tempfile.TemporaryDirectory(dir=folder) as tmp:
        raw = Path(tmp) / "backup.wav"
        ratio = edit["bpm"] / score.BPM
        score.compose(raw, min(14400, int(edit["frames"] * ratio) + 60), track=fallback)
        subprocess.run(["ffmpeg", "-nostdin", "-v", "error", "-stream_loop", "1", "-i", str(raw),
                        "-af", f"atempo={ratio},aresample=48000,apad,atrim=end_sample={edit['frames']*800}",
                        str(path)], capture_output=True, check=True, timeout=45)
    return path, fallback
