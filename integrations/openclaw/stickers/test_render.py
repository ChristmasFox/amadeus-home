import io
import unittest

from PIL import Image, ImageDraw

from render import render


def encode(image, fmt="PNG", **kwargs):
    data = io.BytesIO()
    image.save(data, fmt, **kwargs)
    return data.getvalue()


class StickerTest(unittest.TestCase):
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

    def test_static_only(self):
        data = encode(Image.new("RGB", (80, 80)), "WEBP", save_all=True,
                      append_images=[Image.new("RGB", (80, 80), "blue")], duration=100)
        with self.assertRaises(ValueError):
            render(data, {})
        with self.assertRaises(OSError):
            render(b"not an image", {})


if __name__ == "__main__":
    unittest.main()
