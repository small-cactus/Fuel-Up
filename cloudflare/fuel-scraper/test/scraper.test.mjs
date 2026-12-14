import test from 'node:test';
import assert from 'node:assert/strict';
import { gzipSync, gunzipSync } from 'node:zlib';
import { mergeSingleTile, runAlertsShadow } from '../src/index.mjs';
import { packStationEntry } from '../../fuel-api/src/tiles.mjs';

function makeMockR2() {
  const store = new Map();
  let puts = 0;
  let gets = 0;
  return {
    get stats() {
      return { puts, gets, size: store.size };
    },
    async get(key) {
      gets += 1;
      const entry = store.get(key);
      if (!entry) return null;
      return {
        key,
        etag: entry.etag,
        async arrayBuffer() {
          return entry.buf.buffer.slice(entry.buf.byteOffset, entry.buf.byteOffset + entry.buf.byteLength);
        },
        async json() {
          return JSON.parse(entry.buf.toString('utf8'));
        },
      };
    },
    async put(key, val) {
      puts += 1;
      const buf = Buffer.isBuffer(val)
        ? val
        : val instanceof Uint8Array
          ? Buffer.from(val)
          : Buffer.from(String(val), 'utf8');
      store.set(key, { buf, etag: `e-${puts}` });
      return { key, etag: `e-${puts}` };
    },
    peekJson(key, gz = false) {
      const entry = store.get(key);
      if (!entry) return null;
      const raw = gz ? gunzipSync(entry.buf) : entry.buf;
      return JSON.parse(raw.toString('utf8'));
    },
  };
}

test('mergeSingleTile writes only under shadow/ prefix in shadow mode, preserves monotonic prices, and skips unchanged tiles', async () => {
  const r2 = makeMockR2();
  const baseTile = {
    v: 2,
    key: 'tiles/v2/29/-96.json.gz',
    updatedAt: '2026-12-14T18:00:00.000Z',
    days: ['2026-12-13', '2026-12-14'],
    stations: [
      packStationEntry({
        station: {
          id: '100',
          latitude: 29.75,
          longitude: -95.36,
          name: 'Shell',
          address: { line1: '100 Main St', locality: 'Houston', region: 'TX', postalCode: '77002' },
          offersE85: false,
          prices: [
            { fuelProduct: 'regular_gas', credit: { price: 2.99, postedTime: '2026-12-14T17:00:00.000Z' }, cash: null },
          ],
        },
        observedAt: '2026-12-14T18:00:00.000Z',
        daily: { regular_gas: [null, [2.99, '2026-12-14T18:00:00.000Z', '2026-12-14T17:00:00.000Z']] },
      }),
    ],
  };
  await r2.put('tiles/v2/29/-96.json.gz', gzipSync(Buffer.from(JSON.stringify(baseTile))));
  const putsBefore = r2.stats.puts;

  // 1. Stale older price must NOT overwrite newer price and must skip R2 write!
  const staleRes = await mergeSingleTile({
    tileId: '29/-96',
    stations: [
      {
        id: '100',
        latitude: 29.75,
        longitude: -95.36,
        prices: [{ fuelProduct: 'regular_gas', credit: { price: 3.49, postedTime: '2026-12-14T12:00:00.000Z' }, cash: null }],
      },
    ],
    observedAt: '2026-12-14T20:00:00.000Z',
    env: { FUEL_TILES: r2 },
    mode: 'shadow',
  });
  assert.equal(staleRes.wrote, false);
  assert.equal(staleRes.stationsChanged, 0);
  assert.equal(r2.stats.puts, putsBefore);

  // 2. Fresher newer price writes ONLY to shadow/tiles/v2/29/-96.json.gz (never touches live!)
  const freshRes = await mergeSingleTile({
    tileId: '29/-96',
    stations: [
      {
        id: '100',
        latitude: 29.75,
        longitude: -95.36,
        prices: [{ fuelProduct: 'regular_gas', credit: { price: 2.79, postedTime: '2026-12-14T19:30:00.000Z' }, cash: null }],
      },
    ],
    observedAt: '2026-12-14T20:00:00.000Z',
    env: { FUEL_TILES: r2 },
    mode: 'shadow',
  });
  assert.equal(freshRes.wrote, true);
  assert.equal(freshRes.targetKey, 'shadow/tiles/v2/29/-96.json.gz');
  assert.equal(freshRes.stationsChanged, 1);
  assert.equal(freshRes.nationalStats['regular-all'].count, 1);
  assert.equal(freshRes.nationalStats['regular-all'].sum, 2.79);

  // Verify live tile remained completely untouched
  const liveAfter = r2.peekJson('tiles/v2/29/-96.json.gz', true);
  assert.equal(liveAfter.stations[0][13][0][1], 2.99);
  const shadowAfter = r2.peekJson('shadow/tiles/v2/29/-96.json.gz', true);
  assert.equal(shadowAfter.stations[0][13][0][1], 2.79);
});

test('runAlertsShadow enforces 10c drop threshold, 72h cooldown, and daytime local window without sending pushes', async () => {
  const r2 = makeMockR2();
  const now = new Date('2026-12-14T18:00:00.000Z'); // 13:00 EST (daytime)
  await r2.put(
    'alerts/state/watches-seed.json',
    JSON.stringify({
      watches: [
        { installation_id: '11111111-1111-4111-8111-111111111111', stations: ['100'], product: 'regular_gas', zone: 'America/New_York', refreshed_at: '2026-12-14T12:00:00.000Z' },
        { installation_id: '22222222-2222-4222-8222-222222222222', stations: ['100'], product: 'regular_gas', zone: 'America/New_York', refreshed_at: '2026-12-14T12:00:00.000Z' },
      ],
    })
  );
  await r2.put(
    'alerts/state/push-devices-seed.json',
    JSON.stringify({
      devices: [
        { installation_id: '11111111-1111-4111-8111-111111111111', device_token: 'aa'.repeat(32), environment: 'production' },
        { installation_id: '22222222-2222-4222-8222-222222222222', device_token: 'bb'.repeat(32), environment: 'production' },
      ],
    })
  );
  await r2.put(
    'alerts/state/deliveries-seed.json',
    JSON.stringify({
      deliveries: [
        // Device 2222... is inside 72h cooldown!
        { installation_id: '22222222-2222-4222-8222-222222222222', attempted_at: '2026-12-13T18:00:00.000Z', status: 'accepted' },
      ],
    })
  );
  await r2.put(
    'alerts/state/price-samples-seed.json.gz',
    gzipSync(
      Buffer.from(
        JSON.stringify({
          samples: [
            { station_id: '100', product: 'regular_gas', payment: 'credit', price: 2.85, reported_at: '2026-12-14T17:00:00.000Z', sampled_at: '2026-12-14T17:30:00.000Z' },
            { station_id: '100', product: 'regular_gas', payment: 'credit', price: 2.99, reported_at: '2026-12-14T10:00:00.000Z', sampled_at: '2026-12-14T11:00:00.000Z' },
          ],
        })
      )
    )
  );

  const report = await runAlertsShadow({ env: { FUEL_TILES: r2 }, now });
  assert.equal(report.ok, true);
  assert.equal(report.mode, 'shadow');
  assert.equal(report.eligibleWatches, 1);
  assert.equal(report.skippedReasons.cooldown_72h, 1);
  assert.equal(report.dropCandidatesCount, 1);
  assert.equal(report.candidates[0].installationId, '11111111-1111-4111-8111-111111111111');
  assert.equal(report.candidates[0].drop, 0.14);
});
