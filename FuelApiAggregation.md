# Gas price service

Home and Trends read observations collected by the scheduled nationwide service. The client calls the `gas-prices` Supabase Edge Function in `us-east-2`. Map and national requests have a 20-second client deadline. The latest verified production configuration was Pro with Micro compute. [December 6 recovery record](docs/operations/2026-12-06-price-serving-outage/README.md)

## Public API

Send a JSON body to `POST /functions/v1/gas-prices` using the app's public Supabase credentials. The request scope selects the database read.

| Request | Database function | Result |
| --- | --- | --- |
| Coordinates, radius and grade | `nearby_fuel_station_cache` | Nearby station quotes and coverage counts |
| `scope: "national"` and grade | `national_fuel_trends` | Up to five ranked stations and published national history |
| `scope: "local-history"`, coordinates, radius and grade | `local_fuel_trend_rows` | Historical local observations grouped by UTC day |

Example nearby request:

```json
{"latitude":27.9506,"longitude":-82.4572,"radiusMiles":10,"fuelType":"regular"}
```

The nearby response includes `version: 1`, `source: "national-cache"`, `quotes`, and `summary`. Supported grades are regular, midgrade, premium, diesel and E85. The server filters results to the requested radius. Displayed prices must be positive, reported within the previous 24 hours and dated at or before the time of the request. E85 availability can appear with a null price. An area with no eligible quotes returns an empty array. A failed database read returns HTTP 503. The accepted `forceRefresh` flag still reads the database. [Request handler](supabase/functions/gas-prices/index.ts) · [Nearby serving rules](supabase/functions/_shared/cachedGasPrices.mjs)

## Collection and operations

Scheduled workers refresh a fixed inventory in three regions. The continuous operational period began October 7 at 19:00 UTC. A run is complete when all expected batches succeed. Prices describe provider observations for that inventory. The collector enforces request and lookup budgets, shared cooldowns and archive capacity limits. Operational raw objects have a 48-hour retention window and derived operational metadata an eight-day window, with protections for research data and the latest published cache.

| Task | Command |
| --- | --- |
| Check hourly slots, routes, schedules, retention and Trends publication | `node scripts/national-prices/status.mjs` |
| Sample host memory, swap and I/O counters | `node scripts/operations/databasePressure.mjs 60` |
| Verify the public cache across six locations and four radii | `node scripts/national-prices/verifyServingCache.mjs` |
| Verify one immutable archive per region for a known run | `node scripts/national-prices/auditRegionalSample.mjs RUN_ID` |

The app and Edge Functions share normalization and price-validation logic. Edit the source in `src/services/fuel/`, regenerate its Deno copies with `npm run fuel:build`, then run `npm run test:fuel-cloud`. For database timeouts, the incident record describes how to interpret partial status results and verify recovery. [Database timeout investigation](docs/operations/2026-11-08-database-timeouts/README.md)

The legacy Mac repair worker accepts only a provider-on-request handler and rejects the current cache handler. Its original deployment procedure is in the [September 28 deployment record](docs/operations/2026-09-28-gas-price-service/README.md).
