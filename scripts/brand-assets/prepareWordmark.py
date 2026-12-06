"""Trim a reviewed raster wordmark for the station card. Requires Pillow."""
import argparse
from PIL import Image, ImageChops, ImageDraw, ImageOps


def prepare(image, *, white_matte=False, reverse=False):
    image = image.convert("RGBA")
    alpha = image.getchannel("A")
    if white_matte or alpha.getextrema()[0] == 255:
        white = Image.new("RGB", image.size, "white")
        white.paste(image, mask=alpha)
        # Flood only the outer white field. Keep enclosed white lettering and counters.
        near_white = ImageChops.darker(ImageChops.darker(*white.split()[:2]), white.getchannel("B"))
        mask = ImageOps.expand(near_white.point(lambda value: 255 if value >= 244 else 0), 1, fill=255)
        ImageDraw.floodfill(mask, (0, 0), 128)
        exterior = mask.crop((1, 1, mask.width - 1, mask.height - 1)).point(lambda value: 255 if value == 128 else 0)
        image.putalpha(ImageChops.subtract(alpha, exterior))
    bounds = image.getchannel("A").point(lambda value: 255 if value > 16 else 0).getbbox()
    if not bounds:
        raise ValueError("No visible lettering found")
    image = image.crop(bounds)
    # A white reverse wordmark needs a contrasting field on a light glass card.
    if reverse:
        field = Image.new("RGBA", (image.width + 6, image.height + 6), "#263343")
        field.alpha_composite(image, (3, 3))
        image = field
    image.thumbnail((708, 144), Image.Resampling.LANCZOS)
    image.info.clear()
    return image


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("input")
    parser.add_argument("output")
    parser.add_argument("--white-matte", action="store_true", help="Trim white padding in partially transparent source artwork")
    parser.add_argument("--reverse", action="store_true", help="Give light lettering a contrasting background")
    args = parser.parse_args()
    with Image.open(args.input) as original:
        prepare(original, white_matte=args.white_matte, reverse=args.reverse).save(args.output, optimize=True)
