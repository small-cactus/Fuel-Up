# Bundled onboarding artwork

The October 1 nationwide cache contains 141,660 station IDs in 18,518 name/brand
combinations. `inventory-brands.json` is the grouped, non-secret inventory used
for matching, not a new provider collection. Matching against US entries from
[name-suggestion-index](https://github.com/osmlab/name-suggestion-index) version
8.0.20260918, plus reviewed same-operator aliases, produced the original October 1 bundle:

- 167 unique 64 × 64 PNG logos, 736,825 bytes total.
- 256 lookup names, including all four membership identifiers.
- 97,893 station IDs have at least one mapped name (69.1% of the inventory).
- Unmatched station groups are preserved in `unmatched-brands.json`.

The current bundle includes the October 5 Mobil recovery. It contains **168 PNGs totaling 743,857 bytes**, with 258 lookup names. The 167 generated logos are 64 × 64 pixels. The official Mobil wordmark is 309 × 93 pixels.

We do not claim complete logo coverage. Many independents have no catalog identity;
some source websites blocked downloads. Wikimedia 429 responses and other failures
are retained in `logo-manifest.json`. Promotional photos, generic framework icons,
and blank artwork were rejected. Unknown identities use Apple's neutral pump
symbol. The app performs **zero runtime logo requests**. One image is shared by all
stations of the same brand, well below the user's 1 GB threshold.

`logo-manifest.json` records source URLs and SHA-256 for the October 1 images. The [bundle test](../../../tests/onboardingAssets.test.cjs) also verifies the recovered Mobil image.
`reviewed-sources.json` fixes the reviewed selection; null means do not ship a
candidate for that identity. Logos remain the property of their respective brands
and are displayed solely to identify station choices. NSI catalog data is BSD-3-Clause;
its logo references do not grant a blanket license to the referenced trademarks.

## Rebuild

Use a scratch directory with `inventory.json` copied from `inventory-brands.json`.
Download and unpack the pinned NSI npm package there (its root is `package/`).
Install `sharp` into a `tooling/` subdirectory of that scratch directory, then run:

```sh
python3 scripts/brand-assets/matchCatalog.py --workdir /absolute/scratch/path
node scripts/brand-assets/fetchLogos.mjs /absolute/scratch/path
```

Downloads use fixed identity, bounded concurrency, timeouts and size limits. A 429
halts further downloads to that host for the run; respect its Retry-After before
any later run. Source URLs may expire. Inspect every changed asset visually and
compare the generated `download-manifest.json` with the committed evidence before
updating it. Never replace a failed download with unrelated parent-company artwork.

`buildFuelIcons.py` produces original, simple SVG pump illustrations with outlined
numerals. It needs Python fontTools and macOS Arial Bold. The compiled Xcode asset
catalog preserves the vectors. Separate dark variants use light hoses and bases
while retaining dark numerals on the light pump labels. Yellow gasoline/E85 and green diesel are illustrative
fuel cues, not a claim that nozzle colors are regulated by state. US octane labels
are yellow/black nationally; retailer nozzle colors vary. Sources:
[FTC fuel-rating rule](https://www.ftc.gov/business-guidance/resources/complying-ftc-fuel-rating-rule),
[DOE E85](https://afdc.energy.gov/fuels/ethanol-e85),
[OPW BP nozzle example](https://www.opwglobal.com/products/us/retail-fueling-products/standard-dispensing-equipment/automatic-nozzles-gas-station/14bp-nozzle-1).

Check bundle integrity with `node --test tests/onboardingAssets.test.cjs`.

### Mobil recovery (2026-10-05)

Mobil (`Q109676002`) was absent because the original Wikimedia request returned HTTP 429 and the fallback favicon was unsupported by the raster converter; the original failure remains in `logo-manifest.json`. The official PNG at https://www.mobil.com/-/media/feature/wep/wep-navigation/mobil-logo.png is now bundled and registered for `mobil` and the catalog's `mobile` alias. `reviewed-sources.json` points future catalog builds to that PNG. This is a bundled asset, with no per-visit network request.

## Map station card wordmarks

The map card and Trends share a bundle of 256 wordmarks. The resolver matches
111,937 of the 141,660 stations in the October 1 inventory (79.0%). The 29,723
remaining stations include independent stations, ambiguous names, and brands
still missing artwork. The inventory has no independently verified count of
branded stations. Run `node scripts/brand-assets/wordmarkCoverage.mjs --all`
to list unmatched names by station count.

For California, 7,990 of 9,844 station names in the saved inventory match a
wordmark (81.2%), up from 7,624 (77.4%). Run
`node scripts/brand-assets/wordmarkCoverage.mjs --state CA` to reproduce this
count from the September 30 station IDs and their archived display names.
The state count uses names alone. The app can also match reported brands.

To add a wordmark, find a legible version of the name used on the station
sign, check the operator and record the artwork URL in
[wordmark-sources.json](wordmark-sources.json). Register verified station
names under that ID in [the alias catalog](../../../assets/station-wordmarks.json).
The card prefers an exact station-name match, then checks reported brands.
Unmatched cards display the original station name. VoiceOver uses that name
for both presentations.

Start from the original vector, print artwork, or largest available raster.
Inspect the lettering itself at full resolution, especially when an SVG embeds
a bitmap. Isolate the lettering from any sign or plate and export a transparent PNG.
For light appearance, use a legible positive-color version. Run
`python3 scripts/brand-assets/prepareWordmark.py input.png wordmark-ID.png`
with Pillow, NumPy and SciPy installed. Place the light PNG in
`modules/fuel-up-map-kit-routing/ios/Resources/StationWordmarks/`.
Place the dark WebP in the sibling `StationWordmarksDark/` directory.
Run `pod install` in `ios/` when adding or renaming resources. The card loads
the artwork locally and preserves its proportions inside a common title area.
The light artwork starts with a 1.5-point outline before optical fitting.
For dark appearance, check [the reviewed publisher artwork](dark-wordmark-sources.json)
before generating a sticker. Each entry identifies the brand's source, including the
page and crop rectangle in PDF points for shared press sheets. Use the transparent
reverse artwork with its original colors and open letter counters. When a PDF shows
white lettering on a solid background, extract transparency from its coverage against
that background. Fit the isolated mark to its existing light card:

```sh
python3 scripts/brand-assets/fitDarkWordmark.py reverse-art.png wordmark-ID.png dark-wordmark-ID.webp
```

Record the fitted color master's SHA-256 in the source entry after visual review. Both Home and
Trends use the same local files. For brands without reviewed reverse artwork, add
`--dark-output dark-wordmark-ID.webp` to the light sticker command. This sizes the dark stroke to 0.625 points on the finished
default card, irrespective of the logo’s optical fit. The generator first clears any reviewed
white matte inside letters. It measures the same distance from the
half-opacity ink edge around both the outside of a letter and its openings.
Two Gaussian smoothing scales compensate for the tendency of a single filter
to widen one side of a curved stroke and narrow the other. Where the full rim
would close a small hole or pinch a channel shut, the generator reserves a
transparent center.
For Costco, Murphy USA, Stuckey’s, TA and VP Racing Fuels, also pass
`--dark-remove-white-rim` to replace the publisher's white edging alongside transparent areas, including holes.
This option keeps enclosed white artwork and applies only to the dark export. For a source with white matte trapped
inside letters, pass one
`--counter X Y` per opening, using fractional source-image coordinates.
The [reviewed counter positions](wordmark-counters.json) refer to the cropped
source artwork for each listed brand. Check each point again if the source or
crop changes, to preserve white brand details.
For Marathon, use the [isolated blue lettering path](sources/marathon-wordmark.svg).
Rasterize it at 2400 pixels wide on a transparent background for light appearance.
The published dark lockup uses the same letterforms in white.
Both appearances share a canvas so the adjacent rating stays put.
The light sticker generator measures the center of the colored lettering and emblem, weighting by opacity
and ignoring the white outline. It places that center at the middle of a shared
92 × 36 point canvas. Apparent size is estimated from colored area, occupied
width and height, and the height of the main lettering. The central 92% of ink
on each axis defines that main body. Marks move toward a common 23-point
optical target, with limits on enlargement and reduction. The entire sticker
must still fit, including small details outside the main lettering. All sizing
runs once during artwork preparation. The final export trims the transparent
columns on each side of the sticker to one source pixel and keeps the full
216-pixel canvas height. Six pixels per default point cover the largest supported
card scale (2×) on a 3× display. The card uses each sticker’s resulting width, with a six-point
gap between the rank, logo, and rating at the default text size.
The native card adds a slight shadow in both appearances. Verify the lettering sharpness, alpha
margins, and white edges with `python3 -m unittest discover -s tests -p test_station_wordmark_artwork.py`.
Check `node --test tests/clusterLabCards.test.mjs` and inspect the card in
both light and dark appearance on iOS.

### Dark-card contrast

After adding or updating a wordmark, run `python3 scripts/brand-assets/applyDarkWordmarkContrast.py`
to check the catalog. Add `--write` to export white lettering for marks at or below
Chevron’s contrast on either dark card. Home and Trends use the same export.

The reference backgrounds are samples beside the lettering in dark iPhone screenshots:
Home `#1E2938` and Trends `#0F1010`. Glass can vary with the map behind it. The
generator compares each mark with Chevron on each reference independently. It uses the
median contrast of solid letter pixels, excluding the generated white trim. For
multicolor badges, [reviewed letter colors](dark-lettering-colors.json) identify the
name separately from its sign or emblem. The calculation uses the
[W3C sRGB relative-luminance and contrast formulas](https://www.w3.org/WAI/WCAG22/Understanding/contrast-minimum.html#dfn-contrast-ratio).

The [color masters](dark-color-masters/) hold the original dark WebPs for qualifying
brands. Edit the master there when one exists. For other brands, edit the bundled
dark WebP. Regenerate and visually review the white output on both backgrounds,
especially counters, small lettering and any detail that touches a sign. The app
bundles only the final assets and performs no contrast calculation while displaying cards.
