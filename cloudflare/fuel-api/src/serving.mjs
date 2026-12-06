// Core edge serving for Fuel Up on Cloudflare Workers + R2 tiles.
import { normalizeGasBuddyResponse, calculateDistanceMiles } from '../../../supabase/functions/_shared/core.mjs';
import { sanitizeStationQuotesForFuelType } from '../../../supabase/functions/_shared/stationData.mjs';
import { freshReportedStation, visibleReportedQuote, isFreshReportedPrice } from '../../../supabase/functions/_shared/reportedPrices.mjs';
import { ServiceError, validateInput } from '../../../supabase/functions/_shared/gasPrices.mjs';
import {
  FUEL_PRODUCT_BY_TYPE,
  gunzipJson,
  gzipJson,
  nationalKey,
  tileCoordsForPoint,
  tileKey,
  tilesForCircle,
} from './tiles.mjs';
import { refreshTileLive, shouldLiveRefreshTile } from './liveRefresh.mjs';

const TILE_CACHE_URL_PREFIX = 'https://fuel-up-tiles.local/';
const TILE_EDGE_CACHE_SECONDS = 300;
const NATIONAL_EDGE_CACHE_SECONDS = 300;
const LOCAL_HISTORY_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

export async function loadTile(key, { env, cache = null, bypassCache = false }) {
  const cacheUrl = `${TILE_CACHE_URL_PREFIX}${key}`;
  if (cache && !bypassCache) {
    const cached = await cache.match(cacheUrl);
    if (cached) {
      return await cached.json();
    }
  }
  const obj = await env.FUEL_TILES.get(key);
  if (!obj) return null;
  const buf = await obj.arrayBuffer();
  let tile;
  if (key.endsWith('.gz')) {
    tile = await gunzipJson(buf);
  } else {
    tile = JSON.parse(new TextDecoder().decode(buf));
  }
  if (cache) {
    await cache.put(
      cacheUrl,
      new Response(JSON.stringify(tile), {
        headers: {
          'Content-Type': 'application/json',
          'Cache-Control': `public, max-age=${TILE_EDGE_CACHE_SECONDS}`,
        },
      })
    );
  }
  return tile;
}

function collectTileEntries(tiles, input) {
  const seen = new Set();
  const entries = [];
  for (const tile of tiles) {
    if (!tile || !Array.isArray(tile.stations)) continue;
    for (const entry of tile.stations) {
      const station = entry?.station;
      const id = String(station?.id || '');
      if (!id || seen.has(id)) continue;
      if (!Number.isFinite(station.latitude) || !Number.isFinite(station.longitude)) continue;
      const distanceMiles = calculateDistanceMiles(input, station);
      if (distanceMiles > input.radiusMiles) continue;
      seen.add(id);
      entries.push({ entry, tile, distanceMiles });
    }
  }
  return entries;
}

function buildLocalTrendRowsFromEntries(matchedEntries, fuelType, now) {
  const product = FUEL_PRODUCT_BY_TYPE[fuelType];
  if (!product) return [];
  const cutoffMs = now - LOCAL_HISTORY_MAX_AGE_MS;
  const rows = [];

  for (const { entry, tile } of matchedEntries) {
    const station = entry.station;
    const series = entry.daily?.[product];
    const days = tile?.days;
    if (!Array.isArray(series) || !Array.isArray(days)) continue;
    for (let i = 0; i < series.length && i < days.length; i++) {
      const point = series[i];
      if (!Array.isArray(point) || point.length < 3) continue;
      const [price, observedAt, postedTime] = point;
      const observedMs = Date.parse(observedAt || '');
      if (!Number.isFinite(observedMs) || observedMs < cutoffMs || observedMs > now) continue;
      if (!isFreshReportedPrice(price, postedTime, observedMs)) continue;
      rows.push({
        station_id: String(station.id),
        station_name: station.name || '',
        latitude: station.latitude,
        longitude: station.longitude,
        provider_id: 'gasbuddy',
        fuel_type: fuelType,
        price: Number(price),
        created_at: observedAt,
        updated_at_source: postedTime,
      });
    }
  }

  rows.sort((a, b) => a.created_at.localeCompare(b.created_at) || a.station_id.localeCompare(b.station_id));
  return rows;
}

export function buildCompactLocalTrends(rows, visibleStationIds) {
  const buckets = new Map();
  const stationRange = new Map();

  for (const row of rows) {
    if (visibleStationIds && visibleStationIds.size > 0 && !visibleStationIds.has(row.station_id)) continue;
    const dayKey = String(row.created_at).slice(0, 10);
    let bucket = buckets.get(dayKey);
    if (!bucket) {
      bucket = { sum: 0, count: 0, latestAt: row.created_at };
      buckets.set(dayKey, bucket);
    }
    bucket.sum += row.price;
    bucket.count += 1;
    if (row.created_at > bucket.latestAt) bucket.latestAt = row.created_at;

    let range = stationRange.get(row.station_id);
    if (!range) {
      range = { first: row.price, last: row.price, min: row.price, max: row.price, samples: 1 };
      stationRange.set(row.station_id, range);
    } else {
      range.last = row.price;
      if (row.price < range.min) range.min = row.price;
      if (row.price > range.max) range.max = row.price;
      range.samples += 1;
    }
  }

  const averagePricesByDay = [...buckets.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([day, b]) => ({
      day,
      date: b.latestAt,
      price: Number((b.sum / b.count).toFixed(4)),
      stationCount: b.count,
    }));

  let overallTrend = null;
  if (averagePricesByDay.length >= 2) {
    const delta = Number((averagePricesByDay.at(-1).price - averagePricesByDay[0].price).toFixed(4));
    overallTrend = {
      delta,
      isIncrease: delta > 0,
      isDecrease: delta < 0,
    };
  }

  return {
    averagePricesByDay,
    overallTrend,
    trackedStationCount: stationRange.size,
  };
}

export async function handleNearby({ input: rawInput, env, ctx = null, cache = null, fetchImpl = fetch, now = Date.now() }) {
  const input = validateInput(rawInput);
  const tileSpecs = tilesForCircle(input.latitude, input.longitude, input.radiusMiles);
  const loadedTiles = await Promise.all(
    tileSpecs.map((spec) => loadTile(spec.key, { env, cache, bypassCache: input.forceRefresh }))
  );

  // Trigger bounded Tier-2 live refresh for the user's primary tile without blocking response.
  const liveEnabled = String(env.LIVE_REFRESH_ENABLED || 'false') === 'true';
  const liveTtlMs = Math.max(60, Number(env.LIVE_REFRESH_TTL_SECONDS || 300)) * 1000;
  const primaryCoords = tileCoordsForPoint(input.latitude, input.longitude);
  const primaryKey = tileKey(primaryCoords.latIdx, primaryCoords.lonIdx);
  const primaryIndex = tileSpecs.findIndex((s) => s.key === primaryKey);
  const primaryTile = primaryIndex >= 0 ? loadedTiles[primaryIndex] : loadedTiles.find(Boolean);

  let liveRefreshQueued = false;
  if (
    primaryTile &&
    (input.forceRefresh || shouldLiveRefreshTile(primaryTile, { now, ttlMs: liveTtlMs, enabled: liveEnabled }))
  ) {
    liveRefreshQueued = true;
    const refreshPromise = refreshTileLive({
      tile: primaryTile,
      key: primaryIndex >= 0 ? primaryKey : tileSpecs[loadedTiles.indexOf(primaryTile)].key,
      env,
      cache,
      fetchImpl,
      now,
    });
    if (ctx && typeof ctx.waitUntil === 'function') {
      ctx.waitUntil(refreshPromise);
    } else {
      await refreshPromise;
    }
  }

  const matched = collectTileEntries(loadedTiles, input);
  const observed = new Map(matched.map(({ entry }) => [String(entry.station.id), entry.observedAt]));
  const normalized =
    normalizeGasBuddyResponse({
      origin: input,
      fuelType: input.fuelType,
      payload: {
        data: {
          locationBySearchTerm: {
            stations: {
              results: matched.map(({ entry }) => freshReportedStation(entry.station, now)),
            },
          },
        },
      },
    }) || [];

  const quotes = sanitizeStationQuotesForFuelType(normalized, input.fuelType)
    .map((quote) => ({
      ...quote,
      observedAt: observed.get(quote.stationId) || null,
      distanceMiles: calculateDistanceMiles(input, quote),
    }))
    .map((quote) => visibleReportedQuote(quote, now))
    .filter(Boolean)
    .filter((quote) => quote.distanceMiles <= input.radiusMiles && (!input.requiresE85 || quote.offersE85 === true));

  const times = matched.map(({ entry }) => entry.observedAt).filter(Boolean).sort();
  const visibleIds = new Set(quotes.map((q) => String(q.stationId)));
  const trendRows = buildLocalTrendRowsFromEntries(matched, input.fuelType, now);
  const localTrends = buildCompactLocalTrends(trendRows, visibleIds);

  return {
    version: 1,
    source: 'national-cache',
    quotes,
    localTrends,
    summary: {
      stationCount: matched.length,
      quoteCount: quotes.length,
      oldestObservedAt: times[0] || null,
      newestObservedAt: times.at(-1) || null,
      pricePolicy: 'reported-last-24-hours',
      edgeTilesRead: tileSpecs.length,
      liveRefreshQueued,
    },
  };
}

export async function handleLocalHistory({ input: rawInput, env, cache = null, now = Date.now() }) {
  const input = validateInput(rawInput);
  const tileSpecs = tilesForCircle(input.latitude, input.longitude, input.radiusMiles);
  const loadedTiles = await Promise.all(tileSpecs.map((spec) => loadTile(spec.key, { env, cache })));
  const matched = collectTileEntries(loadedTiles, input);
  const rows = buildLocalTrendRowsFromEntries(matched, input.fuelType, now);

  return {
    version: 1,
    scope: 'local-history',
    rows,
    sampling: 'first-reported-observation-per-UTC-day',
  };
}

export async function handleNational({ input, env, cache = null }) {
  const fuelType = input?.fuelType || 'regular';
  const requiresE85 = input?.requiresE85 === true;
  if (
    !['regular', 'midgrade', 'premium', 'diesel', 'e85'].includes(fuelType) ||
    (input?.requiresE85 != null && typeof input.requiresE85 !== 'boolean')
  ) {
    throw new ServiceError('INVALID_INPUT', 400);
  }
  const key = nationalKey(fuelType, requiresE85);
  const cacheUrl = `${TILE_CACHE_URL_PREFIX}${key}`;
  if (cache) {
    const cached = await cache.match(cacheUrl);
    if (cached) return await cached.json();
  }
  const obj = await env.FUEL_TILES.get(key);
  if (!obj) throw new ServiceError('CACHE_UNAVAILABLE', 503);
  const payload = await obj.json();
  if (cache) {
    await cache.put(
      cacheUrl,
      new Response(JSON.stringify(payload), {
        headers: {
          'Content-Type': 'application/json',
          'Cache-Control': `public, max-age=${NATIONAL_EDGE_CACHE_SECONDS}`,
        },
      })
    );
  }
  return payload;
}

export async function handleIngestBatch({ body, env, cache = null }) {
  const stations = body?.stations;
  const observedAt = body?.observedAt || new Date().toISOString();
  if (!Array.isArray(stations) || !stations.length || stations.length > 2500) {
    throw new ServiceError('INVALID_BATCH', 400);
  }

  // Group incoming station updates by tile key.
  const byTile = new Map();
  for (const s of stations) {
    const id = String(s?.id || '');
    if (!id || !Number.isFinite(s.latitude) || !Number.isFinite(s.longitude)) continue;
    const { latIdx, lonIdx } = tileCoordsForPoint(s.latitude, s.longitude);
    const key = tileKey(latIdx, lonIdx);
    let list = byTile.get(key);
    if (!list) {
      list = [];
      byTile.set(key, list);
    }
    list.push(s);
  }

  const todayUtc = observedAt.slice(0, 10);
  let tilesUpdated = 0;
  let stationsMerged = 0;

  for (const [key, incoming] of byTile.entries()) {
    const existing = (await loadTile(key, { env, cache, bypassCache: true })) || {
      v: 1,
      key,
      updatedAt: observedAt,
      days: [todayUtc],
      stations: [],
    };
    const days = Array.isArray(existing.days) ? [...existing.days] : [];
    let dayIndex = days.indexOf(todayUtc);
    if (dayIndex === -1) {
      days.push(todayUtc);
      days.sort();
      while (days.length > 8) {
        days.shift();
        for (const entry of existing.stations) {
          if (!entry.daily) continue;
          for (const series of Object.values(entry.daily)) {
            if (Array.isArray(series)) series.shift();
          }
        }
      }
      dayIndex = days.indexOf(todayUtc);
    }

    const stationMap = new Map(existing.stations.map((e) => [String(e.station.id), e]));
    for (const s of incoming) {
      const id = String(s.id);
      const prev = stationMap.get(id);
      const mergedStation = prev ? { ...prev.station, ...s } : s;
      mergedStation.offersE85 =
        mergedStation.offersE85 === true ||
        (Array.isArray(mergedStation.prices) && mergedStation.prices.some((p) => p?.fuelProduct === 'e85'));

      const daily = prev?.daily ? { ...prev.daily } : {};
      // Record first fresh reported observation of the UTC day per product.
      if (Array.isArray(mergedStation.prices)) {
        for (const entry of mergedStation.prices) {
          const prod = entry?.fuelProduct;
          if (!prod) continue;
          const payment = entry.credit?.price > 0 ? entry.credit : entry.cash?.price > 0 ? entry.cash : null;
          if (!payment || !isFreshReportedPrice(payment.price, payment.postedTime, Date.parse(observedAt))) continue;
          const series = Array.isArray(daily[prod]) ? [...daily[prod]] : new Array(days.length).fill(null);
          while (series.length < days.length) series.push(null);
          if (series[dayIndex] == null) {
            series[dayIndex] = [Number(payment.price), observedAt, payment.postedTime];
          }
          daily[prod] = series;
        }
      }

      stationMap.set(id, {
        station: mergedStation,
        observedAt,
        daily,
      });
      stationsMerged += 1;
    }

    const nextTile = {
      v: 1,
      key,
      updatedAt: observedAt,
      liveRefreshedAt: observedAt,
      days,
      stations: [...stationMap.values()],
    };
    const compressed = await gzipJson(nextTile);
    await env.FUEL_TILES.put(key, compressed, {
      httpMetadata: { contentType: 'application/json', contentEncoding: 'gzip', cacheControl: 'public, max-age=300' },
    });
    if (cache) {
      await cache.delete(`${TILE_CACHE_URL_PREFIX}${key}`);
    }
    tilesUpdated += 1;
  }

  return { ok: true, tilesUpdated, stationsMerged, observedAt };
}
