"""Make the transparent, white-edged PNG used on a map station card. Requires Pillow."""
import argparse
import math
from PIL import Image, ImageChops, ImageDraw, ImageFilter, ImageOps

# Supersample the die-cut edge. A 3x display at the maximum 2x card scale
# requires six source pixels per point of the default-size card.
SCALE = 12
INK_WIDTH = 118
INK_HEIGHT = 24
OUTLINE = 1.5
OUTPUT_SCALE = 6
SLOT_WIDTH = 92
SLOT_HEIGHT = 36
TARGET_OPTICAL_SIZE = 23  # points, near the median of the US station artwork


def clear_white_matte(image):
    """Remove only the border-connected white field of a scanned logo."""
    alpha = image.getchannel("A")
    rgb = Image.new("RGB", image.size, "white")
    rgb.paste(image, mask=alpha)
    red, green, blue = rgb.split()
    near_white = ImageChops.darker(ImageChops.darker(red, green), blue)
    mask = ImageOps.expand(near_white.point(lambda v: 255 if v >= 244 else 0), 1, fill=255)
    ImageDraw.floodfill(mask, (0, 0), 128)
    exterior = mask.crop((1, 1, mask.width - 1, mask.height - 1))
    image.putalpha(ImageChops.subtract(alpha, exterior.point(lambda v: 255 if v == 128 else 0)))


def expand_silhouette(alpha, radius):
    """Dilate alpha with a round brush, including slender or disconnected letters."""
    spans = [alpha]
    for x in range(1, radius + 1):
        sides = ImageChops.lighter(ImageChops.offset(alpha, x, 0), ImageChops.offset(alpha, -x, 0))
        spans.append(ImageChops.lighter(spans[-1], sides))
    result = spans[radius]
    for y in range(1, radius + 1):
        span = spans[math.isqrt(radius * radius - y * y)]
        result = ImageChops.lighter(result, ImageChops.offset(span, 0, y))
        result = ImageChops.lighter(result, ImageChops.offset(span, 0, -y))
    return result


def ink_measurements(image, pixels_per_point=OUTPUT_SCALE):
    red, green, blue, alpha = image.split()
    contrast = ImageOps.invert(ImageChops.darker(red, ImageChops.darker(green, blue)))
    ink = ImageChops.multiply(alpha, contrast.point(lambda v: min(255, v * 5)))
    if not ink.getbbox():
        ink = alpha

    def axis(mask):
        pixels = mask.tobytes()
        masses = [sum(pixels[i:i + mask.width]) for i in range(0, len(pixels), mask.width)]
        total = sum(masses)
        center = sum((i + 0.5) * mass for i, mass in enumerate(masses)) / total
        # Measure the body of the lettering; stray dots and tiny taglines should
        # affect the fit and centering without setting the apparent size.
        cumulative = 0
        low = high = 0
        for i, mass in enumerate(masses):
            if cumulative < 0.04 * total <= cumulative + mass:
                low = i
            if cumulative < 0.96 * total <= cumulative + mass:
                high = i
                break
            cumulative += mass
        return center, (high - low + 1) / pixels_per_point

    x, width = axis(ink.transpose(Image.Transpose.TRANSPOSE))
    y, height = axis(ink)
    ink_area = sum(ink.tobytes()) / (255 * pixels_per_point ** 2)
    # A weighted geometric mean of three lengths: ink-area diameter (40%),
    # occupied-box diameter (30%), and lettering height (30%).
    optical_size = math.sqrt(ink_area) ** 0.4 * math.sqrt(width * height) ** 0.3 * height ** 0.3
    return x, y, optical_size


def trim_horizontal_padding(sticker):
    # Keep the complete antialiased outline and the existing vertical alignment.
    left, _, right, _ = sticker.getchannel("A").getbbox()
    return sticker.crop((left - 1, 0, right + 1, sticker.height))


def align_sticker(sticker, pixels_per_point=OUTPUT_SCALE, *, variant=None):
    """Balance visible size and center of the lettering while retaining the whole sticker."""
    bounds = sticker.getchannel("A").getbbox()
    if bounds is None:
        raise ValueError("Empty wordmark sticker")
    sticker = sticker.crop(bounds)
    if variant is not None:
        variant = variant.crop(bounds)
    x, y, optical_size = ink_measurements(sticker, pixels_per_point)
    width, height = SLOT_WIDTH * OUTPUT_SCALE, SLOT_HEIGHT * OUTPUT_SCALE
    # Limit optical corrections to protect fine type and compact emblems. The
    # full asymmetric silhouette must still fit on both sides of its center.
    desired = max(0.78, min(1.38, TARGET_OPTICAL_SIZE / optical_size))

    def fit_scale(image, cx, cy):
        return min((width / 2 - 2) / max(cx, image.width - cx),
                   (height / 2 - 2) / max(cy, image.height - cy))

    scale = min(desired * OUTPUT_SCALE / pixels_per_point, fit_scale(sticker, x, y))
    sizes = []
    size = tuple(max(1, round(d * scale)) for d in sticker.size)
    if size != sticker.size:
        sizes.append(size)
        sticker = sticker.resize(size, Image.Resampling.LANCZOS)
    # Use output pixels when placing the optically fitted lettering.
    x, y, _ = ink_measurements(sticker)
    # Thin type can shift the ink center during reduction. Refit when that
    # shift would move the outline outside the slot.
    if max(x, sticker.width - x) > width / 2 - 1 or max(y, sticker.height - y) > height / 2 - 1:
        correction = fit_scale(sticker, x, y)
        sticker = sticker.resize(tuple(max(1, math.floor(d * correction)) for d in sticker.size),
                                 Image.Resampling.LANCZOS)
        sizes.append(sticker.size)
        x, y, _ = ink_measurements(sticker)
    canvas = Image.new("RGBA", (width, height))
    origin = (round(width / 2 - x), round(height / 2 - y))
    canvas.paste(sticker, origin)
    if variant is None:
        return trim_horizontal_padding(canvas)
    # Use the light sticker's fit, origin and crop for both appearances so that
    # switching themes changes only the outline, including spacing to the rating.
    left, _, right, _ = canvas.getchannel("A").getbbox()
    for size in sizes:
        variant = variant.resize(size, Image.Resampling.LANCZOS)
    canvas = Image.new("RGBA", (width, height))
    canvas.paste(variant, origin)
    return canvas.crop((left - 1, 0, right + 1, height))


def counter_windows(image, points, outline_radius, dark):
    """Open only the white source regions identified inside reviewed letters."""
    r, g, b, a = image.split()
    white = ImageChops.darker(r, ImageChops.darker(g, b)).point(lambda v: 255 if v >= 210 else 0)
    white = ImageChops.multiply(white, a.point(lambda v: 255 if v >= 128 else 0))
    windows = Image.new("L", image.size)
    for x, y in points:
        if not (0 <= x < 1 and 0 <= y < 1):
            raise ValueError("Counter coordinates must be fractions in [0, 1)")
        seed = (int(x * image.width), int(y * image.height))
        if white.getpixel(seed) != 255:
            raise ValueError(f"Counter seed {x}, {y} must lie inside opaque white source artwork")
        ImageDraw.floodfill(white, seed, 128)
        region = white.point(lambda v: 255 if v == 128 else 0)
        box = region.getbbox()
        if box[0] == 0 or box[1] == 0 or box[2] == image.width or box[3] == image.height:
            raise ValueError("Counter seed reached the image border")
        region = region.crop(box)
        white.paste(0, box, region)
        # Inset the cutout to leave the sticker edge inside each letter too.
        # Small counters must keep at least half their original opening.
        window = ImageOps.expand(region, border=1)
        min_area = window.histogram()[255] / 2
        inset_steps = 0
        for _ in range(round(outline_radius)):
            inset = window.filter(ImageFilter.MinFilter(3))
            if inset.histogram()[255] < min_area:
                break
            window = inset
            inset_steps += 1
        if dark:
            # The full-width inset above establishes the per-letter limit. Dark
            # artwork uses half that inset, just as on the exterior silhouette.
            window = ImageOps.expand(region, border=1)
            for _ in range(inset_steps // 2):
                window = window.filter(ImageFilter.MinFilter(3))
        windows.paste(window.crop((1, 1, window.width - 1, window.height - 1)), box)
    return windows


def prepare(image, *, white_matte=False, dark=False, counter_points=()):
    image = image.convert("RGBA")
    if white_matte or image.getchannel("A").getextrema()[0] == 255:
        clear_white_matte(image)
    bounds = image.getchannel("A").point(lambda v: 255 if v > 16 else 0).getbbox()
    if bounds is None:
        raise ValueError("No visible lettering found")
    source = image
    image = image.crop(bounds)
    if image.getchannel("A").getextrema()[0] == 255:
        raise ValueError("Remove the source background before outlining the lettering")
    ratio = SCALE * min(INK_WIDTH / image.width, INK_HEIGHT / image.height)
    image = image.resize(tuple(max(1, round(d * ratio)) for d in image.size), Image.Resampling.LANCZOS)
    radius = round(OUTLINE * SCALE)
    # Two points of inset leave transparent pixels outside the antialiased outline.
    ink = ImageOps.expand(image, border=2 * SCALE, fill=(0, 0, 0, 0))
    silhouette = ink.getchannel("A").point(lambda v: 255 if v >= 96 else 0)

    def outlined(edge_radius):
        sticker = Image.new("RGBA", ink.size, "white")
        sticker.putalpha(expand_silhouette(silhouette, edge_radius))
        sticker.alpha_composite(ink)
        return sticker

    reference = outlined(radius)
    if not dark and not counter_points:
        return align_sticker(reference, pixels_per_point=SCALE)
    variant = outlined(radius // 2) if dark else reference.copy()
    if counter_points:
        windows = counter_windows(source, counter_points, radius / ratio, dark)
        windows = windows.crop(bounds).resize(image.size, Image.Resampling.LANCZOS)
        windows = ImageOps.expand(windows, border=2 * SCALE)
        variant.putalpha(ImageChops.subtract(variant.getchannel("A"), windows))
    return align_sticker(reference, pixels_per_point=SCALE, variant=variant)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("input")
    parser.add_argument("output")
    parser.add_argument("--white-matte", action="store_true", help="Remove exterior white padding in partially transparent artwork")
    parser.add_argument("--dark-output", help="Also export a matching sticker with a half-width white outline")
    parser.add_argument("--counter", nargs=2, type=float, action="append", default=[], metavar=("X", "Y"),
                        help="Clear the white letter counter at this fractional position in the source")
    args = parser.parse_args()
    with Image.open(args.input) as original:
        prepare(original, white_matte=args.white_matte, counter_points=args.counter).save(args.output, optimize=True)
        if args.dark_output:
            prepare(original, white_matte=args.white_matte, dark=True, counter_points=args.counter).save(args.dark_output, format="WEBP", lossless=True)
