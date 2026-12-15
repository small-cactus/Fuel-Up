// Non-blocking dual-write mirror: syncs completed hourly Supabase sweeps
// (changed stations + 10 national scopes + once-daily UTC history rollover)
// to Cloudflare Workers + R2 alpha for live transition measurement.

import { createClient } from 'npm:@supabase/supabase-js@2.120.0';
import { authorizedResearchRequest } from '../_shared/researchCollector.mjs';
import { getNationalLeaderboard } from '../_shared/nationalLeaderboard.mjs';

const headers = { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' };
const db = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!, {
  auth: { persistSession: false, autoRefreshToken: false },
});

const TILE_DEG = 1.0;
const tileBucketKey = (lat: number, lon: number) => `${Math.floor(lat / TILE_DEG)}/${Math.floor(lon / TILE_DEG)}`;

async function runPool<T>(items: T[], concurrency: number, fn: (item: T) => Promise<void>) {
  let idx = 0;
  async function worker() {
    while (idx < items.length) {
      const item = items[idx++];
      await fn(item);
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length || 1) }, () => worker()));
}

Deno.serve(async (request: Request) => {
  if (!authorizedResearchRequest(request, Deno.env.get('FUEL_RESEARCH_SECRET'))) {
    return new Response(JSON.stringify({ error: 'UNAUTHORIZED' }), { status: 401, headers });
  }
  if (request.method !== 'POST') {
    return new Response(JSON.stringify({ error: 'METHOD_NOT_ALLOWED' }), { status: 405, headers });
  }

  const cfUrl = (Deno.env.get('CLOUDFLARE_ALPHA_URL') || '').replace(/\/$/, '');
  const ingestSecret = Deno.env.get('CLOUDFLARE_INGEST_SECRET') || '';
  if (!cfUrl || !ingestSecret) {
    return new Response(JSON.stringify({ status: 'disabled', reason: 'MISSING_CLOUDFLARE_CONFIG' }), { headers });
  }

  let body: { force?: boolean; runId?: number; dailyRollover?: boolean } = {};
  try {
    const raw = await request.text();
    if (raw) body = JSON.parse(raw);
  } catch { /* ignore empty/invalid optional body */ }

  const started = performance.now();
  try {
    // 1. Find the latest completed run and check Cloudflare's current manifest.
    const [runRes, healthRes] = await Promise.all([
      body.runId
        ? db.from('fuel_national_runs').select('id,slot_at,completed_at,status').eq('id', body.runId).maybeSingle()
        : db.from('fuel_national_runs').select('id,slot_at,completed_at,status').eq('status', 'complete').order('slot_at', { ascending: false }).limit(1).maybeSingle(),
      fetch(`${cfUrl}/health`, { signal: AbortSignal.timeout(8000) }),
    ]);

    const run = runRes.data;
    if (runRes.error || !run || run.status !== 'complete') {
      return new Response(JSON.stringify({ status: 'idle', reason: 'NO_COMPLETE_RUN' }), { headers });
    }
    if (!healthRes.ok) {
      throw new Error(`CLOUDFLARE_HEALTH_FAILED:${healthRes.status}`);
    }
    const health = await healthRes.json();
    const manifest = health?.manifest || null;

    if (!body.force && manifest?.latestRunId === run.id) {
      return new Response(JSON.stringify({ status: 'idle', runId: run.id, slotAt: run.slot_at }), { headers });
    }

    async function rpcWithRetry<T>(fn: string, params: Record<string, unknown>, maxAttempts = 3): Promise<T[]> {
      let lastErr: Error | null = null;
      for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        const { data, error } = await db.rpc(fn, params);
        if (!error) return Array.isArray(data) ? (data as T[]) : [];
        lastErr = new Error(`${fn}:${error.message}`);
        if (attempt < maxAttempts) {
          await new Promise((r) => setTimeout(r, attempt * 600));
        }
      }
      throw lastErr || new Error(`${fn}:UNKNOWN_ERROR`);
    }

    // 2. Fetch ONLY stations that actually changed in this completed run, paginated by job_id
    // (eliminates full-run external disk sorts on Supabase Free Nano).
    const tileGroups = new Map<string, Record<string, unknown>[]>();
    let afterJobId = 0;
    let stationsChanged = 0;
    let latestObservedAt = run.completed_at || new Date().toISOString();

    for (let page = 0; page < 80; page++) {
      const rows = await rpcWithRetry<Record<string, unknown>>('cloudflare_sync_run_changes_by_job', {
        p_run_id: run.id,
        p_after_job_id: afterJobId,
        p_job_limit: 5,
      });
      if (rows.length === 0) break;

      let maxJobId = afterJobId;
      for (const r of rows) {
        const jid = Number(r.job_id);
        if (Number.isFinite(jid) && jid > maxJobId) maxJobId = jid;
        const stationId = String(r.station_id);
        const lat = Number(r.latitude);
        const lon = Number(r.longitude);
        if (!Number.isFinite(lat) || !Number.isFinite(lon) || !r.station) continue;
        const st = {
          ...(r.station as Record<string, unknown>),
          id: stationId,
          latitude: lat,
          longitude: lon,
          offersE85: Boolean(r.offers_e85),
        };
        const tKey = tileBucketKey(lat, lon);
        let list = tileGroups.get(tKey);
        if (!list) {
          list = [];
          tileGroups.set(tKey, list);
        }
        list.push(st);
        stationsChanged += 1;
        if (typeof r.observed_at === 'string' && r.observed_at > latestObservedAt) {
          latestObservedAt = r.observed_at;
        }
      }
      if (maxJobId <= afterJobId) break;
      afterJobId = maxJobId;
    }

    let tilesUpdated = 0;
    let tilesSkipped = 0;
    let stationsMerged = 0;
    let errors = 0;

    // 3. Once per UTC day (when slot_at's UTC day is not yet in manifest.days),
    // fetch today's first-observation daily snapshots paginated by job_id and combine them
    // into the SAME per-tile Worker payload as changed stations (1 R2 read + 1 R2 write per tile).
    const slotDay = String(run.slot_at).slice(0, 10);
    const knownDays: string[] = Array.isArray(manifest?.days) ? manifest.days : [];
    const needsDailyRollover = Boolean(body.dailyRollover) || (knownDays.length > 0 && !knownDays.includes(slotDay));
    const dailyByTile = new Map<string, Record<string, unknown>[]>();

    if (needsDailyRollover) {
      let afterDailyJobId = 0;
      for (let page = 0; page < 150; page++) {
        let rows: Record<string, unknown>[];
        try {
          rows = await rpcWithRetry<Record<string, unknown>>('cloudflare_sync_daily_page_by_job', {
            p_day: slotDay,
            p_after_job_id: afterDailyJobId,
            p_job_limit: 4,
          });
        } catch {
          errors += 1;
          break;
        }
        if (rows.length === 0) break;
        let maxDailyJobId = afterDailyJobId;
        for (const r of rows) {
          const jid = Number(r.job_id);
          if (Number.isFinite(jid) && jid > maxDailyJobId) maxDailyJobId = jid;
          const stationId = String(r.station_id);
          const lat = Number(r.latitude);
          const lon = Number(r.longitude);
          if (!Number.isFinite(lat) || !Number.isFinite(lon) || !r.prices) continue;
          const tKey = tileBucketKey(lat, lon);
          let list = dailyByTile.get(tKey);
          if (!list) {
            list = [];
            dailyByTile.set(tKey, list);
          }
          list.push({
            station_id: stationId,
            latitude: lat,
            longitude: lon,
            day: slotDay,
            observed_at: r.observed_at,
            prices: r.prices,
          });
        }
        if (maxDailyJobId <= afterDailyJobId) break;
        afterDailyJobId = maxDailyJobId;
      }
    }

    // 4. Build 1 combined payload per dirty tile (1 tile per Worker call stays safely inside
    // Workers Free CPU limits) and immediately retry any transient tile failures at lower
    // concurrency instead of waiting 20 minutes for the :40 safety cron.
    type TilePayload = {
      key: string;
      stations?: Record<string, unknown>[];
      dailySnapshots?: Record<string, unknown>[];
    };
    const allTileKeys = new Set<string>([...tileGroups.keys(), ...dailyByTile.keys()]);
    const tilePayloads: TilePayload[] = [];
    for (const key of allTileKeys) {
      const stList = tileGroups.get(key);
      const dailyList = dailyByTile.get(key);
      if ((!stList || stList.length === 0) && (!dailyList || dailyList.length === 0)) continue;
      // Respect Worker per-request caps (2500 stations, 5000 dailySnapshots).
      if (stList && stList.length > 2500) {
        for (let i = 0; i < stList.length; i += 2500) {
          tilePayloads.push({ key, stations: stList.slice(i, i + 2500) });
        }
        if (dailyList && dailyList.length > 0) {
          tilePayloads.push({ key, dailySnapshots: dailyList.slice(0, 5000) });
        }
      } else {
        tilePayloads.push({
          key,
          ...(stList && stList.length > 0 ? { stations: stList } : {}),
          ...(dailyList && dailyList.length > 0 ? { dailySnapshots: dailyList.slice(0, 5000) } : {}),
        });
      }
    }

    const gzipJsonBytes = async (obj: unknown): Promise<Uint8Array> => {
      const stream = new Blob([JSON.stringify(obj)]).stream().pipeThrough(new CompressionStream('gzip'));
      return new Uint8Array(await new Response(stream).arrayBuffer());
    };

    const postTile = async (payload: TilePayload): Promise<boolean> => {
      try {
        const gzBody = await gzipJsonBytes({
          observedAt: latestObservedAt,
          ...(payload.stations ? { stations: payload.stations } : {}),
          ...(payload.dailySnapshots ? { dailySnapshots: payload.dailySnapshots } : {}),
          skipUnchanged: true,
        });
        const res = await fetch(`${cfUrl}/internal/ingest-batch`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Content-Encoding': 'gzip',
            'x-fuel-ingest-key': ingestSecret,
          },
          body: gzBody,
          signal: AbortSignal.timeout(15000),
        });
        if (!res.ok) return false;
        const out = await res.json();
        tilesUpdated += Number(out.tilesUpdated || 0);
        tilesSkipped += Number(out.tilesSkipped || 0);
        stationsMerged += Number(out.stationsMerged || 0);
        return true;
      } catch {
        return false;
      }
    };

    let pending: TilePayload[] = tilePayloads;
    const waveConcurrencies = [12, 4, 2];
    for (let wave = 0; wave < waveConcurrencies.length && pending.length > 0; wave++) {
      if (wave > 0) {
        await new Promise((r) => setTimeout(r, wave * 600));
      }
      const nextFailed: TilePayload[] = [];
      await runPool(pending, waveConcurrencies[wave], async (payload) => {
        const ok = await postTile(payload);
        if (!ok) nextFailed.push(payload);
      });
      pending = nextFailed;
    }
    errors += pending.length;

    // 5. Mirror all 10 national Trends scopes to R2.
    let nationalScopesUpdated = 0;
    const nationalPairs: [string, boolean][] = [];
    for (const fuelType of ['regular', 'midgrade', 'premium', 'diesel', 'e85']) {
      nationalPairs.push([fuelType, false], [fuelType, true]);
    }
    await runPool(nationalPairs, 5, async ([fuelType, requiresE85]) => {
      try {
        const payload = await getNationalLeaderboard({ input: { scope: 'national', fuelType, requiresE85 }, db });
        const key = `national/v1/${fuelType}-${requiresE85 ? 'e85' : 'all'}.json`;
        const res = await fetch(`${cfUrl}/internal/r2/${key}`, {
          method: 'PUT',
          headers: {
            'Content-Type': 'application/json',
            'x-fuel-ingest-key': ingestSecret,
          },
          body: JSON.stringify(payload),
          signal: AbortSignal.timeout(10000),
        });
        if (res.ok) nationalScopesUpdated += 1;
        else errors += 1;
      } catch {
        errors += 1;
      }
    });

    // 6. Record sync completion & write budget telemetry on Cloudflare.
    // Never advance the checkpoint when any tile, daily snapshot, or national scope failed.
    const durationMs = Math.round(performance.now() - started);
    const failed = errors > 0;
    const completeRes = await fetch(`${cfUrl}/internal/sync-complete`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-fuel-ingest-key': ingestSecret,
      },
      body: JSON.stringify({
        runId: run.id,
        slotAt: run.slot_at,
        stationsChanged,
        stationsMerged,
        tilesUpdated,
        tilesSkipped,
        dailyRollover: needsDailyRollover,
        nationalScopesUpdated,
        errors,
        failed,
        durationMs,
      }),
      signal: AbortSignal.timeout(10000),
    });
    const completeJson = completeRes.ok ? await completeRes.json() : null;
    const checkpointAdvanced = Boolean(completeRes.ok && !failed && completeJson?.checkpointAdvanced !== false);
    const ok = !failed && checkpointAdvanced;

    return new Response(
      JSON.stringify({
        status: ok ? 'synced' : 'partial_failure',
        checkpointAdvanced,
        runId: run.id,
        slotAt: run.slot_at,
        stationsChanged,
        stationsMerged,
        tilesUpdated,
        tilesSkipped,
        dailyRollover: needsDailyRollover,
        nationalScopesUpdated,
        errors,
        durationMs,
        r2WriteBudget: completeJson?.manifest?.r2WriteBudget || null,
      }),
      { status: ok ? 200 : 503, headers }
    );
  } catch (error) {
    console.error('fuel-cloudflare-sync', error instanceof Error ? error.message : 'unknown');
    return new Response(
      JSON.stringify({ status: 'error', error: error instanceof Error ? error.message : 'SYNC_FAILED' }),
      { status: 503, headers }
    );
  }
});
