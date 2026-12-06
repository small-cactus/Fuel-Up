"""Run with Pillow installed when changing the bundled station wordmarks."""
from pathlib import Path
import unittest

from PIL import Image, ImageChops, ImageFilter, ImageOps


BUNDLE = (Path(__file__).resolve().parents[1] / "modules/fuel-up-map-kit-routing"
          / "ios/Resources/StationWordmarks")


class StationWordmarkArtworkTest(unittest.TestCase):
    def test_all_stickers_have_clear_margins_and_a_white_cut_edge(self):
        assets = sorted(BUNDLE.glob("wordmark-*.png"))
        self.assertTrue(assets)
        for path in assets:
            with self.subTest(asset=path.name), Image.open(path) as sticker:
                self.assertEqual(sticker.mode, "RGBA")
                mask = sticker.getchannel("A").point(lambda v: 255 if v >= 128 else 0)
                bounds = mask.getbbox()
                self.assertIsNotNone(bounds)
                left, top, right, bottom = bounds
                self.assertGreaterEqual(min(left, top, sticker.width - right, sticker.height - bottom), 1)
                for x in (0, sticker.width - 1):
                    for y in (0, sticker.height - 1):
                        self.assertEqual(sticker.getpixel((x, y))[3], 0)
                # Inspect the one-pixel rim just inside the visible silhouette.
                rim = ImageChops.subtract(mask, mask.filter(ImageFilter.MinFilter(3)))
                r, g, b = sticker.convert("RGB").split()
                values = ImageChops.darker(ImageChops.darker(r, g), b).histogram(mask=rim)
                self.assertGreater(sum(values[240:]) / sum(values), 0.85)

    def test_logo_ink_centers_agree_with_the_card_center(self):
        def vertical_center(mask):
            pixels = mask.tobytes()
            rows = [sum(pixels[i:i + mask.width]) for i in range(0, len(pixels), mask.width)]
            return sum((y + 0.5) * mass for y, mass in enumerate(rows)) / sum(rows)

        for path in BUNDLE.glob("wordmark-*.png"):
            with self.subTest(asset=path.name), Image.open(path) as sticker:
                self.assertEqual(sticker.size, (368, 128))
                red, green, blue, alpha = sticker.split()
                contrast = ImageOps.invert(ImageChops.darker(red, ImageChops.darker(green, blue)))
                ink = ImageChops.multiply(alpha, contrast.point(lambda value: min(255, 5 * value)))
                self.assertIsNotNone(ink.getbbox())
                # One source pixel equals a quarter point at the default card size.
                self.assertAlmostEqual(vertical_center(ink), sticker.height / 2, delta=1)
                self.assertAlmostEqual(vertical_center(ink.transpose(Image.Transpose.TRANSPOSE)),
                                       sticker.width / 2, delta=1)
