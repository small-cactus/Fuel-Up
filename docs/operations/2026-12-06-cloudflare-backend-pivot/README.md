# 2026-12-06 — Cloudflare $0/Month Backend Pivot, Dual-Write Sync & Client Decoupling

## Context
Through December 6, 2026, Fuel Up `v1.0.5` hit 16+ Postgres timeout/stall incidents on Supabase Nano (upgraded to Pro/Micro on Dec 6 at $25/month). Meanwhile, user usage analysis showed ~273 clean US consumer installs (22–28 DAU, 105 WAU, 259 MAU) where read traffic is tiny (~1k–3k reads/day) while heavy background Postgres cron locks and write churn caused most stalls.

Goal: move all Fuel Up serving, telemetry, memberships, driving research, push tokens, health checks, and runtime config onto a **$0/month Cloudflare Workers + R2 Free Tier** backend while dual-writing from Supabase Pro during TestFlight alpha validation (`1.0.6`).

## Immediate Production Supabase Stabilization (Zero Downtime for `v1.0.5`)
- Unscheduled dead `fuel-national-discovery` cron (`enabled=false` since Oct 1; was taking exclusive `FOR UPDATE` locks every minute).
- Slowed `fuel-national-trends-cache` and `fuel-national-projection-repair` from `* * * * *` to `*/5 * * * *`.
- Pruned 375,756 ancient `cron.job_run_details` rows (>7 days) and added daily `cron-log-prune` (`15 4 * * *`).
- Unloaded obsolete Mac LaunchAgent `com.fuelup.repair`; raised `com.fuelup.price-alerts` interval from `600s` to `1200s`.

## Cloudflare Workers + R2 Architecture (`cloudflare/fuel-api/`)
- **Live Worker:** `https://fuel-up-api-alpha.antmannacho.workers.dev` (R2 bucket `fuel-up-tiles`).
- **Grid upgrade (`0.5°` → compact v2 `1.0°`):**
  - Initial `0.5°` grid produced 3,182 tiles (~1,354 R2 writes/hr ≈ 97.5% of R2's 1M free monthly writes).
  - Compact positional-tuple v2 `1.0°` grid cut storage to **999 tiles** (**25.27 MB** gzipped for 144,291 stations + 707,002 8-day history rows + 10 national scopes + 50-state memberships) with fast bounding-box prefiltering before tuple unpacking.
- **Verified multi-city performance (`verify-alpha.mjs`):**
  - Nearby + pre-bundled 8-day local Trends: **5–16 ms edge** (**54–139 ms** warm round-trip across Houston, NYC, LA, Orlando, Chicago, Clearwater, Seattle, Honolulu, Anchorage).
  - Local history backward-compat: Houston **61 ms** vs Supabase **1,728 ms** (28× faster); NYC **88 ms** vs **1,426 ms** (16× faster).
  - National Trends: **29 ms** warm (4 ms edge), 10/10 scopes passing.
- **Dual-write sync (`supabase/functions/fuel-cloudflare-sync/index.ts`, `pg_cron` at `20,40 * * * *`):**
  - Multi-tile ingest batches hit Cloudflare Workers Free's 10 ms CPU limit (134 errors on run `92122`).
  - Switching to `maxTiles = 1` per Worker call at concurrency 16 resolved all CPU errors: run `92122` synced **9,592 changed stations across 681 tiles (693 R2 writes) in 19.4s with 0 errors** (~50% of R2's 1M free monthly write budget).
- **Hermes timestamp incident & live server fix (`10c7f94`):**
  - Initial TestFlight `1.0.6 (44)` QA caught a flat local Trends line on iOS. Root cause: Postgres CSV seed exported `"2026-11-30 00:13:13.787+00"` (space + `+00`), which V8 parses but iOS **Hermes** evaluates to `NaN`, filtering out every history row.
  - Fixed live on the Worker (`normalizeIsoTimestamp` in `tiles.mjs` / `serving.mjs`) with zero app update needed.
- **Backend decoupling (`598fd24`, shipped in `1.0.6` build `45+`):**
  - Added `GET /v1/config` (R2 `config/v1.json`) and client `src/lib/remoteConfig.js` controlling cache TTLs, timeouts, `prices.maxAgeHours`, provider allowlists, feature flags, membership catalog/patterns, links, and zero-cost `*.antmannacho.workers.dev` worker failover.
  - Replaced 6 legacy Supabase REST/RPC health probes with one server-driven `GET /v1/health`.
  - Removed hardcoded client provider allowlists and 24h freshness lock-in in `remote.js` / `trends.js`.
  - Switched unfiltered local Trends to render server-computed `localTrends` directly.

## Remaining Step for $0/Month Cutover
Once `1.0.6` alpha + `/stats` run cleanly for a few days, move the hourly GasBuddy collector and price-alert sender off Supabase (e.g. GitHub Actions cron or local Mac LaunchAgent writing directly to Cloudflare) and cancel Supabase Pro.
