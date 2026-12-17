# Fuel Up 1.0.6 App Store screenshots

The English (U.S.) gallery uses eight original simulator captures from build 67. Each scene was captured on both an iPhone 17 Pro and a 13-inch iPad Pro. The three iPhone exports use the same phone capture at its original aspect ratio. The iPad exports show the app’s tablet layout.

| Placement | Scene | Selection |
| --- | --- | --- |
| 1 | Nearby prices | Austin shows a first-ranked Shell station with a reported $2.74 price, a drive time, and competing prices on the same map. |
| 2 | Price trends | The national regular-gas chart shows a visible seven-day change and the ranked stations beneath it. |
| 3 | Flex fuel | The San Francisco map shows E85 in dark mode, with yellow pins and a selected Marathon station. |
| 4 | Brand preferences | The demo has Costco membership and Shell as a favorite so shoppers can see how the two settings work. |

The map positions, chart, prices, and station cards come from the running app. Prices reflect what the app reported at capture time. The marketing artwork adds a headline, caption, background, and device frame. The only Fuel Up wordmark is the one in the captured interface.

## Rebuild

On macOS with Pillow and the system Helvetica Neue font, run `python3 Old/Photos/docs/app-store/1.0.6/render.py` from the repository root. It reads the original PNGs in [the shared source gallery](../../../../../docs/app-store/1.0.6/raw/), writes the four ordered images in each `exports/` folder, and creates one gallery preview per display size.

| Export | Pixels | App Store Connect display type |
| --- | --- | --- |
| iPhone large | 1320 × 2868 | APP_IPHONE_67 |
| iPhone medium | 1206 × 2622 | APP_IPHONE_61 |
| iPhone compact | 1080 × 2340 | APP_IPHONE_58 |
| iPad | 2064 × 2752 | APP_IPAD_PRO_3GEN_129 |
