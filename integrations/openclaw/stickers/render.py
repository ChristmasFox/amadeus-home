import base64
import io
import json
import subprocess
import sys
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


def anime_cutout(image):
    size = (1024, 1024)
    pixels = image.convert("RGB").resize(size, Image.Resampling.LANCZOS)
    try:
        result = subprocess.run(
            [sys.executable, "-I", str(Path(__file__).with_name("anime_mask.py"))],
            input=pixels.tobytes(), stdout=subprocess.PIPE, timeout=10, check=True,
        )
    except (OSError, subprocess.SubprocessError):
        return image
    if len(result.stdout) == 1024 * 1024:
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


def lettering(text, style):
    scale = 3
    measure = ImageDraw.Draw(Image.new("L", (1, 1)))
    for size in range(72, 19, -2):
        font = ImageFont.truetype(style.font, size * scale)
        rows = choose_rows(font, text, 452 * scale)
        if rows is None or ("\n" in rows and size > 54):
            continue
        stroke = round(size * scale * 0.09)
        spacing = stroke * 2 + 5 * scale
        left, top, right, bottom = measure.multiline_textbbox(
            (0, 0), rows, font=font, align="center", spacing=spacing, stroke_width=stroke)
        width, height = round(right - left), round(bottom - top)
        if not width or not height:
            raise ValueError("empty lettering")
        if width > 476 * scale or height > 140 * scale:
            continue
        label = Image.new("RGBA", (width, height))
        draw = ImageDraw.Draw(label)
        for radius, color in ((stroke, "white"), (round(stroke * .58), style.stroke),
                              (round(size * scale * style.weight), style.fill)):
            draw.multiline_text((-left, -top), rows, font=font, align="center", spacing=spacing,
                                fill=color, stroke_width=radius, stroke_fill=color)
        return label.resize((round(width / scale), round(height / scale)), Image.Resampling.LANCZOS)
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
    reserved = label.height + radius + 4 if label else 0
    edge = 18 + radius
    width = 512 - 2 * edge
    height = width - reserved
    scale = min(width / image.width, height / image.height)
    subject = image.resize(tuple(2 * max(1, round(v * scale)) for v in image.size), Image.Resampling.LANCZOS)
    if not keep:
        subject = outline(subject, radius)
    subject = subject.resize((subject.width // 2, subject.height // 2), Image.Resampling.LANCZOS)
    canvas = Image.new("RGBA", SIZE)
    y = (512 - reserved - subject.height) // 2
    if label and layout == "top":
        y += reserved
    canvas.alpha_composite(subject, ((512 - subject.width) // 2, y))
    if label:
        gap = 6 if keep else 2
        anchor = y - gap - label.height if layout == "top" else y + subject.height + gap
        canvas.alpha_composite(label, ((512 - label.width) // 2, anchor))
    return canvas


def prepare(data, options):
    with Image.open(io.BytesIO(data), formats=("PNG", "JPEG", "WEBP")) as source:
        if source.width * source.height > 20_000_000 or getattr(source, "is_animated", False):
            raise ValueError("unsupported sticker source")
        source.thumbnail((1024, 1024), Image.Resampling.LANCZOS)
        image = ImageOps.exif_transpose(source).convert("RGBA")
    keep = options.get("keepBackground", False)
    if not keep:
        image = cutout(image)
        box = image.getchannel("A").getbbox()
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
    label = lettering(text, style) if text else None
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
        box = bounds.getbbox()
        if not box:
            raise ValueError("empty motion")
        frames = [frame.crop(box) for frame in frames]
    return frames, durations


def render_motion(data, options):
    frames, durations = motion_frames(data, options)
    style, label = typography(options["style"], options.get("text", "").strip(), options)
    canvases = [compose(frame, options.get("keepBackground", False), style, label, options["layout"])
                for frame in frames]
    for quality in (84, 65, 42, 25):
        out = io.BytesIO()
        canvases[0].save(out, "WEBP", save_all=True, append_images=canvases[1:],
                         duration=durations, loop=0, quality=quality, method=4, minimize_size=True)
        if out.tell() <= 500000 and Image.open(out).n_frames > 1:
            return out.getvalue()
    raise ValueError("invalid animated sticker")


def designs(data, options, multiple=True, choices=None):
    image = motion_frames(data, options)[0][0] if options.get("animated") else prepare(data, options)
    keep = options.get("keepBackground", False)
    text = options.get("text", "").strip()
    layout = options.get("layout", "auto")
    name = options.get("style", "auto")
    if layout not in ("auto", "top", "bottom") or len(text) > 32:
        raise ValueError("invalid sticker layout")
    styles = list(STYLES) if name == "auto" else [name]
    layouts = [layout]
    if text and layout == "auto":
        first = preferred_layout(image)
        layouts = [first, "bottom" if first == "top" else "top"]
    variants = []
    for key in styles:
        style, label = typography(key, text, options)
        for position in layouts:
            try:
                blob = encode(compose(image, keep, style, label, position))
            except ValueError:
                if not multiple:
                    raise
                continue
            if blob not in variants:
                variants.append(blob)
                if choices is not None:
                    choices.append({"style": key, "layout": position})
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
