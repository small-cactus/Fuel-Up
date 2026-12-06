# Gas price service

Fuel Up `1.0.6+` serves all gas prices, Trends, memberships, telemetry, driving research, health checks, and runtime config from the **$0/month Cloudflare Workers + R2 backend** (`https://fuel-up-api-alpha.antmannacho.workers.dev`). Live App Store `v1.0.5` remains on the legacy Supabase Edge Function (`gas-prices` in `us-east-2`) during transition while an hourly dual-write sync (`fuel-cloudflare-sync`) keeps Cloudflare updated from the scheduled nationwide collector.

- [Cloudflare Workers + R2 backend reference](cloudflare/fuel-api/README.md)
- [December 6 Cloudflare pivot & dual-write record](docs/operations/2026-12-06-cloudflare-backend-pivot/README.md)
- [December 6 Supabase outage recovery record](docs/operations/2026-12-06-price-serving-outage/README.md)

## Public API (`1.0.6+` Cloudflare Edge)

All client requests go through [cloudflareApi.js](src/lib/cloudflareApi.js) with runtime configuration from [remoteConfig.js](src/lib/remoteConfig.js).

| Endpoint | Method | Result |
| --- | --- | --- |
| `/v1/gas-prices` (nearby) | `POST` | Nearby station quotes + pre-computed `localTrends` + compact `localHistoryByStation` in one 5–16 ms edge response (reads 1–4 `1.0°` gzipped R2 tiles) |
| `/v1/gas-prices` (`scope: "national"`) | `POST` | Up to five ranked stations and published national history from static R2 JSON (`national/v1/{fuelType}-{all\|e85}.json`) |
| `/v1/gas-prices` (`scope: "local-history"`) | `POST` | Backward-compatible historical local observations grouped by UTC day, served directly from the same cached R2 tiles |
| `/v1/config` | `GET` | Server-driven runtime config (cache TTLs, request timeouts, `prices.maxAgeHours`, provider allowlists, feature flags, membership catalog, links, and zero-cost `*.antmannacho.workers.dev` worker failover) |
| `/v1/health` | `GET` | Unified single-request service health probe for all six UI service rows |
| `/v1/memberships?state=XX` | `GET` | Eligible warehouse club IDs for a US state from R2 `memberships/v1/by-state.json` |

Example nearby request:

```json
{"latitude":27.9506,"longitude":-82.4572,"radiusMiles":10,"fuelType":"regular"}
```

The nearby response includes `version: 1`, `source: "national-cache"`, `quotes`, `localTrends`, `localHistoryByStation`, and `summary` (including `priceMaxAgeMs`, `edgeTilesRead`, and `liveRefreshQueued`). Supported grades are `regular`, `midgrade`, `premium`, `diesel`, and `e85`. Displayed prices must be positive, non-estimated, and within the server-configured freshness window (`prices.maxAgeHours`, default `24`). E85 availability can appear with a `null` price. All emitted timestamps are normalized to strict Hermes-compatible ISO-8601 (`...Z`).

## Collection, Dual-Write Sync, and Operations

During transition, scheduled Supabase workers refresh the nationwide inventory hourly and `pg_cron` job `fuel-cloudflare-sync` (`20,40 * * * *`) runs [fuel-cloudflare-sync](supabase/functions/fuel-cloudflare-sync/index.ts) to delta-sync changed stations and national snapshots into Cloudflare R2 (`maxTiles = 1` per Worker call at concurrency 16 to stay under Workers Free's 10 ms CPU cap).

On December 6, 2026, legacy Supabase overhead was also trimmed without affecting `v1.0.5`: dead `fuel-national-discovery` was unscheduled, `fuel-national-trends-cache` and `fuel-national-projection-repair` were slowed to `*/5 * * * *`, 375k stale `cron.job_run_details` rows were pruned with a daily `cron-log-prune` schedule, and the obsolete Mac `com.fuelup.repair` LaunchAgent was unloaded (`com.fuelup.price-alerts` interval increased to 1200s).

| Task | Command |
| --- | --- |
| Check live Cloudflare freshness, sync runs, and R2 write budget | `curl -sS https://fuel-up-api-alpha.antmannacho.workers.dev/stats \| python3 -m json.tool` |
| Verify live Cloudflare latency & parity across 10 US metros | `node cloudflare/fuel-api/scripts/verify-alpha.mjs https://fuel-up-api-alpha.antmannacho.workers.dev` |
| Deploy Cloudflare Worker changes | `cd cloudflare/fuel-api && npm test && npm run deploy` |
| Check Supabase hourly slots, routes, schedules, retention and Trends publication | `node scripts/national-prices/status.mjs` |
| Sample Supabase host memory, swap and I/O counters | `node scripts/operations/databasePressure.mjs 60` |
| Verify legacy Supabase serving cache | `node scripts/national-prices/verifyServingCache.mjs` |

The app, Cloudflare Worker, and Supabase Edge Functions share normalization and price-validation logic. Edit the source in `src/services/fuel/`, regenerate its Deno copies with `npm run fuel:build`, then run `npm run test:fuel-cloud` and `node --test cloudflare/fuel-api/test/worker.test.mjs`.
