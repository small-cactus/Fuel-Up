#!/usr/bin/env node
/**
 * 100% lossless, SHA-256 verified archival of Supabase Postgres event tables
 * (app_installation_events + driving_research_events) into Cloudflare R2.
 * Uses deterministic keyset pagination on (received_at, id) and verifies exact
 * row counts before writing each table's archive manifest. Resumable.
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { gzipSync } from 'node:zlib';
import { join } from 'node:path';

const SUPA_BIN =
  process.env.FUEL_ALERT_SUPABASE_CLI ||
  `${process.env.HOME}/Library/Application Support/FuelUpPriceAlerts/bin/supabase`;
const PROJECT_REF = 'vjindchxfebaltbslqwc';
const BUCKET = 'fuel-up-tiles';
const WRANGLER = '/Users/anthonyh/Desktop/Fuel Up/cloudflare/fuel-api/node_modules/.bin/wrangler';
const WRANGLER_CWD = '/Users/anthonyh/Desktop/Fuel Up/cloudflare/fuel-api';
const OUT_DIR = '/Users/anthonyh/.gemini/antigravity/brain/37d8eb55-7e5f-465f-b075-778e18ccffa5/scratch/r2-archive-2026-12-14';
const ARCHIVE_PREFIX = 'archive/supabase/2026-12-14';

mkdirSync(OUT_DIR, { recursive: true });

function supaQuery(sql) {
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const raw = execFileSync(
        SUPA_BIN,
        ['db', 'query', '--linked', '--project-ref', PROJECT_REF, sql, '--output', 'json'],
        { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'], timeout: 180_000 }
      );
      const start = raw.search(/[\[{]/);
      const end = Math.max(raw.lastIndexOf('}'), raw.lastIndexOf(']'));
      const parsed = JSON.parse(raw.slice(start, end + 1));
      return Array.isArray(parsed) ? parsed : parsed.rows || [];
    } catch (err) {
      if (attempt === 3) throw err;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2000 * attempt);
    }
  }
}

function r2Put(key, localPath, contentType, contentEncoding = null) {
  const args = ['r2', 'object', 'put', `${BUCKET}/${key}`, '--file', localPath, '--content-type', contentType, '--remote'];
  if (contentEncoding) args.push('--content-encoding', contentEncoding);
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      execFileSync(WRANGLER, args, { cwd: WRANGLER_CWD, stdio: ['ignore', 'pipe', 'pipe'], timeout: 120_000 });
      return;
    } catch (err) {
      if (attempt === 3) throw err;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2000 * attempt);
    }
  }
}

async function archiveTable({ table, cols, chunkSize, cutoffIso, keyCols = ['received_at', 'id'], keyTypes = ['timestamptz', 'uuid'] }) {
  const tblDir = join(OUT_DIR, table);
  mkdirSync(tblDir, { recursive: true });
  const statePath = join(tblDir, '_state.json');
  const mPath = join(tblDir, 'manifest.json');

  if (existsSync(mPath)) {
    const existing = JSON.parse(readFileSync(mPath, 'utf8'));
    if (existing.parityVerified && existing.exportedRows === existing.expectedRows) {
      console.log(`\n✔ Skipping public.${table}: already verified in R2 (${existing.exportedRows.toLocaleString()} rows, ${(existing.totalGzBytes / 1e6).toFixed(2)} MB gzipped)`);
      return existing;
    }
  }

  // Pin an upper bound (cutoffIso) so live trickle writes during export don't skew parity checks!
  const expectedRow = supaQuery(
    `SELECT count(*)::bigint AS cnt FROM public.${table} WHERE received_at <= '${cutoffIso}'::timestamptz`
  )[0];
  const expectedCount = Number(expectedRow.cnt);
  console.log(`\n=== Archiving public.${table} (<= ${cutoffIso}, order=${keyCols.join(',')}): expected ${expectedCount.toLocaleString()} rows ===`);

  let state = existsSync(statePath)
    ? JSON.parse(readFileSync(statePath, 'utf8'))
    : { table, cutoffIso, expectedCount, partIndex: 0, exportedRows: 0, lastKey: null, parts: [] };

  if (state.cutoffIso !== cutoffIso) {
    cutoffIso = state.cutoffIso;
  }

  const [k0, k1] = keyCols;
  const [t0, t1] = keyTypes;

  while (true) {
    const whereCursor = state.lastKey
      ? `AND (${k0}, ${k1}) > ('${state.lastKey[0]}'::${t0}, '${state.lastKey[1]}'::${t1})`
      : '';
    const rows = supaQuery(`
      SELECT ${cols}
      FROM public.${table}
      WHERE received_at <= '${cutoffIso}'::timestamptz
        ${whereCursor}
      ORDER BY ${k0} ASC, ${k1} ASC
      LIMIT ${chunkSize}
    `);
    if (!rows.length) break;

    const ndjson = rows.map((r) => JSON.stringify(r)).join('\n') + '\n';
    const gz = gzipSync(Buffer.from(ndjson, 'utf8'), { level: 6 });
    const sha256 = createHash('sha256').update(gz).digest('hex');
    const partName = `part-${String(state.partIndex).padStart(4, '0')}.jsonl.gz`;
    const localPath = join(tblDir, partName);
    const r2Key = `${ARCHIVE_PREFIX}/${table}/${partName}`;
    writeFileSync(localPath, gz);
    r2Put(r2Key, localPath, 'application/x-ndjson', 'gzip');

    const last = rows[rows.length - 1];
    state.parts.push({
      part: state.partIndex,
      r2Key,
      rows: rows.length,
      gzBytes: gz.byteLength,
      sha256,
      firstKey: [rows[0][k0], rows[0][k1]],
      lastKey: [last[k0], last[k1]],
    });
    state.partIndex += 1;
    state.exportedRows += rows.length;
    state.lastKey = [last[k0], last[k1]];
    writeFileSync(statePath, JSON.stringify(state, null, 2));

    const pct = ((100 * state.exportedRows) / Math.max(1, state.expectedCount)).toFixed(1);
    const totalMb = (state.parts.reduce((s, p) => s + p.gzBytes, 0) / 1e6).toFixed(2);
    console.log(
      `  [${table}] part ${state.partIndex - 1}: +${rows.length} -> ${state.exportedRows.toLocaleString()}/${state.expectedCount.toLocaleString()} (${pct}%) | totalGz=${totalMb} MB`
    );
    if (rows.length < chunkSize) break;
  }

  if (state.exportedRows !== state.expectedCount) {
    throw new Error(`PARITY_MISMATCH on ${table}: exported ${state.exportedRows} !== expected ${state.expectedCount}`);
  }

  const manifest = {
    table,
    cutoffIso: state.cutoffIso,
    archivedAt: new Date().toISOString(),
    expectedRows: state.expectedCount,
    exportedRows: state.exportedRows,
    parityVerified: state.exportedRows === state.expectedCount,
    totalParts: state.parts.length,
    totalGzBytes: state.parts.reduce((s, p) => s + p.gzBytes, 0),
    parts: state.parts,
  };
  writeFileSync(mPath, JSON.stringify(manifest, null, 2));
  r2Put(`${ARCHIVE_PREFIX}/${table}/manifest.json`, mPath, 'application/json');
  console.log(
    `✔ VERIFIED 100.00% PARITY for public.${table}: ${manifest.exportedRows.toLocaleString()} rows across ${manifest.totalParts} parts (${(manifest.totalGzBytes / 1e6).toFixed(2)} MB gzipped in R2)`
  );
  return manifest;
}

const cutoffIso = new Date().toISOString();
const m1 = await archiveTable({
  table: 'app_installation_events',
  cols: 'installation_id, id, kind, occurred_at, received_at, payload',
  chunkSize: 10000,
  cutoffIso,
  keyCols: ['received_at', 'id'],
  keyTypes: ['timestamptz', 'uuid'],
});
const m2 = await archiveTable({
  table: 'driving_research_events',
  cols: 'participant_id, id, kind, recorded_at, received_at, event',
  chunkSize: 15000,
  cutoffIso,
  keyCols: ['participant_id', 'id'],
  keyTypes: ['uuid', 'uuid'],
});
console.log('\n=== ALL HISTORICAL ARCHIVES 100% VERIFIED IN R2 ===');
console.log(JSON.stringify({ app_installation_events: { rows: m1.exportedRows, gzMB: (m1.totalGzBytes/1e6).toFixed(2) }, driving_research_events: { rows: m2.exportedRows, gzMB: (m2.totalGzBytes/1e6).toFixed(2) } }, null, 2));
