#!/usr/bin/env node
// Side-by-side parity & latency verification: Cloudflare Workers+R2 Alpha vs Supabase gas-prices.

import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, '../../..');
const ALPHA_URL = (process.argv[2] || process.env.CF_ALPHA_URL || '').replace(/\/$/, '');
if (!ALPHA_URL) {
  console.error('Usage: node scripts/verify-alpha.mjs <https://your-worker.workers.dev>');
  process.exit(1);
}

const appJson = JSON.parse(readFileSync(join(REPO_ROOT, 'app.json'), 'utf8'));
const SUPA_URL = `${appJson.expo.extra.supabase.url}/functions/v1/gas-prices`;
const SUPA_KEY = appJson.expo.extra.supabase.key;

async function callApi(url, body, extraHeaders = {}) {
  const t0 = performance.now();
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...extraHeaders },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  const ms = Math.round(performance.now() - t0);
  return {
    status: res.status,
    ms,
    edgeMs: res.headers.get('x-fuelup-edge-ms'),
    kb: Number((text.length / 1024).toFixed(1)),
    data: res.ok ? JSON.parse(text) : text,
  };
}

const supaHeaders = { apikey: SUPA_KEY, Authorization: `Bearer ${SUPA_KEY}`, 'x-region': 'us-east-2' };

const CITIES = [
  { name: 'Houston', latitude: 29.7604, longitude: -95.3698 },
  { name: 'New York', latitude: 40.7128, longitude: -74.006 },
  { name: 'Los Angeles', latitude: 34.0522, longitude: -118.2437 },
  { name: 'Orlando', latitude: 28.5383, longitude: -81.3792 },
  { name: 'Chicago', latitude: 41.8781, longitude: -87.6298 },
  { name: 'Clearwater', latitude: 27.9659, longitude: -82.8001 },
  { name: 'Seattle', latitude: 47.6062, longitude: -122.3321 },
  { name: 'Honolulu', latitude: 21.3069, longitude: -157.8583 },
  { name: 'Anchorage', latitude: 61.2181, longitude: -149.9003 },
];

console.log('=== 1. Health check ===');
const healthRes = await fetch(`${ALPHA_URL}/health`);
console.log(healthRes.status, await healthRes.json());

console.log('\n=== 2. Nearby + Pre-bundled Local Trends (Cold -> Warm) ===');
for (const city of CITIES) {
  const body = { latitude: city.latitude, longitude: city.longitude, radiusMiles: 10, fuelType: 'regular' };
  const [supa, cfCold] = await Promise.all([
    callApi(SUPA_URL, body, supaHeaders),
    callApi(`${ALPHA_URL}/v1/gas-prices`, body),
  ]);
  const cfWarm = await callApi(`${ALPHA_URL}/v1/gas-prices`, body);
  const supaCount = supa.data?.quotes?.length ?? -1;
  const cfCount = cfWarm.data?.quotes?.length ?? -1;
  const supaMin = supa.data?.quotes?.length ? Math.min(...supa.data.quotes.map((q) => q.price).filter(Number.isFinite)) : null;
  const cfMin = cfWarm.data?.quotes?.length ? Math.min(...cfWarm.data.quotes.map((q) => q.price).filter(Number.isFinite)) : null;
  const trendDays = cfWarm.data?.localTrends?.averagePricesByDay?.length ?? 0;
  console.log(
    `${city.name.padEnd(12)} | Supa: ${String(supa.ms).padStart(4)}ms (${String(supaCount).padStart(3)} quotes, min=${supaMin}) | CF cold: ${String(cfCold.ms).padStart(4)}ms, warm: ${String(cfWarm.ms).padStart(3)}ms (edge ${cfWarm.edgeMs}ms, ${String(cfCount).padStart(3)} quotes, min=${cfMin}, bundledTrendDays=${trendDays})`
  );
}

console.log('\n=== 3. Local History (Backward Compat) ===');
for (const city of CITIES.slice(0, 3)) {
  const body = { scope: 'local-history', latitude: city.latitude, longitude: city.longitude, radiusMiles: 10, fuelType: 'regular' };
  const [supa, cfCold] = await Promise.all([
    callApi(SUPA_URL, body, supaHeaders),
    callApi(`${ALPHA_URL}/v1/gas-prices`, body),
  ]);
  const cfWarm = await callApi(`${ALPHA_URL}/v1/gas-prices`, body);
  console.log(
    `${city.name.padEnd(12)} | Supa: ${String(supa.ms).padStart(4)}ms (${supa.kb}KB, ${supa.data?.rows?.length} rows) | CF cold: ${String(cfCold.ms).padStart(4)}ms, warm: ${String(cfWarm.ms).padStart(3)}ms (edge ${cfWarm.edgeMs}ms, ${cfWarm.kb}KB, ${cfWarm.data?.rows?.length} rows)`
  );
}

console.log('\n=== 4. National Trends (10 Scopes) ===');
let natOk = 0;
for (const fuelType of ['regular', 'midgrade', 'premium', 'diesel', 'e85']) {
  for (const requiresE85 of [false, true]) {
    const cf = await callApi(`${ALPHA_URL}/v1/gas-prices`, { scope: 'national', fuelType, requiresE85 });
    if (cf.status === 200 && cf.data?.scope === 'national' && Array.isArray(cf.data?.history)) natOk += 1;
    if (fuelType === 'regular' && !requiresE85) {
      const cfWarm = await callApi(`${ALPHA_URL}/v1/gas-prices`, { scope: 'national', fuelType, requiresE85 });
      console.log(`national regular: cold=${cf.ms}ms, warm=${cfWarm.ms}ms (edge ${cfWarm.edgeMs}ms), historyPts=${cfWarm.data.history.length}, quotes=${cfWarm.data.quotes.length}`);
    }
  }
}
console.log(`National scopes OK: ${natOk}/10`);
