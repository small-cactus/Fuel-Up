import test from 'node:test';
import assert from 'node:assert/strict';
import { gzipJson, nationalKey, normalizeIsoTimestamp, packStationEntry, tileCoordsForPoint, tileKey, tilesForCircle } from '../src/tiles.mjs';
import { handleCorridor, handleIngestBatch, handleLocalHistory, handleNational, handleNearby, handleStats, handleSyncComplete } from '../src/serving.mjs';
import { refreshTileLive } from '../src/liveRefresh.mjs';
import worker from '../src/index.mjs';
import { handleDrivingResearch, handleInstallationTelemetry, resetTelemetryRateLimitsForTest } from '../src/appEndpoints.mjs';
import { decodePublicStationId, encodePublicStationId } from '../../../supabase/functions/_shared/publicStationId.mjs';

function makeMemoryR2() {
  const store = new Map();
  let version = 0;
  return {
    store,
    async put(key, value, options = {}) {
      const existing = store.get(key);
      if (options?.onlyIf?.etagMatches && existing?.etag !== options.onlyIf.etagMatches) {
        return null;
      }
      const bytes = value instanceof Uint8Array ? value : new TextEncoder().encode(String(value));
      version += 1;
      const etag = `etag-${version}`;
      store.set(key, { bytes, etag, customMetadata: options?.customMetadata || {} });
      return { key, etag };
    },
    async list({ prefix = '', include = [] } = {}) {
      const objects = [];
      for (const [key, entry] of store.entries()) {
        if (!key.startsWith(prefix)) continue;
        objects.push({
          key,
          etag: entry.etag,
          ...(include.includes('customMetadata') ? { customMetadata: entry.customMetadata || {} } : {}),
        });
      }
      return { objects, truncated: false };
    },
    async delete(key) {
      store.delete(key);
    },
    async get(key) {
      const entry = store.get(key);
      if (!entry) return null;
      const { bytes, etag } = entry;
      return {
        etag,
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
  assert.equal(nearby.quotes[0].stationId, encodePublicStationId('1001'));
  assert.equal(nearby.quotes[0].providerId, 'fuelup');
  assert.equal(nearby.quotes[0].sourceLabel, 'Fuel Up');
  assert.equal(/gasbuddy/i.test(JSON.stringify(nearby)), false, 'nearby payload must never leak upstream provider name');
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
  assert.equal(nearby.localHistoryByStation[encodePublicStationId('75')].length, 3);
  assert.equal(nearby.localHistoryByStation[encodePublicStationId('75')][0][1], '2026-12-04T00:13:13.787Z');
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
  assert.equal(nearby.quotes[0].stationId, encodePublicStationId('5555'));
  assert.equal(nearby.summary.priceMaxAgeMs, 48 * 3600 * 1000);
});

test('installation-telemetry accurately counts every accepted batch, deduplicates retries, mirrors Analytics Engine, and enforces 429 burst cap', async () => {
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
          profile: { appVersion: '1.0.7', build: '48', latestPreferences: prefs },
          events: [{ id: eid, kind: 'ui_action', payload: { action: 'station_go', displayedRank: 1, price: 3.19 } }],
        }),
      }),
      env,
      { waitUntil() {} }
    );
  };

  // Batch 1 -> eventCount === 1
  const r1 = await sendBatch(1);
  assert.equal(r1.status, 200);
  const j1 = await r1.json();
  assert.equal(j1.eventCount, 1);
  assert.equal(analyticsPoints.length, 1);
  assert.equal(analyticsPoints[0].blobs[1], 'ui_action');

  // Batch 2 with identical prefs STILL accurately increments eventCount -> 2 (Regression #9).
  const r2Res = await sendBatch(2);
  assert.equal(r2Res.status, 200);
  assert.equal((await r2Res.json()).eventCount, 2);

  // Duplicate retry of batch 2 does NOT double-count -> stays 2.
  const r2Dup = await sendBatch(2);
  assert.equal(r2Dup.status, 200);
  assert.equal((await r2Dup.json()).eventCount, 2);

  // Batch 3 with changed prefs updates metaKey -> eventCount === 3.
  const r3 = await sendBatch(3, { fuelGrade: 'diesel', radiusMiles: 12 });
  assert.equal(r3.status, 200);
  assert.equal((await r3.json()).eventCount, 3);
  const metaObj = await r2.get(`telemetry/installs/${installId}.json`);
  const meta = await metaObj.json();
  assert.equal(meta.eventCount, 3);
  assert.equal(meta.latestPreferences.fuelGrade, 'diesel');
  assert.equal(meta.latestPreferences.radiusMiles, 12);

  // Batches 4..11 succeed (12 total requests incl. duplicate retry); 13th in same minute returns 429.
  for (let i = 4; i <= 11; i++) {
    const ok = await sendBatch(i, { fuelGrade: 'diesel', radiusMiles: 12 });
    assert.equal(ok.status, 200);
  }
  const limited = await sendBatch(12, { fuelGrade: 'diesel', radiusMiles: 12 });
  assert.equal(limited.status, 429);
  assert.equal(limited.headers.get('Retry-After'), '30');
});

test('Blocker #1 & #6: driving research blocks uploads after consent revocation and durably persists testStatus answers', async () => {
  const r2 = makeMemoryR2();
  const forwarded = [];
  const fetchImpl = async (url, init) => {
    const payload = JSON.parse(init.body);
    forwarded.push({ url, action: payload.action, payload });
    if (payload.action === 'testStatus') return Response.json({ saved: true });
    if (payload.action === 'enroll') return Response.json({ enrolled: true });
    if (payload.action === 'delete') return Response.json({ deleted: true });
    return Response.json({ ok: true });
  };
  const env = {
    FUEL_TILES: r2,
    SUPABASE_URL: 'https://supabase.test',
    SUPABASE_PUBLISHABLE_KEY: 'pub-key',
  };
  const token = 'c'.repeat(64);
  const pid = '55555555-5555-4555-8555-555555555555';
  const testId = '66666666-6666-4666-8666-666666666666';
  const req = (body) =>
    new Request('https://example.workers.dev/functions/v1/driving-research', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-research-token': token },
      body: JSON.stringify({ participantId: pid, ...body }),
    });

  // Enroll first.
  const enrolled = await handleDrivingResearch({ request: req({ action: 'enroll', consentVersion: 1 }), env, fetchImpl });
  assert.equal(enrolled.enrolled, true);

  // Blocker #6: testStatus answer is forwarded AND persisted to R2 before returning saved: true.
  const answered = await handleDrivingResearch({
    request: req({ action: 'testStatus', testId, status: 'answered', label: 'fueled', responseAt: Math.floor(Date.now() / 1000) }),
    env,
    fetchImpl,
  });
  assert.equal(answered.saved, true);
  const savedObj = await r2.get(`research/test-status/${pid}/${testId}.json`);
  assert.ok(savedObj, 'testStatus confirmation answer must be stored in R2');
  assert.equal((await savedObj.json()).label, 'fueled');
  assert.ok(forwarded.some((f) => f.action === 'testStatus' && f.payload.label === 'fueled'));

  // If Supabase persistence fails on testStatus, return 503 instead of fake saved: true.
  await assert.rejects(
    handleDrivingResearch({
      request: req({ action: 'testStatus', testId, status: 'answered', label: 'not_fueling', responseAt: Math.floor(Date.now() / 1000) }),
      env,
      fetchImpl: async () => new Response('down', { status: 503 }),
    }),
    (err) => err.status === 503
  );

  // Revoke consent via delete.
  const deleted = await handleDrivingResearch({ request: req({ action: 'delete' }), env, fetchImpl });
  assert.equal(deleted.deleted, true);

  // Blocker #1: queued upload after revocation MUST fail with 403 and store zero batches.
  const beforeKeys = [...r2.store.keys()].filter((k) => k.startsWith('research/events/'));
  await assert.rejects(
    handleDrivingResearch({
      request: req({ action: 'upload', events: [{ id: '77777777-7777-4777-8777-777777777777', kind: 'location' }] }),
      env,
      fetchImpl,
    }),
    (err) => err.status === 403
  );
  const afterKeys = [...r2.store.keys()].filter((k) => k.startsWith('research/events/'));
  assert.equal(afterKeys.length, beforeKeys.length);
});

test('Blocker #2: priceWatch registrations, opt-outs, and registerPush mirror synchronously to Supabase Postgres', async () => {
  const r2 = makeMemoryR2();
  const forwarded = [];
  const fetchImpl = async (url, init) => {
    const body = JSON.parse(init.body);
    forwarded.push({ url, token: init.headers['x-installation-token'], body });
    if (body.action === 'registerPush') return Response.json({ registered: true });
    if (body.action === 'priceWatch') return Response.json({ watching: body.stationIds.length });
    return Response.json({ ok: true });
  };
  const env = {
    FUEL_TILES: r2,
    SUPABASE_URL: 'https://supabase.test',
    SUPABASE_PUBLISHABLE_KEY: 'pub-key',
  };
  const token = 'd'.repeat(64);
  const id = '88888888-8888-4888-8888-888888888888';
  const req = (body) =>
    new Request('https://example.workers.dev/functions/v1/installation-telemetry', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-installation-token': token },
      body: JSON.stringify({ installationId: id, ...body }),
    });

  const pushRes = await handleInstallationTelemetry({
    request: req({ action: 'registerPush', deviceToken: 'f'.repeat(64), environment: 'production' }),
    env,
    fetchImpl,
  });
  assert.equal(pushRes.registered, true);

  const watchRes = await handleInstallationTelemetry({
    request: req({ action: 'priceWatch', stationIds: ['1001', '1002'], product: 'diesel', zone: 'America/Denver' }),
    env,
    fetchImpl,
  });
  assert.equal(watchRes.watching, 2);
  assert.ok(await r2.get(`watches/v1/${id}.json`));

  // Opt-out (stationIds: []) forwards to Supabase AND deletes R2 watch.
  const optOutRes = await handleInstallationTelemetry({
    request: req({ action: 'priceWatch', stationIds: [], product: 'diesel', zone: 'America/Denver' }),
    env,
    fetchImpl,
  });
  assert.equal(optOutRes.watching, 0);
  assert.equal(await r2.get(`watches/v1/${id}.json`), null);
  assert.equal(forwarded.length, 3);
  assert.deepEqual(forwarded[2].body.stationIds, []);

  // If Supabase is unreachable during opt-out, Worker returns 503 so client retries.
  await assert.rejects(
    handleInstallationTelemetry({
      request: req({ action: 'priceWatch', stationIds: [], product: 'diesel', zone: 'America/Denver' }),
      env,
      fetchImpl: async () => new Response('err', { status: 503 }),
    }),
    (err) => err.status === 503
  );
});

test('Blocker #3: handleSyncComplete refuses to advance checkpoint when errors > 0', async () => {
  const r2 = makeMemoryR2();
  const env = { FUEL_TILES: r2 };

  const okRun = await handleSyncComplete({
    body: { runId: 100, slotAt: '2026-12-06T04:00:00Z', tilesUpdated: 10, nationalScopesUpdated: 10, errors: 0 },
    env,
  });
  assert.equal(okRun.ok, true);
  assert.equal(okRun.checkpointAdvanced, true);
  assert.equal(okRun.manifest.latestRunId, 100);

  const failedRun = await handleSyncComplete({
    body: { runId: 101, slotAt: '2026-12-07T05:00:00Z', tilesUpdated: 5, nationalScopesUpdated: 9, errors: 1 },
    env,
  });
  assert.equal(failedRun.ok, false);
  assert.equal(failedRun.checkpointAdvanced, false);
  assert.equal(failedRun.manifest.latestRunId, 100, 'latestRunId must NOT advance on error');
  assert.equal(failedRun.manifest.latestSlotAt, '2026-12-06T04:00:00Z');
  assert.ok(!failedRun.manifest.days.includes('2026-12-07'), 'failed day must NOT be added to manifest.days');
});

test('Blocker #4 & #5: forceRefresh honors provider kill switch, and live refresh never overwrites newer concurrent sync prices or stations', async () => {
  const now = Date.parse('2026-12-06T07:00:00Z');
  const r2 = makeMemoryR2();
  const coords = tileCoordsForPoint(28.5383, -81.3792);
  const key = tileKey(coords.latIdx, coords.lonIdx);

  const initialTile = {
    v: 2,
    key,
    updatedAt: '2026-12-06T05:00:00Z',
    liveRefreshedAt: '2026-12-06T05:00:00Z',
    days: ['2026-12-05', '2026-12-06'],
    stations: [
      packStationEntry({
        observedAt: '2026-12-06T05:00:00Z',
        station: {
          id: '1001',
          name: 'Wawa',
          latitude: 28.54,
          longitude: -81.38,
          address: { line1: '100 Main St', locality: 'Orlando', region: 'FL', postalCode: '32801' },
          prices: [{ fuelProduct: 'regular_gas', credit: { price: 2.99, postedTime: '2026-12-06T04:00:00Z' } }],
        },
        daily: { regular_gas: [[3.05, '2026-12-05T01:00:00Z', '2026-12-05T00:10:00Z'], null] },
      }),
    ],
  };
  await r2.put(key, await gzipJson(initialTile));

  // Blocker #4: forceRefresh with LIVE_REFRESH_ENABLED='false' must NEVER call fetchImpl.
  let providerCalls = 0;
  const nearbyDisabled = await handleNearby({
    input: { latitude: 28.5383, longitude: -81.3792, radiusMiles: 5, fuelType: 'regular', forceRefresh: true },
    env: { FUEL_TILES: r2, LIVE_REFRESH_ENABLED: 'false' },
    fetchImpl: async () => {
      providerCalls += 1;
      throw new Error('provider must not be called when kill switch is off');
    },
    now,
  });
  assert.equal(providerCalls, 0);
  assert.equal(nearbyDisabled.summary.liveRefreshQueued, false);

  // Blocker #5: During liveRefresh provider wait, an hourly sync writes a newer price for 1001 AND adds station 1002 + daily history.
  const refreshResult = await refreshTileLive({
    tile: initialTile,
    key,
    env: { FUEL_TILES: r2, LIVE_REFRESH_ENABLED: 'true' },
    enabled: true,
    now,
    fetchImpl: async () => {
      // Simulate concurrent hourly sync landing in R2 while provider call is in flight!
      const syncTile = {
        ...initialTile,
        updatedAt: '2026-12-06T06:59:00Z',
        days: ['2026-12-05', '2026-12-06'],
        stations: [
          packStationEntry({
            observedAt: '2026-12-06T06:59:00Z',
            station: {
              id: '1001',
              name: 'Wawa',
              latitude: 28.54,
              longitude: -81.38,
              address: { line1: '100 Main St', locality: 'Orlando', region: 'FL', postalCode: '32801' },
              prices: [{ fuelProduct: 'regular_gas', credit: { price: 2.75, postedTime: '2026-12-06T06:50:00Z' } }],
            },
            daily: {
              regular_gas: [
                [3.05, '2026-12-05T01:00:00Z', '2026-12-05T00:10:00Z'],
                [2.75, '2026-12-06T06:59:00Z', '2026-12-06T06:50:00Z'],
              ],
            },
          }),
          packStationEntry({
            observedAt: '2026-12-06T06:59:00Z',
            station: {
              id: '1002',
              name: 'Costco New',
              latitude: 28.542,
              longitude: -81.382,
              address: { line1: '200 Main St', locality: 'Orlando', region: 'FL', postalCode: '32801' },
              prices: [{ fuelProduct: 'regular_gas', credit: { price: 2.69, postedTime: '2026-12-06T06:50:00Z' } }],
            },
            daily: {},
          }),
        ],
      };
      await r2.put(key, await gzipJson(syncTile));
      // Provider returns an OLDER quote for 1001 (05:30 < 06:50) plus a fresh diesel quote.
      return Response.json({
        data: {
          s0: {
            id: '1001',
            prices: [
              { fuelProduct: 'regular_gas', credit: { price: 2.95, postedTime: '2026-12-06T05:30:00Z' } },
              { fuelProduct: 'diesel', credit: { price: 3.89, postedTime: '2026-12-06T06:55:00Z' } },
            ],
          },
        },
      });
    },
  });
  assert.equal(refreshResult.refreshed, true);

  // Verify the newer sync price ($2.75), newly added station (1002), daily history, AND new diesel price ($3.89) all survived!
  const afterNearby = await handleNearby({
    input: { latitude: 28.5383, longitude: -81.3792, radiusMiles: 5, fuelType: 'regular' },
    env: { FUEL_TILES: r2, LIVE_REFRESH_ENABLED: 'false' },
    now: now + 1000,
  });
  assert.equal(afterNearby.quotes.length, 2, 'concurrently added station 1002 must survive live refresh');
  const pub1001 = encodePublicStationId('1001');
  const q1001 = afterNearby.quotes.find((q) => q.stationId === pub1001);
  assert.equal(q1001.price, 2.75, 'newer hourly-sync price ($2.75) must NOT be overwritten by older live quote ($2.95)');
  assert.equal(afterNearby.localHistoryByStation[pub1001].length, 2, 'daily history must survive live refresh');
  assert.equal(decodePublicStationId(pub1001), '1001');

  const afterDiesel = await handleNearby({
    input: { latitude: 28.5383, longitude: -81.3792, radiusMiles: 5, fuelType: 'diesel' },
    env: { FUEL_TILES: r2, LIVE_REFRESH_ENABLED: 'false' },
    now: now + 1000,
  });
  assert.equal(afterDiesel.quotes.length, 1);
  assert.equal(afterDiesel.quotes[0].price, 3.89);
});

test('corridor scope returns stations along a curved highway polyline with alongMiles and offRouteMiles', async () => {
  const now = Date.now();
  const obsIso = new Date(now - 5 * 60 * 1000).toISOString();
  const postedIso = new Date(now - 50 * 60 * 1000).toISOString();
  const dayStr = obsIso.slice(0, 10);
  const r2 = makeMemoryR2();
  const coords = tileCoordsForPoint(37.33, -122.03);
  const key = tileKey(coords.latIdx, coords.lonIdx);

  // Curved I-280 style polyline heading SE then E across ~7 miles
  const polyline = [
    [37.335, -122.05],
    [37.332, -122.01],
    [37.326, -121.97],
    [37.326, -121.93],
  ];

  const tile = {
    v: 2,
    key,
    updatedAt: obsIso,
    liveRefreshedAt: obsIso,
    days: [dayStr],
    stations: [
      packStationEntry({
        observedAt: obsIso,
        station: {
          id: 'hwy-1',
          name: 'Chevron De Anza',
          latitude: 37.330,
          longitude: -122.01, // ~0.14 mi off route, ~2.2 mi along
          address: { line1: '100 De Anza Blvd', locality: 'Cupertino', region: 'CA', postalCode: '95014' },
          prices: [{ fuelProduct: 'regular_gas', credit: { price: 4.59, postedTime: postedIso } }],
        },
        daily: {},
      }),
      packStationEntry({
        observedAt: obsIso,
        station: {
          id: 'hwy-2',
          name: 'Costco Stevens Creek',
          latitude: 37.324,
          longitude: -121.95, // ~0.14 mi off route, ~5.5 mi along
          address: { line1: '500 Stevens Creek', locality: 'San Jose', region: 'CA', postalCode: '95129' },
          prices: [{ fuelProduct: 'regular_gas', credit: { price: 4.19, postedTime: postedIso } }],
        },
        daily: {},
      }),
      packStationEntry({
        observedAt: obsIso,
        station: {
          id: 'off-route',
          name: 'Far North Station',
          latitude: 37.41, // ~5.5 mi north of corridor (outside 2.0 mi buffer)
          longitude: -122.01,
          address: { line1: '999 Far Rd', locality: 'Mountain View', region: 'CA', postalCode: '94040' },
          prices: [{ fuelProduct: 'regular_gas', credit: { price: 3.99, postedTime: postedIso } }],
        },
        daily: {},
      }),
    ],
  };

  await r2.put(key, await gzipJson(tile));
  const env = { FUEL_TILES: r2, LIVE_REFRESH_ENABLED: 'false' };

  const res = await handleCorridor({
    input: { scope: 'corridor', points: polyline, bufferMiles: 2.0, fuelType: 'regular' },
    env,
    now,
  });

  assert.equal(res.scope, 'corridor');
  assert.equal(res.quotes.length, 2);
  const byId = new Map(res.quotes.map((q) => [q.stationId, q]));
  assert.ok(byId.has('hwy-1'));
  assert.ok(byId.has('hwy-2'));
  assert.ok(!byId.has('off-route'), 'off-corridor station must be excluded');
  assert.ok(byId.get('hwy-1').corridorAlongMiles > 1.8 && byId.get('hwy-1').corridorAlongMiles < 2.6);
  assert.ok(byId.get('hwy-1').corridorOffRouteMiles < 0.3);
  assert.ok(byId.get('hwy-2').corridorAlongMiles > byId.get('hwy-1').corridorAlongMiles);

  // Worker HTTP route accepts scope: 'corridor'
  const httpRes = await worker.fetch(
    new Request('https://example.workers.dev/v1/gas-prices', {
      method: 'POST',
      body: JSON.stringify({ scope: 'corridor', points: polyline, bufferMiles: 2.0, fuelType: 'regular' }),
    }),
    env,
    { waitUntil() {} }
  );
  assert.equal(httpRes.status, 200);
  const body = await httpRes.json();
  assert.equal(body.scope, 'corridor');
  assert.equal(body.quotes.length, 2);
});

test('ingestBatch skips edge cache.put on bypassCache, preserves untouched raw rows, and rolls 8-day window cleanly in combined mode', async () => {
  const r2 = makeMemoryR2();
  const coords = tileCoordsForPoint(29.76, -95.36);
  const key = tileKey(coords.latIdx, coords.lonIdx);
  const initialDays = [
    '2026-11-30', '2026-12-01', '2026-12-02', '2026-12-03',
    '2026-12-04', '2026-12-05', '2026-12-06', '2026-12-07',
  ];
  const initialTile = {
    v: 2,
    key,
    updatedAt: '2026-12-07T23:00:00Z',
    liveRefreshedAt: '2026-12-07T23:00:00Z',
    days: initialDays,
    stations: [
      packStationEntry({
        observedAt: '2026-12-07T23:00:00Z',
        station: {
          id: 'st-untouched',
          name: 'Untouched Shell',
          latitude: 29.76,
          longitude: -95.36,
          address: { line1: '1 Main', locality: 'Houston', region: 'TX', postalCode: '77001' },
          prices: [{ fuelProduct: 'regular_gas', credit: { price: 2.79, postedTime: '2026-12-07T22:00:00Z' } }],
        },
        daily: {
          regular_gas: initialDays.map((d, i) => [2.7 + i * 0.01, `${d}T01:00:00Z`, `${d}T00:30:00Z`]),
        },
      }),
      packStationEntry({
        observedAt: '2026-12-07T23:00:00Z',
        station: {
          id: 'st-changed',
          name: 'Changed Exxon',
          latitude: 29.77,
          longitude: -95.37,
          address: { line1: '2 Main', locality: 'Houston', region: 'TX', postalCode: '77001' },
          prices: [{ fuelProduct: 'regular_gas', credit: { price: 2.89, postedTime: '2026-12-07T22:00:00Z' } }],
        },
        daily: {
          regular_gas: initialDays.map((d, i) => [2.8 + i * 0.01, `${d}T01:00:00Z`, `${d}T00:30:00Z`]),
        },
      }),
    ],
  };
  await r2.put(key, await gzipJson(initialTile));

  let cachePuts = 0;
  let cacheDeletes = 0;
  const fakeCache = {
    async match() { return null; },
    async put() { cachePuts += 1; },
    async delete() { cacheDeletes += 1; },
  };
  const env = { FUEL_TILES: r2, LIVE_REFRESH_ENABLED: 'false' };

  // Combined stations + dailySnapshots rollover to 2026-12-08 in ONE call!
  const res = await handleIngestBatch({
    body: {
      observedAt: '2026-12-08T00:20:00Z',
      stations: [
        {
          id: 'st-changed',
          name: 'Changed Exxon',
          latitude: 29.77,
          longitude: -95.37,
          prices: [{ fuelProduct: 'regular_gas', credit: { price: 2.65, postedTime: '2026-12-08T00:10:00Z' } }],
        },
      ],
      dailySnapshots: [
        {
          station_id: 'st-untouched',
          latitude: 29.76,
          longitude: -95.36,
          day: '2026-12-08',
          observed_at: '2026-12-08T00:15:00Z',
          prices: { regular_gas: { price: 2.79, postedTime: '2026-12-07T22:00:00Z' } },
        },
      ],
    },
    env,
    cache: fakeCache,
  });

  assert.equal(res.tilesUpdated, 1);
  assert.equal(cachePuts, 0, 'bypassCache ingest must NEVER call cache.put on old tile');
  assert.equal(cacheDeletes, 1, 'updated tile must invalidate edge cache');

  const nearby = await handleNearby({
    input: { latitude: 29.76, longitude: -95.36, radiusMiles: 5, fuelType: 'regular' },
    env,
    now: Date.parse('2026-12-08T00:25:00Z'),
  });
  assert.equal(nearby.quotes.length, 2);
  const qChanged = nearby.quotes.find((q) => q.stationId === 'st-changed');
  const qUntouched = nearby.quotes.find((q) => q.stationId === 'st-untouched');
  assert.equal(qChanged.price, 2.65);
  assert.equal(qUntouched.price, 2.79);
  assert.equal(nearby.localTrends.averagePricesByDay[0].day, '2026-12-01', 'oldest day 2026-11-30 shifted off');
  assert.equal(nearby.localTrends.averagePricesByDay.at(-1).day, '2026-12-08', 'new rollover day added');
});

test('install-count and dashboard enforce DASHBOARD_SECRET auth, deduplicate installs, and return hourlySeries', async () => {
  resetTelemetryRateLimitsForTest();
  const r2 = makeMemoryR2();
  const secret = 'test-secret-0123456789abcdef0123456789abcdef';
  const env = { FUEL_TILES: r2, DASHBOARD_SECRET: secret };
  const authHeaders = { Authorization: `Bearer ${secret}` };

  const baselineA = '11111111-1111-4111-8111-111111111111';
  const baselineB = '22222222-2222-4222-8222-222222222222';
  const newRealId = '33333333-3333-4333-8333-333333333333';
  const newSimId = '44444444-4444-4444-8444-444444444444';

  await r2.put(
    'telemetry/baseline-install-ids.json',
    JSON.stringify({ ids: [baselineA, baselineB] })
  );

  // Unauthenticated access must fail closed with 401
  const unauthApi = await worker.fetch(new Request('https://fuel-up-api-alpha.antmannacho.workers.dev/v1/dashboard'), env, {});
  assert.equal(unauthApi.status, 401);
  const unauthCount = await worker.fetch(new Request('https://fuel-up-api-alpha.antmannacho.workers.dev/v1/install-count'), env, {});
  assert.equal(unauthCount.status, 401);
  const unauthPage = await worker.fetch(new Request('https://fuel-up-api-alpha.antmannacho.workers.dev/dashboard'), env, {});
  assert.equal(unauthPage.status, 401);
  assert.match(await unauthPage.text(), /Access key/);

  // Existing baseline user migrates to 1.0.6 -> must NOT increment new installs
  const reqUpgrade = new Request('https://fuel-up-api-alpha.antmannacho.workers.dev/functions/v1/installation-telemetry', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-installation-token': 'a'.repeat(64) },
    body: JSON.stringify({
      installationId: baselineA,
      profile: { appVersion: '1.0.6', isSimulator: false },
      events: [{ id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1', kind: 'app_launch' }],
    }),
  });
  await handleInstallationTelemetry({ request: reqUpgrade, env });

  // Simulator install -> must NOT increment
  const reqSim = new Request('https://fuel-up-api-alpha.antmannacho.workers.dev/functions/v1/installation-telemetry', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-installation-token': 'b'.repeat(64) },
    body: JSON.stringify({
      installationId: newSimId,
      profile: { appVersion: '1.0.6', isSimulator: true },
      events: [{ id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2', kind: 'app_launch' }],
    }),
  });
  await handleInstallationTelemetry({ request: reqSim, env });

  let res = await worker.fetch(
    new Request('https://fuel-up-api-alpha.antmannacho.workers.dev/v1/install-count', { headers: authHeaders }),
    env,
    {}
  );
  assert.equal(res.status, 200);
  let body = await res.json();
  assert.equal(body.version, '1.0.6');
  assert.equal(body.count, 0);

  // New real user installs -> increments to 1
  const reqReal = new Request('https://fuel-up-api-alpha.antmannacho.workers.dev/functions/v1/installation-telemetry', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-installation-token': 'c'.repeat(64) },
    body: JSON.stringify({
      installationId: newRealId,
      profile: { appVersion: '1.0.6', isSimulator: false },
      events: [{ id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa3', kind: 'app_launch' }],
    }),
  });
  await handleInstallationTelemetry({ request: reqReal, env });

  res = await worker.fetch(
    new Request('https://fuel-up-api-alpha.antmannacho.workers.dev/v1/install-count', { headers: authHeaders }),
    env,
    {}
  );
  assert.equal(res.status, 200);
  body = await res.json();
  assert.equal(body.count, 1);

  // Cookie login flow via POST /dashboard/auth
  const authRes = await worker.fetch(
    new Request('https://fuel-up-api-alpha.antmannacho.workers.dev/dashboard/auth', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ key: secret }),
    }),
    env,
    {}
  );
  assert.equal(authRes.status, 302);
  const setCookie = authRes.headers.get('set-cookie') || '';
  assert.match(setCookie, /fuelup_dash=/);
  assert.match(setCookie, /HttpOnly/);
  assert.match(setCookie, /Secure/);
  const cookiePair = setCookie.split(';')[0];

  const htmlRes = await worker.fetch(
    new Request('https://fuel-up-api-alpha.antmannacho.workers.dev/dashboard', { headers: { Cookie: cookiePair } }),
    env,
    {}
  );
  assert.equal(htmlRes.status, 200);
  assert.match(htmlRes.headers.get('content-type') || '', /text\/html/);
  const html = await htmlRes.text();
  assert.match(html, /New Installs/);

  // Verify /v1/dashboard with cookie aggregates stats + hourlySeries
  resetTelemetryRateLimitsForTest();
  await r2.put(
    'telemetry/baseline-install-ids.json',
    JSON.stringify({
      ids: [baselineA, baselineB],
      legacyIds: [baselineA],
      preReleaseIds: [baselineB],
      releaseCutoff: '2026-12-09T01:37:37Z',
    })
  );
  const reqEvents = new Request('https://fuel-up-api-alpha.antmannacho.workers.dev/functions/v1/installation-telemetry', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-installation-token': 'c'.repeat(64) },
    body: JSON.stringify({
      installationId: newRealId,
      profile: {
        appVersion: '1.0.6',
        isSimulator: false,
        timeZone: 'America/Chicago',
        latestPreferences: {
          fuelGrade: 'diesel',
          navigationApp: 'google-maps',
          radiusMiles: 12,
          membershipCount: 1,
          priceAlertsEnabled: true,
          hasCompletedOnboarding: true,
        },
      },
      events: [
        { id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa4', kind: 'onboarding_step', payload: JSON.stringify({ screen: 'onboarding/4' }) },
        { id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa5', kind: 'onboarding_complete', payload: '{}' },
        { id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa6', kind: 'ui_action', payload: JSON.stringify({ action: 'station_go' }) },
        { id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa7', kind: 'api_fetch_summary', payload: JSON.stringify({ durationMs: 220 }) },
        { id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa8', kind: 'review_prompt_vetoed', payload: JSON.stringify({ reviewScore: 75, vetoReasons: ['recent_error'], triggerTier: 'post_go_return' }) },
        { id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa9', kind: 'review_prompt_requested', payload: JSON.stringify({ reviewScore: 85, triggerTier: 'post_go_return', requested: true }) },
        { id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaa10', kind: 'review_settings_tap', payload: JSON.stringify({ action: 'rate_app' }) },
      ],
    }),
  });
  await handleInstallationTelemetry({ request: reqEvents, env });

  const dashRes = await worker.fetch(
    new Request('https://fuel-up-api-alpha.antmannacho.workers.dev/v1/dashboard', { headers: { Cookie: cookiePair } }),
    env,
    {}
  );
  assert.equal(dashRes.status, 200);
  const dash = await dashRes.json();
  assert.equal(dash.summary.newInstalls, 1);
  assert.equal(dash.summary.upgradedUsers, 1);
  assert.equal(dash.summary.onboardingCompleted, 1);
  assert.equal(dash.summary.onboardingRatePct, 100);
  assert.equal(dash.summary.stationGoTrips, 1);
  assert.equal(dash.summary.avgApiFetchMs, 220);
  assert.equal(dash.breakdowns.fuelGrade[0].label, 'Diesel');
  assert.equal(dash.breakdowns.region[0].label, 'Central');
  assert.ok(Array.isArray(dash.hourlySeries) && dash.hourlySeries.length >= 1);
  assert.equal(dash.reviewPrompts.requestedCount, 1);
  assert.equal(dash.reviewPrompts.vetoedCount, 1);
  assert.equal(dash.reviewPrompts.vetoRatioPct, 50);
  assert.equal(dash.reviewPrompts.settingsRateTaps, 1);
  assert.equal(dash.reviewPrompts.byTier[0].label, 'post_go_return');
  assert.equal(dash.reviewPrompts.byVetoReason[0].label, 'recent_error');

  const logoutRes = await worker.fetch(
    new Request('https://fuel-up-api-alpha.antmannacho.workers.dev/dashboard/logout', { method: 'POST' }),
    env,
    {}
  );
  assert.equal(logoutRes.status, 302);
  assert.match(logoutRes.headers.get('set-cookie') || '', /Max-Age=0/);
});

test('dashboard and install-count use O(1) telemetry/dashboard-index.json with zero R2 ListObjects calls', async () => {
  resetTelemetryRateLimitsForTest();
  const r2 = makeMemoryR2();
  let listCalls = 0;
  const origList = r2.list.bind(r2);
  r2.list = async (...args) => {
    listCalls += 1;
    return origList(...args);
  };
  const secret = 'test-secret-0123456789abcdef0123456789abcdef';
  const env = { FUEL_TILES: r2, DASHBOARD_SECRET: secret };
  const authHeaders = { Authorization: `Bearer ${secret}` };

  const devId = '55555555-5555-4555-8555-555555555555';
  await r2.put('telemetry/baseline-install-ids.json', JSON.stringify({ ids: [] }));
  await r2.put(
    'telemetry/dashboard-index.json',
    JSON.stringify({
      version: 1,
      updatedAt: '2026-12-14T20:00:00.000Z',
      devices: {
        [devId]: {
          id: devId,
          firstSeenAt: '2026-12-14T19:00:00.000Z',
          lastSeenAt: '2026-12-14T19:30:00.000Z',
          isSimulator: false,
          profile: { isSimulator: false, appVersion: '1.0.7', timeZone: 'America/New_York' },
          latestPreferences: { fuelGrade: 'regular', hasCompletedOnboarding: true, priceAlertsEnabled: true },
          stats: { onboardingCompleted: true, stationGoCount: 2, stationSelectCount: 5 },
          eventCount: 12,
        },
      },
      watchIds: [devId],
    })
  );

  const countRes = await worker.fetch(
    new Request('https://fuel-up-api-alpha.antmannacho.workers.dev/v1/install-count', { headers: authHeaders }),
    env,
    {}
  );
  assert.equal(countRes.status, 200);
  assert.equal((await countRes.json()).count, 1);

  const dashRes = await worker.fetch(
    new Request('https://fuel-up-api-alpha.antmannacho.workers.dev/v1/dashboard', { headers: authHeaders }),
    env,
    {}
  );
  assert.equal(dashRes.status, 200);
  const dash = await dashRes.json();
  assert.equal(dash.summary.newInstalls, 1);
  assert.equal(dash.summary.activePriceWatches, 1);
  assert.equal(dash.summary.stationGoTrips, 2);
  assert.equal(listCalls, 0, 'warm index path must execute zero R2 ListObjects Class A ops');
});

test('/internal/ingest-batch transparently decodes gzipped payloads for 8x lower sync egress', async () => {
  const r2 = makeMemoryR2();
  const env = { FUEL_TILES: r2, INGEST_SECRET: 'ingest-secret-xyz' };
  const payload = {
    observedAt: '2026-12-14T21:00:00.000Z',
    stations: [
      {
        id: 'gz-st-1',
        name: 'Gzip Shell',
        latitude: 30.2672,
        longitude: -97.7431,
        address: { line1: '100 Congress Ave', locality: 'Austin', region: 'TX', postalCode: '78701' },
        prices: [{ fuelProduct: 'regular_gas', credit: { price: 2.69, postedTime: '2026-12-14T20:30:00.000Z' } }],
      },
    ],
    skipUnchanged: true,
  };
  const gzBytes = await gzipJson(payload);
  const res = await worker.fetch(
    new Request('https://fuel-up-api-alpha.antmannacho.workers.dev/internal/ingest-batch', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Encoding': 'gzip',
        'x-fuel-ingest-key': 'ingest-secret-xyz',
      },
      body: gzBytes,
    }),
    env,
    { waitUntil() {} }
  );
  assert.equal(res.status, 200);
  const out = await res.json();
  assert.equal(out.ok, true);
  assert.equal(out.tilesUpdated, 1);
  assert.equal(out.stationsMerged, 1);
});
