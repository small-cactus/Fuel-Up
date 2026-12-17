// Core edge serving for Fuel Up on Cloudflare Workers + R2 (1.0° compact v2 tiles).
import { normalizeFuelUpStationResponse, calculateDistanceMiles } from '../../../supabase/functions/_shared/core.mjs';
import { encodePublicStationId } from '../../../supabase/functions/_shared/publicStationId.mjs';
import { sanitizeStationQuotesForFuelType } from '../../../supabase/functions/_shared/stationData.mjs';
import { freshReportedStation, visibleReportedQuote, isFreshReportedPrice } from '../../../supabase/functions/_shared/reportedPrices.mjs';
import { ServiceError, validateInput } from '../../../supabase/functions/_shared/gasPrices.mjs';
import {
  FUEL_PRODUCT_BY_TYPE,
  gunzipText,
  gzipJson,
  nationalKey,
  normalizeIsoTimestamp,
  packStationEntry,
  tileCoordsForPoint,
  tileKey,
  tilesForCircle,
  unpackStationRow,
} from './tiles.mjs';
import { refreshTileLive, shouldLiveRefreshTile } from './liveRefresh.mjs';
import { loadRuntimeConfig } from './config.mjs';

const TILE_CACHE_URL_PREFIX = 'https://fuel-up-tiles.local/';
const TILE_EDGE_CACHE_SECONDS = 300;
const NATIONAL_EDGE_CACHE_SECONDS = 300;
const LOCAL_HISTORY_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const DEFAULT_PRICE_MAX_AGE_MS = 24 * 60 * 60 * 1000;

// Bounded in-isolate parsed tile LRU cache avoids repeated multi-MB JSON.parse CPU spikes
// in dense metros (Bay Area / LA / NYC), keeping Worker invocations well under the 10ms free-tier CPU limit.
const ISOLATE_TILE_CACHE = new Map();
const MAX_ISOLATE_TILES = 12;
const ISOLATE_TILE_TTL_MS = TILE_EDGE_CACHE_SECONDS * 1000;

function getIsolateTile(key, now = Date.now()) {
  const entry = ISOLATE_TILE_CACHE.get(key);
  if (!entry) return null;
  if (now - entry.storedAt > ISOLATE_TILE_TTL_MS) {
    ISOLATE_TILE_CACHE.delete(key);
    return null;
  }
  // Refresh LRU order.
  ISOLATE_TILE_CACHE.delete(key);
  ISOLATE_TILE_CACHE.set(key, entry);
  return entry.tile;
}

function setIsolateTile(key, tile, now = Date.now()) {
  if (!tile) return;
  if (ISOLATE_TILE_CACHE.has(key)) ISOLATE_TILE_CACHE.delete(key);
  while (ISOLATE_TILE_CACHE.size >= MAX_ISOLATE_TILES) {
    const oldest = ISOLATE_TILE_CACHE.keys().next().value;
    if (oldest !== undefined) ISOLATE_TILE_CACHE.delete(oldest);
    else break;
  }
  ISOLATE_TILE_CACHE.set(key, { tile, storedAt: now });
}

export function clearIsolateTileCache() {
  ISOLATE_TILE_CACHE.clear();
}

function isFreshWithin(price, postedAt, now, maxAgeMs) {
  if (maxAgeMs === DEFAULT_PRICE_MAX_AGE_MS) return isFreshReportedPrice(price, postedAt, now);
  const posted = Date.parse(postedAt || '');
  return Number.isFinite(price) && price > 0 && Number.isFinite(posted) && posted <= now && now - posted <= maxAgeMs;
}

function filterStationByMaxAge(station, now, maxAgeMs) {
  if (maxAgeMs === DEFAULT_PRICE_MAX_AGE_MS) return freshReportedStation(station, now);
  const offersE85 = station.offersE85 === true || (station.prices || []).some((entry) => entry.fuelProduct === 'e85');
  return {
    ...station,
    offersE85,
    prices: (station.prices || [])
      .map((entry) => {
        const fresh = (payment) => (isFreshWithin(payment?.price, payment?.postedTime, now, maxAgeMs) ? payment : null);
        return { ...entry, credit: fresh(entry.credit), cash: fresh(entry.cash) };
      })
      .filter((entry) => entry.credit || entry.cash),
  };
}

export async function loadTile(key, { env, cache = null, bypassCache = false }) {
  const useIsolateCache = !bypassCache && cache !== null;
  if (useIsolateCache) {
    const mem = getIsolateTile(key);
    if (mem) return mem;
  }
  const cacheUrl = `${TILE_CACHE_URL_PREFIX}${key}`;
  if (cache && !bypassCache) {
    const cached = await cache.match(cacheUrl);
    if (cached) {
      const tile = await cached.json();
      setIsolateTile(key, tile);
      return tile;
    }
  }
  const obj = await env.FUEL_TILES.get(key);
  if (!obj) return null;
  const buf = await obj.arrayBuffer();
  const text = key.endsWith('.gz')
    ? await gunzipText(buf)
    : new TextDecoder().decode(buf);
  const tile = JSON.parse(text);
  // Never waste CPU serializing or populating edge/isolate cache when bypassing cache (e.g. ingest).
  if (cache && !bypassCache) {
    setIsolateTile(key, tile);
    await cache.put(
      cacheUrl,
      new Response(text, {
        headers: {
          'Content-Type': 'application/json',
          'Cache-Control': `public, max-age=${TILE_EDGE_CACHE_SECONDS}`,
        },
      })
    );
  }
  return tile;
}

// Bounding-box prefilter + exact spherical radius filter BEFORE unpacking compact v2 tuples.
function collectTileEntries(tiles, input) {
  const latDeg = input.radiusMiles / 68.7;
  const cosLat = Math.max(0.05, Math.cos((input.latitude * Math.PI) / 180));
  const lonDeg = input.radiusMiles / (68.7 * cosLat);
  const minLat = input.latitude - latDeg;
  const maxLat = input.latitude + latDeg;
  const minLon = input.longitude - lonDeg;
  const maxLon = input.longitude + lonDeg;

  const seen = new Set();
  const entries = [];
  for (const tile of tiles) {
    if (!tile || !Array.isArray(tile.stations)) continue;
    for (const raw of tile.stations) {
      const isArr = Array.isArray(raw);
      const id = isArr ? raw[0] : String(raw?.station?.id || '');
      if (!id || seen.has(id)) continue;
      const lat = isArr ? raw[1] : raw?.station?.latitude;
      const lon = isArr ? raw[2] : raw?.station?.longitude;
      if (!Number.isFinite(lat) || !Number.isFinite(lon)) continue;
      // Fast bbox reject avoids trig + object allocation for >90% of stations in 1.0° metro tiles.
      if (lat < minLat || lat > maxLat) continue;
      if (minLon >= -180 && maxLon <= 180 && (lon < minLon || lon > maxLon)) continue;

      const distanceMiles = calculateDistanceMiles(input, { latitude: lat, longitude: lon });
      if (distanceMiles > input.radiusMiles) continue;
      seen.add(id);
      entries.push({ entry: unpackStationRow(raw), tile, distanceMiles });
    }
  }
  return entries;
}

function buildLocalTrendRowsFromEntries(matchedEntries, fuelType, now, maxAgeMs = DEFAULT_PRICE_MAX_AGE_MS) {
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
      const [price, rawObservedAt, rawPostedTime] = point;
      const observedAt = normalizeIsoTimestamp(rawObservedAt);
      const postedTime = normalizeIsoTimestamp(rawPostedTime);
      const observedMs = Date.parse(observedAt || '');
      if (!Number.isFinite(observedMs) || observedMs < cutoffMs || observedMs > now) continue;
      if (!isFreshWithin(price, postedTime, observedMs, maxAgeMs)) continue;
      rows.push({
        station_id: encodePublicStationId(station.id),
        station_name: station.name || '',
        latitude: station.latitude,
        longitude: station.longitude,
        provider_id: 'fuelup',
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

// Compact bundled local history for instant Trends hydration from a single Home response.
// Avoids repeating station_name/lat/lon/provider_id/fuel_type thousands of times.
function buildCompactHistoryForBundle(rows, visibleIds) {
  const byStation = {};
  for (const row of rows) {
    if (visibleIds && visibleIds.size > 0 && !visibleIds.has(row.station_id)) continue;
    let list = byStation[row.station_id];
    if (!list) {
      list = [];
      byStation[row.station_id] = list;
    }
    list.push([row.price, row.created_at, row.updated_at_source]);
  }
  return byStation;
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
      date: `${day}T00:00:00.000Z`,
      latestObservedAt: b.latestAt,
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
  const runtimeCfg = await loadRuntimeConfig({ env, cache });
  const maxAgeHours = Number(runtimeCfg?.prices?.maxAgeHours);
  const priceMaxAgeMs = Number.isFinite(maxAgeHours) && maxAgeHours > 0 ? maxAgeHours * 60 * 60 * 1000 : DEFAULT_PRICE_MAX_AGE_MS;
  const tileSpecs = tilesForCircle(input.latitude, input.longitude, input.radiusMiles);
  const loadedTiles = await Promise.all(
    tileSpecs.map((spec) => loadTile(spec.key, { env, cache, bypassCache: input.forceRefresh }))
  );

  const matched = collectTileEntries(loadedTiles, input);
  const matchedIds = new Set(matched.map(({ entry }) => String(entry.station.id)));

  // Trigger bounded Tier-2 live refresh for the user's primary tile without blocking response.
  // Kill switch (env.LIVE_REFRESH_ENABLED !== 'true' or runtimeCfg.features.liveRefreshEnabled === false)
  // ALWAYS blocks provider requests, even when forceRefresh is true (forceRefresh only bypasses edge cache).
  const liveEnabled =
    String(env.LIVE_REFRESH_ENABLED || 'false') === 'true' &&
    runtimeCfg?.features?.liveRefreshEnabled !== false;
  const liveTtlMs = Math.max(60, Number(env.LIVE_REFRESH_TTL_SECONDS || 300)) * 1000;
  const effectiveTtlMs = input.forceRefresh ? Math.min(liveTtlMs, 60_000) : liveTtlMs;
  const primaryCoords = tileCoordsForPoint(input.latitude, input.longitude);
  const primaryKey = tileKey(primaryCoords.latIdx, primaryCoords.lonIdx);
  const primaryIndex = tileSpecs.findIndex((s) => s.key === primaryKey);
  const primaryTile = primaryIndex >= 0 ? loadedTiles[primaryIndex] : loadedTiles.find(Boolean);

  let liveRefreshQueued = false;
  if (
    liveEnabled &&
    primaryTile &&
    shouldLiveRefreshTile(primaryTile, { now, ttlMs: effectiveTtlMs, enabled: liveEnabled })
  ) {
    liveRefreshQueued = true;
    const refreshPromise = refreshTileLive({
      tile: primaryTile,
      key: primaryIndex >= 0 ? primaryKey : tileSpecs[loadedTiles.indexOf(primaryTile)].key,
      focusIds: matchedIds,
      env,
      cache,
      fetchImpl,
      now,
      enabled: liveEnabled,
    });
    if (ctx && typeof ctx.waitUntil === 'function') {
      ctx.waitUntil(refreshPromise);
    } else {
      await refreshPromise;
    }
  }

  const observed = new Map(matched.map(({ entry }) => [String(entry.station.id), entry.observedAt]));
  const normalized =
    normalizeFuelUpStationResponse({
      origin: input,
      fuelType: input.fuelType,
      payload: {
        data: {
          locationBySearchTerm: {
            stations: {
              results: matched.map(({ entry }) => filterStationByMaxAge(entry.station, now, priceMaxAgeMs)),
            },
          },
        },
      },
    }) || [];

  const quotes = sanitizeStationQuotesForFuelType(normalized, input.fuelType)
    .map((quote) => {
      const rawId = String(quote.stationId || '');
      return {
        ...quote,
        stationId: encodePublicStationId(rawId),
        providerId: !quote.providerId || String(quote.providerId).toLowerCase() === 'gasbuddy' ? 'fuelup' : quote.providerId,
        sourceLabel: !quote.sourceLabel || /gasbuddy/i.test(String(quote.sourceLabel)) ? 'Fuel Up' : quote.sourceLabel,
        observedAt: observed.get(rawId) || null,
        distanceMiles: calculateDistanceMiles(input, quote),
      };
    })
    .map((quote) => {
      if (priceMaxAgeMs === DEFAULT_PRICE_MAX_AGE_MS) return visibleReportedQuote(quote, now);
      if (quote?.providerTier === 'station' && !quote.isEstimated && isFreshWithin(quote.price, quote.updatedAt, now, priceMaxAgeMs)) {
        return quote;
      }
      return visibleReportedQuote(quote, now);
    })
    .filter(Boolean)
    .filter((quote) => quote.distanceMiles <= input.radiusMiles && (!input.requiresE85 || quote.offersE85 === true));

  const times = matched.map(({ entry }) => entry.observedAt).filter(Boolean).sort();
  const visibleIds = new Set(quotes.map((q) => String(q.stationId)));
  const trendRows = buildLocalTrendRowsFromEntries(matched, input.fuelType, now, priceMaxAgeMs);
  const localTrends = buildCompactLocalTrends(trendRows, visibleIds);
  const localHistoryByStation = buildCompactHistoryForBundle(trendRows, visibleIds);

  return {
    version: 1,
    source: 'national-cache',
    quotes,
    localTrends,
    localHistoryByStation,
    summary: {
      stationCount: matched.length,
      quoteCount: quotes.length,
      oldestObservedAt: times[0] || null,
      newestObservedAt: times.at(-1) || null,
      pricePolicy: `reported-last-${Math.round(priceMaxAgeMs / 3600000)}-hours`,
      priceMaxAgeMs,
      edgeTilesRead: tileSpecs.length,
      liveRefreshQueued,
    },
  };
}

export async function handleLocalHistory({ input: rawInput, env, cache = null, now = Date.now() }) {
  const input = validateInput(rawInput);
  const runtimeCfg = await loadRuntimeConfig({ env, cache });
  const maxAgeHours = Number(runtimeCfg?.prices?.maxAgeHours);
  const priceMaxAgeMs = Number.isFinite(maxAgeHours) && maxAgeHours > 0 ? maxAgeHours * 60 * 60 * 1000 : DEFAULT_PRICE_MAX_AGE_MS;
  const tileSpecs = tilesForCircle(input.latitude, input.longitude, input.radiusMiles);
  const loadedTiles = await Promise.all(tileSpecs.map((spec) => loadTile(spec.key, { env, cache })));
  const matched = collectTileEntries(loadedTiles, input);
  const rows = buildLocalTrendRowsFromEntries(matched, input.fuelType, now, priceMaxAgeMs);

  return {
    version: 1,
    scope: 'local-history',
    rows,
    sampling: 'first-reported-observation-per-UTC-day',
  };
}

const ALLOWED_CORRIDOR_FUEL_TYPES = new Set(['regular', 'midgrade', 'premium', 'diesel', 'e85']);

function downsamplePolylinePoints(points, maxPoints = 20) {
  if (points.length <= maxPoints) return points;
  const out = [];
  const step = (points.length - 1) / (maxPoints - 1);
  for (let i = 0; i < maxPoints; i++) {
    out.push(points[Math.min(points.length - 1, Math.round(i * step))]);
  }
  return out;
}

function buildProjectedSegments(points, cumMiles, refLat) {
  const cosLat = Math.max(0.05, Math.cos((refLat * Math.PI) / 180));
  const lonScale = 69.172 * cosLat;
  const latScale = 69.054;
  const segs = [];
  for (let i = 0; i < points.length - 1; i++) {
    const ax = points[i][1] * lonScale;
    const ay = points[i][0] * latScale;
    const bx = points[i + 1][1] * lonScale;
    const by = points[i + 1][0] * latScale;
    const dx = bx - ax;
    const dy = by - ay;
    const lenSq = dx * dx + dy * dy;
    segs.push({
      ax,
      ay,
      dx,
      dy,
      invLenSq: lenSq > 1e-9 ? 1 / lenSq : 0,
      cumStart: cumMiles[i],
      segMiles: cumMiles[i + 1] - cumMiles[i],
    });
  }
  return { lonScale, latScale, segs };
}

function projectPointOntoSegments(lat, lon, projected) {
  const sx = lon * projected.lonScale;
  const sy = lat * projected.latScale;
  const segs = projected.segs;
  let bestOffSq = Infinity;
  let bestAlong = 0;

  for (let i = 0; i < segs.length; i++) {
    const s = segs[i];
    const rx = sx - s.ax;
    const ry = sy - s.ay;
    let t = s.invLenSq > 0 ? (rx * s.dx + ry * s.dy) * s.invLenSq : 0;
    if (t < 0) t = 0;
    else if (t > 1) t = 1;
    const px = rx - t * s.dx;
    const py = ry - t * s.dy;
    const distSq = px * px + py * py;
    if (distSq < bestOffSq) {
      bestOffSq = distSq;
      bestAlong = s.cumStart + t * s.segMiles;
    }
  }

  return { alongMiles: bestAlong, offRouteMiles: Math.sqrt(bestOffSq) };
}

export async function handleCorridor({ input: rawInput, env, cache = null, now = Date.now() }) {
  const rawPoints = rawInput?.points;
  const fuelType = rawInput?.fuelType || 'regular';
  const requiresE85 = rawInput?.requiresE85 === true;
  const bufferMiles = rawInput?.bufferMiles == null ? 2.5 : Number(rawInput.bufferMiles);

  if (
    !Array.isArray(rawPoints) ||
    rawPoints.length < 2 ||
    rawPoints.length > 60 ||
    !ALLOWED_CORRIDOR_FUEL_TYPES.has(fuelType) ||
    (rawInput?.requiresE85 != null && typeof rawInput.requiresE85 !== 'boolean') ||
    !Number.isFinite(bufferMiles) ||
    bufferMiles < 0.5 ||
    bufferMiles > 5.0
  ) {
    throw new ServiceError('INVALID_INPUT', 400);
  }

  const rawParsedPoints = [];
  for (const pt of rawPoints) {
    if (!Array.isArray(pt) || pt.length < 2) throw new ServiceError('INVALID_INPUT', 400);
    const lat = Number(pt[0]);
    const lon = Number(pt[1]);
    if (!Number.isFinite(lat) || !Number.isFinite(lon) || lat < -90 || lat > 90 || lon < -180 || lon > 180) {
      throw new ServiceError('INVALID_INPUT', 400);
    }
    rawParsedPoints.push([lat, lon]);
  }
  const points = downsamplePolylinePoints(rawParsedPoints, 20);

  const cumMiles = [0];
  let minLat = Infinity;
  let maxLat = -Infinity;
  let minLon = Infinity;
  let maxLon = -Infinity;
  for (let i = 0; i < points.length; i++) {
    const [lat, lon] = points[i];
    if (lat < minLat) minLat = lat;
    if (lat > maxLat) maxLat = lat;
    if (lon < minLon) minLon = lon;
    if (lon > maxLon) maxLon = lon;
    if (i > 0) {
      const seg = calculateDistanceMiles(
        { latitude: points[i - 1][0], longitude: points[i - 1][1] },
        { latitude: lat, longitude: lon }
      );
      cumMiles.push(cumMiles[i - 1] + seg);
    }
  }

  const corridorLengthMiles = cumMiles[cumMiles.length - 1];
  if (corridorLengthMiles <= 0 || corridorLengthMiles > 40) {
    throw new ServiceError('INVALID_INPUT', 400);
  }

  const midLat = (minLat + maxLat) / 2;
  const latPad = bufferMiles / 68.7;
  const lonPad = bufferMiles / (68.7 * Math.max(0.05, Math.cos((midLat * Math.PI) / 180)));
  const bboxMinLat = minLat - latPad;
  const bboxMaxLat = maxLat + latPad;
  const bboxMinLon = minLon - lonPad;
  const bboxMaxLon = maxLon + lonPad;

  const tileSpecs = [];
  const latStart = Math.floor(bboxMinLat);
  const latEnd = Math.floor(bboxMaxLat);
  const lonStart = Math.floor(bboxMinLon);
  const lonEnd = Math.floor(bboxMaxLon);
  for (let latIdx = latStart; latIdx <= latEnd; latIdx++) {
    for (let lonIdx = lonStart; lonIdx <= lonEnd; lonIdx++) {
      tileSpecs.push({ latIdx, lonIdx, key: tileKey(latIdx, lonIdx) });
    }
  }
  if (tileSpecs.length === 0 || tileSpecs.length > 12) {
    throw new ServiceError('INVALID_INPUT', 400);
  }

  const runtimeCfg = await loadRuntimeConfig({ env, cache });
  const maxAgeHours = Number(runtimeCfg?.prices?.maxAgeHours);
  const priceMaxAgeMs =
    Number.isFinite(maxAgeHours) && maxAgeHours > 0 ? maxAgeHours * 60 * 60 * 1000 : DEFAULT_PRICE_MAX_AGE_MS;

  const loadedTiles = await Promise.all(tileSpecs.map((spec) => loadTile(spec.key, { env, cache })));
  const projectedSegs = buildProjectedSegments(points, cumMiles, midLat);
  const seen = new Set();
  const matched = [];
  for (const tile of loadedTiles) {
    if (!tile || !Array.isArray(tile.stations)) continue;
    for (const raw of tile.stations) {
      const isArr = Array.isArray(raw);
      const id = isArr ? raw[0] : String(raw?.station?.id || '');
      if (!id || seen.has(id)) continue;
      const lat = isArr ? raw[1] : raw?.station?.latitude;
      const lon = isArr ? raw[2] : raw?.station?.longitude;
      if (!Number.isFinite(lat) || !Number.isFinite(lon)) continue;
      if (lat < bboxMinLat || lat > bboxMaxLat) continue;
      if (bboxMinLon >= -180 && bboxMaxLon <= 180 && (lon < bboxMinLon || lon > bboxMaxLon)) continue;

      const proj = projectPointOntoSegments(lat, lon, projectedSegs);
      if (proj.offRouteMiles > bufferMiles) continue;
      seen.add(id);
      matched.push({
        entry: unpackStationRow(raw),
        alongMiles: proj.alongMiles,
        offRouteMiles: proj.offRouteMiles,
      });
    }
  }

  const origin = { latitude: points[0][0], longitude: points[0][1] };
  const observed = new Map(matched.map(({ entry }) => [String(entry.station.id), entry.observedAt]));
  const projectionById = new Map(
    matched.map(({ entry, alongMiles, offRouteMiles }) => [
      String(entry.station.id),
      {
        corridorAlongMiles: Number(alongMiles.toFixed(2)),
        corridorOffRouteMiles: Number(offRouteMiles.toFixed(2)),
      },
    ])
  );

  const normalized =
    normalizeFuelUpStationResponse({
      origin,
      fuelType,
      payload: {
        data: {
          locationBySearchTerm: {
            stations: {
              results: matched.map(({ entry }) => filterStationByMaxAge(entry.station, now, priceMaxAgeMs)),
            },
          },
        },
      },
    }) || [];

  const quotes = sanitizeStationQuotesForFuelType(normalized, fuelType)
    .map((quote) => {
      const rawId = String(quote.stationId || '');
      const proj = projectionById.get(rawId) || {
        corridorAlongMiles: 0,
        corridorOffRouteMiles: 0,
      };
      return {
        ...quote,
        ...proj,
        stationId: encodePublicStationId(rawId),
        providerId: !quote.providerId || String(quote.providerId).toLowerCase() === 'gasbuddy' ? 'fuelup' : quote.providerId,
        sourceLabel: !quote.sourceLabel || /gasbuddy/i.test(String(quote.sourceLabel)) ? 'Fuel Up' : quote.sourceLabel,
        observedAt: observed.get(rawId) || null,
        distanceMiles: calculateDistanceMiles(origin, quote),
      };
    })
    .map((quote) => {
      if (priceMaxAgeMs === DEFAULT_PRICE_MAX_AGE_MS) return visibleReportedQuote(quote, now);
      if (quote?.providerTier === 'station' && !quote.isEstimated && isFreshWithin(quote.price, quote.updatedAt, now, priceMaxAgeMs)) {
        return quote;
      }
      return visibleReportedQuote(quote, now);
    })
    .filter(Boolean)
    .filter((quote) => !requiresE85 || quote.offersE85 === true);

  return {
    version: 1,
    scope: 'corridor',
    source: 'national-cache',
    quotes,
    summary: {
      stationCount: matched.length,
      quoteCount: quotes.length,
      corridorLengthMiles: Number(corridorLengthMiles.toFixed(2)),
      bufferMiles,
      edgeTilesRead: tileSpecs.length,
      pricePolicy: `reported-last-${Math.round(priceMaxAgeMs / 3600000)}-hours`,
      priceMaxAgeMs,
    },
  };
}

function sanitizePublicNationalPayload(value) {
  if (Array.isArray(value)) return value.map(sanitizePublicNationalPayload);
  if (!value || typeof value !== 'object') return value;
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    if (k === 'stationId' || k === 'station_id') {
      out[k] = encodePublicStationId(v);
    } else if ((k === 'providerId' || k === 'provider_id' || k === 'provider') && typeof v === 'string' && v.toLowerCase() === 'gasbuddy') {
      out[k] = 'fuelup';
    } else if ((k === 'sourceLabel' || k === 'source_label') && typeof v === 'string' && /gasbuddy/i.test(v)) {
      out[k] = 'Fuel Up';
    } else {
      out[k] = sanitizePublicNationalPayload(v);
    }
  }
  return out;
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
    if (cached) return sanitizePublicNationalPayload(await cached.json());
  }
  const obj = await env.FUEL_TILES.get(key);
  if (!obj) throw new ServiceError('CACHE_UNAVAILABLE', 503);
  const payload = sanitizePublicNationalPayload(await obj.json());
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

function samePackedPrices(a, b) {
  const arrA = Array.isArray(a) ? a : [];
  const arrB = Array.isArray(b) ? b : [];
  if (arrA.length !== arrB.length) return false;
  for (let i = 0; i < arrA.length; i++) {
    const x = arrA[i];
    const y = arrB[i];
    if (!Array.isArray(x) || !Array.isArray(y) || x.length !== y.length) return false;
    for (let j = 0; j < x.length; j++) {
      if (x[j] !== y[j]) return false;
    }
  }
  return true;
}

function sameDailyPoint(a, b) {
  if (a === b) return true;
  if (!Array.isArray(a) || !Array.isArray(b) || a.length < 3 || b.length < 3) return false;
  return a[0] === b[0] && a[1] === b[1] && a[2] === b[2];
}

export async function handleIngestBatch({ body, env, cache = null }) {
  const stations = body?.stations;
  const dailySnapshots = body?.dailySnapshots;
  const observedAt = normalizeIsoTimestamp(body?.observedAt) || new Date().toISOString();
  const observedMs = Date.parse(observedAt);
  const skipUnchanged = body?.skipUnchanged !== false;

  const hasStations = Array.isArray(stations) && stations.length > 0;
  const hasDaily = Array.isArray(dailySnapshots) && dailySnapshots.length > 0;
  if ((!hasStations && !hasDaily) || (stations?.length || 0) > 2500 || (dailySnapshots?.length || 0) > 5000) {
    throw new ServiceError('INVALID_BATCH', 400);
  }

  const byTile = new Map();
  const ensureBucket = (key) => {
    let bucket = byTile.get(key);
    if (!bucket) {
      bucket = { stations: [], daily: [] };
      byTile.set(key, bucket);
    }
    return bucket;
  };

  if (hasStations) {
    for (const s of stations) {
      const id = String(s?.id || '');
      if (!id || !Number.isFinite(s.latitude) || !Number.isFinite(s.longitude)) continue;
      const { latIdx, lonIdx } = tileCoordsForPoint(s.latitude, s.longitude);
      ensureBucket(tileKey(latIdx, lonIdx)).stations.push(s);
    }
  }
  if (hasDaily) {
    for (const d of dailySnapshots) {
      const id = String(d?.station_id || d?.stationId || '');
      if (!id || !Number.isFinite(d.latitude) || !Number.isFinite(d.longitude) || !d.day || !d.prices) continue;
      const { latIdx, lonIdx } = tileCoordsForPoint(d.latitude, d.longitude);
      ensureBucket(tileKey(latIdx, lonIdx)).daily.push(d);
    }
  }

  const todayUtc = observedAt.slice(0, 10);
  let tilesUpdated = 0;
  let tilesSkipped = 0;
  let stationsMerged = 0;

  for (const [key, bucket] of byTile.entries()) {
    const existing = (await loadTile(key, { env, cache, bypassCache: true })) || {
      v: 2,
      key,
      updatedAt: observedAt,
      days: [],
      stations: [],
    };
    const days = Array.isArray(existing.days) ? [...existing.days] : [];

    // Keep unchanged stations as raw compact v2 tuple arrays — NEVER unpack/repack all
    // ~2,800 stations in a dense metro tile when only ~20-50 stations changed.
    const rawRows = Array.isArray(existing.stations) ? [...existing.stations] : [];
    const indexById = new Map();
    for (let i = 0; i < rawRows.length; i++) {
      const raw = rawRows[i];
      const id = Array.isArray(raw) ? raw[0] : String(raw?.station?.id || '');
      if (id) indexById.set(id, i);
    }

    let tileDirty = rawRows.length === 0;

    const ensureDayIndex = (dayStr) => {
      let idx = days.indexOf(dayStr);
      if (idx !== -1) return idx;
      days.push(dayStr);
      days.sort();
      tileDirty = true;
      while (days.length > 8) {
        days.shift();
        // Shift old day-0 slot directly in-place on raw tuple daily maps (zero unpack/repack).
        for (let i = 0; i < rawRows.length; i++) {
          const raw = rawRows[i];
          const dailyObj = Array.isArray(raw) ? raw[14] : raw?.daily;
          if (!dailyObj || typeof dailyObj !== 'object') continue;
          for (const series of Object.values(dailyObj)) {
            if (Array.isArray(series)) series.shift();
          }
        }
      }
      return days.indexOf(dayStr);
    };

    if (bucket.stations.length > 0) {
      const dayIndex = ensureDayIndex(todayUtc);
      for (const s of bucket.stations) {
        const id = String(s.id);
        const existingIdx = indexById.get(id);
        const prevRaw = existingIdx !== undefined ? rawRows[existingIdx] : null;
        const prev = prevRaw ? unpackStationRow(prevRaw) : null;
        const prevPackedPrices = Array.isArray(prevRaw)
          ? prevRaw[13]
          : prev
            ? packStationEntry({ station: prev.station })[13]
            : null;

        const mergedStation = prev ? { ...prev.station, ...s } : s;
        mergedStation.offersE85 =
          mergedStation.offersE85 === true ||
          (Array.isArray(mergedStation.prices) && mergedStation.prices.some((p) => p?.fuelProduct === 'e85'));

        const daily = prev?.daily ? { ...prev.daily } : {};
        let dailyChanged = false;
        if (Array.isArray(mergedStation.prices)) {
          for (const entry of mergedStation.prices) {
            const prod = entry?.fuelProduct;
            if (!prod) continue;
            const payment = entry.credit?.price > 0 ? entry.credit : entry.cash?.price > 0 ? entry.cash : null;
            if (!payment || !isFreshReportedPrice(payment.price, payment.postedTime, observedMs)) continue;
            const series = Array.isArray(daily[prod]) ? [...daily[prod]] : new Array(days.length).fill(null);
            while (series.length < days.length) series.push(null);
            if (series[dayIndex] == null) {
              series[dayIndex] = [Number(payment.price), observedAt, normalizeIsoTimestamp(payment.postedTime)];
              dailyChanged = true;
            }
            daily[prod] = series;
          }
        }

        const nextPacked = packStationEntry({ station: mergedStation, observedAt, daily });
        const pricesChanged =
          !prevRaw ||
          !samePackedPrices(prevPackedPrices, nextPacked[13]) ||
          (prev?.station?.offersE85 === true) !== (mergedStation.offersE85 === true);

        if (pricesChanged || dailyChanged) {
          tileDirty = true;
          if (existingIdx !== undefined) {
            rawRows[existingIdx] = nextPacked;
          } else {
            indexById.set(id, rawRows.length);
            rawRows.push(nextPacked);
          }
          stationsMerged += 1;
        }
      }
    }

    if (bucket.daily.length > 0) {
      for (const snap of bucket.daily) {
        const id = String(snap.station_id || snap.stationId);
        const existingIdx = indexById.get(id);
        if (existingIdx === undefined) continue;
        const dIdx = ensureDayIndex(String(snap.day).slice(0, 10));
        const prev = unpackStationRow(rawRows[existingIdx]);
        const daily = prev.daily ? { ...prev.daily } : {};
        let changed = false;
        const snapObs = normalizeIsoTimestamp(snap.observed_at || snap.observedAt || observedAt);
        for (const [prod, quote] of Object.entries(snap.prices)) {
          const price = Number(quote?.price);
          const posted = normalizeIsoTimestamp(quote?.postedTime);
          if (!Number.isFinite(price) || price <= 0 || !posted) continue;
          const series = Array.isArray(daily[prod]) ? [...daily[prod]] : new Array(days.length).fill(null);
          while (series.length < days.length) series.push(null);
          const nextPt = [price, snapObs, posted];
          if (!sameDailyPoint(series[dIdx], nextPt)) {
            series[dIdx] = nextPt;
            daily[prod] = series;
            changed = true;
          }
        }
        if (changed) {
          tileDirty = true;
          rawRows[existingIdx] = packStationEntry({ ...prev, daily });
          stationsMerged += 1;
        }
      }
    }

    if (skipUnchanged && !tileDirty) {
      tilesSkipped += 1;
      continue;
    }

    const nextTile = {
      v: 2,
      key,
      updatedAt: observedAt,
      liveRefreshedAt: observedAt,
      days,
      stations: rawRows.map((row) => (Array.isArray(row) ? row : packStationEntry(row))),
    };
    const compressed = await gzipJson(nextTile);
    await env.FUEL_TILES.put(key, compressed, {
      httpMetadata: { contentType: 'application/json', contentEncoding: 'gzip', cacheControl: 'public, max-age=300' },
    });
    if (cache) {
      await cache.delete(`${TILE_CACHE_URL_PREFIX}${key}`);
    }
    ISOLATE_TILE_CACHE.delete(key);
    tilesUpdated += 1;
  }

  return { ok: true, tilesUpdated, tilesSkipped, stationsMerged, observedAt };
}

const SYNC_LOG_KEY = 'stats/sync-log.json';
const MAX_SYNC_LOG_ENTRIES = 168;
const R2_FREE_MONTHLY_WRITES = 1_000_000;

export async function handleSyncComplete({ body, env }) {
  const nowIso = new Date().toISOString();
  const manifestObj = await env.FUEL_TILES.get('manifest.json');
  const prevManifest = manifestObj ? await manifestObj.json() : { version: 2, days: [] };

  const logObj = await env.FUEL_TILES.get(SYNC_LOG_KEY);
  const log = logObj ? await logObj.json() : [];

  const tilesUpdated = Number(body?.tilesUpdated || 0);
  const tilesSkipped = Number(body?.tilesSkipped || 0);
  const nationalScopesUpdated = Number(body?.nationalScopesUpdated || 0);
  const r2WritesThisRun = tilesUpdated + nationalScopesUpdated + 2;

  const entry = {
    syncedAt: nowIso,
    runId: body?.runId ?? null,
    slotAt: body?.slotAt ?? null,
    stationsChanged: Number(body?.stationsChanged || 0),
    stationsMerged: Number(body?.stationsMerged || 0),
    tilesUpdated,
    tilesSkipped,
    dailyRollover: Boolean(body?.dailyRollover),
    nationalScopesUpdated,
    r2Writes: r2WritesThisRun,
    errors: Number(body?.errors || 0),
    durationMs: Number(body?.durationMs || 0),
  };

  const nextLog = [entry, ...(Array.isArray(log) ? log : [])].slice(0, MAX_SYNC_LOG_ENTRIES);
  const nowMs = Date.now();
  const cutoff24h = nowMs - 24 * 60 * 60 * 1000;
  const last24h = nextLog.filter((e) => Date.parse(e.syncedAt) >= cutoff24h);
  const writesLast24h = last24h.reduce((sum, e) => sum + Number(e.r2Writes || 0), 0);
  const avgWritesPerRun = last24h.length ? Math.round(writesLast24h / last24h.length) : r2WritesThisRun;
  // Scale actual 24h writes (including any rollover + retries) to a 30-day month so
  // retry runs never under-report true R2 write burn.
  const oldestInWindowMs = last24h.length ? Math.min(...last24h.map((e) => Date.parse(e.syncedAt))) : nowMs;
  const coveredHours = Math.max(1, (nowMs - oldestInWindowMs) / 3600000);
  const projectedMonthlyWrites = coveredHours >= 20
    ? Math.round(writesLast24h * 30)
    : Math.round((writesLast24h / coveredHours) * 24 * 30);

  const hasErrors = entry.errors > 0 || body?.failed === true;
  const days = new Set(Array.isArray(prevManifest.days) ? prevManifest.days : []);
  if (!hasErrors && typeof body?.slotAt === 'string' && body.slotAt.length >= 10) {
    days.add(body.slotAt.slice(0, 10));
  }
  const sortedDays = [...days].sort().slice(-8);

  const nextManifest = {
    ...prevManifest,
    version: 2,
    tileDegrees: 1.0,
    // Never advance the sync checkpoint when any tile, daily snapshot, or national scope failed.
    latestRunId: !hasErrors ? (entry.runId ?? prevManifest.latestRunId ?? null) : (prevManifest.latestRunId ?? null),
    latestSlotAt: !hasErrors ? (entry.slotAt ?? prevManifest.latestSlotAt ?? null) : (prevManifest.latestSlotAt ?? null),
    lastSyncedAt: !hasErrors ? nowIso : (prevManifest.lastSyncedAt ?? null),
    lastAttemptedAt: nowIso,
    days: sortedDays,
    lastSync: {
      runId: entry.runId,
      tilesUpdated,
      tilesSkipped,
      r2Writes: r2WritesThisRun,
      durationMs: entry.durationMs,
      errors: entry.errors,
      checkpointAdvanced: !hasErrors,
    },
    r2WriteBudget: {
      runsLast24h: last24h.length,
      writesLast24h,
      avgWritesPerRun,
      projectedMonthlyWrites,
      freeLimitMonthly: R2_FREE_MONTHLY_WRITES,
      projectedPctOfFree: Number(((projectedMonthlyWrites / R2_FREE_MONTHLY_WRITES) * 100).toFixed(1)),
    },
  };

  await Promise.all([
    env.FUEL_TILES.put('manifest.json', JSON.stringify(nextManifest, null, 2), {
      httpMetadata: { contentType: 'application/json', cacheControl: 'no-store' },
    }),
    env.FUEL_TILES.put(SYNC_LOG_KEY, JSON.stringify(nextLog), {
      httpMetadata: { contentType: 'application/json', cacheControl: 'no-store' },
    }),
  ]);

  return { ok: !hasErrors, checkpointAdvanced: !hasErrors, manifest: nextManifest };
}

export async function handleStats({ env }) {
  const [manifestObj, logObj] = await Promise.all([
    env.FUEL_TILES.get('manifest.json'),
    env.FUEL_TILES.get(SYNC_LOG_KEY),
  ]);
  const manifest = manifestObj ? await manifestObj.json() : null;
  const log = logObj ? await logObj.json() : [];
  const latestSlotMs = Date.parse(manifest?.latestSlotAt || manifest?.builtAt || '');
  const freshnessLagMinutes = Number.isFinite(latestSlotMs)
    ? Number(((Date.now() - latestSlotMs) / 60000).toFixed(1))
    : null;

  return {
    ok: true,
    service: 'fuel-up-api-alpha',
    freshnessLagMinutes,
    r2WriteBudget: manifest?.r2WriteBudget || null,
    manifest,
    recentSyncs: Array.isArray(log) ? log.slice(0, 24) : [],
  };
}
