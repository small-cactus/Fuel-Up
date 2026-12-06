"""Run with Pillow installed when changing the bundled station wordmarks."""
from pathlib import Path
import unittest

from PIL import Image, ImageChops, ImageFilter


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
