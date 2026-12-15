"""Render a bounded, local-only WhatsApp animation from a JSON storyboard."""
import json
import math
import subprocess
import sys
from functools import lru_cache
from pathlib import Path

from PIL import Image, ImageDraw, ImageFont

SIZE = 512
FPS = 20
EMOJI_FONT = "/usr/share/fonts/truetype/noto/NotoColorEmoji.ttf"
TEXT_FONT = "/usr/share/fonts/opentype/noto/NotoSansCJK-Bold.ttc"
INK = "#392343"
PAPER = "#fff8de"
PALETTES = {
    "chicken": ("#ffdc88", "#ff9373"),
    "chase": ("#9ae2d9", "#4dbbb7"),
    "celebrate": ("#feb4c8", "#ee73a5"),
    "bounce": ("#a7ddff", "#729de8"),
    "rain": ("#c3c9ff", "#8290dc"),
    "launch": ("#2d2356", "#6858b9"),
}


def validate(spec):
    if not isinstance(spec, dict) or not isinstance(spec.get("template"), str) or spec["template"] not in PALETTES:
        raise ValueError("invalid template")
    seconds = spec.get("seconds", 5)
    if type(seconds) is not int or not 3 <= seconds <= 10:
        raise ValueError("invalid duration")
    for key in ("start", "end", "subject", "prop"):
        value = spec.get(key)
        if not isinstance(value, str) or not value.strip() or len(value) > 16 or not value.isprintable():
            raise ValueError("invalid " + key)
        if key in ("prop", "subject") and len(value.removesuffix("\ufe0f")) != 1:
            raise ValueError("expected one symbol")
    return seconds


def ramp(t, start, end):
    return min(1, max(0, (t - start) / (end - start)))


def ease(t, start, end):
    a = ramp(t, start, end)
    return a * a * (3 - 2 * a)


@lru_cache(maxsize=8)
def sprite(char):
    font = ImageFont.truetype(EMOJI_FONT, 109)
    tile = Image.new("RGBA", (160, 160))
    ImageDraw.Draw(tile).text((0, 0), char, font=font, embedded_color=True)
    box = tile.getbbox()
    if not box:
        if char == "⭐":
            raise ValueError("missing emoji font")
        return sprite("⭐")
    return tile.crop(box)


def stamp(canvas, char, x, y, size, degrees=0, stretch=1, flip=False):
    tile = sprite(char)
    factor = size / max(tile.size)
    dims = (round(tile.width * factor / stretch), round(tile.height * factor * stretch))
    icon = tile.resize(dims, Image.Resampling.LANCZOS)
    if flip:
        icon = icon.transpose(Image.Transpose.FLIP_LEFT_RIGHT)
    if degrees:
        icon = icon.rotate(degrees, Image.Resampling.BICUBIC, expand=True)
    canvas.paste(icon, (round(x - icon.width / 2), round(y - icon.height / 2)), icon)


@lru_cache(maxsize=2)
def caption(text):
    font = ImageFont.truetype(TEXT_FONT, 48, index=2)
    x0, y0, x1, y1 = font.getbbox(text)
    tile = Image.new("RGBA", (x1 - x0 + 4, y1 - y0 + 4))
    ImageDraw.Draw(tile).text((2 - x0, 2 - y0), text, fill=INK, font=font)
    tile.thumbnail((406, 58), Image.Resampling.LANCZOS)
    return tile


def star(draw, x, y, r):
    draw.polygon([(x + math.cos(a * math.pi / 4) * (r if a % 2 == 0 else .36 * r),
                   y + math.sin(a * math.pi / 4) * (r if a % 2 == 0 else .36 * r))
                  for a in range(8)], fill=PAPER)


def confetti(draw, t, x, y):
    for n in range(22):
        angle = n * 2.4
        speed = 135 + n % 5 * 44
        px = x + math.cos(angle) * speed * t
        py = y + math.sin(angle) * speed * t - 220 * t + 340 * t * t
        draw.line((px, py, px + 12 * math.cos(angle + t * 8), py + 12 * math.sin(angle + t * 8)),
                  fill=("#ff593d", PAPER, "#7150ce", "#18aba8", "#ffdf41")[n % 5], width=7)


def chicken(image, draw, t):
    draw.ellipse((62, 354, 450, 466), fill="#6e3747")
    draw.ellipse((58, 321, 454, 449), fill=PAPER, outline=INK, width=6)
    draw.ellipse((92, 346, 420, 425), fill="#bfebe6", outline="#55a7ae", width=4)
    draw.ellipse((144, 373, 368, 403), fill="#82c7c8")
    if t < .43:
        reach = ease(t, .18, .29)
        retreat = ease(t, .31, .43)
        stamp(image, "🍗", 250 + 410 * retreat, 286 - 155 * retreat + 6 * math.sin(25 * t), 240, 6, flip=True)
        x = 530 - 231 * reach + 410 * retreat
        draw.rounded_rectangle((x, 207, x + 380, 304), radius=48, fill=PAPER, outline=INK, width=6)
        for y in (238, 271):
            draw.line((x + 4, y, x + 34, y), fill=INK, width=5)
        for dx in (94, 118):
            draw.line((x + dx, 211, x + dx + 8, 238), fill="#ef9668", width=12)
    elif t >= .5:
        fall = ramp(t, .50, .66)
        bounce = 20 * max(0, 1 - ramp(t, .66, .8)) * abs(math.sin((t - .66) * 40))
        stamp(image, "🦴", 628 - 372 * fall, 185 + 198 * fall * fall - bounce, 208, 130 * fall - 90)
    if t > .46:
        for n in range(6):
            y = 393 + n % 3 * 6 - 110 * (1 - ease(t, .46, .56))
            x = 132 + n * 43
            draw.polygon([(x, y), (x + 9, y - 9), (x + 14, y + 2)], fill="#e88c1f", outline=INK)


def frame(spec, t):
    name = spec["template"]
    subject, prop = spec["subject"], spec["prop"]
    sky, ground = PALETTES[name]
    image = Image.new("RGB", (SIZE, SIZE), sky)
    draw = ImageDraw.Draw(image)
    phase = t * math.tau
    actor_x = 256
    if name == "chase":
        dash = ease(t, .25, .57) - ease(t, .68, .88)
        actor_x = 107 + 167 * dash
    elif name == "rain":
        actor_x += 77 * math.sin(phase * 2)
    if name != "launch":
        draw.rectangle((0, 369, SIZE, SIZE), fill=ground)
        draw.line((0, 369, SIZE, 369), fill=INK, width=4)
        for x in range(-64, SIZE, 64):
            offset = round(64 * ((-t * 8) % 1)) if name == "chase" else 0
            for y in range(375, SIZE, 64):
                draw.rounded_rectangle((x + offset, y, x + offset + 30, y + 30), 6, fill=sky)
        if name != "chicken":
            draw.ellipse((actor_x - 97, 395, actor_x + 97, 422), fill=INK)
    for n in range(13):
        star(draw, 18 + n * 137 % 474, 132 + n * 53 % 218, 8 + 5 * math.sin(phase * 3 + n))

    if name == "chicken":
        chicken(image, draw, t)
    elif name == "bounce":
        height = abs(math.sin(phase * 1.5))
        stretch = 1 - .25 * max(0, 1 - height * 4)
        stamp(image, prop, 256, 384, 105, 0, 1 - .17 * (1 - height) ** 5)
        stamp(image, subject, 256 + 74 * math.sin(phase * 3), 273 - 90 * height + 65 * (1 - stretch),
              141, 18 * math.sin(phase * 3), stretch)
    elif name == "chase":
        stamp(image, prop, 322 + 63 * dash, 266 + 52 * math.sin(phase * 2), 99, -32 * math.cos(phase * 2))
        stamp(image, subject, actor_x, 345 - 42 * abs(math.sin(phase * 4)), 146, 13 * math.sin(phase * 8), flip=True)
        if .51 <= t < .78:
            confetti(draw, (t - .51) * 5, 341, 292)
    elif name == "launch":
        flight = ease(t, .31, .72)
        for n in range(28):
            x, y = (n * 117) % SIZE, (n * 89 + flight * 1260) % SIZE
            draw.line((x, y, x, y + 4 + 110 * flight * (1 - flight)), fill="#bea7f8", width=3)
        stamp(image, prop, 388, 190 + flight * 60, 130 + 66 * flight, -20 * t)
        stamp(image, subject, 124 + flight * 127, 385 - flight * 164 + 5 * math.sin(phase * 12),
              140, -15 * flight)
        if t >= .7:
            confetti(draw, (t - .7) * 3.6, 301, 252)
    elif name == "rain":
        for n in range(12):
            stamp(image, prop, 27 + n * 89 % 460 + 14 * math.sin(phase * 2 + n),
                  94 + ((n * 93 + 1070 * t) % 415), 55, n * 47 + phase * 28)
        stamp(image, subject, actor_x, 313 + 14 * math.sin(phase * 5),
              177, 12 * math.sin(phase * 4))
    elif name == "celebrate":
        if t > .32:
            confetti(draw, (t - .32) * 2.2, 256, 304)
        for sign in (-1, 1):
            stamp(image, prop, 256 + sign * 167, 329 - 139 * ease(t, .25, .54) + 21 * math.sin(phase * 3),
                  98, sign * (40 - 55 * t))
        jump = max(0, 1 - ((t - .51) / .19) ** 2)
        stamp(image, subject, 256, 318 - 111 * jump, 169, 12 * math.sin(phase * 3),
              1 - .18 * math.exp(-((t - .3) / .04) ** 2) + .09 * jump)

    label = caption(spec["start"] if t < .58 else spec["end"])
    y = 73 + round(10 * math.sin(phase * 6) * max(0, 1 - abs(t - .58) * 8))
    half = label.width // 2 + 27
    draw.rounded_rectangle((260 - half, y - 35, 260 + half, y + 45), 35, fill=INK)
    draw.rounded_rectangle((256 - half, y - 41, 256 + half, y + 39), 35, fill=PAPER, outline=INK, width=5)
    image.paste(label, (256 - label.width // 2, y - 1 - label.height // 2), label)
    return image


def render(spec, path):
    seconds = validate(spec)
    ffmpeg = Path("/usr/libexec/amadeus/ffmpeg.real")
    command = [str(ffmpeg) if ffmpeg.exists() else "ffmpeg", "-v", "error", "-nostdin",
               "-f", "rawvideo", "-pix_fmt", "rgb24", "-s", f"{SIZE}x{SIZE}", "-r", str(FPS), "-i", "pipe:0",
               "-an", "-c:v", "libx264", "-threads", "2", "-preset", "veryfast", "-crf", "20",
               "-pix_fmt", "yuv420p", "-movflags", "+faststart", "-f", "mp4", str(path)]
    with subprocess.Popen(command, stdin=subprocess.PIPE) as proc:
        for i in range(seconds * FPS):
            proc.stdin.write(frame(spec, i / (seconds * FPS)).tobytes())
        proc.stdin.close()
        if proc.wait() != 0:
            raise RuntimeError("encoding failed")


if __name__ == "__main__":
    render(json.loads(sys.stdin.buffer.read(4096)), sys.argv[1])
