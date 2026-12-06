# Fuel Up Cloudflare Workers + R2 Alpha API

Zero-Postgres edge serving layer for Fuel Up on Cloudflare Free Tier (Workers + R2).

## What It Serves

- `GET /health` — Worker status and latest R2 `manifest.json`.
- `POST /v1/gas-prices` (and `/functions/v1/gas-prices` drop-in alias):
  - **Nearby (default):** Reads 1–4 `0.5° × 0.5°` gzipped tiles from Cloudflare edge cache / R2, applies the shared 24-hour reported-price freshness & validation rules from `supabase/functions/_shared/`, returns **both** `quotes` **and** pre-computed `localTrends` (`averagePricesByDay`, `overallTrend`, `trackedStationCount`) in a single response so the Trends tab renders instantly without a second slow database query.
  - **Tier-2 Live Refresh:** When a user hits a tile older than `LIVE_REFRESH_TTL_SECONDS` (default 300s), the Worker returns the cached tile immediately and refreshes that tile's GasBuddy station IDs in the background via `ctx.waitUntil()` with edge deduplication and cooldown protection.
  - **`scope: "local-history"`:** Backward-compatible endpoint served directly from the same cached R2 tiles.
  - **`scope: "national"`:** Serves pre-built static JSON payloads (`national/v1/{fuelType}-{all|e85}.json`) from edge cache / R2.
- `POST /internal/ingest-batch` & `PUT /internal/r2/*` — Authenticated (`x-fuel-ingest-key` matching `INGEST_SECRET`) endpoints for streaming hourly sweep updates into R2 tiles.

## Commands

```sh
cd cloudflare/fuel-api
npm test
npm run deploy
node scripts/seed-from-supabase.mjs --upload-url=https://<your-worker>.workers.dev
node scripts/verify-alpha.mjs https://<your-worker>.workers.dev
```

## Free-Tier Fit

- **R2 storage:** ~28 MB gzipped for all ~144k US stations + 7-day local history + 10 national scopes (Free limit: 10 GB, $0 egress, 10M reads/mo, 1M writes/mo).
- **Workers:** 100,000 requests/day free (~3M/mo).
