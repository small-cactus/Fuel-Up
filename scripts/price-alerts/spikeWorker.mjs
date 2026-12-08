/**
 * Brand-agnostic 5-mile local floor Price Spike Alert & Click-Gated Follow-Up Worker.
 * Runs alongside scripts/price-alerts/worker.mjs (or standalone with --dry-run).
 * Never logs coordinates, station addresses, or device tokens.
 */
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { loadCredentials, providerToken, sendPush } from '../driving-research/apns.mjs';
import {
  applePriceSpikeAlert,
  applePriceSpikeFollowup,
  deliverWithRetry,
} from '../../supabase/functions/_shared/priceAlertPayload.mjs';
import {
  buildAreaSpikeFeatures,
  evaluateAreaSpikeAlert,
  evaluateSpikeFollowup,
} from '../../supabase/functions/_shared/spikeAlertScorer.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const MODEL_PATH = join(__dirname, '../../supabase/functions/_shared/spikeAreaModel.json');
const UUID_RE = /^[a-f0-9-]{36}$/i;

let cachedModel = null;
export function loadSpikeModel() {
  if (!cachedModel) {
    cachedModel = JSON.parse(readFileSync(MODEL_PATH, 'utf8'));
  }
  return cachedModel;
}

function defaultQuery(sql) {
  const cli = process.env.FUEL_ALERT_SUPABASE_CLI || 'supabase';
  const args =
    cli === 'npx'
      ? ['--no-install', 'supabase@2.118.0', 'db', 'query', '--linked', '--project-ref', 'vjindchxfebaltbslqwc', sql, '--output', 'json']
      : ['db', 'query', '--linked', '--project-ref', 'vjindchxfebaltbslqwc', sql, '--output', 'json'];
  const raw = execFileSync(cli, args, {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: 32 * 1024 * 1024,
    timeout: 60_000,
  });
  const start = raw.search(/[\[{]/);
  const end = Math.max(raw.lastIndexOf('}'), raw.lastIndexOf(']'));
  const response = JSON.parse(raw.slice(start, end + 1));
  return Array.isArray(response) ? response : response.rows || [];
}

function sqlString(v) {
  return `'${String(v).replace(/'/g, "''")}'`;
}

function sqlUuid(v) {
  if (!UUID_RE.test(String(v || ''))) throw Error('Invalid UUID');
  return `'${String(v).toLowerCase()}'::uuid`;
}

export function spikeAlertRequest(claim, credentials, jwt = providerToken(credentials)) {
  const { host, path, headers, payload } = applePriceSpikeAlert(claim);
  return { host, payload, headers: { ...headers, ':method': 'POST', ':path': path, authorization: 'bearer ' + jwt } };
}

export function spikeFollowupRequest(claim, credentials, jwt = providerToken(credentials)) {
  const { host, path, headers, payload } = applePriceSpikeFollowup(claim);
  return { host, payload, headers: { ...headers, ':method': 'POST', ':path': path, authorization: 'bearer ' + jwt } };
}

async function fetchCloudflareAlertOpens(deliveryIds, fetchImpl = fetch) {
  const ingestKey = process.env.FUEL_ALERT_INGEST_KEY || process.env.CLOUDFLARE_INGEST_SECRET || '';
  const baseUrl = (process.env.FUEL_ALERT_CLOUDFLARE_URL || 'https://fuel-up-api-alpha.antmannacho.workers.dev').replace(/\/+$/, '');
  if (!ingestKey || !deliveryIds.length) return {};
  try {
    const res = await fetchImpl(`${baseUrl}/internal/alert-opens`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-fuel-ingest-key': ingestKey },
      body: JSON.stringify({ deliveryIds: deliveryIds.slice(0, 50) }),
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) return {};
    const parsed = await res.json();
    return parsed?.opened && typeof parsed.opened === 'object' ? parsed.opened : {};
  } catch {
    return {};
  }
}

export async function runSpikeAlerts({
  dryRun = false,
  probThreshold = 0.65,
  query = defaultQuery,
  sendApns = sendPush,
  loadCreds = loadCredentials,
  fetchImpl = fetch,
  nowMs = Date.now(),
} = {}) {
  const model = loadSpikeModel();
  const credentials = dryRun ? null : loadCreds();
  const jwt = dryRun ? null : providerToken(credentials);

  // 1. Capture idempotent hourly snapshot for stations near active regular_gas watches
  let snapInserted = 0;
  if (!dryRun) {
    const snapRows = query('select fuel_app_private.sample_spike_snapshots() as inserted');
    snapInserted = Number(snapRows?.[0]?.inserted || 0);
  }

  // 2. Load active regular_gas watches eligible for spike evaluation (daytime 8-18 local, not in 7d cooldown)
  const watches = query(`
    with active_w as (
      select w.installation_id,
             w.stations,
             w.zone,
             extract(hour from now() at time zone w.zone)::int as local_hour
      from fuel_app_private.price_watches w
      where w.refreshed_at > now() - interval '7 days'
        and w.product = 'regular_gas'
        and extract(hour from now() at time zone w.zone) between 8 and 18
        and not exists (
          select 1 from fuel_app_private.price_spike_deliveries d
          where d.installation_id = w.installation_id
            and d.attempted_at > now() - interval '7 days'
        )
        and not exists (
          select 1 from fuel_app_private.price_alert_deliveries d2
          where d2.installation_id = w.installation_id
            and d2.attempted_at > now() - interval '24 hours'
        )
    )
    select a.installation_id,
           a.stations,
           a.zone,
           a.local_hour,
           avg(l.latitude) as clat,
           avg(l.longitude) as clon,
           mode() within group (order by upper(coalesce(l.station->'address'->>'region', ''))) as state_code
    from active_w a
    join public.fuel_station_latest l on l.station_id = any(a.stations)
    where l.latitude is not null and l.longitude is not null
    group by a.installation_id, a.stations, a.zone, a.local_hour;
  `);

  let evaluatedWatches = 0;
  let candidateSpikes = 0;
  let sentSpikes = 0;

  if (watches.length > 0) {
    // Load live + historical snapshot prices for all stations within ~25 miles of any eligible watch
    const stationRows = query(`
      with watch_centers as (
        select w.installation_id, avg(l.latitude) as clat, avg(l.longitude) as clon
        from fuel_app_private.price_watches w
        join public.fuel_station_latest l on l.station_id = any(w.stations)
        where w.refreshed_at > now() - interval '7 days'
          and w.product = 'regular_gas'
          and l.latitude is not null and l.longitude is not null
        group by w.installation_id
      ),
      nearby as (
        select distinct l.station_id, l.latitude, l.longitude,
               upper(coalesce(l.station->'address'->>'region', '')) as state_code
        from watch_centers c
        join public.fuel_station_latest l
          on l.latitude between c.clat - 0.38 and c.clat + 0.38
         and l.longitude between c.clon - 0.48 and c.clon + 0.48
      ),
      cur as (
        select n.station_id, n.latitude, n.longitude, n.state_code,
               q.price::double precision as price_now,
               extract(epoch from (now() - q.reported_at)) / 3600.0 as age_hours
        from nearby n
        left join public.fuel_station_price_lookup q
          on q.station_id = n.station_id
         and q.fuel_product = 'regular_gas'
         and q.payment = 'credit'
         and q.price > 0.5 and q.price < 15.0
      ),
      snaps as (
        select station_id,
               (array_agg(price::double precision order by abs(extract(epoch from (now() - interval '2 hours' - slot_hour))))
                 filter (where slot_hour between now() - interval '3.5 hours' and now() - interval '1 hour'))[1] as price_2h,
               (array_agg(price::double precision order by abs(extract(epoch from (now() - interval '6 hours' - slot_hour))))
                 filter (where slot_hour between now() - interval '8 hours' and now() - interval '4 hours'))[1] as price_6h,
               (array_agg(price::double precision order by abs(extract(epoch from (now() - interval '12 hours' - slot_hour))))
                 filter (where slot_hour between now() - interval '15 hours' and now() - interval '9 hours'))[1] as price_12h,
               (array_agg(price::double precision order by abs(extract(epoch from (now() - interval '24 hours' - slot_hour))))
                 filter (where slot_hour between now() - interval '28 hours' and now() - interval '20 hours'))[1] as price_24h
        from fuel_app_private.spike_watch_snapshots
        where slot_hour >= now() - interval '28 hours'
        group by station_id
      )
      select c.station_id, c.latitude as lat, c.longitude as lon, c.state_code,
             c.price_now, c.age_hours,
             s.price_2h, s.price_6h, s.price_12h, s.price_24h
      from cur c
      left join snaps s on s.station_id = c.station_id;
    `);

    const stations = stationRows.map((r) => ({
      stationId: String(r.station_id),
      lat: Number(r.lat),
      lon: Number(r.lon),
      state: String(r.state_code || ''),
      priceNow: r.price_now == null ? NaN : Number(r.price_now),
      ageHours: r.age_hours == null ? NaN : Number(r.age_hours),
      price2h: r.price_2h == null ? NaN : Number(r.price_2h),
      price6h: r.price_6h == null ? NaN : Number(r.price_6h),
      price12h: r.price_12h == null ? NaN : Number(r.price_12h),
      price24h: r.price_24h == null ? NaN : Number(r.price_24h),
    }));

    // Compute state-level 6h and 12h aggregates from the same snapshot pool
    const byState = new Map();
    for (const s of stations) {
      if (!s.state || !Number.isFinite(s.priceNow)) continue;
      let acc = byState.get(s.state);
      if (!acc) {
        acc = { s6: 0, h6: 0, c6: 0, s12: 0, h12: 0, c12: 0 };
        byState.set(s.state, acc);
      }
      if (Number.isFinite(s.price6h)) {
        const d6 = (s.priceNow - s.price6h) * 100;
        if (Math.abs(d6) <= 150) {
          acc.s6 += d6;
          if (d6 >= 12) acc.h6 += 1;
          acc.c6 += 1;
        }
      }
      if (Number.isFinite(s.price12h)) {
        const d12 = (s.priceNow - s.price12h) * 100;
        if (Math.abs(d12) <= 150) {
          acc.s12 += d12;
          if (d12 >= 12) acc.h12 += 1;
          acc.c12 += 1;
        }
      }
    }

    for (const w of watches) {
      evaluatedWatches += 1;
      const stAcc = byState.get(String(w.state_code || ''));
      const stateStats = stAcc
        ? {
            fh12_6h: stAcc.c6 >= 15 ? stAcc.h6 / stAcc.c6 : NaN,
            fh12_12h: stAcc.c12 >= 15 ? stAcc.h12 / stAcc.c12 : NaN,
            dp_6h: stAcc.c6 >= 15 ? stAcc.s6 / stAcc.c6 : NaN,
            dp_12h: stAcc.c12 >= 15 ? stAcc.s12 / stAcc.c12 : NaN,
          }
        : {};

      const built = buildAreaSpikeFeatures({
        centerLat: Number(w.clat),
        centerLon: Number(w.clon),
        localHour: Number(w.local_hour),
        stations,
        stateStats,
      });
      const decision = evaluateAreaSpikeAlert(model, built, { probThreshold });
      if (!decision.shouldAlert || !decision.anchorStationId) continue;
      candidateSpikes += 1;
      if (dryRun) continue;

      const watchedArr = Array.isArray(w.stations) ? w.stations : [];
      const arrSql = `array[${watchedArr.map((id) => sqlString(id)).join(',')}]::text[]`;
      const claimRows = query(`
        select fuel_app_private.claim_price_spike_alert(
          ${sqlUuid(w.installation_id)},
          ${sqlString(decision.anchorStationId)},
          ${arrSql},
          ${Number(decision.lowPrice).toFixed(2)},
          ${Number(decision.expectedPrice).toFixed(2)},
          ${Number(decision.probability).toFixed(6)}
        ) as claim;
      `);
      const claim = claimRows?.[0]?.claim;
      if (!claim) continue;

      const req = spikeAlertRequest(claim, credentials, jwt);
      const res = await deliverWithRetry(() => sendApns(req), claim.expiresAt);
      const reason = /^[A-Za-z0-9]+$/.test(res.reason || '') ? sqlString(res.reason) : 'null';
      if (!['accepted', 'unknown', 'rejected'].includes(res.status)) throw Error('Invalid APNs status');
      query(
        `update fuel_app_private.price_spike_deliveries set status=${sqlString(res.status)}, reason=${reason} where id=${sqlUuid(claim.id)} and status='sending'`
      );
      if (res.status === 'accepted') sentSpikes += 1;
    }
  }

  // 3. Click-gated Next-Day / 48h Follow-Up ("We were right!" / "Prices went up Xc today.")
  const pendingFollowups = query(`
    select d.id, d.installation_id, d.watched_station_ids,
           d.alert_low_price::double precision as alert_low_price,
           extract(epoch from d.attempted_at) * 1000.0 as attempted_at_ms,
           d.opened_at,
           extract(hour from now() at time zone coalesce(w.zone, 'America/New_York'))::int as local_hour
    from fuel_app_private.price_spike_deliveries d
    left join fuel_app_private.price_watches w on w.installation_id = d.installation_id
    where d.status = 'accepted'
      and d.followup_status is null
      and d.attempted_at <= now() - interval '18 hours'
    order by d.attempted_at asc
    limit 50;
  `);

  let sentFollowups = 0;
  let skippedFollowups = 0;

  if (pendingFollowups.length > 0) {
    // Sync opened_at from Cloudflare R2 alert-open markers AND Supabase app_installation_events
    const unopenedIds = pendingFollowups.filter((d) => !d.opened_at).map((d) => String(d.id).toLowerCase());
    if (unopenedIds.length > 0) {
      const cfOpens = await fetchCloudflareAlertOpens(unopenedIds, fetchImpl);
      const pgOpenRows = query(`
        select lower(payload->>'priceDropId') as delivery_id, min(recorded_at) as opened_at
        from public.app_installation_events
        where kind = 'price_alert_opened'
          and lower(coalesce(payload->>'priceDropId', '')) = any(array[${unopenedIds.map((x) => sqlString(x)).join(',')}]::text[])
        group by 1;
      `);
      const pgOpens = new Map(pgOpenRows.map((r) => [String(r.delivery_id), r.opened_at]));

      for (const row of pendingFollowups) {
        if (row.opened_at) continue;
        const idLower = String(row.id).toLowerCase();
        const openedAt = cfOpens[idLower]?.openedAt || pgOpens.get(idLower) || null;
        if (openedAt) {
          row.opened_at = openedAt;
          if (!dryRun) {
            query(
              `update fuel_app_private.price_spike_deliveries set opened_at=${sqlString(openedAt)}::timestamptz where id=${sqlUuid(row.id)} and opened_at is null`
            );
          }
        }
      }
    }

    // Fetch live regular credit prices for all watched stations referenced by pending followups
    const allWatchedIds = [...new Set(pendingFollowups.flatMap((d) => (Array.isArray(d.watched_station_ids) ? d.watched_station_ids : [])))];
    const livePriceMap = new Map();
    if (allWatchedIds.length > 0) {
      const liveRows = query(`
        select station_id, price::double precision as price
        from public.fuel_station_price_lookup
        where station_id = any(array[${allWatchedIds.map((x) => sqlString(x)).join(',')}]::text[])
          and fuel_product = 'regular_gas'
          and payment = 'credit'
          and price > 0.5 and price < 15.0
          and reported_at >= now() - interval '12 hours';
      `);
      for (const r of liveRows) {
        livePriceMap.set(String(r.station_id), Number(r.price));
      }
    }

    for (const row of pendingFollowups) {
      const watchedIds = Array.isArray(row.watched_station_ids) ? row.watched_station_ids : [];
      const currentPrices = watchedIds
        .map((sid) => ({ stationId: String(sid), price: livePriceMap.get(String(sid)) }))
        .filter((x) => Number.isFinite(x.price));

      const evalRes = evaluateSpikeFollowup({
        alertLowPrice: Number(row.alert_low_price),
        watchedCurrentPrices: currentPrices,
        openedAt: row.opened_at,
        attemptedAtMs: Number(row.attempted_at_ms),
        nowMs,
        localHour: Number(row.local_hour),
      });

      if (evalRes.action === 'skip_not_opened' || evalRes.action === 'skip_no_jump') {
        skippedFollowups += 1;
        if (!dryRun) {
          const skipStatus = evalRes.action === 'skip_not_opened' ? 'skipped_not_opened' : 'skipped_no_jump';
          const vLow = Number.isFinite(evalRes.verifiedLowPrice) ? evalRes.verifiedLowPrice.toFixed(2) : 'null';
          query(`
            update fuel_app_private.price_spike_deliveries
            set verified_at = now(),
                verified_low_price = ${vLow},
                verified_jump_cents = ${Math.round(evalRes.verifiedJumpCents || 0)},
                followup_status = ${sqlString(skipStatus)}
            where id = ${sqlUuid(row.id)} and followup_status is null;
          `);
        }
        continue;
      }

      if (!evalRes.shouldSend) continue;
      if (dryRun) {
        sentFollowups += 1;
        continue;
      }

      const claimRows = query(`
        select fuel_app_private.claim_price_spike_followup(
          ${sqlUuid(row.id)},
          ${evalRes.verifiedLowPrice.toFixed(2)},
          ${Math.round(evalRes.verifiedJumpCents)}
        ) as claim;
      `);
      const claim = claimRows?.[0]?.claim;
      if (!claim) continue;

      const req = spikeFollowupRequest(claim, credentials, jwt);
      const res = await deliverWithRetry(() => sendApns(req), claim.expiresAt);
      const reason = /^[A-Za-z0-9]+$/.test(res.reason || '') ? sqlString(res.reason) : 'null';
      if (!['accepted', 'unknown', 'rejected'].includes(res.status)) throw Error('Invalid APNs status');
      query(
        `update fuel_app_private.price_spike_deliveries set followup_status=${sqlString(res.status)}, followup_reason=${reason} where id=${sqlUuid(row.id)} and followup_status='sending'`
      );
      if (res.status === 'accepted') sentFollowups += 1;
    }
  }

  return {
    checkedAt: new Date(nowMs).toISOString(),
    dryRun,
    snapInserted,
    evaluatedWatches,
    candidateSpikes,
    sentSpikes,
    pendingFollowups: pendingFollowups.length,
    sentFollowups,
    skippedFollowups,
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const dryRun = process.argv.includes('--dry-run');
  runSpikeAlerts({ dryRun })
    .then((summary) => console.log(JSON.stringify(summary)))
    .catch((err) => {
      console.error('Price spike alert worker failed:', err?.message || 'unknown_error');
      process.exitCode = 1;
    });
}
