import io
import json
import sys

from PIL import Image, ImageChops, ImageDraw, ImageFilter, ImageFont, ImageOps

FONT = "/usr/share/fonts/truetype/wqy/wqy-zenhei.ttc"
SIZE = (512, 512)


def cutout(image):
    if image.getchannel("A").getextrema()[0] < 255:
        return image
    rgb = image.convert("RGB")
    w, h = rgb.size
    corners = [rgb.getpixel((x, y)) for x in (0, w - 1) for y in (0, h - 1)]
    color = tuple(sorted(values)[1] for values in zip(*corners))
    r, g, b = ImageChops.difference(rgb, Image.new("RGB", rgb.size, color)).split()
    distance = ImageChops.lighter(r, ImageChops.lighter(g, b))
    if sum(distance.getpixel((x, y)) <= 32 for x in (0, w - 1) for y in (0, h - 1)) < 3:
        return image
    # A padded border lets one flood fill reach all edges but not interior highlights.
    mask = ImageOps.expand(distance.point(lambda p: 255 if p > 32 else 0), 1)
    ImageDraw.floodfill(mask, (0, 0), 128)
    alpha = ImageOps.crop(mask, 1).point(lambda p: 0 if p == 128 else 255)
    if alpha.getbbox():
        image.putalpha(alpha)
    return image


def add_text(canvas, text):
    draw = ImageDraw.Draw(canvas)
    for size in range(62, 21, -2):
        font = ImageFont.truetype(FONT, size)
        rows = [""]
        for char in text:
            if draw.textlength(rows[-1] + char, font) > 460:
                rows.append("")
            rows[-1] += char
        if len(rows) <= 2:
            break
    else:
        raise ValueError("text too wide")
    label = "\n".join(rows)
    left, _, right, bottom = draw.multiline_textbbox((0, 0), label, font, align="center")
    draw.multiline_text(((512 - right - left) // 2, 486 - bottom), label, font=font,
                        align="center", fill="white", stroke_width=4, stroke_fill="#211d2d")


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
    text = options.get("text", "").strip()
    height = 398 if text and not keep else 456
    image = ImageOps.contain(image, (456, height), Image.Resampling.LANCZOS)
    canvas = Image.new("RGBA", SIZE)
    canvas.paste(image, ((512 - image.width) // 2, 28 + (height - image.height) // 2))
    if not keep:
        border = Image.new("RGBA", SIZE, "white")
        border.putalpha(canvas.getchannel("A").filter(ImageFilter.MaxFilter(17)).filter(ImageFilter.GaussianBlur(1)))
        canvas = Image.alpha_composite(border, canvas)
    if text:
        add_text(canvas, text)
    for quality in (92, 76, 55, 35, 18):
        out = io.BytesIO()
        canvas.save(out, "WEBP", quality=quality)
        if out.tell() <= 100_000:
            return out.getvalue()
    raise ValueError("sticker too large")


if __name__ == "__main__":
    options = json.loads(sys.stdin.buffer.readline(4096))
    sys.stdout.buffer.write(render(sys.stdin.buffer.read(), options))
