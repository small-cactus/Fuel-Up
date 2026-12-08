"""Run with Pillow, NumPy and SciPy installed when changing the bundled station wordmarks."""
import hashlib
import json
from itertools import groupby
from pathlib import Path
import sys
import statistics
import unittest

import numpy as np
from PIL import Image, ImageChops, ImageDraw, ImageFilter, ImageOps


REPO = Path(__file__).resolve().parents[1]
BUNDLE = (REPO / "modules/fuel-up-map-kit-routing"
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

    def test_logo_width_hugs_the_sticker_and_ink_stays_vertically_centered(self):
        def vertical_center(mask):
            pixels = mask.tobytes()
            rows = [sum(pixels[i:i + mask.width]) for i in range(0, len(pixels), mask.width)]
            return sum((y + 0.5) * mass for y, mass in enumerate(rows)) / sum(rows)

        for path in BUNDLE.glob("wordmark-*.png"):
            with self.subTest(asset=path.name), Image.open(path) as sticker:
                self.assertEqual(sticker.height, 36 * 2 * 3)  # 2x card scale on a 3x display
                red, green, blue, alpha = sticker.split()
                left, _, right, _ = alpha.getbbox()
                self.assertEqual((left, sticker.width - right), (1, 1))
                contrast = ImageOps.invert(ImageChops.darker(red, ImageChops.darker(green, blue)))
                ink = ImageChops.multiply(alpha, contrast.point(lambda value: min(255, 5 * value)))
                self.assertIsNotNone(ink.getbbox())
                # One source pixel equals a sixth of a point at the default card size.
                self.assertAlmostEqual(vertical_center(ink), sticker.height / 2, delta=1)

    def test_dark_artwork_preserves_layout_and_uses_the_reviewed_variant_or_sticker(self):
        variants = json.loads((REPO / "docs/ui/brand-assets/dark-wordmark-sources.json").read_text())
        self.assertLessEqual(set(variants), set(json.loads((REPO / "assets/station-wordmarks.json").read_text())))
        dark_dir = BUNDLE.with_name("StationWordmarksDark")
        expected = {"dark-" + p.stem + ".webp" for p in BUNDLE.glob("wordmark-*.png")}
        self.assertEqual({p.name for p in dark_dir.glob("*.webp")}, expected)
        for path in BUNDLE.glob("wordmark-*.png"):
            dark_path = dark_dir / ("dark-" + path.stem + ".webp")
            master = REPO / "docs/ui/brand-assets/dark-color-masters" / dark_path.name
            original = master if master.exists() else dark_path
            with self.subTest(asset=path.name), Image.open(path) as light, Image.open(original) as dark:
                self.assertEqual(dark.size, light.size)
                brand = path.stem.removeprefix("wordmark-")
                if brand in variants:
                    self.assertEqual(hashlib.sha256(original.read_bytes()).hexdigest(), variants[brand]["sha256"])
                    visible = dark.getchannel("A").point(lambda a: 255 if a >= 128 else 0)
                    left, top, right, bottom = visible.getbbox()
                    self.assertGreater(min(left, top, dark.width - right, dark.height - bottom), 0)
                    continue
                light_coverage = sum(light.getchannel("A").tobytes())
                self.assertLess(sum(dark.getchannel("A").tobytes()), light_coverage)
                # Over white, removing a white outline should preserve the lettering.
                def on_white(sticker):
                    paper = Image.new("RGB", sticker.size, "white")
                    paper.paste(sticker, mask=sticker.getchannel("A"))
                    return paper

                diff = ImageChops.difference(on_white(light), on_white(dark))
                self.assertLess(sum(diff.tobytes()) / (light.width * light.height * 3), 0.25)

    def test_shipped_white_lettering_matches_the_chevron_cutoff_on_both_cards(self):
        sys.path.insert(0, str(REPO / "scripts/brand-assets"))
        try:
            from applyDarkWordmarkContrast import (BUNDLE, CHEVRON, DOCS, MASTERS, lettering_contrast,
                                                   qualifies, white_lettering)
        finally:
            sys.path.pop(0)
        published = json.loads((DOCS / "dark-wordmark-sources.json").read_text())
        reviews = json.loads((DOCS / "dark-lettering-colors.json").read_text())
        with Image.open(MASTERS / f"dark-wordmark-{CHEVRON}.webp") as chevron:
            cutoff = lettering_contrast(chevron, False, {})
        self.assertAlmostEqual(cutoff[0], 2.00, delta=0.02)
        self.assertAlmostEqual(cutoff[1], 2.59, delta=0.02)
        self.assertTrue(qualifies(cutoff, cutoff))
        self.assertFalse(qualifies((cutoff[0] + 0.01, cutoff[1] + 0.01), cutoff))
        self.assertTrue(qualifies((cutoff[0] + 0.01, cutoff[1] - 0.01), cutoff))

        for path in BUNDLE.glob("*.webp"):
            brand = path.stem.removeprefix("dark-wordmark-")
            master = MASTERS / path.name
            review = reviews.get(brand, {})
            with self.subTest(brand=brand), Image.open(master if master.exists() else path) as source:
                selected = qualifies(lettering_contrast(source, brand in published, review), cutoff)
                self.assertEqual(selected, master.exists())
                if selected:
                    with Image.open(path) as shipped:
                        expected = white_lettering(source, review)
                        self.assertEqual(shipped.size, source.size)
                        self.assertEqual(shipped.getchannel("A").tobytes(), expected.getchannel("A").tobytes())
                        pixels = np.asarray(shipped)
                        visible = pixels[:, :, 3] >= 128
                        self.assertGreater(visible.sum(), 0)
                        self.assertTrue(np.all(pixels[visible, :3] == 255))
                        self.assertFalse(visible[0].any() or visible[-1].any())
                        self.assertFalse(visible[:, 0].any() or visible[:, -1].any())

    def test_white_chevron_keeps_the_openings_and_removes_the_old_rim(self):
        from scipy import ndimage
        name = "dark-wordmark-q319642.webp"
        with Image.open(REPO / "docs/ui/brand-assets/dark-color-masters" / name) as original, \
                Image.open(BUNDLE.with_name("StationWordmarksDark") / name) as white:
            colored = np.asarray(original)
            alpha = np.asarray(white.getchannel("A"))
            blue = (colored[:, :, 0] < 32) & (colored[:, :, 2] > 128) & (colored[:, :, 3] >= 240)
            self.assertGreater(blue.sum(), 100)
            self.assertGreater(np.mean(alpha[blue] >= 240), 0.97)
            trim = (colored[:, :, :3].min(axis=2) >= 250) & (colored[:, :, 3] >= 240)
            self.assertGreater(trim.sum(), 100)
            self.assertGreater(np.mean(alpha[trim] < 32), 0.99)
            # The e and o each enclose one transparent counter.
            visible = alpha >= 128
            self.assertEqual(ndimage.label(visible)[1], 7)
            self.assertEqual(ndimage.label(ndimage.binary_fill_holes(visible) & ~visible)[1], 2)

    def test_reverse_artwork_fits_the_light_ink_and_keeps_its_palette_and_holes(self):
        sys.path.insert(0, str(REPO / "scripts/brand-assets"))
        try:
            from fitDarkWordmark import fit_dark_wordmark
        finally:
            sys.path.pop(0)

        light = Image.new("RGBA", (160, 100))
        draw = ImageDraw.Draw(light)
        draw.rectangle((15, 15, 144, 84), fill="white")
        draw.rectangle((20, 20, 139, 79), fill="navy")
        reverse = Image.new("RGBA", (44, 24))
        draw = ImageDraw.Draw(reverse)
        draw.rectangle((2, 2, 41, 21), fill="white")
        draw.rectangle((30, 2, 41, 21), fill="red")
        draw.rectangle((10, 7, 17, 16), fill=(0, 0, 0, 0))
        fitted = fit_dark_wordmark(reverse, light)
        self.assertEqual(fitted.size, light.size)
        self.assertEqual(fitted.getchannel("A").getbbox(), (20, 20, 140, 80))
        self.assertEqual(fitted.getpixel((30, 50)), (255, 255, 255, 255))
        self.assertEqual(fitted.getpixel((120, 50)), (255, 0, 0, 255))
        self.assertEqual(fitted.getpixel((56, 50))[3], 0)

    def test_dark_outline_is_half_width_and_keeps_original_white_inside_the_logo(self):
        sys.path.insert(0, str(REPO / "scripts/brand-assets"))
        try:
            from prepareWordmark import prepare
        finally:
            sys.path.pop(0)

        mark = Image.new("RGBA", (400, 200))
        draw = ImageDraw.Draw(mark)
        draw.rounded_rectangle((30, 30, 370, 170), radius=12, fill="#226699")
        draw.ellipse((85, 75, 135, 125), fill="white")
        light, dark = prepare(mark), prepare(mark, dark=True)

        def top_edge(image):
            pixels = [image.getpixel((image.width // 2, y)) for y in range(image.height)]
            outer = next(y for y, (_, _, _, a) in enumerate(pixels) if a >= 128)
            ink = next(y for y, (r, _, _, a) in enumerate(pixels) if a >= 128 and r < 155)
            return ink, ink - outer

        light_ink, light_edge = top_edge(light)
        dark_ink, dark_edge = top_edge(dark)
        self.assertEqual(dark_ink, light_ink)
        self.assertAlmostEqual(dark_edge, light_edge / 2, delta=0.5)
        self.assertEqual(dark.getpixel((dark.width // 4, dark.height // 2)), (255, 255, 255, 255))

    def test_fitted_dark_rim_is_uniform_across_logo_shapes_and_source_borders(self):
        sys.path.insert(0, str(REPO / "scripts/brand-assets"))
        try:
            from prepareWordmark import prepare
        finally:
            sys.path.pop(0)

        for width, border in [(80, 0), (240, 0), (1000, 0), (240, 8)]:
            with self.subTest(width=width, source_border=border):
                mark = Image.new("RGBA", (width + 32, 136))
                draw = ImageDraw.Draw(mark)
                if border:
                    draw.rounded_rectangle((16 - border, 16 - border, width + 15 + border, 119 + border),
                                           radius=10 + border, fill="white")
                draw.rounded_rectangle((16, 16, width + 15, 119), radius=10, fill="#063197")
                center = 16 + width // 2
                draw.ellipse((center - 11, 57, center + 11, 79), fill="white")
                sticker = prepare(mark, dark=True, dark_remove_white_rim=bool(border))
                line = [sticker.getpixel((sticker.width // 2, y)) for y in range(sticker.height)]
                edge = next(y for y, (_, _, _, a) in enumerate(line) if a >= 128)
                ink = next(y for y, (r, _, _, a) in enumerate(line) if r < 128 and a >= 128)
                # Six source pixels per card point. Quantization can move either edge.
                self.assertAlmostEqual(ink - edge, 0.625 * 6, delta=1)
                if border:
                    self.assertEqual(sticker.getpixel((sticker.width // 2, sticker.height // 2)),
                                     (255, 255, 255, 255))

    def test_dark_rim_keeps_full_width_on_both_faces_of_an_open_channel(self):
        sys.path.insert(0, str(REPO / "scripts/brand-assets"))
        try:
            from prepareWordmark import prepare
        finally:
            sys.path.pop(0)

        mark = Image.new("RGBA", (226, 110))
        draw = ImageDraw.Draw(mark)
        for x in (8, 118):
            draw.rounded_rectangle((x, 8, x + 99, 101), radius=8, fill="#063197")
        sticker = prepare(mark, dark=True)
        row = sticker.crop((0, sticker.height // 2, sticker.width, sticker.height // 2 + 1))
        rims = [alpha >= 128 and red >= 128 for red, _, _, alpha in (row.getpixel((x, 0)) for x in range(row.width))]
        widths = [len(list(run)) for white, run in groupby(rims) if white]
        self.assertEqual(len(widths), 4)
        self.assertLessEqual(max(widths) - min(widths), 1)
        self.assertLess(row.getpixel((row.width // 2, 0))[3], 32)

    def test_outer_and_inner_rims_match_for_clear_and_white_source_holes(self):
        sys.path.insert(0, str(REPO / "scripts/brand-assets"))
        try:
            from prepareWordmark import prepare
        finally:
            sys.path.pop(0)

        def half_coverage_crossings(samples):
            left, right = samples[:-1], samples[1:]
            edges = np.flatnonzero((left >= 0.5) != (right >= 0.5))
            return edges + (0.5 - left[edges]) / (right[edges] - left[edges])

        for radius in (8, 12, 24, 34):
            for white_source in (False, True):
                with self.subTest(radius=radius, white_source=white_source):
                    source = Image.new("RGBA", (200, 110))
                    draw = ImageDraw.Draw(source)
                    draw.rounded_rectangle((5, 5, 194, 104), 8, fill="#004a85")
                    draw.ellipse((100 - radius, 55 - radius, 100 + radius, 55 + radius),
                                 fill="white" if white_source else (0, 0, 0, 0))
                    points = [(0.5, 0.5)] if white_source else []
                    sticker = prepare(source, dark=True, counter_points=points)
                    row = np.asarray(sticker)[sticker.height // 2].astype(float) / 255
                    alpha = row[:, 3]
                    # The blue ink has zero red. This recovers its coverage
                    # separately from the white rim, even at antialiased edges.
                    ink = alpha * (1 - row[:, 0])
                    ink_edges = half_coverage_crossings(ink)
                    cut_edges = half_coverage_crossings(alpha)
                    self.assertEqual((len(ink_edges), len(cut_edges)), (4, 4))
                    widths = np.abs(ink_edges - cut_edges)
                    np.testing.assert_allclose(widths, 0.625 * 6, atol=0.6)
                    self.assertLess(np.ptp(widths), 0.6)

    def test_shallow_source_steps_produce_a_smooth_but_sharp_dark_edge(self):
        sys.path.insert(0, str(REPO / "scripts/brand-assets"))
        try:
            from prepareWordmark import prepare
        finally:
            sys.path.pop(0)

        # Mimic a scanned horizontal stroke with alternating two-pixel steps.
        mark = Image.new("RGBA", (410, 115))
        draw = ImageDraw.Draw(mark)
        for x in range(6, 404):
            top = 10 + 2 * ((x // 4) % 2)
            draw.line((x, top, x, 105), fill="#163879")
        alpha = prepare(mark, dark=True).getchannel("A")
        positions = []
        for x in range(alpha.width // 4, 3 * alpha.width // 4):
            column = [alpha.getpixel((x, y)) for y in range(alpha.height // 2)]
            # Integrated coverage gives the subpixel location of the edge.
            positions.append(sum(1 - value / 255 for value in column))
            self.assertLessEqual(sum(24 < value < 232 for value in column), 2)
        self.assertLess(statistics.pstdev(positions), 0.25)

    def test_selected_counter_opens_and_unselected_white_detail_survives(self):
        sys.path.insert(0, str(REPO / "scripts/brand-assets"))
        try:
            from prepareWordmark import prepare
        finally:
            sys.path.pop(0)

        mark = Image.new("RGBA", (200, 100))
        draw = ImageDraw.Draw(mark)
        draw.rounded_rectangle((8, 8, 192, 92), radius=8, fill="#246899")
        for x in (55, 145):
            draw.ellipse((x - 20, 30, x + 20, 70), fill="white")
        for dark in (False, True):
            baseline = prepare(mark, dark=dark)
            fixed = prepare(mark, dark=dark, counter_points=[(0.275, 0.5)])
            self.assertEqual(baseline.size, fixed.size)
            y = fixed.height // 2
            row = [fixed.getpixel((x, y)) for x in range(fixed.width)]
            self.assertEqual(row[round(fixed.width * 0.28)][3], 0)
            self.assertEqual(row[round(fixed.width * 0.72)], (255, 255, 255, 255))

    def test_inner_edges_have_a_white_rim_on_both_sides_of_a_clear_gap(self):
        sys.path.insert(0, str(REPO / "scripts/brand-assets"))
        try:
            from prepareWordmark import prepare
        finally:
            sys.path.pop(0)

        mark = Image.new("RGBA", (260, 110))
        draw = ImageDraw.Draw(mark)
        for bounds in [(6, 8, 121, 101), (138, 8, 253, 101)]:
            draw.rectangle(bounds, fill="#074e96")
        open_widths = []
        for dark in [False, True]:
            sticker = prepare(mark, dark=dark)
            center = sticker.width // 2
            row = [sticker.getpixel((x, sticker.height // 2)) for x in range(center - 24, center + 25)]
            self.assertLess(row[24][3], 16)
            for bank in [row[:24], row[25:]]:
                self.assertTrue(any(min(pixel[:3]) > 230 and pixel[3] > 128 for pixel in bank))
                self.assertTrue(any(pixel[2] - pixel[0] > 100 and pixel[3] > 240 for pixel in bank))
            open_widths.append(sum(pixel[3] < 32 for pixel in row))
        self.assertGreater(open_widths[1], open_widths[0])

    def test_marathon_preserves_letter_openings_and_separation(self):
        # Both a's, the o and all three open notches in the M must show the card.
        light = BUNDLE / "wordmark-q458363.png"
        dark = BUNDLE.with_name("StationWordmarksDark") / "dark-wordmark-q458363.webp"
        for path in [light, dark]:
            with self.subTest(asset=path.name), Image.open(path) as sticker:
                for x, y in [(0.27, 0.57), (0.46, 0.57), (0.80, 0.52),
                             (0.11, 0.38), (0.07, 0.62), (0.15, 0.62)]:
                    self.assertLess(sticker.getpixel((round(x * sticker.width), round(y * sticker.height)))[3], 16)

                # Follow the right wall of the o into the blue or reverse-white letter.
                rim = [sticker.getpixel((x, 112)) for x in range(425, 445)]
                self.assertTrue(any(min(pixel[:3]) > 240 and pixel[3] > 200 for pixel in rim))
                self.assertEqual(rim[0][3], 0)
                if path == dark:
                    self.assertEqual(rim[-1], (255, 255, 255, 255))
                else:
                    self.assertGreater(rim[-1][2] - rim[-1][0], 120)
                # Flooding one glyph must leave the next glyph untouched.
                visible = sticker.getchannel("A").point(lambda a: 255 if a >= 128 else 0)
                for x, y in [(24, 115), (120, 120), (180, 110), (225, 120),
                             (290, 116), (335, 114), (397, 110), (473, 110)]:
                    self.assertEqual(visible.getpixel((x, y)), 255)
                    ImageDraw.floodfill(visible, (x, y), 0)
                self.assertIsNone(visible.getbbox())

    def test_fas_mart_reviewed_hairline_survives_final_card_rasterization(self):
        path = BUNDLE.with_name("StationWordmarksDark") / "dark-wordmark-brand-fas-mart.webp"
        with Image.open(path) as sticker:
            # The slash in the first letter is narrower than a full sticker
            # stroke. Follow its slant through the middle of the opening.
            alpha = sticker.getchannel("A")
            for y in (89, 93, 97, 101):
                self.assertLess(alpha.crop((54, y, 64, y + 1)).getextrema()[0], 95)

    def test_lettering_has_sharp_edges_at_maximum_card_size(self):
        for path in BUNDLE.glob("wordmark-*.png"):
            with self.subTest(asset=path.name), Image.open(path) as sticker:
                # Composite on white to exclude the die-cut outline. Use the
                # darkest color channel so saturated yellow letters also count.
                paper = Image.new("RGB", sticker.size, "white")
                paper.paste(sticker, mask=sticker.getchannel("A"))
                red, green, blue = paper.split()
                ink = ImageChops.darker(red, ImageChops.darker(green, blue))
                edges = sharp = 0
                for direction in (ink, ink.transpose(Image.Transpose.TRANSPOSE)):
                    pixels = direction.tobytes()
                    for y in range(0, direction.height, 3):
                        start = y * direction.width
                        row = pixels[start:start + direction.width]
                        for x in range(4, len(row) - 5):
                            span = abs(row[x - 4] - row[x + 5])
                            if span < 145:
                                continue
                            step = abs(row[x] - row[x + 1])
                            if step <= abs(row[x - 1] - row[x]) or step < abs(row[x + 1] - row[x + 2]):
                                continue
                            if max(abs(row[x - 4] - row[x]), abs(row[x + 1] - row[x + 5])) > 0.65 * span:
                                continue
                            edges += 1
                            sharp += step * 3 >= span
                self.assertGreater(edges, 0, "No high-contrast lettering edges found")
                self.assertGreater(sharp, edges / 2, "Most lettering edges span more than three pixels")

    def test_size_matching_enlarges_light_marks_and_reduces_heavy_ones(self):
        sys.path.insert(0, str(REPO / "scripts/brand-assets"))
        try:
            from prepareWordmark import align_sticker
        finally:
            sys.path.pop(0)

        def visible_area(sticker):
            return sum(sticker.getchannel("A").tobytes()) / 255

        small = Image.new("RGBA", (96, 96), "navy")
        large = Image.new("RGBA", (300, 144), "navy")
        balanced_small = visible_area(align_sticker(small))
        balanced_large = visible_area(align_sticker(large))
        self.assertGreater(balanced_small, visible_area(small))
        self.assertLess(balanced_large, visible_area(large))
        self.assertLess(balanced_large / balanced_small, 2)
