# TestFlight 1.0.6 (44–47): Cloudflare $0/Month Backend Pivot, Decoupling & Map Zoom Tuning

On December 6, 2026, Fuel Up `1.0.6` pivoted all app endpoints onto the **$0/month Cloudflare Workers + R2 Free Tier** backend (`https://fuel-up-api-alpha.antmannacho.workers.dev`) using compact v2 `1.0°` gzipped tiles, instant pre-bundled local Trends, and hourly dual-write sync from the legacy Supabase collector (`fuel-cloudflare-sync`).

See [docs/operations/2026-12-06-cloudflare-backend-pivot/README.md](../../../docs/operations/2026-12-06-cloudflare-backend-pivot/README.md) for the full operational, benchmark, and dual-write sync record.

## Build Progression (`1.0.6`)

| Build | App Store Connect ID | Summary |
| --- | --- | --- |
| `44` | `1fe1871a-68e1-4b38-b597-5972e64bea93` | Initial full cutover of JS + native Swift endpoints to Cloudflare `1.0°` v2 tiles (`956e194`). Followed by a live zero-app-update Worker fix (`10c7f94`) normalizing Postgres space-separated `+00` timestamps to strict Hermes-parseable ISO-8601 `...Z` to fix a flat local Trends line on iOS. |
| `45` | `57b0e04a-f280-475b-bb30-7d83c148aa04` | Backend decoupling (`598fd24`, `cf3d098`): runtime `GET /v1/config` (`src/lib/remoteConfig.js`), single unified `GET /v1/health` probe, server-driven `localTrends` series (unfiltered), removal of hardcoded provider allowlists and 24h client freshness lock-in, and zero-cost `*.antmannacho.workers.dev` worker failover. |
| `46` | `2e2a3909-2e31-4625-90fb-739e796dee4d` | Added commit `9c3e338` (*Tune map zoom defaults and onboarding radius by fuel grade*). |
| `47` | `97a119a0-16c5-4240-8bed-b9e9681ded1a` | Fixed **ITMS-90473** version mismatch on `FuelUpNotificationService.appex` permanently in `plugins/withResearchPushNotifications.js`, `ios/FuelUpNotificationService/FuelUpNotificationService-Info.plist`, and `ios/FuelUp.xcodeproj/project.pbxproj`. Verified all three bundles (`FuelUp.app`, `ExpoWidgetsTarget.appex`, `FuelUpNotificationService.appex`) report `1.0.6` (`47`) with zero mismatch warnings. |

## Validation
- Unit & integration suites: all 174 tests passed (`npm test`, `npm run test:fuel-cloud`, `npm run test:trends`, `serviceChecks`, `networkStatus`, `fuelMemberships`, `remoteConfigDecoupling`, and `cloudflare/fuel-api/test/worker.test.mjs`), plus all 41 tests in `npm test` after `9c3e338`.
- Live Cloudflare verification: 10 US metros verified (`verify-alpha.mjs`) at 5–16 ms edge time, 10/10 national scopes passing, and live `/v1/health` + `/v1/config` verified.
- Archive verification for build `47`: `com.anthonyh.fuelup`, `com.anthonyh.fuelup.ExpoWidgetsTarget`, and `com.anthonyh.fuelup.notifications` all confirmed `CFBundleShortVersionString = 1.0.6` and `CFBundleVersion = 47` with zero `CFBundleVersion` mismatch warnings in `xcodebuild`.

## Distribution
- **What to Test (`en-US`):** `"swapped entire backend, lmk if anything is broken"`
- **Internal Testing (`Fuel Up Internal Testing`):** Live immediately (`IN_BETA_TESTING`, `usesNonExemptEncryption: false`).
- **External Testing (`Fuel Up External Testing`):** Attached to build `47` (queued behind build `44`'s active `1.0.6` Beta App Review submission).
- Local temporary archive/export directories were cleaned up after upload; `/tmp/FuelUpGlassDevice` DerivedData was preserved.
