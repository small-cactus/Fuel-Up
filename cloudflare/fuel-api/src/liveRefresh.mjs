// Safe, bounded Tier-2 live refresh for active 1.0° compact tiles via GasBuddy GraphQL batch API.
import { buildUpstreamStationGraphQLRequest as buildGasBuddyGraphQLRequest } from '../../../supabase/functions/_shared/upstreamRequest.mjs';
import { priceQuery, validatePriceBatch } from '../../../supabase/functions/_shared/nationalPriceBatch.mjs';
import { gunzipJson, gzipJson, packStationEntry, unpackStationRow } from './tiles.mjs';

const DEFAULT_CSRF = '1.Y2RjCddx4SvvGneh';
const MAX_LIVE_STATIONS_PER_REFRESH = 400;
const DEFAULT_MAX_LIVE_PER_HOUR = 20;
const COOLDOWN_CACHE_URL = 'https://fuel-up-internal.local/cooldown/gasbuddy';
const LOCK_URL_PREFIX = 'https://fuel-up-internal.local/live-lock/';
const BUDGET_URL_PREFIX = 'https://fuel-up-internal.local/live-budget/';
const MAX_MERGE_ATTEMPTS = 3;

async function isInCooldown(cache) {
  if (!cache) return false;
  const hit = await cache.match(COOLDOWN_CACHE_URL);
  return Boolean(hit);
}

async function setCooldown(cache, seconds) {
  if (!cache || !seconds) return;
  await cache.put(
    COOLDOWN_CACHE_URL,
    new Response('1', { headers: { 'Cache-Control': `public, max-age=${Math.max(5, Math.min(300, seconds))}` } })
  );
}

async function consumeHourlyBudget(cache, now, maxPerHour) {
  if (!Number.isFinite(maxPerHour) || maxPerHour <= 0) return false;
  if (!cache) return true;
  const hourBucket = Math.floor(now / 3_600_000);
  const budgetUrl = `${BUDGET_URL_PREFIX}${hourBucket}`;
  const hit = await cache.match(budgetUrl);
  const used = hit ? Number(await hit.text()) || 0 : 0;
  if (used >= maxPerHour) return false;
  await cache.put(
    budgetUrl,
    new Response(String(used + 1), { headers: { 'Cache-Control': 'public, max-age=3600' } })
  );
  return true;
}

function parseTimestampMs(value) {
  const ms = Date.parse(value || '');
  return Number.isFinite(ms) ? ms : -Infinity;
}

function pickFresherPayment(existingPayment, incomingPayment) {
  if (!incomingPayment || !(Number(incomingPayment.price) > 0)) return existingPayment || null;
  if (!existingPayment || !(Number(existingPayment.price) > 0)) return incomingPayment;
  return parseTimestampMs(incomingPayment.postedTime) >= parseTimestampMs(existingPayment.postedTime)
    ? incomingPayment
    : existingPayment;
}

// Merge live-refreshed station quotes monotonically onto an existing station's prices so a
// slower live refresh can never overwrite newer prices written by a concurrent hourly sync.
export function mergeStationPricesMonotonic(existingPrices, freshPrices) {
  const byProduct = new Map();
  for (const p of Array.isArray(existingPrices) ? existingPrices : []) {
    if (!p?.fuelProduct) continue;
    byProduct.set(p.fuelProduct, {
      fuelProduct: p.fuelProduct,
      credit: p.credit || null,
      cash: p.cash || null,
    });
  }
  let changed = false;
  for (const p of Array.isArray(freshPrices) ? freshPrices : []) {
    if (!p?.fuelProduct) continue;
    const prev = byProduct.get(p.fuelProduct) || { fuelProduct: p.fuelProduct, credit: null, cash: null };
    const nextCredit = pickFresherPayment(prev.credit, p.credit);
    const nextCash = pickFresherPayment(prev.cash, p.cash);
    if (
      JSON.stringify(nextCredit) !== JSON.stringify(prev.credit) ||
      JSON.stringify(nextCash) !== JSON.stringify(prev.cash)
    ) {
      changed = true;
      byProduct.set(p.fuelProduct, { fuelProduct: p.fuelProduct, credit: nextCredit, cash: nextCash });
    }
  }
  return { prices: [...byProduct.values()], changed };
}

export function shouldLiveRefreshTile(tile, { now = Date.now(), ttlMs = 300_000, enabled = true } = {}) {
  if (!enabled || !tile || !Array.isArray(tile.stations) || tile.stations.length === 0) return false;
  const stamp = Date.parse(tile.liveRefreshedAt || tile.updatedAt || '');
  if (!Number.isFinite(stamp)) return true;
  return now - stamp >= ttlMs;
}

async function readLatestTileWithEtag(env, key) {
  const obj = await env.FUEL_TILES.get(key);
  if (!obj) return { tile: null, etag: null };
  const buf = await obj.arrayBuffer();
  const tile = key.endsWith('.gz')
    ? await gunzipJson(buf)
    : JSON.parse(new TextDecoder().decode(buf));
  return { tile, etag: obj.etag || null };
}

export async function refreshTileLive({
  tile,
  key,
  focusIds = null,
  env,
  cache = null,
  fetchImpl = fetch,
  now = Date.now(),
  enabled = String(env?.LIVE_REFRESH_ENABLED || 'false') === 'true',
}) {
  if (!enabled) return { refreshed: false, reason: 'disabled' };
  if (!env?.FUEL_TILES || !tile?.stations?.length) return { refreshed: false, reason: 'no_tile' };
  if (await isInCooldown(cache)) return { refreshed: false, reason: 'cooldown' };

  const lockUrl = `${LOCK_URL_PREFIX}${encodeURIComponent(key)}`;
  if (cache) {
    if (await cache.match(lockUrl)) return { refreshed: false, reason: 'locked' };
  }

  const maxPerHour = Number(env?.LIVE_REFRESH_MAX_PER_HOUR ?? DEFAULT_MAX_LIVE_PER_HOUR);
  if (!(await consumeHourlyBudget(cache, now, maxPerHour))) {
    return { refreshed: false, reason: 'budget_exhausted' };
  }

  if (cache) {
    await cache.put(lockUrl, new Response('1', { headers: { 'Cache-Control': 'public, max-age=60' } }));
  }

  // Prefer refreshing the stations near the user first (up to 400 per live batch).
  const allGasBuddyIds = tile.stations
    .map((r) => (Array.isArray(r) ? r[0] : String(r?.station?.id || '')))
    .filter((id) => /^\d+$/.test(id));
  if (!allGasBuddyIds.length) return { refreshed: false, reason: 'no_gasbuddy_ids' };

  let ids;
  if (focusIds && focusIds.size > 0) {
    const prioritized = allGasBuddyIds.filter((id) => focusIds.has(id));
    const rest = allGasBuddyIds.filter((id) => !focusIds.has(id));
    ids = [...prioritized, ...rest].slice(0, MAX_LIVE_STATIONS_PER_REFRESH);
  } else {
    ids = allGasBuddyIds.slice(0, MAX_LIVE_STATIONS_PER_REFRESH);
  }

  const csrf = env.GASBUDDY_CSRF || DEFAULT_CSRF;

  try {
    const { url, headers } = buildGasBuddyGraphQLRequest({ latitude: 0, longitude: 0 });
    const response = await fetchImpl(url, {
      method: 'POST',
      headers: { ...headers, gbcsrf: csrf },
      body: JSON.stringify({ query: priceQuery(ids, false), variables: {} }),
      signal: AbortSignal.timeout(12_000),
    });

    if (!response.ok) {
      const retryAfter = Number(response.headers.get('retry-after')) || (response.status === 429 || response.status === 403 ? 120 : 15);
      await setCooldown(cache, retryAfter);
      return { refreshed: false, reason: `upstream_http_${response.status}` };
    }

    const body = await response.json();
    if (body?.errors?.length) {
      await setCooldown(cache, 60);
      return { refreshed: false, reason: 'upstream_graphql_error' };
    }

    const freshStations = validatePriceBatch(body?.data, ids);
    const byId = new Map(freshStations.map((s) => [String(s.id), s.prices]));
    const observedAt = new Date(now).toISOString();

    // Re-read the freshest tile from R2 right before writing and use conditional ETag
    // optimistic concurrency so an hourly sync that finished during the provider fetch
    // never loses newer prices, newly added stations, or daily history.
    let finalTile = null;
    let updatedCount = 0;
    let written = false;

    for (let attempt = 0; attempt < MAX_MERGE_ATTEMPTS; attempt += 1) {
      const { tile: latestTile, etag } = await readLatestTileWithEtag(env, key);
      const baseTile = latestTile && Array.isArray(latestTile.stations) ? latestTile : tile;
      const isV2 = baseTile.v === 2;
      updatedCount = 0;

      const nextStations = baseTile.stations.map((raw) => {
        const id = Array.isArray(raw) ? raw[0] : String(raw?.station?.id || '');
        const incomingPrices = byId.get(id);
        if (!incomingPrices) return raw;
        const unpacked = unpackStationRow(raw);
        const { prices: mergedPrices, changed } = mergeStationPricesMonotonic(unpacked.station.prices, incomingPrices);
        const offersE85 = unpacked.station.offersE85 === true || mergedPrices.some((p) => p?.fuelProduct === 'e85');
        if (!changed && offersE85 === unpacked.station.offersE85) return raw;
        updatedCount += 1;
        const nextObservedAt =
          parseTimestampMs(observedAt) >= parseTimestampMs(unpacked.observedAt) ? observedAt : unpacked.observedAt;
        const nextEntry = {
          ...unpacked,
          observedAt: nextObservedAt,
          station: { ...unpacked.station, offersE85, prices: mergedPrices },
        };
        return isV2 ? packStationEntry(nextEntry) : nextEntry;
      });

      const nextLiveRefreshedAt =
        parseTimestampMs(observedAt) >= parseTimestampMs(baseTile.liveRefreshedAt)
          ? observedAt
          : baseTile.liveRefreshedAt;

      const nextTile = {
        ...baseTile,
        liveRefreshedAt: nextLiveRefreshedAt,
        stations: nextStations,
      };

      const compressed = await gzipJson(nextTile);
      const putResult = await env.FUEL_TILES.put(key, compressed, {
        ...(etag ? { onlyIf: { etagMatches: etag } } : {}),
        httpMetadata: {
          contentType: 'application/json',
          contentEncoding: 'gzip',
          cacheControl: 'public, max-age=300',
        },
        customMetadata: {
          liveRefreshedAt: nextLiveRefreshedAt,
          stationCount: String(nextStations.length),
        },
      });
      // In Cloudflare R2, conditional put returns null when the ETag changed concurrently.
      if (putResult === null && etag) {
        continue;
      }
      finalTile = nextTile;
      written = true;
      break;
    }

    if (!written) {
      return { refreshed: false, reason: 'concurrent_write_conflict' };
    }

    if (cache && finalTile) {
      await cache.put(
        `https://fuel-up-tiles.local/${key}`,
        new Response(JSON.stringify(finalTile), {
          headers: {
            'Content-Type': 'application/json',
            'Cache-Control': 'public, max-age=300',
          },
        })
      );
    }

    return { refreshed: true, updatedCount, observedAt };
  } catch (error) {
    await setCooldown(cache, 30);
    return { refreshed: false, reason: error?.name === 'TimeoutError' ? 'timeout' : 'error' };
  }
}
