"""Fit publisher-supplied dark artwork into the card geometry of a light wordmark."""
import argparse

from PIL import Image, ImageChops, ImageOps


def fit_dark_wordmark(source, light):
    red, green, blue, alpha = light.convert("RGBA").split()
    # The light sticker's white trim is outside the footprint of the original ink.
    contrast = ImageOps.invert(ImageChops.darker(red, ImageChops.darker(green, blue)))
    ink = ImageChops.multiply(alpha, contrast).point(lambda value: 255 if value >= 40 else 0)
    bounds = ink.getbbox()
    source = source.convert("RGBA")
    visible = source.getchannel("A").getbbox()
    if bounds is None or visible is None:
        raise ValueError("Both wordmarks must have visible artwork")

    left, top, right, bottom = bounds
    source = source.crop(visible)
    scale = min((right - left) / source.width, (bottom - top) / source.height)
    size = (max(1, round(source.width * scale)), max(1, round(source.height * scale)))
    artwork = source.resize(size, Image.Resampling.LANCZOS)
    canvas = Image.new("RGBA", light.size)
    canvas.paste(artwork, ((left + right - artwork.width) // 2, (top + bottom - artwork.height) // 2))
    return canvas


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("source", help="Transparent dark-background artwork")
    parser.add_argument("light", help="Bundled light wordmark PNG for the same station")
    parser.add_argument("output", help="Destination dark wordmark WebP")
    args = parser.parse_args()
    with Image.open(args.source) as source, Image.open(args.light) as light:
        fit_dark_wordmark(source, light).save(args.output, format="WEBP", lossless=True)
