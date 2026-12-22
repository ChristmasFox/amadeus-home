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


STYLES = {
    "cute": Style("/usr/share/fonts/truetype/wqy/wqy-microhei.ttc", "#fff2ed", "#852c58", .013, 9),
    "bold": Style("/usr/share/fonts/truetype/wqy/wqy-zenhei.ttc", "#ffda55", "#241636", .018, 10),
    "ink": Style("/usr/share/fonts/truetype/arphic/ukai.ttc", "#24324b", "#adc9e2", .009, 7),
}
SIZE = (512, 512)


def anime_cutout(image):
    size = (1024, 1024)
    pixels = image.convert("RGB").resize(size, Image.Resampling.LANCZOS)
    try:
        result = subprocess.run(
            ["/opt/amadeus/isnet/bin/python", "-I", str(Path(__file__).with_name("anime_mask.py"))],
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


def compose(image, options):
    keep = options.get("keepBackground", False)
    name = options.get("style", "auto")
    layout = options.get("layout", "auto")
    text = options.get("text", "").strip()
    if layout not in ("auto", "top", "bottom") or len(text) > 32:
        raise ValueError("invalid sticker layout")
    style = STYLES["cute" if name == "auto" else name]
    label = lettering(text, style) if text else None
    if layout == "auto" and label:
        # Prefer the less occupied end of the silhouette for lettering.
        alpha = image.getchannel("A").resize((16, 8), Image.Resampling.BOX)
        top = sum(alpha.crop((0, 0, 16, 2)).getdata())
        bottom = sum(alpha.crop((0, 6, 16, 8)).getdata())
        layout = "top" if top < bottom * .8 else "bottom"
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


def render(data, options):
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
    canvas = compose(image, options)
    for quality in (92, 76, 55, 35, 18):
        out = io.BytesIO()
        canvas.save(out, "WEBP", quality=quality)
        if out.tell() <= 100_000:
            return out.getvalue()
    raise ValueError("sticker too large")


if __name__ == "__main__":
    options = json.loads(sys.stdin.buffer.readline(4096))
    sys.stdout.buffer.write(render(sys.stdin.buffer.read(), options))
