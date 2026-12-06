// Safe, bounded Tier-2 live refresh for active 1.0° compact tiles via GasBuddy GraphQL batch API.
import { buildGasBuddyGraphQLRequest } from '../../../supabase/functions/_shared/core.mjs';
import { priceQuery, validatePriceBatch } from '../../../supabase/functions/_shared/nationalPriceBatch.mjs';
import { gzipJson, packStationEntry, unpackStationRow } from './tiles.mjs';

const DEFAULT_CSRF = '1.Y2RjCddx4SvvGneh';
const MAX_LIVE_STATIONS_PER_REFRESH = 400;
const COOLDOWN_CACHE_URL = 'https://fuel-up-internal.local/cooldown/gasbuddy';
const LOCK_URL_PREFIX = 'https://fuel-up-internal.local/live-lock/';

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

export function shouldLiveRefreshTile(tile, { now = Date.now(), ttlMs = 300_000, enabled = true } = {}) {
  if (!enabled || !tile || !Array.isArray(tile.stations) || tile.stations.length === 0) return false;
  const stamp = Date.parse(tile.liveRefreshedAt || tile.updatedAt || '');
  if (!Number.isFinite(stamp)) return true;
  return now - stamp >= ttlMs;
}

export async function refreshTileLive({
  tile,
  key,
  focusIds = null,
  env,
  cache = null,
  fetchImpl = fetch,
  now = Date.now(),
}) {
  if (!env?.FUEL_TILES || !tile?.stations?.length) return { refreshed: false, reason: 'no_tile' };
  if (await isInCooldown(cache)) return { refreshed: false, reason: 'cooldown' };

  const lockUrl = `${LOCK_URL_PREFIX}${encodeURIComponent(key)}`;
  if (cache) {
    if (await cache.match(lockUrl)) return { refreshed: false, reason: 'locked' };
    await cache.put(lockUrl, new Response('1', { headers: { 'Cache-Control': 'public, max-age=45' } }));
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

    let updatedCount = 0;
    const isV2 = tile.v === 2;
    const nextStations = tile.stations.map((raw) => {
      const id = Array.isArray(raw) ? raw[0] : String(raw?.station?.id || '');
      const prices = byId.get(id);
      if (!prices) return raw;
      updatedCount += 1;
      const unpacked = unpackStationRow(raw);
      const offersE85 = unpacked.station.offersE85 === true || prices.some((p) => p?.fuelProduct === 'e85');
      const nextEntry = {
        ...unpacked,
        observedAt,
        station: { ...unpacked.station, offersE85, prices },
      };
      return isV2 ? packStationEntry(nextEntry) : nextEntry;
    });

    const nextTile = {
      ...tile,
      liveRefreshedAt: observedAt,
      stations: nextStations,
    };

    const compressed = await gzipJson(nextTile);
    await env.FUEL_TILES.put(key, compressed, {
      httpMetadata: {
        contentType: 'application/json',
        contentEncoding: 'gzip',
        cacheControl: 'public, max-age=300',
      },
      customMetadata: {
        liveRefreshedAt: observedAt,
        stationCount: String(nextStations.length),
      },
    });

    if (cache) {
      await cache.put(
        `https://fuel-up-tiles.local/${key}`,
        new Response(JSON.stringify(nextTile), {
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
