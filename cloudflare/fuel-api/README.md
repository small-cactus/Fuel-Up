# Fuel Up Cloudflare Workers + R2 Backend (`fuel-up-api-alpha`)

$0/month edge serving layer for Fuel Up on Cloudflare Free Tier (Workers + R2), replacing Supabase for all `1.0.6+` app endpoints.

- **Live Worker URL:** `https://fuel-up-api-alpha.antmannacho.workers.dev`
- **R2 Bucket:** `fuel-up-tiles`
- **Tile Grid:** `1.0° × 1.0°` compact v2 gzipped positional tuples (`tiles/v2/{lat}/{lon}.json.gz`)

## Public Endpoints

| Endpoint | Method | Purpose |
| --- | --- | --- |
| `/v1/gas-prices` (also `/functions/v1/gas-prices`) | `POST` | Nearby quotes + pre-bundled `localTrends` + compact `localHistoryByStation` in one call; also handles `scope: "local-history"` and `scope: "national"` |
| `/v1/config` | `GET` | Server-driven runtime app config (cache TTLs, timeouts, `prices.maxAgeHours`, provider allowlists, feature flags, membership catalog/patterns, links, and zero-cost `*.antmannacho.workers.dev` worker failover). Backed by optional R2 `config/v1.json` merged onto defaults. |
| `/v1/health` | `GET`, `HEAD` | Unified single-request service health check returning `{ ok, services: { prices, history, memberships, notifications, research, account } }` (checks R2 manifest + memberships, honors `healthOverrides` in `config/v1.json`). |
| `/v1/memberships` (also `/rest/v1/rpc/fuel_memberships_for_state`) | `GET`, `POST` | Eligible membership club IDs by 2-letter US state from R2 `memberships/v1/by-state.json`. |
| `/v1/push-tokens` | `POST` | Legacy APNs device token registration stored in R2 `telemetry/push-legacy/`. |
| `/functions/v1/installation-telemetry` (also `/v1/installation-telemetry`) | `POST` | Installation events, profile updates, `registerPush`, `priceWatch`, `control`, and `completeSync` stored in R2. |
| `/functions/v1/driving-research` (and `/health`) | `GET`, `POST` | Driving research availability, enrollment, uploads, nearby stations, delete, control, and push registration stored in R2. |
| `/stats` | `GET` | Operational dashboard: manifest metadata, freshness lag, recent dual-write sync runs, and projected monthly R2 write budget vs the 1M free limit. |
| `/health` | `GET`, `HEAD` | Basic Worker + `manifest.json` health check. |

Legacy Supabase health-probe aliases (`/rest/v1/station_prices`, `/rest/v1/push_tokens`, `/auth/v1/health`) remain active for `1.0.6` build `44` backward compatibility.

## Key Architecture & Invariants

1. **Compact `1.0°` v2 Tiles + Bbox Prefilter (`src/tiles.mjs`, `src/serving.mjs`):**
   - Stores all ~144,291 US stations + 8-day per-station daily history in **999** gzipped tiles (**25.27 MB** total in R2).
   - Rejects out-of-bounding-box stations on raw tuple coordinates before trig or object unpacking, keeping dense metros like Houston (2,837 stations) at **5–16 ms** edge time.
2. **Instant 0 ms Local Trends:**
   - Every nearby `/v1/gas-prices` response includes both server-computed `localTrends` (`averagePricesByDay`, `overallTrend`, `trackedStationCount`) and compact `localHistoryByStation` (`[price, created_at, updated_at_source]`) so Trends hydrates immediately without a second network request.
   - When no client-only brand/rating/membership filters are active, `1.0.6` (`45+`) renders `localTrends` directly from the server so trend math can evolve without an app update.
3. **Hermes Strict ISO-8601 Timestamps (`normalizeIsoTimestamp`):**
   - iOS Hermes returns `NaN` for Postgres space-separated `+00` timestamps (`"2026-11-30 00:13:13.787+00"`). All tile pack/unpack and response paths normalize timestamps to strict `"YYYY-MM-DDTHH:mm:ss.sssZ"`.
4. **Tier-2 Background Live Refresh (`src/liveRefresh.mjs`):**
   - When a user hits a tile older than `LIVE_REFRESH_TTL_SECONDS` (default 300s), the Worker serves the cached tile immediately and refreshes stale nearby stations from GasBuddy via `ctx.waitUntil()` with edge deduplication and cooldown protection.
5. **Workers Free 10 ms CPU Constraint on Ingest:**
   - `/internal/ingest-batch` must be called with **1 tile per Worker invocation** (`maxTiles = 1`, concurrency 16) from `supabase/functions/fuel-cloudflare-sync/index.ts`. Multi-tile batches exceed Workers Free's 10 ms CPU limit on dense metro tiles.

## Updating Live Runtime Config Without an App Build

Any field in `src/config.mjs` (`DEFAULT_RUNTIME_CONFIG`) can be overridden live by uploading `config/v1.json` to R2 via the authenticated `/internal/r2/` endpoint (edge cache refreshes within 5 minutes):

```sh
INGEST_SECRET="$(cat ~/Library/Application\ Support/FuelUpCloudflare/ingest-secret)"
curl -fsS -X PUT \
  "https://fuel-up-api-alpha.antmannacho.workers.dev/internal/r2/config/v1.json" \
  -H "x-fuel-ingest-key: $INGEST_SECRET" \
  -H "Content-Type: application/json" \
  -d '{"prices":{"maxAgeHours":36},"cache":{"stationTtlMs":300000}}'
```

## Commands

```sh
cd cloudflare/fuel-api
npm test
npm run deploy
node scripts/seed-from-supabase.mjs --upload-url=https://fuel-up-api-alpha.antmannacho.workers.dev
node scripts/verify-alpha.mjs https://fuel-up-api-alpha.antmannacho.workers.dev
```

## Free-Tier Budget (Measured Dec 6, 2026)

- **R2 Storage:** `25.27 MB` gzipped (999 tiles + 10 national scopes + memberships + manifest) vs `10 GB` free limit (<0.3%), **$0 egress**.
- **R2 Class A Writes:** ~693 writes/hr from hourly delta sync (`fuel-cloudflare-sync`) ≈ `499k/month` (**~50%** of the `1,000,000/month` free limit).
- **Workers Requests:** `100,000/day` free (~3M/month).
