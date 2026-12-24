import io
import unittest
import subprocess
from unittest.mock import patch

from PIL import Image, ImageDraw

from render import FONTS, covers, typography, contact_sheet, cutout, designs, motion_frames, prepare, render


def encode(image, fmt="PNG", **kwargs):
    data = io.BytesIO()
    image.save(data, fmt, **kwargs)
    return data.getvalue()


class StickerTest(unittest.TestCase):
    def test_font_coverage_and_proof_choice(self):
        data = encode(Image.new("RGBA", (80, 80), "orange"))
        for name in FONTS:
            self.assertTrue(covers(name, "中文") or covers(name, "日本語"), name)
        opts = dict(text="計画通り", font="happy", layout="right", style="bold")
        choices = []
        items = designs(data, opts, choices=choices)
        self.assertNotEqual(choices[0]["font"], "happy")
        self.assertTrue(covers(choices[0]["font"], opts["text"]))
        self.assertEqual(items[0], render(data, {**opts, **choices[0]}))
        choices = []
        items = designs(data, dict(text="开工啦", font="auto"), choices=choices)
        self.assertLessEqual(len(items), 6)
        self.assertGreater(len({choice["font"] for choice in choices}), 1)

    def test_vertical_outline_stays_centered_on_last_character(self):
        _, label = typography("bold", "田田田田", dict(font="mincho", layout="right",
                              color="#ff0000", outlineColor="#001133", outlineWidth=9))
        self.assertGreater(label.height, label.width * 3)
        for i in range(4):
            cell = label.crop((0, i * label.height // 4, label.width, (i + 1) * label.height // 4))
            red = [y for y in range(cell.height) for x in range(cell.width)
                   if (c := cell.getpixel((x, y)))[0] > 180 and c[1] < 60 and c[3] > 150]
            self.assertTrue(red)
            self.assertLess(abs((min(red) + max(red)) / 2 - cell.height / 2), 6)

    def test_long_vertical_caption_with_effects_fits(self):
        data = encode(Image.new("RGBA", (200, 160), "orange"))
        for side in ("left", "right"):
            image = self.sticker(data, text="今天开工" * 8, font="happy", layout=side,
                                 fontSize=100, tilt=-10, curve=32, shadow=True, outlineWidth=6)
            bounds = image.getchannel("A").getbbox()
            self.assertGreater(min(bounds[:2]), 0)
            self.assertLess(max(bounds[2:]), 512)

    def test_animated_vertical_text_keeps_position_and_timing(self):
        frames = [Image.new("RGB", (100, 100), color) for color in ("orange", "blue", "purple")]
        data = encode(frames[0], "GIF", save_all=True, append_images=frames[1:], duration=[100, 180, 250])
        opts = dict(animated=True, keepBackground=True, layout="left", font="brush",
                    text="开工啦", tilt=5, curve=-18, shadow=True, outlineColor="#67384c")
        choices = []
        designs(data, opts, choices=choices)
        self.assertEqual(choices[-1]["font"], "brush")
        output = render(data, {**opts, **choices[-1]})
        im = Image.open(io.BytesIO(output))
        self.assertEqual(im.n_frames, 3)
        labels = []
        for i, duration in enumerate((100, 180, 250)):
            im.seek(i)
            im.load()
            self.assertEqual(im.info["duration"], duration)
            labels.append(im.convert("RGBA").getchannel("A").crop((0, 0, 120, 512)).getbbox())
        self.assertIsNotNone(labels[0])
        self.assertEqual(len(set(labels)), 1)

    def test_motion(self):
        frames = []
        for x in (10, 30, 50):
            frame = Image.new("RGB", (100, 100), "white")
            ImageDraw.Draw(frame).ellipse((x, 20, x + 40, 60), fill="orange")
            frames.append(frame)
        data = encode(frames[0], "GIF", save_all=True, append_images=frames[1:], duration=[100, 200, 300])
        choices = []
        options = dict(animated=True, text="抱一下", layout="bottom")
        designs(data, options, choices=choices)
        blob = render(data, {**options, **choices[0]})
        self.assertLessEqual(len(blob), 500000)
        im = Image.open(io.BytesIO(blob))
        self.assertEqual((im.format, im.size, im.n_frames, im.info["loop"]), ("WEBP", (512, 512), 3, 0))
        positions = []
        for i in range(3):
            im.seek(i)
            alpha = im.convert("RGBA").getchannel("A")
            self.assertEqual(im.info["duration"], 100 * (i + 1))
            self.assertEqual(alpha.getpixel((0, 0)), 0)
            positions.append(alpha.crop((0, 0, 512, 325)).getbbox()[0])
        self.assertLess(positions[0], positions[-1])
        with self.assertRaises(ValueError):
            render(encode(frames[0], "GIF"), {**options, **choices[0]})

    def test_caption_existing_animated_webp(self):
        frames = []
        for x in (10, 35, 60):
            frame = Image.new("RGBA", (128, 128))
            ImageDraw.Draw(frame).rectangle((x, 18, x + 30, 85), fill="blue")
            frames.append(frame)
        delays = [30, 120, 240]
        data = encode(frames[0], "WEBP", save_all=True, append_images=frames[1:], duration=delays, loop=0)
        choices = []
        opts = dict(animated=True, keepBackground=True, text="开工啦", layout="bottom")
        designs(data, opts, choices=choices)
        out = render(data, {**opts, **choices[0]})
        self.assertLessEqual(len(out), 500000)
        im = Image.open(io.BytesIO(out))
        self.assertEqual((im.size, im.n_frames, im.info["loop"]), ((512, 512), 3, 0))
        positions = []
        for i, delay in enumerate(delays):
            im.seek(i)
            alpha = im.convert("RGBA").getchannel("A")
            self.assertEqual(im.info["duration"], delay)
            self.assertTrue(alpha.crop((0, 405, 512, 512)).getbbox())
            positions.append(alpha.crop((0, 0, 512, 340)).getbbox()[0])
        self.assertLess(positions[0], positions[-1])

    def sticker(self, data, **options):
        blob = render(data, options)
        self.assertLessEqual(len(blob), 100_000)
        result = Image.open(io.BytesIO(blob))
        self.assertEqual((result.format, result.size, result.n_frames), ("WEBP", (512, 512), 1))
        self.assertEqual(result.getpixel((0, 0))[3], 0)
        return result

    def test_faint_border_noise_does_not_shrink_the_subject(self):
        source = Image.new("RGBA", (512, 512))
        ImageDraw.Draw(source).rectangle((160, 100, 350, 400), "blue")
        source.putpixel((159, 200), (30, 50, 80, 6))
        source.putpixel((0, 0), (0, 0, 0, 8))
        source.putpixel((511, 511), (0, 0, 0, 4))
        data = encode(source)
        cropped = prepare(data, {})
        self.assertLess(cropped.width, 200)
        self.assertIn((30, 50, 80, 6), cropped.get_flattened_data())
        self.assertEqual(prepare(data, dict(keepBackground=True)).tobytes(), source.tobytes())
        sticker = self.sticker(data, text="今天开工！", layout="top", font="poster", fontSize=80,
                               tilt=-5, shadow=True, curve=17, outlineWidth=7)
        blue = [y for y in range(512) if sticker.getpixel((256, y))[2] > 200
                and sticker.getpixel((256, y))[0] < 50]
        self.assertGreater(len(blue), 330)

    def test_motion_ignores_noise_without_recentering_each_frame(self):
        frames = [Image.new("RGBA", (180, 180)) for _ in range(2)]
        for frame, x in zip(frames, (20, 90)):
            ImageDraw.Draw(frame).rectangle((x, 30, x + 30, 110), "blue")
            frame.putpixel((0, 0), (0, 0, 0, 5))
            frame.putpixel((179, 179), (0, 0, 0, 2))
        data = encode(frames[0], "WEBP", save_all=True, append_images=frames[1:], duration=100)
        cropped, _ = motion_frames(data, {})
        self.assertLess(cropped[0].width, 110)
        self.assertEqual(cropped[1].getbbox()[0] - cropped[0].getbbox()[0], 70)

    def test_outline_and_original(self):
        source = Image.new("RGB", (300, 200), "green")
        draw = ImageDraw.Draw(source)
        draw.ellipse((100, 50, 200, 150), "red")
        draw.rectangle((140, 90, 160, 110), "green")
        image = self.sticker(encode(source))
        self.assertEqual(image.getpixel((44, 44))[3], 0)
        self.assertGreater(min(image.getpixel((256, 24))), 210)
        self.assertGreater(image.getpixel((256, 256))[1], 100)
        kept = self.sticker(encode(source, "JPEG"), keepBackground=True)
        self.assertGreater(kept.getpixel((44, 130))[1], 100)

    def test_label(self):
        source = Image.new("RGBA", (140, 80))
        ImageDraw.Draw(source).ellipse((0, 0, 140, 80), "red")
        data = encode(source, "WEBP")
        first = self.sticker(data, text="今晚不打了")
        second = self.sticker(data, text="明晚再来吧")
        self.assertNotEqual(first.crop((0, 420, 512, 500)).tobytes(), second.crop((0, 420, 512, 500)).tobytes())
        self.sticker(data, text="真由理呀" * 8)

    def test_styles_and_long_captions(self):
        data = encode(Image.new("RGBA", (400, 400), "orange"))
        variants = []
        for style in ("cute", "bold", "ink"):
            result = self.sticker(data, text="真由理呀" * 8, style=style)
            bounds = result.getchannel("A").getbbox()
            self.assertGreater(min(bounds[:2]), 0)
            self.assertLess(max(bounds[2:]), 512)
            variants.append(result.crop((0, 428, 512, 512)).tobytes())
        self.assertEqual(len(set(variants)), 3)

    def test_position_follows_silhouette_or_explicit_choice(self):
        source = Image.new("RGBA", (240, 240))
        ImageDraw.Draw(source).polygon([(120, 0), (0, 239), (239, 239)], fill="red")
        for expected in ("top", "bottom"):
            data = encode(source)
            auto = self.sticker(data, text="晚安")
            top = self.sticker(data, text="晚安", layout="top")
            bottom = self.sticker(data, text="晚安", layout="bottom")
            self.assertNotEqual(top.tobytes(), bottom.tobytes())
            self.assertEqual(auto.tobytes(), (top if expected == "top" else bottom).tobytes())
            source = source.transpose(Image.Transpose.FLIP_TOP_BOTTOM)

    def test_simple_inputs_keep_decorations_without_inference(self):
        source = Image.new("RGBA", (200, 200), "white")
        draw = ImageDraw.Draw(source)
        draw.ellipse((60, 50, 140, 150), "blue")
        draw.ellipse((25, 25, 35, 35), "orange")
        with patch("render.subprocess.run", side_effect=AssertionError("unexpected inference")):
            result = cutout(source.copy())
            self.assertEqual(result.getpixel((30, 30))[3], 255)
            self.assertEqual(result.getpixel((0, 0))[3], 0)
            source.putalpha(128)
            self.assertEqual(cutout(source.copy()).tobytes(), source.tobytes())
            self.sticker(encode(Image.linear_gradient("L")), keepBackground=True)

    def test_complex_background_uses_mask_without_repainting(self):
        gradient = Image.linear_gradient("L").convert("RGBA")
        framed = Image.new("RGBA", (256, 256), "white")
        framed.paste(gradient.crop((6, 6, 250, 250)), (6, 6))
        mask = Image.new("L", (1024, 1024))
        ImageDraw.Draw(mask).rectangle((256, 256, 768, 768), fill=255)
        for source in (gradient, framed):
            with patch("render.subprocess.run") as run:
                run.return_value.stdout = mask.tobytes()
                result = cutout(source.copy())
            self.assertEqual(result.getpixel((128, 128)), source.getpixel((128, 128)))
            self.assertEqual(result.getpixel((0, 0))[3], 0)
            self.assertEqual(result.getpixel((80, 80))[3], 255)

    def test_unavailable_or_inconclusive_mask_keeps_original(self):
        source = Image.linear_gradient("L").convert("RGBA")
        for error in (FileNotFoundError(), subprocess.TimeoutExpired("mask", 10), None):
            with patch("render.subprocess.run", side_effect=error) as run:
                run.return_value.stdout = b""
                self.assertEqual(cutout(source.copy()).tobytes(), source.tobytes())

    def test_choices_respect_locks_and_share_one_cutout(self):
        data = encode(Image.new("RGB", (256, 256), "orange"))
        options = {"text": "再开一局！"}
        with patch("render.cutout", wraps=cutout) as segment:
            choices = []
            variants = designs(data, options, choices=choices)
            segment.assert_called_once()
        self.assertEqual(len(variants), 6)
        self.assertEqual(len(choices), len(variants))
        self.assertEqual(variants[-1], render(data, {**options, **choices[-1]}))
        self.assertEqual(variants[0], render(data, options))
        self.assertNotEqual(variants[0], render(data, {**options, "color": "#ff0000"}))
        self.assertEqual(Image.open(io.BytesIO(contact_sheet(variants))).size, (1152, 840))
        for constraints, count in [({"style": "ink"}, 2), ({"layout": "top"}, 3),
                                   ({"style": "bold", "layout": "top"}, 1)]:
            locked = designs(data, {**options, **constraints})
            self.assertEqual(len(locked), count)
            self.assertTrue(set(locked).issubset(variants))
            self.assertEqual(locked[0], render(data, {**options, **constraints}))
        self.assertEqual(len(designs(data, {"keepBackground": True})), 1)

    def test_static_only(self):
        data = encode(Image.new("RGB", (80, 80)), "WEBP", save_all=True,
                      append_images=[Image.new("RGB", (80, 80), "blue")], duration=100)
        with self.assertRaises(ValueError):
            render(data, {})
        with self.assertRaises(OSError):
            render(b"not an image", {})


if __name__ == "__main__":
    unittest.main()
