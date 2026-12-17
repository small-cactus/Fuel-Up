// Fuel Up 100% Cloudflare Free-Tier Shadow Scraper & R2-Native Price Alert Evaluator.
// In MODE="shadow" (default), writes ONLY under shadow/ prefix and sends ZERO APNs pushes.
import { buildUpstreamStationGraphQLRequest as buildGasBuddyGraphQLRequest } from '../../../supabase/functions/_shared/upstreamRequest.mjs';
import { priceQuery, validatePriceBatch } from '../../../supabase/functions/_shared/nationalPriceBatch.mjs';
import { isFreshReportedPrice } from '../../../supabase/functions/_shared/reportedPrices.mjs';
import {
  FUEL_PRODUCT_BY_TYPE,
  PRODUCTS,
  gunzipJson,
  gzipJson,
  normalizeIsoTimestamp,
  packStationEntry,
  tileKey,
  unpackStationRow,
} from '../../fuel-api/src/tiles.mjs';

const JSON_HEADERS = {
  'Content-Type': 'application/json',
  'Cache-Control': 'no-store',
};

function json(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: JSON_HEADERS });
}

function timingSafeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

function isAuthorized(request, env) {
  const expected = String(env?.INGEST_SECRET || '').trim();
  const provided = String(request.headers.get('x-fuel-ingest-key') || '').trim();
  return Boolean(expected && provided && timingSafeEqual(provided, expected));
}

function samePackedPrices(a, b) {
  if (a === b) return true;
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    const pa = a[i];
    const pb = b[i];
    if (!Array.isArray(pa) || !Array.isArray(pb) || pa.length !== pb.length) return false;
    for (let j = 0; j < pa.length; j += 1) {
      if (pa[j] !== pb[j]) return false;
    }
  }
  return true;
}

function parseMs(iso) {
  const ms = Date.parse(iso || '');
  return Number.isFinite(ms) ? ms : -Infinity;
}

function pickFresher(existing, incoming) {
  if (!incoming || !(Number(incoming.price) > 0)) return existing || null;
  if (!existing || !(Number(existing.price) > 0)) return incoming;
  return parseMs(incoming.postedTime) >= parseMs(existing.postedTime) ? incoming : existing;
}

function mergeMonotonicPrices(existingPrices, incomingPrices) {
  const byProd = new Map();
  for (const p of Array.isArray(existingPrices) ? existingPrices : []) {
    if (!p?.fuelProduct) continue;
    byProd.set(p.fuelProduct, { fuelProduct: p.fuelProduct, credit: p.credit || null, cash: p.cash || null });
  }
  for (const p of Array.isArray(incomingPrices) ? incomingPrices : []) {
    if (!p?.fuelProduct) continue;
    const prev = byProd.get(p.fuelProduct) || { fuelProduct: p.fuelProduct, credit: null, cash: null };
    const credit = pickFresher(prev.credit, p.credit);
    const cash = pickFresher(prev.cash, p.cash);
    if (credit || cash) {
      byProd.set(p.fuelProduct, { fuelProduct: p.fuelProduct, credit, cash });
    }
  }
  return [...byProd.values()];
}

function computeTileNationalStats(rawRows, observedMs) {
  // Compact per-tile summary across all 10 national scopes (5 fuel types × all/e85)
  // so minute :56 national aggregation finishes in <3ms CPU without re-reading 999 tiles!
  const scopes = {};
  for (const [fuelType, prodName] of Object.entries(FUEL_PRODUCT_BY_TYPE)) {
    const pIdx = PRODUCTS.indexOf(prodName);
    for (const requiresE85 of [false, true]) {
      const sk = `${fuelType}-${requiresE85 ? 'e85' : 'all'}`;
      let sum = 0;
      let count = 0;
      const top = [];
      for (const row of rawRows) {
        if (!Array.isArray(row)) continue;
        if (requiresE85 && row[10] !== 1) continue;
        const prices = row[13];
        if (!Array.isArray(prices)) continue;
        let bestPrice = null;
        let bestPosted = null;
        let bestPayment = null;
        for (const p of prices) {
          if (p[0] !== pIdx) continue;
          const cp = p[1];
          const ct = p[2];
          const kp = p[3];
          const kt = p[4];
          if (cp > 0 && isFreshReportedPrice(cp, ct, observedMs)) {
            bestPrice = cp;
            bestPosted = ct;
            bestPayment = 'credit';
          }
          if (kp > 0 && isFreshReportedPrice(kp, kt, observedMs) && (bestPrice === null || kp < bestPrice)) {
            bestPrice = kp;
            bestPosted = kt;
            bestPayment = 'cash';
          }
        }
        if (bestPrice === null) continue;
        sum += bestPrice;
        count += 1;
        if (top.length < 5 || bestPrice < top[top.length - 1][0]) {
          top.push([
            bestPrice,
            row[0],
            row[3] || '',
            [row[4], row[5], row[6], row[7]].filter(Boolean).join(', '),
            bestPosted,
            bestPayment,
          ]);
          top.sort((a, b) => a[0] - b[0]);
          if (top.length > 5) top.length = 5;
        }
      }
      if (count > 0) {
        scopes[sk] = { sum: Number(sum.toFixed(4)), count, top };
      }
    }
  }
  return scopes;
}

export async function mergeSingleTile({ tileId, stations, observedAt, env, mode = 'shadow' }) {
  const [latStr, lonStr] = String(tileId).split('/');
  const liveKey = tileKey(Number(latStr), Number(lonStr));
  const targetKey = mode === 'live' ? liveKey : `shadow/${liveKey}`;

  let obj = await env.FUEL_TILES.get(targetKey);
  if (!obj && mode !== 'live') {
    // Bootstrap shadow tile from live tile so 8-day history and untouched stations are 100% identical
    obj = await env.FUEL_TILES.get(liveKey);
  }
  const existing = obj
    ? await gunzipJson(await obj.arrayBuffer())
    : { v: 2, key: liveKey, updatedAt: observedAt, days: [], stations: [] };

  const observedMs = Date.parse(observedAt);
  const todayUtc = observedAt.slice(0, 10);
  const days = Array.isArray(existing.days) ? [...existing.days] : [];
  const rawRows = Array.isArray(existing.stations) ? [...existing.stations] : [];

  const indexById = new Map();
  for (let i = 0; i < rawRows.length; i += 1) {
    const raw = rawRows[i];
    const id = Array.isArray(raw) ? raw[0] : String(raw?.station?.id || '');
    if (id) indexById.set(id, i);
  }

  let tileDirty = rawRows.length === 0;
  let dayIdx = days.indexOf(todayUtc);
  if (dayIdx === -1) {
    days.push(todayUtc);
    days.sort();
    tileDirty = true;
    while (days.length > 8) {
      days.shift();
      for (const raw of rawRows) {
        const dObj = Array.isArray(raw) ? raw[14] : raw?.daily;
        if (!dObj || typeof dObj !== 'object') continue;
        for (const series of Object.values(dObj)) {
          if (Array.isArray(series)) series.shift();
        }
      }
    }
    dayIdx = days.indexOf(todayUtc);
  }

  let stationsChanged = 0;
  for (const s of stations) {
    const id = String(s.id);
    const existingIdx = indexById.get(id);
    const prevRaw = existingIdx !== undefined ? rawRows[existingIdx] : null;
    const prev = prevRaw ? unpackStationRow(prevRaw) : null;
    const prevPackedPrices = Array.isArray(prevRaw) ? prevRaw[13] : null;

    const mergedPrices = mergeMonotonicPrices(prev?.station?.prices || [], s.prices || []);
    const mergedStation = prev
      ? { ...prev.station, prices: mergedPrices, offersE85: prev.station.offersE85 || Boolean(s.offersE85) }
      : { ...s, prices: mergedPrices };
    if (mergedPrices.some((p) => p?.fuelProduct === 'e85')) mergedStation.offersE85 = true;

    const daily = prev?.daily ? { ...prev.daily } : {};
    let dailyChanged = false;
    for (const entry of mergedPrices) {
      const prod = entry?.fuelProduct;
      if (!prod) continue;
      const payment = entry.credit?.price > 0 ? entry.credit : entry.cash?.price > 0 ? entry.cash : null;
      if (!payment || !isFreshReportedPrice(payment.price, payment.postedTime, observedMs)) continue;
      const series = Array.isArray(daily[prod]) ? [...daily[prod]] : new Array(days.length).fill(null);
      while (series.length < days.length) series.push(null);
      if (series[dayIdx] == null) {
        series[dayIdx] = [Number(payment.price), observedAt, normalizeIsoTimestamp(payment.postedTime)];
        dailyChanged = true;
      }
      daily[prod] = series;
    }

    const nextPacked = packStationEntry({ station: mergedStation, observedAt, daily });
    const pricesChanged = !prevRaw || !samePackedPrices(prevPackedPrices, nextPacked[13]);

    if (pricesChanged || dailyChanged) {
      tileDirty = true;
      stationsChanged += 1;
      if (existingIdx !== undefined) rawRows[existingIdx] = nextPacked;
      else {
        indexById.set(id, rawRows.length);
        rawRows.push(nextPacked);
      }
    }
  }

  let wrote = false;
  if (tileDirty) {
    const nextTile = {
      v: 2,
      key: liveKey,
      updatedAt: observedAt,
      liveRefreshedAt: observedAt,
      days,
      stations: rawRows,
    };
    const compressed = await gzipJson(nextTile);
    await env.FUEL_TILES.put(targetKey, compressed, {
      httpMetadata: { contentType: 'application/json', contentEncoding: 'gzip', cacheControl: 'public, max-age=300' },
    });
    wrote = true;
  }

  const nationalStats = computeTileNationalStats(rawRows, observedMs);
  return { ok: true, tileId, targetKey, wrote, stationsInTile: rawRows.length, stationsChanged, nationalStats };
}

export async function runBatch({ batchIndex, env, selfUrl, ingestKey, fetchImpl = fetch }) {
  const started = Date.now();
  const mode = String(env?.MODE || 'shadow');
  const manifestObj = await env.FUEL_TILES.get('catalog/v1/manifest.json');
  if (!manifestObj) return { ok: false, error: 'MISSING_CATALOG_MANIFEST' };
  const manifest = await manifestObj.json();

  const chunkMeta = (manifest.chunks || []).find((c) => batchIndex >= c.startBatch && batchIndex <= c.endBatch);
  if (!chunkMeta) return { ok: false, error: 'BATCH_OUT_OF_RANGE', batchCount: manifest.batchCount };

  const chunkObj = await env.FUEL_TILES.get(chunkMeta.key);
  if (!chunkObj) return { ok: false, error: 'MISSING_CATALOG_CHUNK' };
  const chunk = await gunzipJson(await chunkObj.arrayBuffer());
  const batch = (chunk.batches || []).find((b) => b.index === batchIndex);
  if (!batch) return { ok: false, error: 'BATCH_NOT_FOUND' };

  const tuples = batch.stations || [];
  const ids = tuples.map((t) => String(t[0]));
  const csrf = env.GASBUDDY_CSRF || '1.Y2RjCddx4SvvGneh';

  const { url, headers } = buildGasBuddyGraphQLRequest({ latitude: 0, longitude: 0 });
  const response = await fetchImpl(url, {
    method: 'POST',
    headers: { ...headers, gbcsrf: csrf },
    body: JSON.stringify({ query: priceQuery(ids, false), variables: {} }),
    signal: AbortSignal.timeout(25_000),
  });
  if (!response.ok) {
    return { ok: false, batchIndex, error: `UPSTREAM_HTTP_${response.status}`, wallMs: Date.now() - started };
  }
  const payload = await response.json();
  const observedAt = new Date().toISOString();

  // Tolerate individual deleted/missing stations without failing the whole batch,
  // while counting exact coverage for parity verification.
  const data = payload?.data || {};
  const byTile = new Map();
  let pricedCount = 0;
  let returnedCount = 0;

  for (let i = 0; i < tuples.length; i += 1) {
    const t = tuples[i];
    const row = data[`s${i}`];
    if (!row || String(row.id) !== String(t[0]) || !Array.isArray(row.prices)) continue;
    returnedCount += 1;
    const hasPrice = row.prices.some((p) => (p?.credit?.price > 0) || (p?.cash?.price > 0));
    if (hasPrice) pricedCount += 1;

    const tid = `${Math.floor(Number(t[1]))}/${Math.floor(Number(t[2]))}`;
    let list = byTile.get(tid);
    if (!list) {
      list = [];
      byTile.set(tid, list);
    }
    list.push({
      id: String(t[0]),
      latitude: Number(t[1]),
      longitude: Number(t[2]),
      offersE85: t[3] === 1,
      name: t[4] || '',
      address: { line1: t[5] || '', locality: t[6] || '', region: t[7] || '', postalCode: t[8] || '' },
      prices: row.prices,
    });
  }

  // Merge each touched tile directly (avoiding *.workers.dev self-fetch error 1042).
  const tileEntries = [...byTile.entries()];
  const mergeResults = [];
  for (const [tid, list] of tileEntries) {
    mergeResults.push(await mergeSingleTile({ tileId: tid, stations: list, observedAt, env, mode }));
  }

  const tilesWritten = mergeResults.filter((m) => m?.wrote).length;
  const tilesErrors = mergeResults.filter((m) => !m?.ok).length;
  const stationsChanged = mergeResults.reduce((s, m) => s + Number(m?.stationsChanged || 0), 0);

  return {
    ok: tilesErrors === 0,
    mode,
    batchIndex,
    requestedStations: ids.length,
    returnedStations: returnedCount,
    pricedStations: pricedCount,
    graphqlErrors: Array.isArray(payload?.errors) ? payload.errors.length : 0,
    tilesTouched: tileEntries.length,
    tilesWritten,
    tilesErrors,
    stationsChanged,
    wallMs: Date.now() - started,
    observedAt,
  };
}

function localHourInZone(now, zone) {
  try {
    const fmt = new Intl.DateTimeFormat('en-US', { timeZone: zone || 'America/New_York', hour: 'numeric', hour12: false });
    const h = Number(fmt.format(now));
    return Number.isFinite(h) ? h % 24 : 12;
  } catch {
    return 12;
  }
}

export async function runAlertsShadow({ env, now = new Date() }) {
  // 100% R2-native shadow price-drop evaluator matching Supabase claim_price_alert() rules:
  // - Daytime 8..18 local hour
  // - 72h cooldown per installation
  // - >= $0.10/gal drop vs most recent prior confirmed quote in last 24h
  // - Writes ONLY to shadow/alerts/last-run.json (ZERO pushes sent!)
  const [watchesObj, pushObj, delivObj, samplesObj] = await Promise.all([
    env.FUEL_TILES.get('alerts/state/watches-seed.json'),
    env.FUEL_TILES.get('alerts/state/push-devices-seed.json'),
    env.FUEL_TILES.get('alerts/state/deliveries-seed.json'),
    env.FUEL_TILES.get('alerts/state/price-samples-seed.json.gz'),
  ]);
  const watches = watchesObj ? (await watchesObj.json()).watches || [] : [];
  const pushDevices = pushObj ? (await pushObj.json()).devices || [] : [];
  const deliveries = delivObj ? (await delivObj.json()).deliveries || [] : [];
  const samples = samplesObj ? (await gunzipJson(await samplesObj.arrayBuffer())).samples || [] : [];

  const nowMs = now.getTime();
  const pushByInstall = new Map(pushDevices.map((d) => [String(d.installation_id).toLowerCase(), d]));
  const lastDeliveryByInstall = new Map();
  for (const d of deliveries) {
    const iid = String(d.installation_id || '').toLowerCase();
    const ts = parseMs(d.attempted_at);
    if (!lastDeliveryByInstall.has(iid) || ts > lastDeliveryByInstall.get(iid)) {
      lastDeliveryByInstall.set(iid, ts);
    }
  }

  // Group prior samples by stationId|product|payment (sorted newest first)
  const samplesByKey = new Map();
  for (const s of samples) {
    const sk = `${s.station_id}|${s.product}|${s.payment}`;
    let arr = samplesByKey.get(sk);
    if (!arr) {
      arr = [];
      samplesByKey.set(sk, arr);
    }
    arr.push({ price: Number(s.price), reportedMs: parseMs(s.reported_at), sampledMs: parseMs(s.sampled_at) });
  }
  for (const arr of samplesByKey.values()) {
    arr.sort((a, b) => b.sampledMs - a.sampledMs);
  }

  const eligibleWatches = [];
  const skippedReasons = { no_push_device: 0, stale_watch: 0, outside_daytime: 0, cooldown_72h: 0 };

  for (const w of watches) {
    const iid = String(w.installation_id || '').toLowerCase();
    if (!pushByInstall.has(iid)) {
      skippedReasons.no_push_device += 1;
      continue;
    }
    if (nowMs - parseMs(w.refreshed_at) > 7 * 86_400_000) {
      skippedReasons.stale_watch += 1;
      continue;
    }
    const lh = localHourInZone(now, w.zone);
    if (lh < 8 || lh > 18) {
      skippedReasons.outside_daytime += 1;
      continue;
    }
    const lastDel = lastDeliveryByInstall.get(iid) || -Infinity;
    if (nowMs - lastDel < 72 * 3_600_000) {
      skippedReasons.cooldown_72h += 1;
      continue;
    }
    eligibleWatches.push({ ...w, installation_id: iid, localHour: lh });
  }

  // Evaluate drops using prior samples (same station set & 10c threshold)
  const candidates = [];
  for (const w of eligibleWatches) {
    const stIds = Array.isArray(w.stations) ? w.stations : [];
    let bestDrop = null;
    for (const sid of stIds) {
      for (const payment of ['credit', 'cash']) {
        const arr = samplesByKey.get(`${sid}|${w.product}|${payment}`);
        if (!arr || arr.length < 2) continue;
        const latest = arr[0];
        if (nowMs - latest.reportedMs > 24 * 3_600_000) continue;
        // Most recent prior confirmed quote with strictly earlier reportedTime within 24h
        const prior = arr.find(
          (p) => p.reportedMs < latest.reportedMs && latest.reportedMs - p.reportedMs <= 24 * 3_600_000
        );
        if (!prior) continue;
        const drop = Number((prior.price - latest.price).toFixed(3));
        if (drop >= 0.1 && (!bestDrop || drop > bestDrop.drop)) {
          bestDrop = {
            installationId: w.installation_id,
            stationId: String(sid),
            product: w.product,
            payment,
            priorPrice: prior.price,
            newPrice: latest.price,
            drop,
          };
        }
      }
    }
    if (bestDrop) candidates.push(bestDrop);
  }

  const report = {
    ok: true,
    mode: 'shadow',
    evaluatedAt: now.toISOString(),
    totalWatches: watches.length,
    totalPushDevices: pushDevices.length,
    eligibleWatches: eligibleWatches.length,
    skippedReasons,
    dropCandidatesCount: candidates.length,
    candidates,
  };
  await env.FUEL_TILES.put('shadow/alerts/last-run.json', JSON.stringify(report, null, 2), {
    httpMetadata: { contentType: 'application/json', cacheControl: 'no-store' },
  });
  return report;
}

export default {
  async fetch(request, env) {
    try {
      const url = new URL(request.url);
      if (request.method === 'GET' && (url.pathname === '/health' || url.pathname === '/')) {
        const mObj = await env.FUEL_TILES.get('catalog/v1/manifest.json').catch(() => null);
        const manifest = mObj ? await mObj.json().catch(() => null) : null;
        return json({ ok: true, service: 'fuel-up-scraper', mode: env.MODE || 'shadow', catalog: manifest ? { stationCount: manifest.stationCount, batchCount: manifest.batchCount, tileCount: manifest.tileCount } : null });
      }

      if (!isAuthorized(request, env)) {
        return json({ error: 'UNAUTHORIZED' }, 401);
      }

      if (request.method === 'POST' && url.pathname === '/merge-tile') {
        const body = await request.json();
        const res = await mergeSingleTile({
          tileId: body.tileId,
          stations: body.stations || [],
          observedAt: body.observedAt || new Date().toISOString(),
          env,
          mode: String(env.MODE || 'shadow'),
        });
        return json(res);
      }

      if (request.method === 'POST' && url.pathname === '/run-batch') {
        const body = await request.json().catch(() => ({}));
        const batchIndex = Number(body.batchIndex ?? url.searchParams.get('b') ?? 0);
        const res = await runBatch({
          batchIndex,
          env,
          selfUrl: null,
          ingestKey: String(env.INGEST_SECRET || '').trim(),
        });
        return json(res, res.ok ? 200 : 502);
      }

      if (request.method === 'POST' && url.pathname === '/run-alerts-shadow') {
        const res = await runAlertsShadow({ env });
        return json(res);
      }

      return json({ error: 'NOT_FOUND' }, 404);
    } catch (err) {
      return json({ ok: false, error: String(err?.message || err), stack: String(err?.stack || '').slice(0, 500) }, 500);
    }
  },
};
