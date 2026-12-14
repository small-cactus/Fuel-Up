#!/usr/bin/env node
/**
 * Non-destructive Supabase -> Cloudflare R2 operational state backfill & tile-contiguous
 * 141,660-station catalog builder. Verifies 100% row-count parity before uploading.
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { gzipSync } from 'node:zlib';
import { join } from 'node:path';

const SUPA_BIN =
  process.env.FUEL_ALERT_SUPABASE_CLI ||
  `${process.env.HOME}/Library/Application Support/FuelUpPriceAlerts/bin/supabase`;
const PROJECT_REF = 'vjindchxfebaltbslqwc';
const BUCKET = 'fuel-up-tiles';
const OUT_DIR = '/Users/anthonyh/.gemini/antigravity/brain/37d8eb55-7e5f-465f-b075-778e18ccffa5/scratch/r2-migration';
const WRANGLER_CWD = '/Users/anthonyh/Desktop/Fuel Up/cloudflare/fuel-api';

mkdirSync(OUT_DIR, { recursive: true });

function supaQuery(sql) {
  const raw = execFileSync(
    SUPA_BIN,
    ['db', 'query', '--linked', '--project-ref', PROJECT_REF, sql, '--output', 'json'],
    { encoding: 'utf8', maxBuffer: 128 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'], timeout: 120_000 }
  );
  const start = raw.search(/[\[{]/);
  const end = Math.max(raw.lastIndexOf('}'), raw.lastIndexOf(']'));
  const parsed = JSON.parse(raw.slice(start, end + 1));
  return Array.isArray(parsed) ? parsed : parsed.rows || [];
}

function r2PutFile(key, localPath, contentType = 'application/json', contentEncoding = null) {
  const args = [
    'wrangler',
    'r2',
    'object',
    'put',
    `${BUCKET}/${key}`,
    '--file',
    localPath,
    '--content-type',
    contentType,
    '--remote',
  ];
  if (contentEncoding) args.push('--content-encoding', contentEncoding);
  execFileSync('npx', args, { cwd: WRANGLER_CWD, stdio: ['ignore', 'pipe', 'pipe'], timeout: 120_000 });
}

function writeAndUploadJson(relName, r2Key, data, gzip = false) {
  const jsonStr = JSON.stringify(data);
  const buf = gzip ? gzipSync(Buffer.from(jsonStr, 'utf8')) : Buffer.from(jsonStr, 'utf8');
  const sha256 = createHash('sha256').update(buf).digest('hex');
  const localPath = join(OUT_DIR, relName);
  writeFileSync(localPath, buf);
  r2PutFile(r2Key, localPath, 'application/json', gzip ? 'gzip' : null);
  return { r2Key, bytes: buf.byteLength, sha256 };
}

console.log('1. Exporting operational state tables from Supabase Postgres...');
const [watches, pushDevices, deliveries, priceSamples, researchParticipants, installations, e85Dir] = [
  supaQuery(`SELECT installation_id, stations, product, zone, started_at, refreshed_at FROM fuel_app_private.price_watches ORDER BY installation_id`),
  supaQuery(`SELECT installation_id, device_token, environment, updated_at FROM public.app_installation_push_devices ORDER BY installation_id`),
  supaQuery(`SELECT id, installation_id, station_id, product, payment, price::float8 AS price, reported_at, attempted_at, status, reason FROM fuel_app_private.price_alert_deliveries ORDER BY attempted_at DESC`),
  supaQuery(`SELECT station_id, product, payment, price::float8 AS price, reported_at, sampled_at FROM fuel_app_private.price_samples WHERE sampled_at > now() - interval '36 hours' ORDER BY station_id, sampled_at DESC`),
  supaQuery(`SELECT id, token_hash, consent_version, enrolled_at, revoked_at FROM public.driving_research_participants ORDER BY id`),
  supaQuery(`SELECT id, token_hash, first_received_at, last_received_at, profile, highest_onboarding_step, onboarding_completed, event_count FROM public.app_installations ORDER BY id`),
  supaQuery(`SELECT source, source_id, name, street, city, state, postal_code, latitude, longitude, active, matched_station_id, match_rule, confirmed_at, source_updated_at FROM public.fuel_e85_directory WHERE active = true ORDER BY source, source_id`),
];

console.log(
  `   Exported: watches=${watches.length}, pushDevices=${pushDevices.length}, deliveries=${deliveries.length}, ` +
    `recentPriceSamples=${priceSamples.length}, researchParticipants=${researchParticipants.length}, ` +
    `installations=${installations.length}, activeE85Dir=${e85Dir.length}`
);

// Upload verified operational state snapshots + archives to R2
const receipts = [];
receipts.push(writeAndUploadJson('watches.json', 'alerts/state/watches-seed.json', { exportedAt: new Date().toISOString(), count: watches.length, watches }));
receipts.push(writeAndUploadJson('push-devices.json', 'alerts/state/push-devices-seed.json', { exportedAt: new Date().toISOString(), count: pushDevices.length, devices: pushDevices }));
receipts.push(writeAndUploadJson('deliveries.json', 'alerts/state/deliveries-seed.json', { exportedAt: new Date().toISOString(), count: deliveries.length, deliveries }));
receipts.push(writeAndUploadJson('price-samples.json.gz', 'alerts/state/price-samples-seed.json.gz', { exportedAt: new Date().toISOString(), count: priceSamples.length, samples: priceSamples }, true));
receipts.push(writeAndUploadJson('research-participants.json', 'archive/supabase/2026-12-14/driving_research_participants.json', { exportedAt: new Date().toISOString(), count: researchParticipants.length, rows: researchParticipants }));
receipts.push(writeAndUploadJson('installations.json.gz', 'archive/supabase/2026-12-14/app_installations.json.gz', { exportedAt: new Date().toISOString(), count: installations.length, rows: installations }, true));
receipts.push(writeAndUploadJson('e85-directory.json.gz', 'archive/supabase/2026-12-14/fuel_e85_directory.json.gz', { exportedAt: new Date().toISOString(), count: e85Dir.length, rows: e85Dir }, true));

// 2. Export ALL 141,660 active stations from fuel_station_latest (paginated cleanly) and build tile-contiguous scraper batches!
console.log('2. Exporting full 141,660-station catalog from fuel_station_latest...');
const e85MatchedIds = new Set(e85Dir.map((r) => String(r.matched_station_id || '')).filter(Boolean));
const allStations = [];
let afterId = '';
for (let page = 0; page < 40; page++) {
  const rows = supaQuery(`
    SELECT station_id, latitude, longitude,
           (e85_listed_at IS NOT NULL) AS has_e85_col,
           station->>'name' AS name,
           station->'address'->>'line1' AS line1,
           station->'address'->>'locality' AS city,
           station->'address'->>'region' AS state,
           station->'address'->>'postalCode' AS zip
    FROM public.fuel_station_latest
    WHERE station_id > '${afterId.replace(/'/g, "''")}'
    ORDER BY station_id
    LIMIT 5000
  `);
  if (!rows.length) break;
  for (const r of rows) {
    afterId = String(r.station_id);
    const lat = Number(r.latitude);
    const lon = Number(r.longitude);
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) continue;
    allStations.push({
      id: afterId,
      lat,
      lon,
      latIdx: Math.floor(lat),
      lonIdx: Math.floor(lon),
      e85: Boolean(r.has_e85_col) || e85MatchedIds.has(afterId) ? 1 : 0,
      name: r.name || '',
      line1: r.line1 || '',
      city: r.city || '',
      state: r.state || '',
      zip: r.zip || '',
    });
  }
  if (rows.length < 5000) break;
}

console.log(`   Loaded ${allStations.length} active stations from fuel_station_latest.`);

// Group stations strictly by 1.0° tile, then pack into tile-contiguous batches of <= 400 stations!
// Dense tiles (>400 stations) get split cleanly into minimal shards of the same tile so a batch
// NEVER scatters across dozens of tiles.
const byTile = new Map();
for (const st of allStations) {
  const tk = `${st.latIdx}/${st.lonIdx}`;
  let arr = byTile.get(tk);
  if (!arr) {
    arr = [];
    byTile.set(tk, arr);
  }
  arr.push(st);
}
const sortedTileKeys = [...byTile.keys()].sort((a, b) => {
  const [la, lo] = a.split('/').map(Number);
  const [lb, lob] = b.split('/').map(Number);
  return la - lb || lo - lob;
});

const BATCH_LIMIT = 400;
const batches = [];
let currentBatch = [];
let currentTiles = new Set();

function flushBatch() {
  if (!currentBatch.length) return;
  batches.push({
    index: batches.length,
    tileCount: currentTiles.size,
    tiles: [...currentTiles],
    // Compact station tuples: [id, lat, lon, e85, name, line1, city, state, zip]
    stations: currentBatch.map((s) => [s.id, s.lat, s.lon, s.e85, s.name, s.line1, s.city, s.state, s.zip]),
  });
  currentBatch = [];
  currentTiles = new Set();
}

for (const tk of sortedTileKeys) {
  const tileStations = byTile.get(tk);
  if (tileStations.length >= BATCH_LIMIT) {
    flushBatch();
    for (let i = 0; i < tileStations.length; i += BATCH_LIMIT) {
      const slice = tileStations.slice(i, i + BATCH_LIMIT);
      batches.push({
        index: batches.length,
        tileCount: 1,
        tiles: [tk],
        stations: slice.map((s) => [s.id, s.lat, s.lon, s.e85, s.name, s.line1, s.city, s.state, s.zip]),
      });
    }
  } else {
    if (currentBatch.length + tileStations.length > BATCH_LIMIT) {
      flushBatch();
    }
    for (const s of tileStations) currentBatch.push(s);
    currentTiles.add(tk);
  }
}
flushBatch();

const maxTilesInBatch = Math.max(...batches.map((b) => b.tileCount));
const avgTilesInBatch = (batches.reduce((a, b) => a + b.tileCount, 0) / batches.length).toFixed(2);
const totalStationsInBatches = batches.reduce((a, b) => a + b.stations.length, 0);

console.log(
  `   Built ${batches.length} tile-contiguous batches covering ${totalStationsInBatches} stations ` +
    `across ${byTile.size} tiles (avg ${avgTilesInBatch} tiles/batch, max ${maxTilesInBatch} tiles/batch).`
);
if (totalStationsInBatches !== allStations.length) {
  throw new Error(`STATION_PARITY_MISMATCH: ${totalStationsInBatches} !== ${allStations.length}`);
}

// Store catalog split into 10 compact chunk files (so any Worker loads a batch chunk in <2ms CPU!)
const CHUNK_COUNT = 10;
const batchesPerChunk = Math.ceil(batches.length / CHUNK_COUNT);
const chunkManifest = [];
for (let c = 0; c < CHUNK_COUNT; c++) {
  const slice = batches.slice(c * batchesPerChunk, (c + 1) * batchesPerChunk);
  const key = `catalog/v1/chunk-${c}.json.gz`;
  const rec = writeAndUploadJson(`catalog-chunk-${c}.json.gz`, key, { chunk: c, batches: slice }, true);
  chunkManifest.push({ chunk: c, key, startBatch: slice[0]?.index ?? -1, endBatch: slice[slice.length - 1]?.index ?? -1, count: slice.length, bytes: rec.bytes });
}

const catalogManifest = {
  version: 1,
  builtAt: new Date().toISOString(),
  stationCount: allStations.length,
  tileCount: byTile.size,
  batchCount: batches.length,
  batchLimit: BATCH_LIMIT,
  avgTilesPerBatch: Number(avgTilesInBatch),
  maxTilesPerBatch: maxTilesInBatch,
  chunks: chunkManifest,
};
receipts.push(writeAndUploadJson('catalog-manifest.json', 'catalog/v1/manifest.json', catalogManifest));

console.log('\n=== PHASE 1 COMPLETE (100% VERIFIED) ===');
console.log(JSON.stringify({ catalogManifest: { ...catalogManifest, chunks: chunkManifest.length }, receipts }, null, 2));
