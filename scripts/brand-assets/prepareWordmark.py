"""Make the transparent, white-edged PNG used on a map station card. Requires Pillow, NumPy and SciPy."""
import argparse
import math

import numpy as np
from scipy import ndimage
from PIL import Image, ImageChops, ImageDraw, ImageOps

# Supersample the die-cut edge. A 3x display at the maximum 2x card scale
# requires six source pixels per point of the default-size card.
SCALE = 12
INK_WIDTH = 118
INK_HEIGHT = 24
OUTLINE = 1.5
DARK_OUTLINE_POINTS = 0.625  # half the typical fitted light rim, measured on the card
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


def remove_source_rim(image):
    """Clear white trim adjoining transparency, including the inside of letters."""
    rgba = np.asarray(image)
    clear = rgba[:, :, 3] < 16
    white = rgba[:, :, :3].min(axis=2) >= 244
    # A transparent hole and the exterior are equally valid backgrounds. White
    # brand details enclosed by opaque color are unreachable from either.
    trim = ndimage.binary_propagation(clear, mask=clear | white)
    image.putalpha(Image.fromarray(np.where(trim, 0, rgba[:, :, 3]).astype(np.uint8)))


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


def align_sticker(sticker, pixels_per_point=OUTPUT_SCALE, *, make_alpha=None):
    """Balance visible size and center of the lettering while retaining the whole sticker."""
    bounds = sticker.getchannel("A").getbbox()
    if bounds is None:
        raise ValueError("Empty wordmark sticker")
    sticker = sticker.crop(bounds)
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
    if make_alpha is None:
        return trim_horizontal_padding(canvas)
    # Both variants share the same fitted lettering. Resize the alpha separately
    # so Lanczos filtering at a clear edge cannot tint or move the brand ink.
    left, _, right, _ = canvas.getchannel("A").getbbox()
    crop = (left - 1, 0, right + 1, height)
    paper = Image.new("RGB", canvas.size, "white")
    paper.paste(canvas, mask=canvas.getchannel("A"))
    # Stroke widths are specified in finished card points. Compute the source
    # radius only after the shared optical fit and any final size correction.
    final_scale = sticker.height / (bounds[3] - bounds[1])
    variant = make_alpha(final_scale).crop(bounds)
    for size in sizes:
        variant = variant.resize(size, Image.Resampling.LANCZOS)
    alpha = Image.new("L", canvas.size)
    alpha.paste(variant, origin)
    # Undo compositing on white with the new alpha. The minimum alpha is the
    # amount of ink required to reproduce the original color over white.
    ink = 255 - np.asarray(paper.crop(crop), dtype=np.int32)
    opacity = np.maximum(np.asarray(alpha.crop(crop)), ink.max(axis=2))
    divisor = np.maximum(opacity, 1)[:, :, None]
    rgb = 255 - (ink * 255 + divisor // 2) // divisor
    return Image.fromarray(np.dstack((rgb, opacity)).astype(np.uint8))


def gap_outline_limit(silhouette, *, dark_radius=None):
    """Find facing ink edges and their local clearance along both sides of a gap."""
    empty = np.asarray(silhouette) == 0
    distance, nearest = ndimage.distance_transform_edt(empty, return_indices=True)
    y, x = np.ogrid[:empty.shape[0], :empty.shape[1]]
    dy, dx = nearest[0] - y, nearest[1] - x
    components, _ = ndimage.label(~empty)
    nearest_component = components[tuple(nearest)]
    centerline = np.zeros(empty.shape, dtype=bool)
    separates_shapes = np.zeros(empty.shape, dtype=bool)
    neighbors = [(np.s_[:-1, :], np.s_[1:, :]), (np.s_[:, :-1], np.s_[:, 1:])]
    for lo, hi in neighbors:
        # Neighboring background pixels on opposite sides of the gap's center
        # have nearest ink in opposing directions. Ordinary outside edges don't.
        dot = dy[lo] * dy[hi] + dx[lo] * dx[hi]
        facing = (dot < -0.2 * distance[lo] * distance[hi]) & empty[lo] & empty[hi]
        separate = facing & (nearest_component[lo] != nearest_component[hi])
        separates_shapes[lo] |= separate
        separates_shapes[hi] |= separate
        centerline[lo] |= facing
        centerline[hi] |= facing
    if not centerline.any():
        if dark_radius is not None:
            return distance - 0.5, dark_radius, False
        return None
    to_center, center = ndimage.distance_transform_edt(~centerline, return_indices=True)
    if dark_radius is not None:
        # Keep both banks parallel whenever the full stroke fits. Only reserve
        # a clear channel where the two strokes would nearly meet. The center
        # of an open letter and the space between letters follow the same rule.
        half_gap = distance[tuple(center)] - 0.5
        clearance = np.minimum(half_gap / 2, dark_radius * 0.65)
        width = np.minimum(dark_radius, half_gap - clearance + to_center)
        # Distinguish lettering channels from shallow sawteeth along an exposed
        # edge. A real notch has ink on both sides extending beyond its mouth.
        channels, count = ndimage.label(centerline & (distance <= dark_radius * 3),
                                        structure=np.ones((3, 3), dtype=bool))
        deep = np.zeros(count + 1, dtype=bool)
        for label, bounds in enumerate(ndimage.find_objects(channels), 1):
            deep[label] = max(axis.stop - axis.start for axis in bounds) > 2 * dark_radius
        enclosed = ndimage.binary_fill_holes(~empty) & empty
        protected = separates_shapes | enclosed | deep[channels]
        return distance - 0.5, width, protected[tuple(center)]
    # Ink-to-pixel plus pixel-to-center estimates the local half-gap. Each
    # bank gets at most half that distance in the original light artwork.
    width = (distance + to_center) * 0.5
    # Give fine details a printable edge, with a smaller minimum between
    # disconnected shapes so neighboring letters remain distinguishable.
    minimum = np.where(separates_shapes[tuple(center)], SCALE / 3, SCALE / 2)
    return distance, np.maximum(width, minimum)


def smooth_dark_outline(silhouette, stroke):
    """Smooth the geometry of the cut before rasterizing a crisp alpha edge."""
    outside, width, protected = gap_outline_limit(silhouette, dark_radius=stroke)
    inside = np.asarray(silhouette) > 0
    depth = ndimage.distance_transform_edt(inside)
    signed = np.where(inside, 0.5 - depth, outside)
    # Positive values are inside the proposed sticker. Filtering this signed
    # distance field rounds staircase corners and abrupt changes between facing
    # strokes without blurring the output alpha or the colored source artwork.
    field = width - signed
    smooth = ndimage.gaussian_filter(field, sigma=stroke * 0.85, mode="nearest")
    # Isotropic smoothing alone can seal narrow gaps from opposite sides.
    # Retain the clear center there, but allow exposed scallops to round off.
    envelope = field + np.clip(field + 0.5, 0, stroke)
    smooth = np.where(protected, np.minimum(smooth, envelope), smooth)
    return Image.fromarray(np.uint8(np.rint(np.clip(smooth + 0.5, 0, 1) * 255)))


def counter_windows(image, points, radius, dark):
    """Locate reviewed white matte inside letters before drawing the sticker edge."""
    r, g, b, a = image.split()
    white = ImageChops.darker(r, ImageChops.darker(g, b)).point(lambda v: 255 if v >= 210 else 0)
    white = ImageChops.multiply(white, a.point(lambda v: 255 if v >= 128 else 0))
    windows = Image.new("L", image.size)
    protected = Image.new("L", image.size)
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
        windows.paste(region, box)
        # The printable minimum must never paint over a reviewed opening.
        # Inset at most halfway through its area, even in tiny lettering.
        inside = np.pad(np.asarray(region) > 0, 1)
        depth = ndimage.distance_transform_edt(inside)[1:-1, 1:-1]
        inset = min(radius, np.median(depth[depth > 0]))
        core = (depth > 0) & (depth >= inset * (0.5 if dark else 1))
        protected.paste(Image.fromarray(core.astype(np.uint8) * 255), box)
    return windows, protected


def prepare(image, *, white_matte=False, dark=False, counter_points=(), dark_remove_white_rim=False):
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

    def outlined(mask):
        sticker = Image.new("RGBA", ink.size, "white")
        sticker.putalpha(mask)
        sticker.alpha_composite(ink)
        return sticker

    # Keep the optical fit independent of theme and interior cutouts.
    reference_mask = expand_silhouette(silhouette, radius)
    if counter_points:
        def fit_window(window):
            window = window.crop(bounds).resize(image.size, Image.Resampling.LANCZOS)
            return ImageOps.expand(window, border=2 * SCALE)

        windows, core = counter_windows(source, counter_points, radius / ratio, dark)
        windows, core = fit_window(windows), fit_window(core)
        ink.putalpha(ImageChops.subtract(ink.getchannel("A"), windows))
        silhouette = ink.getchannel("A").point(lambda v: 255 if v >= 96 else 0)

    reference = outlined(reference_mask)
    if dark and dark_remove_white_rim:
        # Some publishers supply a pre-outlined wordmark. Remove only its
        # white trim, including the rim of any existing transparent openings.
        remove_source_rim(ink)
        silhouette = ink.getchannel("A").point(lambda v: 255 if v >= 96 else 0)

    def outline_alpha(final_scale):
        if dark:
            stroke = DARK_OUTLINE_POINTS * OUTPUT_SCALE / final_scale
            mask = smooth_dark_outline(silhouette, stroke)
        else:
            mask = expand_silhouette(silhouette, radius)
            limit = gap_outline_limit(silhouette)
            if limit is not None:
                distance, width = limit
                mask = Image.fromarray(np.where(distance <= width, np.asarray(mask), 0).astype(np.uint8))
        if counter_points:
            mask = ImageChops.subtract(mask, core)
        return ImageChops.lighter(mask, ink.getchannel("A"))

    return align_sticker(reference, pixels_per_point=SCALE, make_alpha=outline_alpha)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("input")
    parser.add_argument("output")
    parser.add_argument("--white-matte", action="store_true", help="Remove exterior white padding in partially transparent artwork")
    parser.add_argument("--dark-output", help="Also export a matching sticker with a half-width white outline")
    parser.add_argument("--dark-remove-white-rim", action="store_true",
                        help="Replace an existing exterior white border in the dark appearance")
    parser.add_argument("--counter", nargs=2, type=float, action="append", default=[], metavar=("X", "Y"),
                        help="Clear the white letter counter at this fractional position in the source")
    args = parser.parse_args()
    with Image.open(args.input) as original:
        options = dict(white_matte=args.white_matte, counter_points=args.counter)
        prepare(original, **options).save(args.output, optimize=True)
        if args.dark_output:
            prepare(original, dark=True, dark_remove_white_rim=args.dark_remove_white_rim, **options).save(args.dark_output, format="WEBP", lossless=True)
