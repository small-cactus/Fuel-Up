"""Apply the Chevron dark-card contrast cutoff to the bundled station artwork."""
import argparse
import json
import shutil
from pathlib import Path

import numpy as np
from PIL import Image
from scipy import ndimage

ROOT = Path(__file__).resolve().parents[2]
DOCS = ROOT / "docs/ui/brand-assets"
BUNDLE = ROOT / "modules/fuel-up-map-kit-routing/ios/Resources/StationWordmarksDark"
MASTERS = DOCS / "dark-color-masters"
CHEVRON = "q319642"
# Median backing pixels beside the logo in dark iPhone Home and Trends screenshots.
CARD_COLORS = ((30, 41, 56), (15, 16, 16))


def luminance(rgb):
    srgb = np.asarray(rgb, dtype=float) / 255
    linear = np.where(srgb <= 0.04045, srgb / 12.92, ((srgb + 0.055) / 1.055) ** 2.4)
    return linear @ [0.2126, 0.7152, 0.0722]


def rgb_value(color):
    return np.array(list(bytes.fromhex(color)), dtype=float)


def lettering_contrast(image, published, review):
    rgba = np.asarray(image.convert("RGBA"), dtype=float)
    rgb = rgba[:, :, :3]
    solid = rgba[:, :, 3] >= 230
    if "letterColor" in review:
        # On a badge, the surrounding sign or emblem can occupy more area than the name.
        solid &= np.max(np.abs(rgb - rgb_value(review["letterColor"])), axis=2) <= 20
    elif not published:
        solid &= rgb.min(axis=2) < 235  # omit the generated white sticker edge
    if not solid.any():
        raise ValueError("No opaque lettering samples. Review the wordmark's current colors.")
    ink = luminance(rgb[solid])
    ratios = []
    for background in CARD_COLORS:
        card = luminance(background)
        ratios.append(float(np.median((np.maximum(ink, card) + 0.05) / (np.minimum(ink, card) + 0.05))))
    return tuple(ratios)


def qualifies(scores, benchmark):
    return any(score <= cutoff for score, cutoff in zip(scores, benchmark, strict=True))


def white_lettering(image, review):
    rgba = np.asarray(image.convert("RGBA"), dtype=float)
    rgb = rgba[:, :, :3]
    alpha = rgba[:, :, 3] / 255
    if "fillColors" in review:
        # Isolate the glyphs from a fused sign, keyline or badge. Project edge
        # samples onto the transition from the nearest body of ink to its backing.
        distance = np.minimum.reduce([np.linalg.norm(rgb - rgb_value(c), axis=2)
                                      for c in review["fillColors"]])
        core = (distance <= 32) & (alpha > 0.5)
        if not core.any():
            raise ValueError("No matching ink for white fill.")
        edge_distance, nearest_ink = ndimage.distance_transform_edt(~core, return_indices=True)
        backing = (distance >= 130) | (alpha < 0.05)
        nearest_back = ndimage.distance_transform_edt(~backing, return_distances=False, return_indices=True)
        ink = rgb[tuple(nearest_ink)]
        paper = rgb[tuple(nearest_back)]
        axis = ink - paper
        coverage = np.sum((rgb - paper) * axis, axis=2) / np.maximum(np.sum(axis * axis, axis=2), 1)
        coverage = np.where(core, 1, np.where(backing | (edge_distance > 2), 0, np.clip(coverage, 0, 1)))
    else:
        # Recover antialiased ink from its mixture with the old white outline.
        # A local solid-ink reference preserves both saturated and gray letters.
        strength = 1 - rgb.min(axis=2) / 255
        nearby_ink = ndimage.maximum_filter(np.where(alpha > 0.3, strength, 0), size=7)
        coverage = np.minimum(1, strength / np.maximum(nearby_ink, 0.24))
    mask = Image.fromarray(np.rint(255 * alpha * coverage).astype("uint8"))
    white = Image.new("RGBA", image.size, "white")
    white.putalpha(mask)
    return white


def main(write):
    published = json.loads((DOCS / "dark-wordmark-sources.json").read_text())
    reviews = json.loads((DOCS / "dark-lettering-colors.json").read_text())
    brands = json.loads((ROOT / "assets/station-wordmarks.json").read_text())
    def files(brand):
        bundled = BUNDLE / f"dark-wordmark-{brand}.webp"
        master = MASTERS / bundled.name
        return bundled, master

    def score(brand, source):
        with Image.open(source) as artwork:
            return lettering_contrast(artwork, brand in published, reviews.get(brand, {}))

    bundled, master = files(CHEVRON)
    cutoff = score(CHEVRON, master if master.exists() else bundled)
    print(f"Chevron cutoff on Home {cutoff[0]:.3f}, Trends {cutoff[1]:.3f}")
    count = 0
    for brand in sorted(brands):
        bundled, master = files(brand)
        original = master if master.exists() else bundled
        if qualifies(score(brand, original), cutoff):
            count += 1
            if write:
                if not master.exists():
                    MASTERS.mkdir(exist_ok=True)
                    shutil.copyfile(bundled, master)
                with Image.open(master) as artwork:
                    white_lettering(artwork, reviews.get(brand, {})).save(bundled, lossless=True)
        elif write and master.exists():
            # If a new color treatment clears the cutoff, ship it verbatim.
            shutil.copyfile(master, bundled)
            master.unlink()
    print(f"{count} of {len(brands)} wordmarks qualify for white lettering.")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--write", action="store_true", help="Update the app assets and retain their color masters.")
    main(parser.parse_args().write)
