import base64
import io
from functools import lru_cache
from zlib import crc32
import json
import subprocess
import sys
import time
from pathlib import Path
from typing import NamedTuple

from PIL import Image, ImageChops, ImageDraw, ImageFilter, ImageFont, ImageOps


class Style(NamedTuple):
    font: str
    fill: str
    stroke: str
    weight: float
    radius: int


ASSETS = Path(__file__).resolve().parent / "assets"
STYLES = {
    "cute": Style(str(ASSETS / "wqy-microhei.ttc"), "#fff2ed", "#852c58", .013, 9),
    "bold": Style(str(ASSETS / "wqy-zenhei.ttc"), "#ffda55", "#241636", .018, 10),
    "ink": Style(str(ASSETS / "ukai.ttc"), "#24324b", "#adc9e2", .009, 7),
}
SIZE = (512, 512)


SYSTEM = Path("/System/Library/Fonts")
FONTS = {
    "micro": STYLES["cute"].font, "zen": STYLES["bold"].font, "kai": STYLES["ink"].font,
    "happy": ASSETS / "ZCOOLKuaiLe.ttf", "poster": ASSETS / "ZCOOLQingKeHuangYou.ttf",
    "brush": ASSETS / "MaShanZheng.ttf", "grass": ASSETS / "LiuJianMaoCao.ttf",
    "running": ASSETS / "ZhiMangXing.ttf", "pixel": ASSETS / "DotGothic16.ttf",
    "marker": ASSETS / "YuseiMagic.ttf", "song": SYSTEM / "Supplemental/Songti.ttc",
    "sans": SYSTEM / "Hiragino Sans GB.ttc", "round": SYSTEM / "ヒラギノ丸ゴ ProN W4.ttc",
    "mincho": SYSTEM / "ヒラギノ明朝 ProN.ttc", "heavy": SYSTEM / "ヒラギノ角ゴシック W6.ttc",
}


@lru_cache(maxsize=60)
def covers(name, text):
    try:
        font = ImageFont.truetype(str(FONTS[name]), 36)
        missing = bytes(font.getmask(chr(0x10ffff)))
        return all(bytes(font.getmask(c)) not in (b"", missing) for c in set(text) if not c.isspace())
    except OSError:
        return False


def choose_font(text, key, position, requested):
    # Different proofs explore different faces. Save the actual choice for subsequent frames and edits.
    names = list(FONTS)
    if requested == "auto":
        start = (crc32(text.encode()) + list(STYLES).index(key) * 2 + int(position in ("bottom", "right"))) % len(names)
        names = names[start:] + names[:start]
    else:
        names.insert(0, requested or names[list(STYLES).index(key)])
    return next((name for name in names if covers(name, text)), "micro")


def anime_cutout(image):
    size = (1024, 1024)
    pixels = image.convert("RGB").resize(size, Image.Resampling.LANCZOS)
    started = time.monotonic()
    try:
        result = subprocess.run(
            [sys.executable, "-I", str(Path(__file__).with_name("anime_mask.py"))],
            input=pixels.tobytes(), stdout=subprocess.PIPE, timeout=10, check=True,
        )
        outcome = {0: "empty", 1024 * 1024: "ok"}.get(len(result.stdout), "failed")
    except subprocess.TimeoutExpired:
        outcome = "timeout"
    except (OSError, subprocess.SubprocessError):
        outcome = "failed"
    if __name__ == "__main__":
        print("isnet", outcome, round((time.monotonic() - started) * 1000), file=sys.stderr, flush=True)
    if outcome == "ok":
        alpha = Image.frombytes("L", size, result.stdout)
        image.putalpha(alpha.resize(image.size, Image.Resampling.LANCZOS))
    return image


def plain_border(distance):
    sample = distance.resize((64, 64), Image.Resampling.BOX)
    for inset, minimum in ((0, .90), (4, .72)):
        end = 64 - inset
        strips = [(inset, inset, end, inset+1), (inset, end-1, end, end),
                  (inset, inset, inset+1, end), (end-1, inset, end, end)]
        matches = sum(sum(sample.crop(box).histogram()[:25]) for box in strips)
        if matches < minimum * 4 * (end - inset):
            return False
    return True


def cutout(image):
    if image.getchannel("A").getextrema()[0] < 255:
        return image
    rgb = image.convert("RGB")
    w, h = rgb.size
    corners = [rgb.getpixel((x, y)) for x in (0, w - 1) for y in (0, h - 1)]
    color = tuple(sorted(values)[1] for values in zip(*corners))
    r, g, b = ImageChops.difference(rgb, Image.new("RGB", rgb.size, color)).split()
    distance = ImageChops.lighter(r, ImageChops.lighter(g, b))
    if sum(distance.getpixel((x, y)) <= 32 for x in (0, w - 1) for y in (0, h - 1)) < 3 or not plain_border(distance):
        return anime_cutout(image)
    # A padded border lets one flood fill reach all edges but not interior highlights.
    mask = ImageOps.expand(distance.point(lambda p: 255 if p > 32 else 0), 1)
    ImageDraw.floodfill(mask, (0, 0), 128)
    alpha = ImageOps.crop(mask, 1).point(lambda p: 0 if p == 128 else 255)
    if not alpha.getbbox():
        return image if distance.getextrema()[1] == 0 else anime_cutout(image)
    if alpha.histogram()[255] > .90 * w * h:
        return anime_cutout(image)
    image.putalpha(alpha)
    return image


def choose_rows(font, text, limit):
    total = font.getlength(text)
    if total > limit * 2:
        return None
    if total <= limit:
        return text
    best = None
    for i in range(1, len(text)):
        first, second = text[:i], text[i:]
        left, right = font.getlength(first), font.getlength(second)
        if max(left, right) > limit:
            continue
        penalty = int(second[0] in "，。！？、…～,.!?)]）」" or first[-1] in "([（「")
        split_word = first[-1].isascii() and first[-1].isalnum() and second[0].isalnum()
        score = (penalty, split_word, abs(left - right))
        if best is None or score < best[0]:
            best = score, first + "\n" + second
    return best[1] if best else None


def decorate(label, options, vertical):
    if vertical:
        label = label.transpose(Image.Transpose.ROTATE_90)
    curve = options.get("curve", 0)
    if curve:
        w, h = label.size
        def offset(x):
            return round(abs(curve) * (2 * x / w - 1) ** 2) * (1 if curve > 0 else -1) + max(0, -curve)
        mesh = []
        for x in range(0, w, 4):
            end = min(x + 4, w)
            a, b = -offset(x), -offset(end)
            height = h + abs(curve)
            mesh.append(((x, 0, end, height), (x, a, x, height + a, end, height + b, end, b)))
        label = label.transform((w, height), Image.Transform.MESH, mesh, Image.Resampling.BICUBIC)
    if vertical:
        label = label.transpose(Image.Transpose.ROTATE_270)
    if options.get("tilt"):
        label = label.rotate(options["tilt"], Image.Resampling.BICUBIC, expand=True)
    if options.get("shadow"):
        layer = ImageOps.expand(label, (5, 5, 11, 13))
        shadow = Image.new("RGBA", layer.size, "#201229")
        shadow.putalpha(ImageChops.offset(layer.getchannel("A"), 4, 6).filter(ImageFilter.GaussianBlur(2)).point(lambda x: x * .65))
        shadow.alpha_composite(layer)
        label = shadow
    label = label.crop(label.getbbox())
    label.thumbnail((180, 472) if vertical else (472, 180), Image.Resampling.LANCZOS)
    return label


def lettering(text, style, options, vertical):
    scale = 3
    requested = options.get("fontSize", 72)
    start = requested - max(0, requested - 48) // 2
    for size in range(start, 17, -2):
        font = ImageFont.truetype(style.font, size * scale)
        stroke = round(options.get("outlineWidth", size * .09) * scale)
        # Place every pass on the same grid. Pillow multiline spacing varies with stroke width.
        step = size * scale + 2 * stroke + 3 * scale
        if vertical:
            capacity = max(1, 464 * scale // step)
            columns = (len(text) + capacity - 1) // capacity
            if columns * step > 178 * scale:
                continue
            rows = (len(text) + columns - 1) // columns
            cells = [(-(i // rows) * step, (i % rows) * step, char) for i, char in enumerate(text)]
        else:
            lines = choose_rows(font, text, 452 * scale)
            if lines is None or ("\n" in lines and size > 54):
                continue
            cells = [(0, i * step, line) for i, line in enumerate(lines.splitlines())]

        boxes = []
        for x, y, line in cells:
            l, t, r, b = font.getbbox(line, anchor="mm", stroke_width=stroke)
            boxes.append((x + l, y + t, x + r, y + b))
        left, top = min(b[0] for b in boxes), min(b[1] for b in boxes)
        width, height = max(b[2] for b in boxes) - left, max(b[3] for b in boxes) - top
        if width > (178 if vertical else 476) * scale or height > (476 if vertical else 148) * scale:
            continue
        pad = round(size * scale * style.weight)
        label = Image.new("RGBA", (width + 2 * pad, height + 2 * pad))
        draw = ImageDraw.Draw(label)
        for radius, color in ((stroke, "white"), (round(stroke * .58), style.stroke), (pad, style.fill)):
            for x, y, line in cells:
                draw.text((x - left + pad, y - top + pad), line, anchor="mm", font=font,
                          fill=color, stroke_width=radius, stroke_fill=color)
        label = label.resize((max(1, round(label.width / scale)), max(1, round(label.height / scale))),
                             Image.Resampling.LANCZOS)
        return decorate(label, options, vertical)
    raise ValueError("text too wide")


def outline(image, radius):
    # Grow the high resolution silhouette with a soft, rounded edge.
    pad = 2 * (radius + 6)
    padded = ImageOps.expand(image, pad)
    alpha = padded.getchannel("A")
    blur = alpha.filter(ImageFilter.GaussianBlur(radius * 1.35))
    rim = blur.point(lambda v: max(0, min(255, (v - 12) * 30)))
    shadow = Image.new("RGBA", padded.size, "#241834")
    shadow.putalpha(ImageChops.offset(rim.filter(ImageFilter.GaussianBlur(4)), 0, 5).point(lambda v: v * .19))
    border = Image.new("RGBA", padded.size, "white")
    border.putalpha(rim)
    shadow.alpha_composite(border)
    shadow.alpha_composite(padded)
    return shadow


def preferred_layout(image):
    alpha = image.getchannel("A").resize((16, 8), Image.Resampling.BOX)
    top = sum(alpha.crop((0, 0, 16, 2)).get_flattened_data())
    bottom = sum(alpha.crop((0, 6, 16, 8)).get_flattened_data())
    return "top" if top < bottom * .8 else "bottom"


def compose(image, keep, style, label, layout):
    aspect = min(image.size) / max(image.size)
    radius = 0 if keep else round(style.radius * (.65 + .35 * aspect))
    vertical = layout in ("left", "right")
    reserved = (label.width if vertical else label.height) + radius if label else 0
    edge = 18 + radius
    width = 512 - 2 * edge - (reserved if vertical else 0)
    height = 512 - 2 * edge - (0 if vertical else reserved)
    scale = min(width / image.width, height / image.height)
    subject = image.resize(tuple(2 * max(1, round(v * scale)) for v in image.size), Image.Resampling.LANCZOS)
    if not keep:
        subject = outline(subject, radius)
    subject = subject.resize((subject.width // 2, subject.height // 2), Image.Resampling.LANCZOS)
    canvas = Image.new("RGBA", SIZE)
    x = (512 - subject.width - (reserved if vertical else 0)) // 2
    y = (512 - subject.height - (0 if vertical else reserved)) // 2
    if layout == "left":
        x += reserved
    if layout == "top":
        y += reserved
    canvas.alpha_composite(subject, (x, y))
    if label:
        gap = 6 if keep else 2
        if vertical:
            anchor = x - gap - label.width if layout == "left" else x + subject.width + gap
            canvas.alpha_composite(label, (anchor, (512 - label.height) // 2))
        else:
            anchor = y - gap - label.height if layout == "top" else y + subject.height + gap
            canvas.alpha_composite(label, ((512 - label.width) // 2, anchor))
    return canvas


def subject_box(alpha):
    bounds = alpha.getbbox()
    visible = alpha.point(lambda a: a if a > 8 else 0).getbbox()
    if not visible or visible == bounds:
        return bounds
    left, top, right, bottom = visible
    return (max(bounds[0], left - 2), max(bounds[1], top - 2),
            min(bounds[2], right + 2), min(bounds[3], bottom + 2))


def prepare(data, options):
    with Image.open(io.BytesIO(data), formats=("PNG", "JPEG", "WEBP")) as source:
        if source.width * source.height > 20_000_000 or getattr(source, "is_animated", False):
            raise ValueError("unsupported sticker source")
        source.thumbnail((1024, 1024), Image.Resampling.LANCZOS)
        image = ImageOps.exif_transpose(source).convert("RGBA")
    keep = options.get("keepBackground", False)
    if not keep:
        image = cutout(image)
        box = subject_box(image.getchannel("A"))
        if not box:
            raise ValueError("empty sticker")
        image = image.crop(box)
    return image


def encode(canvas):
    for quality in (92, 76, 55, 35, 18):
        out = io.BytesIO()
        canvas.save(out, "WEBP", quality=quality)
        if out.tell() <= 100_000:
            return out.getvalue()
    raise ValueError("sticker too large")


def typography(key, text, options):
    style = STYLES[key]
    if options.get("color"):
        color = options["color"]
        if len(color) != 7 or not color.startswith("#"):
            raise ValueError("invalid text color")
        r, g, b = bytes.fromhex(color[1:])
        dark = (r * 299 + g * 587 + b * 114) < 145000
        style = style._replace(fill=color, stroke="#ffffff" if dark else "#241636")
    if options.get("outlineColor"):
        style = style._replace(stroke=options["outlineColor"])
    if text:
        style = style._replace(font=str(FONTS[options["font"]]))
    label = lettering(text, style, options, options["layout"] in ("left", "right")) if text else None
    return style, label


def motion_frames(data, options):
    frames, durations = [], []
    with Image.open(io.BytesIO(data), formats=("GIF", "WEBP")) as source:
        webp = source.format == "WEBP"
        limit = 150 if webp else 40
        if webp and (source.width > 512 or source.height > 512):
            raise ValueError("oversized sticker")
        if source.width * source.height > 1048576 or not 2 <= source.n_frames <= limit:
            raise ValueError("unsupported motion source")
        for i in range(source.n_frames):
            source.seek(i)
            if source.width * source.height > 1048576:
                raise ValueError("oversized frame")
            # Pillow populates WebP duration only after decoding the current frame.
            source.load()
            durations.append(max(20 if webp else 40, source.info.get("duration", 120)))
            if sum(durations) > 10000:
                raise ValueError("motion too long")
            frame = source.convert("RGBA")
            frame.thumbnail(SIZE, Image.Resampling.LANCZOS)
            if not options.get("keepBackground") and frame.getchannel("A").getextrema()[0] == 255:
                # Only remove white connected to the outside, preserving white markings.
                r, g, b, _ = frame.split()
                white = ImageChops.darker(r, ImageChops.darker(g, b))
                mask = ImageOps.expand(white.point(lambda v: 0 if v > 224 else 255), 1)
                ImageDraw.floodfill(mask, (0, 0), 128)
                frame.putalpha(ImageOps.crop(mask, 1).point(lambda v: 0 if v == 128 else 255))
            frames.append(frame)
    if not options.get("keepBackground"):
        # A single bounding box preserves translation and keeps lettering steady.
        bounds = Image.new("L", frames[0].size)
        for frame in frames:
            bounds = ImageChops.lighter(bounds, frame.getchannel("A"))
        box = subject_box(bounds)
        if not box:
            raise ValueError("empty motion")
        frames = [frame.crop(box) for frame in frames]
    return frames, durations


def render_motion(data, options):
    frames, durations = motion_frames(data, options)
    text = options.get("text", "").strip()
    key = options.get("style", "auto")
    if key == "auto":
        key = next(iter(STYLES))
    position = options.get("layout", "auto")
    if position == "auto":
        position = preferred_layout(frames[0])
    style, label = typography(key, text, design_options(options, text, key, position))
    canvases = [compose(frame, options.get("keepBackground", False), style, label, position)
                for frame in frames]
    for quality in (84, 65, 42, 25):
        out = io.BytesIO()
        canvases[0].save(out, "WEBP", save_all=True, append_images=canvases[1:],
                         duration=durations, loop=0, quality=quality, method=4, minimize_size=True)
        if out.tell() <= 500000 and Image.open(out).n_frames > 1:
            return out.getvalue()
    raise ValueError("invalid animated sticker")


def design_options(options, text, key, position):
    result = dict(options, style=key, layout=position)
    if text:
        result["font"] = choose_font(text, key, position, options.get("font"))
    return result


def designs(data, options, multiple=True, choices=None):
    image = motion_frames(data, options)[0][0] if options.get("animated") else prepare(data, options)
    keep = options.get("keepBackground", False)
    text = options.get("text", "").strip()
    layout = options.get("layout", "auto")
    name = options.get("style", "auto")
    if layout not in ("auto", "top", "bottom", "left", "right") or len(text) > 32:
        raise ValueError("invalid sticker layout")
    styles = list(STYLES) if name == "auto" else [name]
    layouts = [layout]
    if text and layout == "auto":
        first = preferred_layout(image)
        layouts = [first, "bottom" if first == "top" else "top"]
    variants = []
    for key in styles:
        for position in layouts:
            selected = design_options(options, text, key, position)
            style, label = typography(key, text, selected)
            try:
                blob = encode(compose(image, keep, style, label, position))
            except ValueError:
                if not multiple:
                    raise
                continue
            if blob not in variants:
                variants.append(blob)
                if choices is not None:
                    choices.append({k: selected[k] for k in ("style", "layout", "font") if k in selected})
            if not multiple or (keep and not text):
                return variants
    if not variants:
        raise ValueError("no usable sticker design")
    return variants


def render(data, options):
    if options.get("animated"):
        return render_motion(data, options)
    return designs(data, options, multiple=False)[0]


def contact_sheet(variants):
    columns = 3 if len(variants) in (3, 5, 6) else 2
    rows = (len(variants) + columns - 1) // columns
    sheet = Image.new("RGB", (columns * 384, rows * 420), "#212634")
    draw = ImageDraw.Draw(sheet)
    font = ImageFont.truetype(STYLES["cute"].font, 28)
    for index, blob in enumerate(variants):
        x, y = index % columns * 384, index // columns * 420
        art = Image.open(io.BytesIO(blob)).convert("RGBA").resize((366, 366), Image.Resampling.LANCZOS)
        sheet.paste(art, (x + 9, y + 45), art)
        draw.text((x + 192, y + 22), str(index + 1), font=font, anchor="mm", fill="white")
    out = io.BytesIO()
    sheet.save(out, "WEBP", quality=88)
    return out.getvalue()


if __name__ == "__main__":
    options = json.loads(sys.stdin.buffer.readline(4096))
    data = sys.stdin.buffer.read()
    if options.get("proofs"):
        choices = []
        items = designs(data, options, choices=choices)
        payload = {"choices": choices, "items": [base64.b64encode(item).decode() for item in items]}
        if len(items) > 1:
            payload["sheet"] = base64.b64encode(contact_sheet(items)).decode()
        json.dump(payload, sys.stdout)
    else:
        sys.stdout.buffer.write(render(data, options))
