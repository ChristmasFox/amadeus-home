import io
import unittest
import subprocess
from unittest.mock import patch

from PIL import Image, ImageDraw

from render import contact_sheet, cutout, designs, render


def encode(image, fmt="PNG", **kwargs):
    data = io.BytesIO()
    image.save(data, fmt, **kwargs)
    return data.getvalue()


class StickerTest(unittest.TestCase):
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
