"""Render the 1.0.6 App Store gallery from full-resolution build 67 captures on macOS."""
from pathlib import Path

from PIL import Image, ImageDraw, ImageFilter, ImageFont

ROOT = Path(__file__).resolve().parent
SIZES = {
    "iphone-large": (1320, 2868),
    "iphone-medium": (1206, 2622),
    "iphone-compact": (1080, 2340),
    "ipad": (2064, 2752),
}
# Light and dark art direction follows the screen, with extra room for the
# full map on slides 1 and 3 and a closer view of the content on slides 2 and 4.
SLIDES = [
    ("01-nearby", ("Find cheaper gas", "near you."), "Compare reported prices and drive times.",
     "#063F34", "#227654", "#FFFFFF", "#D3F693", False),
    ("02-trends", ("See how gas", "prices change."), "Explore local and national trends.",
     "#E4F3F0", "#BDE6D9", "#112E29", "#176C51", True),
    ("03-e85", ("Find E85", "on the map."), "Yellow pins mark stations with flex fuel.",
     "#FFDE83", "#F5C563", "#282415", "#604517", False),
    ("04-brands", ("Your brands.", "Your memberships."), "Choose the stations you prefer.",
     "#ECE7FC", "#D7CDF4", "#2D2345", "#66479A", True),
]
FONT = "/System/Library/Fonts/HelveticaNeue.ttc"


def render(kind, size, slide):
    key, lines, caption, background, glow, ink, accent, close = slide
    w, h = size
    tablet = kind == "ipad"
    unit = w / (2064 if tablet else 1320)

    def px(n):
        return round(n * unit)

    # A low-frequency wash keeps the map and headlines legible at search-result size.
    gradient = Image.linear_gradient("L").resize((1, h))
    canvas = Image.composite(Image.new("RGB", (w, h), glow), Image.new("RGB", (w, h), background),
                             gradient.resize((w, h)))
    draw = ImageDraw.Draw(canvas)
    font_size = px(148 if tablet else 131)
    while True:
        title = ImageFont.truetype(FONT, font_size, index=1)
        if max(draw.textlength(line, font=title) for line in lines) <= w * 0.9:
            break
        font_size -= 1
    top = px(58 if tablet else 74)
    line_step = round(font_size * 1.00)
    for i, (line, color) in enumerate(zip(lines, (ink, accent))):
        draw.text((w / 2, top + i * line_step), line, anchor="mt", font=title, fill=color)
    caption_font = ImageFont.truetype(FONT, px(55 if tablet else 48), index=0)
    caption_y = top + line_step + font_size + px(15)
    assert draw.textlength(caption, font=caption_font) <= w * 0.93
    draw.text((w / 2, caption_y), caption, anchor="mt", font=caption_font, fill=ink)

    source = ROOT.parents[4] / "docs" / "app-store" / ROOT.name / "raw" / ("ipad" if tablet else "iphone") / f"{key}.png"
    with Image.open(source) as capture:
        y = caption_y + px(133 if tablet else 135)
        bezel = px(16 if tablet else 12)
        if close:
            # This deliberate bottom bleed makes the leaderboard and brand rows
            # large enough to read. Preserve the device's genuine aspect ratio.
            sw = round(w * (0.91 if tablet else 0.93))
        else:
            sw = min(round(w * 0.9), round((h - y - px(65)) * capture.width / capture.height))
        sh = round(sw * capture.height / capture.width)
        x = (w - sw) // 2
        screen = capture.convert("RGB").resize((sw, sh), Image.Resampling.LANCZOS)
    r = round(sw * (0.033 if tablet else 0.116))
    bounds = (x - bezel, y - bezel, x + sw + bezel - 1, y + sh + bezel - 1)
    shadow = Image.new("L", size)
    ImageDraw.Draw(shadow).rounded_rectangle((bounds[0], bounds[1] + px(14), bounds[2], bounds[3] + px(14)),
                                              r + bezel, fill=68)
    canvas.paste("#14251F", mask=shadow.filter(ImageFilter.GaussianBlur(px(23))))
    draw.rounded_rectangle(bounds, r + bezel, fill="#303534", outline="#67716C", width=max(1, px(2)))
    cut = Image.new("L", (sw, sh))
    ImageDraw.Draw(cut).rounded_rectangle((0, 0, sw - 1, sh - 1), r, fill=255)
    canvas.paste(screen, (x, y), cut)
    dest = ROOT / "exports" / kind / f"{key}.png"
    dest.parent.mkdir(parents=True, exist_ok=True)
    canvas.save(dest, optimize=True)
    return dest


def preview(kind, files):
    thumb_width = 265 if kind != "ipad" else 320
    with Image.open(files[0]) as first:
        thumb_height = round(first.height * thumb_width / first.width)
    sheet = Image.new("RGB", (4 * thumb_width + 50, thumb_height + 20), "white")
    for i, file in enumerate(files):
        with Image.open(file) as frame:
            assert frame.size == SIZES[kind] and frame.mode == "RGB"
            sheet.paste(frame.resize((thumb_width, thumb_height), Image.Resampling.LANCZOS),
                        (10 + i * (thumb_width + 10), 10))
    sheet.save(ROOT / f"preview-{kind}.png", optimize=True)


if __name__ == "__main__":
    for kind, size in SIZES.items():
        preview(kind, [render(kind, size, slide) for slide in SLIDES])
