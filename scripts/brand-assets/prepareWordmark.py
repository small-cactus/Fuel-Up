"""Make the transparent, white-edged PNG used on a map station card. Requires Pillow."""
import argparse
import math
from PIL import Image, ImageChops, ImageDraw, ImageOps

# Match the native title bounds. Render at 6x and downsample for a smooth die-cut edge.
SCALE = 6
INK_WIDTH = 118
INK_HEIGHT = 24
OUTLINE = 1.5
OUTPUT_SCALE = 4
SLOT_WIDTH = 92
SLOT_HEIGHT = 32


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


def align_sticker(sticker):
    """Center the colored ink on a shared 4x canvas while retaining the entire cut edge."""
    alpha = sticker.getchannel("A")
    bounds = alpha.point(lambda v: 255 if v >= 1 else 0).getbbox()
    if bounds is None:
        raise ValueError("Empty wordmark sticker")
    sticker = sticker.crop(bounds)
    def ink_center(image):
        red, green, blue, alpha = image.split()
        # Saturated yellow and near-black type have equal weight. White edging has none.
        contrast = ImageOps.invert(ImageChops.darker(red, ImageChops.darker(green, blue)))
        ink = ImageChops.multiply(alpha, contrast.point(lambda v: min(255, v * 5)))
        if not ink.getbbox():
            ink = alpha

        def row_center(mask):
            pixels = mask.tobytes()
            rows = [sum(pixels[i:i + mask.width]) for i in range(0, len(pixels), mask.width)]
            return sum((i + 0.5) * weight for i, weight in enumerate(rows)) / sum(rows)

        return row_center(ink.transpose(Image.Transpose.TRANSPOSE)), row_center(ink)

    x, y = ink_center(sticker)
    width, height = SLOT_WIDTH * OUTPUT_SCALE, SLOT_HEIGHT * OUTPUT_SCALE
    # Fit both sides of an asymmetric mark without moving its optical center.
    scale = min(1, (width / 2 - 2) / max(x, sticker.width - x),
                (height / 2 - 2) / max(y, sticker.height - y))
    size = tuple(max(1, round(d * scale)) for d in sticker.size)
    if size != sticker.size:
        sticker = sticker.resize(size, Image.Resampling.LANCZOS)
        # Downsampling changes small letters and the relative weight of fine print.
        x, y = ink_center(sticker)
    canvas = Image.new("RGBA", (width, height))
    canvas.paste(sticker, (round(width / 2 - x), round(height / 2 - y)))
    return canvas


def prepare(image, *, white_matte=False):
    image = image.convert("RGBA")
    if white_matte or image.getchannel("A").getextrema()[0] == 255:
        clear_white_matte(image)
    bounds = image.getchannel("A").point(lambda v: 255 if v > 16 else 0).getbbox()
    if bounds is None:
        raise ValueError("No visible lettering found")
    image = image.crop(bounds)
    if image.getchannel("A").getextrema()[0] == 255:
        raise ValueError("Remove the source background before outlining the lettering")
    ratio = SCALE * min(INK_WIDTH / image.width, INK_HEIGHT / image.height)
    image = image.resize(tuple(max(1, round(d * ratio)) for d in image.size), Image.Resampling.LANCZOS)
    radius = round(OUTLINE * SCALE)
    # Two points of inset leave transparent pixels outside the antialiased outline.
    ink = ImageOps.expand(image, border=2 * SCALE, fill=(0, 0, 0, 0))
    sticker = Image.new("RGBA", ink.size, "white")
    silhouette = ink.getchannel("A").point(lambda v: 255 if v >= 96 else 0)
    sticker.putalpha(expand_silhouette(silhouette, radius))
    sticker.alpha_composite(ink)
    sticker.info.clear()
    size = tuple(round(d * OUTPUT_SCALE / SCALE) for d in sticker.size)
    return align_sticker(sticker.resize(size, Image.Resampling.LANCZOS))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("input")
    parser.add_argument("output")
    parser.add_argument("--white-matte", action="store_true", help="Remove exterior white padding in partially transparent artwork")
    args = parser.parse_args()
    with Image.open(args.input) as original:
        prepare(original, white_matte=args.white_matte).save(args.output, optimize=True)
