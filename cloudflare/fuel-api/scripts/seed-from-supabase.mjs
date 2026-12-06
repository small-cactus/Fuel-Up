#!/usr/bin/env node
// Read-only paginated seed builder: exports live Fuel Up data from Supabase
// into compact 0.5°×0.5° gzipped tiles + 10 national JSON files, and optionally
// uploads them to Cloudflare R2 via the alpha Worker's authenticated endpoint.

import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { nationalKey, packStationEntry, tileCoordsForPoint, tileKey, unpackStationRow } from '../src/tiles.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dirname, '..');
const REPO_ROOT = resolve(ROOT, '../..');
const OUT_DIR = join(ROOT, '.seed-out');
const PROJECT_REF = 'vjindchxfebaltbslqwc';

const args = new Set(process.argv.slice(2));
const skipExport = args.has('--upload-only');
const repackLocal = args.has('--repack-local');
const useR2Api = args.has('--upload-r2-api');
const uploadUrlArg = process.argv.find((a) => a.startsWith('--upload-url='));
const uploadUrl = uploadUrlArg ? uploadUrlArg.split('=')[1].replace(/\/$/, '') : process.env.CF_ALPHA_URL || '';
const ingestSecret = process.env.INGEST_SECRET || '';
const CF_ACCOUNT_ID = process.env.CLOUDFLARE_ACCOUNT_ID || '';
const R2_BUCKET = process.env.R2_BUCKET || 'fuel-up-tiles';

function runReadSql(sql, timeoutMs = 25000) {
  const guarded = `set transaction read only; set local statement_timeout='${timeoutMs}ms'; set local lock_timeout='1500ms';\n${sql}`;
  const raw = execFileSync(
    'npx',
    ['--no-install', 'supabase@2.118.0', 'db', 'query', '--linked', '--project-ref', PROJECT_REF, guarded, '--output', 'json'],
    { cwd: REPO_ROOT, encoding: 'utf8', timeout: timeoutMs + 20000, maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] }
  );
  const start = raw.indexOf('{');
  return JSON.parse(raw.slice(start)).rows;
}

async function exportFromSupabase() {
  console.log('1/4 Exporting stations from fuel_station_current (read-only paginated)...');
  const e85MatchedRows = runReadSql(`
    select distinct matched_station_id as id from public.fuel_e85_directory
    where active and matched_station_id is not null;
  `);
  const e85Matched = new Set(e85MatchedRows.map((r) => String(r.id)));

  const stationById = new Map();
  let lastId = '';
  let pages = 0;
  for (;;) {
    const escaped = lastId.replace(/'/g, "''");
    const rows = runReadSql(`
      select station_id, latitude, longitude, observed_at, e85_listed_at, station
      from public.fuel_station_current
      where observed_at is not null and station_id > '${escaped}'
      order by station_id
      limit 4000;
    `);
    if (!rows.length) break;
    for (const r of rows) {
      const id = String(r.station_id);
      const st = {
        ...r.station,
        id,
        latitude: Number(r.latitude),
        longitude: Number(r.longitude),
        offersE85: Boolean(r.e85_listed_at) || e85Matched.has(id),
      };
      stationById.set(id, {
        station: st,
        observedAt: r.observed_at,
        daily: {},
      });
      lastId = id;
    }
    pages += 1;
    if (pages % 5 === 0) console.log(`   loaded ${stationById.size} stations...`);
    if (rows.length < 4000) break;
  }
  console.log(`   loaded ${stationById.size} GasBuddy stations.`);

  console.log('2/4 Exporting unmatched E85 directory stations...');
  const afdcRows = runReadSql(`
    select
      case when d.source='afdc' then 'afdc:'||d.source_id else d.source_id end as station_id,
      d.name, d.latitude, d.longitude, d.street, d.city, d.state, d.postal_code, d.source, d.fetched_at
    from public.fuel_e85_directory d
    where d.active
      and (d.canonical_source_id is null or d.canonical_source_id = d.source_id)
      and (d.matched_station_id is null or not exists (
        select 1 from public.fuel_station_current l where l.station_id = d.matched_station_id and l.observed_at is not null
      ));
  `);
  for (const d of afdcRows) {
    const id = String(d.station_id);
    if (stationById.has(id)) continue;
    stationById.set(id, {
      observedAt: d.fetched_at,
      station: {
        id,
        name: d.name,
        latitude: Number(d.latitude),
        longitude: Number(d.longitude),
        address: { line1: d.street, locality: d.city, region: d.state, postalCode: d.postal_code },
        prices: [],
        offersE85: true,
        availabilitySource: d.source,
      },
      daily: {},
    });
  }
  console.log(`   total stations with E85 directory: ${stationById.size}`);

  console.log('3/4 Exporting 7-day local daily prices (per day, paginated)...');
  const dayRows = runReadSql(`
    select distinct h.day::text as day
    from public.fuel_local_daily_prices h
    where h.day >= (now() at time zone 'UTC')::date - 7
    order by 1;
  `);
  const days = dayRows.map((r) => r.day);
  const dayIndexByStr = new Map(days.map((d, i) => [d, i]));
  let totalDailyRows = 0;

  for (const day of days) {
    const dIdx = dayIndexByStr.get(day);
    let lastStation = '';
    let dayCount = 0;
    for (;;) {
      const esc = lastStation.replace(/'/g, "''");
      const rows = runReadSql(`
        select h.station_id, j.observed_at, h.prices
        from public.fuel_local_daily_prices h
        join public.fuel_national_jobs j on j.id = h.job_id
        join public.fuel_national_runs r on r.id = j.run_id
        where h.day = '${day}'::date
          and h.station_id > '${esc}'
          and r.status = 'complete'
          and j.status = 'succeeded'
        order by h.station_id
        limit 8000;
      `);
      if (!rows.length) break;
      for (const r of rows) {
        const id = String(r.station_id);
        lastStation = id;
        const entry = stationById.get(id);
        if (!entry || !r.prices) continue;
        for (const [product, quote] of Object.entries(r.prices)) {
          const price = Number(quote?.price);
          const posted = quote?.postedTime;
          if (!Number.isFinite(price) || price <= 0 || !posted) continue;
          let series = entry.daily[product];
          if (!series) {
            series = new Array(days.length).fill(null);
            entry.daily[product] = series;
          }
          series[dIdx] = [price, r.observed_at, posted];
        }
        dayCount += 1;
      }
      if (rows.length < 8000) break;
    }
    totalDailyRows += dayCount;
    console.log(`   day ${day}: ${dayCount} station snapshots`);
  }
  console.log(`   total daily history rows packed: ${totalDailyRows}`);

  console.log('4/4 Building 0.5°×0.5° gzipped tiles and fetching 10 national scopes...');
  const tilesMap = new Map();
  for (const entry of stationById.values()) {
    const { latitude, longitude } = entry.station;
    if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) continue;
    const { latIdx, lonIdx } = tileCoordsForPoint(latitude, longitude);
    const key = tileKey(latIdx, lonIdx);
    let list = tilesMap.get(key);
    if (!list) {
      list = [];
      tilesMap.set(key, list);
    }
    list.push(entry);
  }

  const builtAt = new Date().toISOString();
  mkdirSync(OUT_DIR, { recursive: true });
  let totalGzBytes = 0;
  const tileKeys = [];

  for (const [key, stations] of tilesMap.entries()) {
    const tile = {
      v: 2,
      key,
      updatedAt: builtAt,
      liveRefreshedAt: builtAt,
      days,
      stations: stations.map(packStationEntry),
    };
    const gz = gzipSync(Buffer.from(JSON.stringify(tile)), { level: 6 });
    totalGzBytes += gz.byteLength;
    const fullPath = join(OUT_DIR, key);
    mkdirSync(dirname(fullPath), { recursive: true });
    writeFileSync(fullPath, gz);
    tileKeys.push(key);
  }

  const memRows = runReadSql(`
    select jsonb_object_agg(state, ids) as memberships_by_state from (
      select state, public.fuel_memberships_for_state(state) as ids
      from unnest(array['AL','AK','AZ','AR','CA','CO','CT','DE','DC','FL','GA','HI','ID','IL','IN','IA','KS','KY','LA','ME','MD','MA','MI','MN','MS','MO','MT','NE','NV','NH','NJ','NM','NY','NC','ND','OH','OK','OR','PA','RI','SC','SD','TN','TX','UT','VT','VA','WA','WV','WI','WY']) as state
    ) s;
  `);
  const memKey = 'memberships/v1/by-state.json';
  mkdirSync(dirname(join(OUT_DIR, memKey)), { recursive: true });
  writeFileSync(join(OUT_DIR, memKey), JSON.stringify(memRows[0].memberships_by_state));

  // Fetch the 10 national scopes from the live public gas-prices endpoint for 1:1 parity.
  const appJson = JSON.parse(readFileSync(join(REPO_ROOT, 'app.json'), 'utf8'));
  const supaUrl = `${appJson.expo.extra.supabase.url}/functions/v1/gas-prices`;
  const supaKey = appJson.expo.extra.supabase.key;
  const nationalKeys = [];
  for (const fuelType of ['regular', 'midgrade', 'premium', 'diesel', 'e85']) {
    for (const requiresE85 of [false, true]) {
      const resp = await fetch(supaUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          apikey: supaKey,
          Authorization: `Bearer ${supaKey}`,
          'x-region': 'us-east-2',
        },
        body: JSON.stringify({ scope: 'national', fuelType, requiresE85 }),
      });
      if (!resp.ok) throw new Error(`Failed national scope ${fuelType}/${requiresE85}: HTTP ${resp.status}`);
      const data = await resp.json();
      const key = nationalKey(fuelType, requiresE85);
      const fullPath = join(OUT_DIR, key);
      mkdirSync(dirname(fullPath), { recursive: true });
      writeFileSync(fullPath, JSON.stringify(data));
      nationalKeys.push(key);
    }
  }

  const manifest = {
    version: 2,
    tileDegrees: 1.0,
    builtAt,
    stationCount: stationById.size,
    tileCount: tileKeys.length,
    totalGzipBytes: totalGzBytes,
    totalGzipMB: Number((totalGzBytes / 1048576).toFixed(2)),
    days,
    nationalScopes: nationalKeys.length,
  };
  writeFileSync(join(OUT_DIR, 'manifest.json'), JSON.stringify(manifest, null, 2));
  writeFileSync(join(OUT_DIR, '_keys.json'), JSON.stringify([...tileKeys, ...nationalKeys, memKey, 'manifest.json']));
  console.log('Seed bundle ready:', manifest);
}

function repackLocalSeedToV2() {
  const prevKeys = JSON.parse(readFileSync(join(OUT_DIR, '_keys.json'), 'utf8'));
  const prevManifest = JSON.parse(readFileSync(join(OUT_DIR, 'manifest.json'), 'utf8'));
  const prevTileKeys = prevKeys.filter((k) => k.startsWith('tiles/'));
  const nationalKeys = prevKeys.filter((k) => k.startsWith('national/'));
  const days = prevManifest.days || [];
  const tilesMap = new Map();
  let stationCount = 0;

  for (const k of prevTileKeys) {
    const tile = JSON.parse(gunzipSync(readFileSync(join(OUT_DIR, k))));
    for (const raw of tile.stations || []) {
      const entry = unpackStationRow(raw);
      const { latitude, longitude } = entry.station;
      if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) continue;
      const { latIdx, lonIdx } = tileCoordsForPoint(latitude, longitude);
      const v2Key = tileKey(latIdx, lonIdx);
      let list = tilesMap.get(v2Key);
      if (!list) {
        list = [];
        tilesMap.set(v2Key, list);
      }
      list.push(packStationEntry(entry));
      stationCount += 1;
    }
  }

  const builtAt = new Date().toISOString();
  let totalGzBytes = 0;
  const v2TileKeys = [];
  for (const [key, stations] of tilesMap.entries()) {
    const tile = { v: 2, key, updatedAt: builtAt, liveRefreshedAt: builtAt, days, stations };
    const gz = gzipSync(Buffer.from(JSON.stringify(tile)), { level: 6 });
    totalGzBytes += gz.byteLength;
    const fullPath = join(OUT_DIR, key);
    mkdirSync(dirname(fullPath), { recursive: true });
    writeFileSync(fullPath, gz);
    v2TileKeys.push(key);
  }

  const memRows = runReadSql(`
    select jsonb_object_agg(state, ids) as memberships_by_state from (
      select state, public.fuel_memberships_for_state(state) as ids
      from unnest(array['AL','AK','AZ','AR','CA','CO','CT','DE','DC','FL','GA','HI','ID','IL','IN','IA','KS','KY','LA','ME','MD','MA','MI','MN','MS','MO','MT','NE','NV','NH','NJ','NM','NY','NC','ND','OH','OK','OR','PA','RI','SC','SD','TN','TX','UT','VT','VA','WA','WV','WI','WY']) as state
    ) s;
  `);
  const memKey = 'memberships/v1/by-state.json';
  mkdirSync(dirname(join(OUT_DIR, memKey)), { recursive: true });
  writeFileSync(join(OUT_DIR, memKey), JSON.stringify(memRows[0].memberships_by_state));

  const manifest = {
    version: 2,
    tileDegrees: 1.0,
    builtAt,
    stationCount,
    tileCount: v2TileKeys.length,
    totalGzipBytes: totalGzBytes,
    totalGzipMB: Number((totalGzBytes / 1048576).toFixed(2)),
    days,
    nationalScopes: nationalKeys.length,
  };
  writeFileSync(join(OUT_DIR, 'manifest.json'), JSON.stringify(manifest, null, 2));
  writeFileSync(join(OUT_DIR, '_keys.json'), JSON.stringify([...v2TileKeys, ...nationalKeys, memKey, 'manifest.json']));
  console.log('Repacked compact v2 1.0° bundle:', manifest);
}

async function uploadToAlphaWorker() {
  if (!uploadUrl || !ingestSecret) {
    console.log('Skipping upload (pass --upload-url=https://... and INGEST_SECRET=... to upload).');
    return;
  }
  const keys = JSON.parse(readFileSync(join(OUT_DIR, '_keys.json'), 'utf8'));
  console.log(`Uploading ${keys.length} objects to ${uploadUrl} (concurrency 16)...`);
  let done = 0;
  let idx = 0;
  const started = performance.now();

  async function workerLoop() {
    while (idx < keys.length) {
      const key = keys[idx++];
      const bytes = readFileSync(join(OUT_DIR, key));
      for (let attempt = 1; attempt <= 5; attempt++) {
        try {
          const res = await fetch(`${uploadUrl}/internal/r2/${key}`, {
            method: 'PUT',
            headers: {
              'x-fuel-ingest-key': ingestSecret,
              'Content-Type': 'application/octet-stream',
            },
            body: bytes,
          });
          if (res.ok) break;
          if (attempt === 5) throw new Error(`Upload failed for ${key}: HTTP ${res.status}`);
        } catch (err) {
          if (attempt === 5) throw err;
        }
        await new Promise((r) => setTimeout(r, 500 * attempt));
      }
      done += 1;
      if (done % 150 === 0 || done === keys.length) {
        console.log(`   uploaded ${done}/${keys.length} (${((performance.now() - started) / 1000).toFixed(1)}s)`);
      }
    }
  }

  await Promise.all(Array.from({ length: 16 }, () => workerLoop()));
  console.log(`Upload complete in ${((performance.now() - started) / 1000).toFixed(1)}s.`);
}

async function uploadToR2ViaCloudflareApi() {
  if (!CF_ACCOUNT_ID) throw new Error('Set CLOUDFLARE_ACCOUNT_ID env var when using --upload-r2-api.');
  const wranglerCfg = `${process.env.HOME}/Library/Preferences/.wrangler/config/default.toml`;
  const toml = readFileSync(wranglerCfg, 'utf8');
  const match = toml.match(/oauth_token\s*=\s*"([^"]+)"/);
  if (!match) throw new Error('Wrangler OAuth token not found; run wrangler login first.');
  const token = match[1];
  const keys = JSON.parse(readFileSync(join(OUT_DIR, '_keys.json'), 'utf8'));
  console.log(`Uploading ${keys.length} objects directly to R2 bucket ${R2_BUCKET} (concurrency 20)...`);
  let done = 0;
  let idx = 0;
  const started = performance.now();

  async function workerLoop() {
    while (idx < keys.length) {
      const key = keys[idx++];
      const bytes = readFileSync(join(OUT_DIR, key));
      const isGz = key.endsWith('.gz');
      const target = `https://api.cloudflare.com/client/v4/accounts/${CF_ACCOUNT_ID}/r2/buckets/${R2_BUCKET}/objects/${key}`;
      for (let attempt = 1; attempt <= 5; attempt++) {
        try {
          const res = await fetch(target, {
            method: 'PUT',
            headers: {
              Authorization: `Bearer ${token}`,
              'Content-Type': 'application/json',
              ...(isGz ? { 'Content-Encoding': 'gzip' } : {}),
            },
            body: bytes,
          });
          if (res.ok) break;
          if (attempt === 5) throw new Error(`R2 upload failed for ${key}: HTTP ${res.status}`);
        } catch (err) {
          if (attempt === 5) throw err;
        }
        await new Promise((r) => setTimeout(r, 400 * attempt));
      }
      done += 1;
      if (done % 300 === 0 || done === keys.length) {
        console.log(`   uploaded ${done}/${keys.length} (${((performance.now() - started) / 1000).toFixed(1)}s)`);
      }
    }
  }

  await Promise.all(Array.from({ length: 20 }, () => workerLoop()));
  console.log(`R2 upload complete in ${((performance.now() - started) / 1000).toFixed(1)}s.`);
}

if (repackLocal) {
  repackLocalSeedToV2();
} else if (!skipExport) {
  await exportFromSupabase();
}
if (useR2Api) {
  await uploadToR2ViaCloudflareApi();
} else {
  await uploadToAlphaWorker();
}
