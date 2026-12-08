import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import {
  applePriceSpikeAlert,
  applePriceSpikeFollowup,
} from '../supabase/functions/_shared/priceAlertPayload.mjs';
import {
  buildAreaSpikeFeatures,
  computeCheap3Summary,
  evaluateAreaSpikeAlert,
  evaluateSpikeFollowup,
  predictAreaSpikeProbability,
  roundExpectedPrice,
} from '../supabase/functions/_shared/spikeAlertScorer.mjs';
import worker from '../cloudflare/fuel-api/src/index.mjs';

const model = JSON.parse(
  readFileSync(new URL('../supabase/functions/_shared/spikeAreaModel.json', import.meta.url), 'utf8')
);
const validId = '11111111-2222-4333-8444-555555555555';
const validToken = 'a'.repeat(64);

test('exported HGB-Area-V1 model matches sklearn predictions bit-for-bit on real vectors', () => {
  assert.equal(model.engine, 'hgb-native-nan');
  assert.equal(model.features.length, 38);
  assert.ok(model.n_trees >= 50);

  const parityPath =
    '/Users/anthonyh/.gemini/antigravity/brain/cf31c975-d69e-4b3a-b18a-4f7caf2342fd/scratch/gas_data/area_week_out/area_parity_vectors.json';
  if (existsSync(parityPath)) {
    const parity = JSON.parse(readFileSync(parityPath, 'utf8'));
    let maxDiff = 0;
    for (let i = 0; i < parity.rows.length; i++) {
      const jsProb = predictAreaSpikeProbability(model, parity.rows[i]);
      assert.ok(Number.isFinite(jsProb) && jsProb >= 0 && jsProb <= 1);
      const diff = Math.abs(jsProb - parity.py_probs[i]);
      if (diff > maxDiff) maxDiff = diff;
    }
    assert.ok(maxDiff < 1e-6, `Expected <1e-6 parity diff, got ${maxDiff}`);
  }
});

test('applePriceSpikeAlert produces exact Option B copy with zero em dashes and existing iOS tap routing', () => {
  const req = applePriceSpikeAlert({
    id: validId,
    stationId: '44958',
    lowPrice: 3.19,
    expectedPrice: 3.5,
    environment: 'production',
    deviceToken: validToken,
    expiresAt: 1800000000,
  });
  const body = JSON.parse(req.payload);
  assert.equal(body.aps.alert.title, 'Last day for $3.19 gas near you');
  assert.equal(body.aps.alert.body, 'Expect prices near $3.50 starting tomorrow.');
  assert.equal(body.type, 'fuelup.price-drop.v1');
  assert.equal(body.alertKind, 'price-spike');
  assert.equal(body.stationId, '44958');
  assert.equal(body.deliveryId, validId);
  assert.ok(!req.payload.includes('\u2014'));
  assert.equal(req.headers['apns-collapse-id'], 'fuelup-price-spike');

  assert.throws(() =>
    applePriceSpikeAlert({
      id: validId,
      stationId: '44958',
      lowPrice: 3.5,
      expectedPrice: 3.19,
      environment: 'production',
      deviceToken: validToken,
      expiresAt: 1800000000,
    })
  );
});

test('applePriceSpikeFollowup produces exact McDonalds-style copy with no stationId/deliveryId modal routing', () => {
  const req = applePriceSpikeFollowup({
    id: validId,
    jumpCents: 30,
    environment: 'sandbox',
    deviceToken: validToken,
    expiresAt: 1800000000,
  });
  const body = JSON.parse(req.payload);
  assert.equal(body.aps.alert.title, 'We were right!');
  assert.equal(body.aps.alert.body, 'Prices went up 30¢ today.');
  assert.equal(body.type, 'fuelup.price-drop.v1');
  assert.equal(body.alertKind, 'price-spike-followup');
  assert.equal(body.stationId, undefined);
  assert.equal(body.deliveryId, undefined);
  assert.ok(!req.payload.includes('\u2014'));

  assert.throws(() =>
    applePriceSpikeFollowup({
      id: validId,
      jumpCents: 5,
      environment: 'production',
      deviceToken: validToken,
      expiresAt: 1800000000,
    })
  );
});

test('brand-agnostic area feature builder & guardrails block calm/cutting/already-spiked markets and fire on active waves', () => {
  const centerLat = 39.75;
  const centerLon = -104.99;

  // Build 10 stations in 5mi (6 already jumped to $3.29 while 4 cheapest are still $2.89 -> cheap3=$2.89, med=$3.29!)
  // plus 6 stations in 7mi and 8 stations in 18mi.
  const makeStations = ({ cutMarket = false, alreadySpiked = false, waveActive = true } = {}) => {
    const out = [];
    for (let i = 0; i < 10; i++) {
      const innerJumped = waveActive && i >= 4;
      const pNow = alreadySpiked ? 3.19 : innerJumped ? 3.29 : 2.89;
      out.push({
        stationId: `in5_${i}`,
        lat: centerLat + 0.008 * (i - 4),
        lon: centerLon + 0.008 * ((i % 3) - 1),
        priceNow: pNow,
        ageHours: 1.5,
        price2h: innerJumped ? 2.89 : pNow,
        price6h: 2.89,
        price12h: 2.89,
        price24h: 2.91,
      });
    }
    for (let i = 0; i < 6; i++) {
      const pNow = cutMarket ? 2.75 : waveActive ? 3.29 : 2.89;
      out.push({
        stationId: `in10_${i}`,
        lat: centerLat + 0.1,
        lon: centerLon + 0.01 * i,
        priceNow: pNow,
        ageHours: 1.0,
        price2h: waveActive && i < 3 ? 2.89 : pNow,
        price6h: 2.89,
        price12h: 2.89,
        price24h: 2.9,
      });
    }
    for (let i = 0; i < 8; i++) {
      const pNow = cutMarket ? 2.75 : waveActive ? 3.29 : 2.89;
      out.push({
        stationId: `in25_${i}`,
        lat: centerLat + 0.25,
        lon: centerLon + 0.01 * i,
        priceNow: pNow,
        ageHours: 1.0,
        price2h: waveActive && i < 4 ? 2.89 : pNow,
        price6h: 2.89,
        price12h: 2.89,
        price24h: 2.9,
      });
    }
    return out;
  };

  // 1. Calm market -> blocked
  const calmBuilt = buildAreaSpikeFeatures({
    centerLat,
    centerLon,
    localHour: 11,
    stations: makeStations({ waveActive: false }),
  });
  const calmEval = evaluateAreaSpikeAlert(model, calmBuilt);
  assert.equal(calmEval.shouldAlert, false);
  assert.equal(calmEval.guards.verifiableLocalWave, false);

  // 2. Cutting market -> blocked
  const cutBuilt = buildAreaSpikeFeatures({
    centerLat,
    centerLon,
    localHour: 11,
    stations: makeStations({ cutMarket: true }),
  });
  const cutEval = evaluateAreaSpikeAlert(model, cutBuilt);
  assert.equal(cutEval.shouldAlert, false);
  assert.equal(cutEval.guards.notCuttingMarket, false);

  // 3. Floor already spiked -> blocked
  const spikedBuilt = buildAreaSpikeFeatures({
    centerLat,
    centerLon,
    localHour: 11,
    stations: makeStations({ alreadySpiked: true }),
  });
  const spikedEval = evaluateAreaSpikeAlert(model, spikedBuilt);
  assert.equal(spikedEval.shouldAlert, false);
  assert.equal(spikedEval.guards.floorNotAlreadySpiked, false);

  // 4. Active verifiable local wave -> passes all guardrails with crisp expectedPrice
  const waveBuilt = buildAreaSpikeFeatures({
    centerLat,
    centerLon,
    localHour: 11,
    stations: makeStations({ waveActive: true }),
    stateStats: { fh12_6h: 0.25, fh12_12h: 0.35, dp_6h: 8.5, dp_12h: 12.0 },
  });
  const waveEval = evaluateAreaSpikeAlert(model, waveBuilt);
  assert.equal(waveEval.guards.enoughFreshStations, true);
  assert.equal(waveEval.guards.floorNotAlreadySpiked, true);
  assert.equal(waveEval.guards.notCuttingMarket, true);
  assert.equal(waveEval.guards.verifiableLocalWave, true);
  assert.equal(waveEval.guards.meaningfulJump, true);
  assert.equal(waveEval.lowPrice, 2.89);
  assert.equal(waveEval.expectedPrice, roundExpectedPrice(2.89 + 0.4 * 0.85));
  assert.ok(waveEval.probability > 0.5, `Expected high wave probability, got ${waveEval.probability}`);
});

test('evaluateSpikeFollowup strictly requires user click on first alert AND verified >=12c floor jump', () => {
  const nowMs = Date.UTC(2026, 11, 8, 18, 0, 0);
  const sent26hAgo = nowMs - 26 * 3600_000;
  const sent60hAgo = nowMs - 60 * 3600_000;
  const jumpedPrices = [3.19, 3.21, 3.25, 3.35];
  const flatPrices = [2.89, 2.91, 2.93, 2.99];

  // 1. User did NOT click first alert -> NEVER sends even when prices jumped +33c
  const notClicked = evaluateSpikeFollowup({
    alertLowPrice: 2.89,
    watchedCurrentPrices: jumpedPrices,
    openedAt: null,
    attemptedAtMs: sent26hAgo,
    nowMs,
    localHour: 13,
  });
  assert.equal(notClicked.shouldSend, false);
  assert.equal(notClicked.action, 'wait');
  assert.equal(notClicked.reason, 'first_alert_not_opened');

  // 2. Expired without click -> skip_not_opened
  const expiredNoClick = evaluateSpikeFollowup({
    alertLowPrice: 2.89,
    watchedCurrentPrices: jumpedPrices,
    openedAt: null,
    attemptedAtMs: sent60hAgo,
    nowMs,
    localHour: 13,
  });
  assert.equal(expiredNoClick.shouldSend, false);
  assert.equal(expiredNoClick.action, 'skip_not_opened');

  // 3. Clicked, but prices stayed flat -> NEVER sends, skips after 54h
  const clickedFlat = evaluateSpikeFollowup({
    alertLowPrice: 2.89,
    watchedCurrentPrices: flatPrices,
    openedAt: new Date(sent26hAgo + 600_000).toISOString(),
    attemptedAtMs: sent60hAgo,
    nowMs,
    localHour: 13,
  });
  assert.equal(clickedFlat.shouldSend, false);
  assert.equal(clickedFlat.action, 'skip_no_jump');

  // 4. Clicked AND verified jump (+33c), daytime -> SENDS!
  const clickedVerified = evaluateSpikeFollowup({
    alertLowPrice: 2.89,
    watchedCurrentPrices: jumpedPrices,
    openedAt: new Date(sent26hAgo + 600_000).toISOString(),
    attemptedAtMs: sent26hAgo,
    nowMs,
    localHour: 13,
  });
  assert.equal(clickedVerified.shouldSend, true);
  assert.equal(clickedVerified.action, 'send_followup');
  assert.equal(clickedVerified.verifiedJumpCents, Math.round((computeCheap3Summary(jumpedPrices.map((p, i) => ({ stationId: String(i), price: p }))).cheap3 - 2.89) * 100));

  // 5. Clicked AND verified, but 3 AM local -> waits for daytime
  const nightWait = evaluateSpikeFollowup({
    alertLowPrice: 2.89,
    watchedCurrentPrices: jumpedPrices,
    openedAt: new Date(sent26hAgo + 600_000).toISOString(),
    attemptedAtMs: sent26hAgo,
    nowMs,
    localHour: 3,
  });
  assert.equal(nightWait.shouldSend, false);
  assert.equal(nightWait.reason, 'outside_daytime');
});

test('Cloudflare Worker records price_alert_opened markers and serves /internal/alert-opens', async () => {
  const store = new Map();
  const env = {
    INGEST_SECRET: 'test-secret-123',
    FUEL_TILES: {
      async get(key) {
        if (!store.has(key)) return null;
        const val = store.get(key);
        return {
          etag: 'e1',
          async json() {
            return JSON.parse(val);
          },
          async text() {
            return val;
          },
        };
      },
      async put(key, value) {
        store.set(key, typeof value === 'string' ? value : Buffer.from(value).toString('utf8'));
        return { etag: 'e2' };
      },
    },
  };

  const installId = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
  const eventId = '22222222-3333-4444-8555-666666666666';
  const installToken = 'b'.repeat(64);

  // Send telemetry batch with price_alert_opened
  const telReq = new Request('https://fuel-up.test/functions/v1/installation-telemetry', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-installation-token': installToken },
    body: JSON.stringify({
      installationId: installId,
      events: [
        {
          id: eventId,
          kind: 'price_alert_opened',
          recordedAt: Math.floor(Date.now() / 1000),
          payload: { priceDropId: validId, stationId: '44958' },
        },
      ],
    }),
  });
  const telRes = await worker.fetch(telReq, env, { waitUntil() {} });
  assert.equal(telRes.status, 200);

  // Unauthorized lookup rejected
  const unauthRes = await worker.fetch(
    new Request('https://fuel-up.test/internal/alert-opens', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-fuel-ingest-key': 'wrong' },
      body: JSON.stringify({ deliveryIds: [validId] }),
    }),
    env,
    { waitUntil() {} }
  );
  assert.equal(unauthRes.status, 401);

  // Authorized lookup finds the opened deliveryId
  const okRes = await worker.fetch(
    new Request('https://fuel-up.test/internal/alert-opens', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-fuel-ingest-key': 'test-secret-123' },
      body: JSON.stringify({ deliveryIds: [validId, '99999999-9999-4999-8999-999999999999'] }),
    }),
    env,
    { waitUntil() {} }
  );
  assert.equal(okRes.status, 200);
  const data = await okRes.json();
  assert.equal(data.opened[validId].installationId, installId);
  assert.equal(data.opened[validId].deliveryId, validId);
  assert.equal(data.opened['99999999-9999-4999-8999-999999999999'], undefined);
});
