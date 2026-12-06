import test from 'node:test';
import assert from 'node:assert/strict';
import { gzipJson, nationalKey, normalizeIsoTimestamp, packStationEntry, tileCoordsForPoint, tileKey, tilesForCircle } from '../src/tiles.mjs';
import { handleIngestBatch, handleLocalHistory, handleNational, handleNearby, handleStats, handleSyncComplete } from '../src/serving.mjs';
import worker from '../src/index.mjs';
import { resetTelemetryRateLimitsForTest } from '../src/appEndpoints.mjs';

function makeMemoryR2() {
  const store = new Map();
  return {
    store,
    async put(key, value) {
      const bytes = value instanceof Uint8Array ? value : new TextEncoder().encode(String(value));
      store.set(key, bytes);
    },
    async get(key) {
      const bytes = store.get(key);
      if (!bytes) return null;
      return {
        async arrayBuffer() {
          return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
        },
        async json() {
          return JSON.parse(new TextDecoder().decode(bytes));
        },
      };
    },
  };
}

test('tilesForCircle returns 1-4 tiles for ordinary 10-mile radius and handles dateline', () => {
  const orlando = tilesForCircle(28.5383, -81.3792, 10);
  assert.ok(orlando.length >= 1 && orlando.length <= 4, `expected 1-4 tiles, got ${orlando.length}`);
  const primary = tileCoordsForPoint(28.5383, -81.3792);
  assert.ok(orlando.some((t) => t.key === tileKey(primary.latIdx, primary.lonIdx)));

  const dateline = tilesForCircle(51.88, 179.95, 15);
  assert.ok(dateline.some((t) => t.lonIdx === 179));
  assert.ok(dateline.some((t) => t.lonIdx === -180));
});

test('nearby returns quotes + pre-computed localTrends in one call and enforces 24h freshness', async () => {
  const now = Date.parse('2026-12-06T06:00:00Z');
  const r2 = makeMemoryR2();
  const coords = tileCoordsForPoint(28.5383, -81.3792);
  const key = tileKey(coords.latIdx, coords.lonIdx);

  const tile = {
    v: 2,
    key,
    updatedAt: '2026-12-06T05:58:00Z',
    liveRefreshedAt: '2026-12-06T05:58:00Z',
    days: ['2026-12-04', '2026-12-05', '2026-12-06'],
    stations: [
      packStationEntry({
        observedAt: '2026-12-06T05:55:00Z',
        station: {
          id: '1001',
          name: 'Wawa',
          latitude: 28.54,
          longitude: -81.38,
          address: { line1: '100 Main St', locality: 'Orlando', region: 'FL', postalCode: '32801' },
          prices: [
            {
              fuelProduct: 'regular_gas',
              credit: { price: 2.89, postedTime: '2026-12-06T04:00:00Z' },
              cash: { price: 2.85, postedTime: '2026-12-06T04:00:00Z' },
            },
          ],
        },
        daily: {
          regular_gas: [
            [3.05, '2026-12-04T01:00:00Z', '2026-12-04T00:10:00Z'],
            [2.95, '2026-12-05T01:00:00Z', '2026-12-05T00:10:00Z'],
            [2.89, '2026-12-06T01:00:00Z', '2026-12-06T00:10:00Z'],
          ],
        },
      }),
      packStationEntry({
        observedAt: '2026-12-06T05:55:00Z',
        station: {
          id: '1002',
          name: 'Stale Station',
          latitude: 28.541,
          longitude: -81.381,
          address: { line1: '200 Main St', locality: 'Orlando', region: 'FL', postalCode: '32801' },
          prices: [
            {
              fuelProduct: 'regular_gas',
              credit: { price: 2.11, postedTime: '2026-12-03T01:00:00Z' }, // >24h old
            },
          ],
        },
        daily: {},
      }),
    ],
  };

  await r2.put(key, await gzipJson(tile));
  const env = { FUEL_TILES: r2, LIVE_REFRESH_ENABLED: 'false' };

  const nearby = await handleNearby({
    input: { latitude: 28.5383, longitude: -81.3792, radiusMiles: 5, fuelType: 'regular' },
    env,
    now,
  });

  assert.equal(nearby.version, 1);
  assert.equal(nearby.source, 'national-cache');
  assert.equal(nearby.quotes.length, 1);
  assert.equal(nearby.quotes[0].stationId, '1001');
  assert.equal(nearby.quotes[0].price, 2.89);
  assert.equal(nearby.localTrends.averagePricesByDay.length, 3);
  assert.equal(nearby.localTrends.overallTrend.isDecrease, true);
  assert.equal(nearby.localTrends.overallTrend.delta, -0.16);

  const history = await handleLocalHistory({
    input: { scope: 'local-history', latitude: 28.5383, longitude: -81.3792, radiusMiles: 5, fuelType: 'regular' },
    env,
    now,
  });
  assert.equal(history.scope, 'local-history');
  assert.equal(history.rows.length, 3);
  assert.equal(history.rows[0].price, 3.05);
  assert.equal(history.rows[2].price, 2.89);
});

test('national scope serves pre-built R2 payload and worker rejects invalid input with 400', async () => {
  const r2 = makeMemoryR2();
  const payload = {
    version: 1,
    scope: 'national',
    source: 'national-cache',
    scanId: 91906,
    completedAt: '2026-12-06T02:45:18Z',
    refreshAfter: '2026-12-06T03:45:18Z',
    history: [{ date: '2026-12-06T02:00:00Z', price: 3.12, stationCount: 91000 }],
    historyError: null,
    quotes: [],
    summary: { pricePolicy: 'reported-last-24-hours' },
  };
  await r2.put(nationalKey('regular', false), JSON.stringify(payload));
  const env = { FUEL_TILES: r2, LIVE_REFRESH_ENABLED: 'false' };

  const nat = await handleNational({ input: { scope: 'national', fuelType: 'regular' }, env });
  assert.equal(nat.scanId, 91906);
  assert.equal(nat.history.length, 1);

  const badReq = new Request('https://example.workers.dev/v1/gas-prices', {
    method: 'POST',
    body: JSON.stringify({ latitude: 999, longitude: 0, radiusMiles: 10, fuelType: 'regular' }),
  });
  const badRes = await worker.fetch(badReq, env, { waitUntil() {} });
  assert.equal(badRes.status, 400);
});

test('ingestBatch merges stations into R2 tiles and updates daily series', async () => {
  const r2 = makeMemoryR2();
  const env = { FUEL_TILES: r2, INGEST_SECRET: 'test-secret' };
  const result = await handleIngestBatch({
    body: {
      observedAt: '2026-12-06T06:00:00Z',
      stations: [
        {
          id: '2001',
          name: 'RaceTrac',
          latitude: 27.95,
          longitude: -82.45,
          prices: [{ fuelProduct: 'regular_gas', credit: { price: 2.79, postedTime: '2026-12-06T05:30:00Z' } }],
        },
      ],
    },
    env,
  });
  assert.equal(result.ok, true);
  assert.equal(result.tilesUpdated, 1);
  assert.equal(result.stationsMerged, 1);

  const nearby = await handleNearby({
    input: { latitude: 27.95, longitude: -82.45, radiusMiles: 5, fuelType: 'regular' },
    env,
    now: Date.parse('2026-12-06T06:05:00Z'),
  });
  assert.equal(nearby.quotes.length, 1);
  assert.equal(nearby.quotes[0].price, 2.79);

  // Identical second ingest skips R2 write to conserve Class A free-tier writes.
  const repeat = await handleIngestBatch({
    body: {
      observedAt: '2026-12-06T06:30:00Z',
      stations: [
        {
          id: '2001',
          name: 'RaceTrac',
          latitude: 27.95,
          longitude: -82.45,
          prices: [{ fuelProduct: 'regular_gas', credit: { price: 2.79, postedTime: '2026-12-06T05:30:00Z' } }],
        },
      ],
    },
    env,
  });
  assert.equal(repeat.tilesUpdated, 0);
  assert.equal(repeat.tilesSkipped, 1);

  // Sync telemetry updates manifest, write budget projection, and /stats.
  const syncRes = await handleSyncComplete({
    body: {
      runId: 92062,
      slotAt: '2026-12-06T05:00:00Z',
      stationsChanged: 7399,
      stationsMerged: 7399,
      tilesUpdated: 1100,
      tilesSkipped: 50,
      nationalScopesUpdated: 10,
      errors: 0,
      durationMs: 8400,
    },
    env,
  });
  assert.equal(syncRes.ok, true);
  assert.equal(syncRes.manifest.latestRunId, 92062);
  assert.equal(syncRes.manifest.r2WriteBudget.writesLast24h, 1112);

  const stats = await handleStats({ env });
  assert.equal(stats.ok, true);
  assert.equal(stats.recentSyncs.length, 1);
  assert.equal(stats.r2WriteBudget.freeLimitMonthly, 1_000_000);
});

test('memberships, installation-telemetry, and driving-research routes work end-to-end on R2', async () => {
  const r2 = makeMemoryR2();
  await r2.put('memberships/v1/by-state.json', JSON.stringify({ FL: ['bjs', 'costco', 'sams', 'walmart-plus'], AK: ['costco'] }));
  const env = { FUEL_TILES: r2, LIVE_REFRESH_ENABLED: 'false' };

  const memRes = await worker.fetch(new Request('https://example.workers.dev/v1/memberships?state=fl'), env, { waitUntil() {} });
  assert.equal(memRes.status, 200);
  const memJson = await memRes.json();
  assert.deepEqual(memJson.ids, ['bjs', 'costco', 'sams', 'walmart-plus']);

  const token = 'a'.repeat(64);
  const installId = '11111111-1111-4111-8111-111111111111';
  const evtId = '22222222-2222-4222-8222-222222222222';
  const telRes = await worker.fetch(
    new Request('https://example.workers.dev/functions/v1/installation-telemetry', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-installation-token': token },
      body: JSON.stringify({ installationId: installId, profile: { appVersion: '1.0.6' }, events: [{ id: evtId, kind: 'app_launch' }] }),
    }),
    env,
    { waitUntil() {} }
  );
  assert.equal(telRes.status, 200);
  assert.deepEqual((await telRes.json()).ids, [evtId]);

  const drHealth = await worker.fetch(new Request('https://example.workers.dev/functions/v1/driving-research/health'), env, { waitUntil() {} });
  assert.equal(drHealth.status, 200);
  assert.equal((await drHealth.json()).available, true);
});

test('normalizes Postgres space-separated +00 timestamps to strict Hermes-compatible ISO-8601 Z', async () => {
  assert.equal(normalizeIsoTimestamp('2026-11-30 00:13:13.787+00'), '2026-11-30T00:13:13.787Z');
  assert.equal(normalizeIsoTimestamp('2026-11-30 00:13:13+00'), '2026-11-30T00:13:13Z');
  assert.equal(normalizeIsoTimestamp('2026-11-30T00:13:13.787+00:00'), '2026-11-30T00:13:13.787Z');
  assert.equal(normalizeIsoTimestamp('2026-11-30T00:13:13.787Z'), '2026-11-30T00:13:13.787Z');

  const now = Date.parse('2026-12-06T06:00:00Z');
  const r2 = makeMemoryR2();
  const coords = tileCoordsForPoint(27.96, -82.8);
  const key = tileKey(coords.latIdx, coords.lonIdx);
  // Simulate an existing R2 v2 tile seeded with raw Postgres space/+00 timestamps.
  const tile = {
    v: 2,
    key,
    updatedAt: '2026-12-06 05:58:00+00',
    liveRefreshedAt: '2026-12-06T05:58:00Z',
    days: ['2026-12-04', '2026-12-05', '2026-12-06'],
    stations: [
      [
        '75', 27.96, -82.8, 'Chevron', '1 Main', 'Clearwater', 'FL', '33755',
        4.2, 10, 0, null, '2026-12-06 05:55:00.123+00',
        [[0, 3.43, '2026-12-06 04:00:00.000+00', null, null]],
        {
          0: [
            [3.19, '2026-12-04 00:13:13.787+00', '2026-12-03T21:14:06.838Z'],
            [3.35, '2026-12-05 00:13:14.329+00', '2026-12-04T21:41:34.224Z'],
            [3.43, '2026-12-06 00:14:37.676+00', '2026-12-05T20:50:43.561Z'],
          ],
        },
      ],
    ],
  };
  await r2.put(key, await gzipJson(tile));
  const env = { FUEL_TILES: r2, LIVE_REFRESH_ENABLED: 'false' };

  const nearby = await handleNearby({
    input: { latitude: 27.96, longitude: -82.8, radiusMiles: 5, fuelType: 'regular' },
    env,
    now,
  });
  assert.equal(nearby.localHistoryByStation['75'].length, 3);
  assert.equal(nearby.localHistoryByStation['75'][0][1], '2026-12-04T00:13:13.787Z');
  assert.equal(nearby.localTrends.averagePricesByDay[0].date, '2026-12-04T00:00:00.000Z');
  assert.equal(nearby.localTrends.averagePricesByDay[0].latestObservedAt, '2026-12-04T00:13:13.787Z');
  assert.equal(nearby.quotes[0].observedAt, '2026-12-06T05:55:00.123Z');

  const history = await handleLocalHistory({
    input: { scope: 'local-history', latitude: 27.96, longitude: -82.8, radiusMiles: 5, fuelType: 'regular' },
    env,
    now,
  });
  assert.equal(history.rows[0].created_at, '2026-12-04T00:13:13.787Z');
});

test('/v1/config and /v1/health honor R2 config/v1.json overrides and dynamic price maxAgeHours', async () => {
  const r2 = makeMemoryR2();
  await r2.put('manifest.json', JSON.stringify({ tileCount: 999 }));
  await r2.put('memberships/v1/by-state.json', JSON.stringify({ FL: ['costco'] }));
  await r2.put(
    'config/v1.json',
    JSON.stringify({
      prices: { maxAgeHours: 48 },
      cache: { stationTtlMs: 300000 },
      healthOverrides: { notifications: false },
    })
  );
  const env = { FUEL_TILES: r2, LIVE_REFRESH_ENABLED: 'false' };

  const cfgRes = await worker.fetch(new Request('https://example.workers.dev/v1/config'), env, { waitUntil() {} });
  assert.equal(cfgRes.status, 200);
  const cfg = await cfgRes.json();
  assert.equal(cfg.prices.maxAgeHours, 48);
  assert.equal(cfg.cache.stationTtlMs, 300000);
  assert.equal(cfg.cache.areaTtlMs, 3600000);
  assert.equal(cfg.healthOverrides, undefined);

  const healthRes = await worker.fetch(new Request('https://example.workers.dev/v1/health'), env, { waitUntil() {} });
  assert.equal(healthRes.status, 200);
  const health = await healthRes.json();
  assert.equal(health.ok, false);
  assert.equal(health.services.prices.ok, true);
  assert.equal(health.services.memberships.ok, true);
  assert.equal(health.services.notifications.ok, false);

  // Verify 36h-old price passes when server config sets maxAgeHours = 48.
  const now = Date.parse('2026-12-06T06:00:00Z');
  const coords = tileCoordsForPoint(28.5383, -81.3792);
  const key = tileKey(coords.latIdx, coords.lonIdx);
  await r2.put(
    key,
    await gzipJson({
      v: 2,
      key,
      updatedAt: '2026-12-06T05:55:00Z',
      liveRefreshedAt: '2026-12-06T05:55:00Z',
      days: ['2026-12-06'],
      stations: [
        packStationEntry({
          observedAt: '2026-12-06T05:55:00Z',
          station: {
            id: '5555',
            name: 'Rural Stop',
            latitude: 28.54,
            longitude: -81.38,
            address: { line1: '1 Hwy', locality: 'Orlando', region: 'FL', postalCode: '32801' },
            prices: [{ fuelProduct: 'regular_gas', credit: { price: 3.15, postedTime: '2026-12-04T18:00:00Z' } }],
          },
          daily: {},
        }),
      ],
    })
  );
  const nearby = await handleNearby({
    input: { latitude: 28.5383, longitude: -81.3792, radiusMiles: 5, fuelType: 'regular' },
    env,
    now,
  });
  assert.equal(nearby.quotes.length, 1);
  assert.equal(nearby.quotes[0].stationId, '5555');
  assert.equal(nearby.summary.priceMaxAgeMs, 48 * 3600 * 1000);
});

test('installation-telemetry coalesces R2 meta writes, mirrors Analytics Engine, and enforces 429 burst cap', async () => {
  resetTelemetryRateLimitsForTest();
  const r2 = makeMemoryR2();
  const analyticsPoints = [];
  const env = {
    FUEL_TILES: r2,
    LIVE_REFRESH_ENABLED: 'false',
    FUEL_ANALYTICS: {
      writeDataPoint(point) {
        analyticsPoints.push(point);
      },
    },
  };
  const token = 'b'.repeat(64);
  const installId = '33333333-3333-4333-8333-333333333333';
  const sendBatch = async (idx, prefs = { fuelGrade: 'regular', radiusMiles: 10 }) => {
    const eid = `44444444-4444-4444-8444-${String(idx).padStart(12, '0')}`;
    return worker.fetch(
      new Request('https://example.workers.dev/functions/v1/installation-telemetry', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-installation-token': token },
        body: JSON.stringify({
          installationId: installId,
          profile: { appVersion: '1.0.7', build: '45', latestPreferences: prefs },
          events: [{ id: eid, kind: 'ui_action', payload: { action: 'station_go', displayedRank: 1, price: 3.19 } }],
        }),
      }),
      env,
      { waitUntil() {} }
    );
  };

  // Batch 1 writes meta (new install) + batch.
  const r1 = await sendBatch(1);
  assert.equal(r1.status, 200);
  const j1 = await r1.json();
  assert.equal(j1.metaWritten, true);
  assert.equal(analyticsPoints.length, 1);
  assert.equal(analyticsPoints[0].blobs[1], 'ui_action');

  // Batch 2 with identical prefs skips redundant R2 meta write.
  const r2Res = await sendBatch(2);
  assert.equal(r2Res.status, 200);
  assert.equal((await r2Res.json()).metaWritten, false);

  // Batch 3 with changed prefs updates metaKey.
  const r3 = await sendBatch(3, { fuelGrade: 'diesel', radiusMiles: 12 });
  assert.equal(r3.status, 200);
  assert.equal((await r3.json()).metaWritten, true);
  const metaObj = await r2.get(`telemetry/installs/${installId}.json`);
  const meta = await metaObj.json();
  assert.equal(meta.latestPreferences.fuelGrade, 'diesel');
  assert.equal(meta.latestPreferences.radiusMiles, 12);

  // Batches 4..12 succeed; batch 13 in the same minute returns 429 + Retry-After: 30.
  for (let i = 4; i <= 12; i++) {
    const ok = await sendBatch(i, { fuelGrade: 'diesel', radiusMiles: 12 });
    assert.equal(ok.status, 200);
  }
  const limited = await sendBatch(13, { fuelGrade: 'diesel', radiusMiles: 12 });
  assert.equal(limited.status, 429);
  assert.equal(limited.headers.get('Retry-After'), '30');
});
