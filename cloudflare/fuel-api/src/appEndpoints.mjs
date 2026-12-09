// Non-price Fuel Up endpoints hosted on Cloudflare Workers + R2 (memberships, installation telemetry,
// price watches, driving research, push tokens), with synchronous Postgres mirroring for alert & research state.
import { ServiceError } from '../../../supabase/functions/_shared/gasPrices.mjs';
import { calculateDistanceMiles } from '../../../supabase/functions/_shared/core.mjs';
import { gzipJson, tilesForCircle } from './tiles.mjs';
import { loadTile } from './serving.mjs';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TOKEN_HEX_RE = /^[a-f0-9]{32,128}$/i;
const DEVICE_TOKEN_RE = /^[a-f0-9]{32,512}$/i;
const STATION_ID_RE = /^[a-zA-Z0-9_-]{1,80}$/;
const ZONE_RE = /^[A-Za-z0-9/_+-]{1,80}$/;
const WATCH_PRODUCTS = new Set(['regular_gas', 'midgrade_gas', 'premium_gas', 'diesel', 'e85']);
const RESEARCH_TEST_STATUSES = new Set([
  'preparing',
  'scheduled',
  'permission_missing',
  'schedule_failed',
  'dismissed',
  'answered',
]);
const RESEARCH_VISIT_LABELS = new Set(['fueled', 'not_fueling', 'not_a_stop', 'wrong_station', 'unsure']);
const MEMBERSHIPS_KEY = 'memberships/v1/by-state.json';
const TELEMETRY_MAX_BATCHES_PER_MINUTE = 12;
const RECENT_EVENT_ID_LIMIT = 200;
const MAX_META_WRITE_ATTEMPTS = 4;
const BASELINE_INSTALL_IDS_KEY = 'telemetry/baseline-install-ids.json';
const telemetryRateByInstall = new Map();
let baselineInstallCache = null;

export function resetTelemetryRateLimitsForTest() {
  telemetryRateByInstall.clear();
  baselineInstallCache = null;
}

function checkTelemetryRateLimit(id, nowMs) {
  const prev = telemetryRateByInstall.get(id);
  const windowStart = prev && nowMs - prev.windowStart < 60_000 ? prev.windowStart : nowMs;
  const count = prev && nowMs - prev.windowStart < 60_000 ? prev.count : 0;
  if (count >= TELEMETRY_MAX_BATCHES_PER_MINUTE) return false;
  telemetryRateByInstall.set(id, { windowStart, count: count + 1 });
  if (telemetryRateByInstall.size > 5000) {
    for (const [k, v] of telemetryRateByInstall) {
      if (nowMs - v.windowStart >= 60_000) telemetryRateByInstall.delete(k);
    }
  }
  return true;
}

async function sha256Hex(value) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

async function forwardToSupabase({ env, path, headerName, token, body, fetchImpl = fetch }) {
  const baseUrl = String(env?.SUPABASE_URL || '').trim().replace(/\/+$/, '');
  const apiKey = String(env?.SUPABASE_PUBLISHABLE_KEY || env?.SUPABASE_ANON_KEY || '').trim();
  if (!baseUrl || !apiKey) return null;

  let res;
  try {
    res = await fetchImpl(`${baseUrl}${path}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        apikey: apiKey,
        Authorization: `Bearer ${apiKey}`,
        [headerName]: token,
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(10_000),
    });
  } catch {
    throw new ServiceError('UPSTREAM_UNAVAILABLE', 503);
  }

  let parsed = null;
  try {
    parsed = await res.json();
  } catch {
    parsed = null;
  }

  if (!res.ok) {
    if (res.status === 400 || res.status === 401 || res.status === 403 || res.status === 429) {
      throw new ServiceError(String(parsed?.error || 'UPSTREAM_REJECTED').toUpperCase(), res.status);
    }
    throw new ServiceError('UPSTREAM_UNAVAILABLE', 503);
  }
  return parsed;
}

export async function handleMemberships({ state, env, cache = null }) {
  const norm = String(state || '').trim().toUpperCase();
  if (!/^[A-Z]{2}$/.test(norm)) {
    throw new ServiceError('INVALID_STATE', 400);
  }
  const cacheUrl = `https://fuel-up-tiles.local/${MEMBERSHIPS_KEY}`;
  let byState = null;
  if (cache) {
    const hit = await cache.match(cacheUrl);
    if (hit) byState = await hit.json();
  }
  if (!byState) {
    const obj = await env.FUEL_TILES.get(MEMBERSHIPS_KEY);
    if (!obj) throw new ServiceError('MEMBERSHIPS_UNAVAILABLE', 503);
    byState = await obj.json();
    if (cache) {
      await cache.put(
        cacheUrl,
        new Response(JSON.stringify(byState), {
          headers: { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=86400' },
        })
      );
    }
  }
  return { state: norm, ids: Array.isArray(byState[norm]) ? byState[norm] : [] };
}

export async function handlePushToken({ body, env }) {
  const token = String(body?.token || '').trim();
  const environment = String(body?.environment || 'production').trim();
  if (!token || token.length > 512) throw new ServiceError('INVALID_TOKEN', 400);
  const hash = await sha256Hex(token);
  await env.FUEL_TILES.put(
    `telemetry/push-legacy/${hash}.json`,
    JSON.stringify({ token, environment, updatedAt: new Date().toISOString() }),
    { httpMetadata: { contentType: 'application/json' } }
  );
  return { ok: true };
}

async function verifyOrPinIdentity({ env, prefix, id, token }) {
  const tokenHash = await sha256Hex(token);
  const metaKey = `${prefix}/${id}.json`;
  const existingObj = await env.FUEL_TILES.get(metaKey);
  if (existingObj) {
    const meta = await existingObj.json();
    if (meta.tokenHash && meta.tokenHash !== tokenHash) {
      throw new ServiceError('UNAUTHORIZED', 401);
    }
    return { metaKey, meta, etag: existingObj.etag || null, tokenHash };
  }
  return { metaKey, meta: null, etag: null, tokenHash };
}

async function updateInstallationMetaAtomic({
  env,
  metaKey,
  id,
  tokenHash,
  incomingProfile,
  incomingPrefs,
  ids,
  nowIso,
  nowMs,
  initialMeta = null,
  initialEtag = null,
}) {
  let meta = initialMeta;
  let etag = initialEtag;

  for (let attempt = 0; attempt < MAX_META_WRITE_ATTEMPTS; attempt += 1) {
    if (attempt > 0) {
      const freshObj = await env.FUEL_TILES.get(metaKey);
      if (freshObj) {
        meta = await freshObj.json();
        etag = freshObj.etag || null;
        if (meta.tokenHash && meta.tokenHash !== tokenHash) {
          throw new ServiceError('UNAUTHORIZED', 401);
        }
      } else {
        meta = null;
        etag = null;
      }
    }

    const prevRecent = Array.isArray(meta?.recentEventIds) ? meta.recentEventIds : [];
    const seenSet = new Set(prevRecent);
    const newlyCounted = ids.filter((eid) => !seenSet.has(eid));
    const nextRecent = [...prevRecent, ...newlyCounted].slice(-RECENT_EVENT_ID_LIMIT);
    const mergedPrefs =
      incomingPrefs && Object.keys(incomingPrefs).length
        ? incomingPrefs
        : meta?.latestPreferences || {};
    const mergedProfile =
      incomingProfile && Object.keys(incomingProfile).length
        ? incomingProfile
        : meta?.profile || {};

    const nextMeta = {
      id,
      tokenHash,
      firstSeenAt: meta?.firstSeenAt || nowIso,
      lastSeenAt: nowIso,
      metaUpdatedAtMs: nowMs,
      profile: mergedProfile,
      latestPreferences: mergedPrefs,
      eventCount: Number(meta?.eventCount || 0) + newlyCounted.length,
      recentEventIds: nextRecent,
    };

    const isSim = Boolean(mergedProfile?.isSimulator);
    const putResult = await env.FUEL_TILES.put(metaKey, JSON.stringify(nextMeta), {
      ...(etag ? { onlyIf: { etagMatches: etag } } : {}),
      httpMetadata: { contentType: 'application/json' },
      customMetadata: { isSimulator: isSim ? 'true' : 'false' },
    });
    if (putResult === null && etag) {
      continue;
    }
    return nextMeta;
  }

  throw new ServiceError('META_CONTENTION', 503);
}

export async function handleInstallationTelemetry({ request, env, fetchImpl = fetch }) {
  const token = request.headers.get('x-installation-token') || '';
  if (!TOKEN_HEX_RE.test(token)) throw new ServiceError('UNAUTHORIZED', 401);
  const raw = await request.text();
  if (raw.length > 512_000) throw new ServiceError('TOO_LARGE', 413);
  let body;
  try {
    body = JSON.parse(raw);
  } catch {
    throw new ServiceError('INVALID_INPUT', 400);
  }
  const id = String(body?.installationId || '').toLowerCase();
  if (!UUID_RE.test(id)) throw new ServiceError('INVALID_INSTALLATION', 400);

  const { metaKey, meta, etag, tokenHash } = await verifyOrPinIdentity({
    env,
    prefix: 'telemetry/installs',
    id,
    token,
  });
  const nowIso = new Date().toISOString();
  const action = body?.action;

  if (action === 'registerPush') {
    const deviceToken = String(body?.deviceToken || '').trim();
    const environment = String(body?.environment || 'production').trim();
    if (!DEVICE_TOKEN_RE.test(deviceToken) || !['sandbox', 'production'].includes(environment)) {
      throw new ServiceError('INVALID_TOKEN', 400);
    }
    // Synchronously mirror to Supabase Postgres so the hosted price-alert sender sees every token.
    const upstream = await forwardToSupabase({
      env,
      path: '/functions/v1/installation-telemetry',
      headerName: 'x-installation-token',
      token,
      body: { action: 'registerPush', installationId: id, deviceToken, environment },
      fetchImpl,
    });
    await env.FUEL_TILES.put(
      `telemetry/push/${id}.json`,
      JSON.stringify({ installationId: id, deviceToken, environment, updatedAt: nowIso }),
      { httpMetadata: { contentType: 'application/json' } }
    );
    if (!meta) {
      await env.FUEL_TILES.put(
        metaKey,
        JSON.stringify({ id, tokenHash, firstSeenAt: nowIso, lastSeenAt: nowIso, eventCount: 0, recentEventIds: [] }),
        { httpMetadata: { contentType: 'application/json' }, customMetadata: { isSimulator: 'false' } }
      );
    }
    return { ok: true, registered: true, ...(upstream && typeof upstream === 'object' ? upstream : {}) };
  }

  if (action === 'priceWatch') {
    if (!Array.isArray(body?.stationIds)) throw new ServiceError('INVALID_WATCH', 400);
    const stationIds = [...new Set(body.stationIds.map(String))];
    const product = String(body?.product || 'regular_gas');
    const zone = String(body?.zone || 'America/New_York');
    if (
      stationIds.length > 40 ||
      !stationIds.every((sid) => STATION_ID_RE.test(sid)) ||
      !WATCH_PRODUCTS.has(product) ||
      !ZONE_RE.test(zone)
    ) {
      throw new ServiceError('INVALID_WATCH', 400);
    }
    // Synchronously mirror registrations AND opt-outs (stationIds: []) to Supabase Postgres
    // so claim_price_alert() immediately honors new watches and opt-outs.
    const upstream = await forwardToSupabase({
      env,
      path: '/functions/v1/installation-telemetry',
      headerName: 'x-installation-token',
      token,
      body: { action: 'priceWatch', installationId: id, stationIds, product, zone },
      fetchImpl,
    });
    const watchKey = `watches/v1/${id}.json`;
    if (stationIds.length === 0) {
      await env.FUEL_TILES.delete(watchKey);
    } else {
      await env.FUEL_TILES.put(
        watchKey,
        JSON.stringify({ installationId: id, stationIds, product, zone, refreshedAt: nowIso }),
        { httpMetadata: { contentType: 'application/json' } }
      );
    }
    if (!meta) {
      await env.FUEL_TILES.put(
        metaKey,
        JSON.stringify({ id, tokenHash, firstSeenAt: nowIso, lastSeenAt: nowIso, eventCount: 0, recentEventIds: [] }),
        { httpMetadata: { contentType: 'application/json' }, customMetadata: { isSimulator: 'false' } }
      );
    }
    return { ok: true, watching: stationIds.length, ...(upstream && typeof upstream === 'object' ? upstream : {}) };
  }

  if (action === 'control') {
    return { requestId: null };
  }

  if (action === 'completeSync') {
    return { completed: true };
  }

  // Default: event batch upload from InstallationTelemetryUpload.swift
  const events = Array.isArray(body?.events) ? body.events : [];
  if (!events.length || events.length > 50) throw new ServiceError('INVALID_BATCH', 400);
  const ids = events.map((e) => String(e?.id || '')).filter((eid) => UUID_RE.test(eid));
  if (ids.length !== events.length) throw new ServiceError('INVALID_EVENTS', 400);
  for (const ev of events) {
    if (JSON.stringify(ev).length > 12_288) throw new ServiceError('EVENT_TOO_LARGE', 400);
  }

  // Server-side burst guard: protect R2 Class A write budget before writing to R2.
  const nowMs = Date.now();
  if (!checkTelemetryRateLimit(id, nowMs)) {
    throw new ServiceError('RATE_LIMITED', 429);
  }

  const day = nowIso.slice(0, 10);
  const batchKey = `telemetry/events/${day}/${id}-${nowMs}-${crypto.randomUUID().slice(0, 8)}.json.gz`;
  const incomingProfile = body?.profile && typeof body.profile === 'object' ? body.profile : {};
  const incomingPrefs =
    incomingProfile.latestPreferences && typeof incomingProfile.latestPreferences === 'object'
      ? incomingProfile.latestPreferences
      : meta?.latestPreferences || {};
  const compressed = await gzipJson({ installationId: id, receivedAt: nowIso, events });

  await env.FUEL_TILES.put(batchKey, compressed, {
    httpMetadata: { contentType: 'application/json', contentEncoding: 'gzip' },
  });

  // Always update installation metadata atomically with ETag CAS + recent-ID dedupe
  // so eventCount accurately reflects every accepted batch (never undercounted).
  const nextMeta = await updateInstallationMetaAtomic({
    env,
    metaKey,
    id,
    tokenHash,
    incomingProfile,
    incomingPrefs,
    ids,
    nowIso,
    nowMs,
    initialMeta: meta,
    initialEtag: etag,
  });

  // Optional zero-R2-write mirror to Cloudflare Workers Analytics Engine when bound.
  if (env.FUEL_ANALYTICS && typeof env.FUEL_ANALYTICS.writeDataPoint === 'function') {
    const appVer = String(incomingProfile.appVersion || nextMeta?.profile?.appVersion || '');
    const fuelGrade = String(incomingPrefs.fuelGrade || '');
    for (const ev of events) {
      const kind = String(ev?.kind || 'unknown');
      let parsed = {};
      try {
        parsed = typeof ev?.payload === 'string' ? JSON.parse(ev.payload) : ev?.payload || {};
      } catch {
        parsed = {};
      }
      env.FUEL_ANALYTICS.writeDataPoint({
        indexes: [id],
        blobs: [
          'client_event',
          kind,
          String(parsed.action || parsed.reason || ''),
          String(parsed.fuelGrade || fuelGrade),
          appVer,
          String(parsed.surface || parsed.screen || ''),
        ],
        doubles: [
          1,
          Number(parsed.durationMs ?? parsed.durationSeconds ?? 0) || 0,
          Number(parsed.displayedRank ?? 0) || 0,
          Number(parsed.altitudeMetersEnd ?? parsed.price ?? 0) || 0,
        ],
      });
    }
  }

  // Record direct O(1) alert-open markers so backend spike follow-ups only fire when
  // the user actually clicked the first notification (zero extra DB load).
  const seenOpenedIds = new Set();
  for (const ev of events) {
    if (String(ev?.kind || '') !== 'price_alert_opened') continue;
    let parsed = {};
    try {
      parsed = typeof ev?.payload === 'string' ? JSON.parse(ev.payload) : ev?.payload || {};
    } catch {
      parsed = {};
    }
    const deliveryId = String(parsed?.priceDropId || '').trim().toLowerCase();
    if (!UUID_RE.test(deliveryId) || seenOpenedIds.has(deliveryId)) continue;
    seenOpenedIds.add(deliveryId);
    await env.FUEL_TILES.put(
      `telemetry/alert-opens/${deliveryId}.json`,
      JSON.stringify({ installationId: id, deliveryId, openedAt: nowIso }),
      { httpMetadata: { contentType: 'application/json' } }
    );
  }

  return { ids, metaWritten: true, eventCount: nextMeta.eventCount };
}

export async function handleAlertOpensLookup({ body, env }) {
  const rawIds = Array.isArray(body?.deliveryIds) ? body.deliveryIds : [];
  if (rawIds.length > 50) throw new ServiceError('INVALID_INPUT', 400);
  const validIds = [...new Set(rawIds.map((x) => String(x || '').trim().toLowerCase()).filter((x) => UUID_RE.test(x)))];
  const opened = {};
  await Promise.all(
    validIds.map(async (deliveryId) => {
      const obj = await env.FUEL_TILES.get(`telemetry/alert-opens/${deliveryId}.json`);
      if (!obj) return;
      try {
        opened[deliveryId] = await obj.json();
      } catch {
        // Ignore corrupt marker
      }
    })
  );
  return { opened };
}

export async function handleDrivingResearch({ request, env, cache = null, fetchImpl = fetch }) {
  const url = new URL(request.url);
  if (request.method === 'GET' && url.pathname.endsWith('/driving-research/health')) {
    return { available: true };
  }
  if (request.method !== 'POST') throw new ServiceError('METHOD_NOT_ALLOWED', 405);

  const token = request.headers.get('x-research-token') || '';
  if (!TOKEN_HEX_RE.test(token)) throw new ServiceError('UNAUTHORIZED', 401);
  const raw = await request.text();
  if (raw.length > 1_000_000) throw new ServiceError('TOO_LARGE', 413);
  let input;
  try {
    input = JSON.parse(raw);
  } catch {
    throw new ServiceError('INVALID_REQUEST', 400);
  }

  const participantId = String(input?.participantId || '').toLowerCase();
  const action = String(input?.action || '');
  if (!UUID_RE.test(participantId)) throw new ServiceError('INVALID_REQUEST', 400);

  const { metaKey, meta, tokenHash } = await verifyOrPinIdentity({
    env,
    prefix: 'research/participants',
    id: participantId,
    token,
  });
  const nowIso = new Date().toISOString();

  if (action === 'enroll') {
    if (input.consentVersion !== 1) throw new ServiceError('CONSENT_REQUIRED', 400);
    await forwardToSupabase({
      env,
      path: '/functions/v1/driving-research',
      headerName: 'x-research-token',
      token,
      body: { action: 'enroll', participantId, consentVersion: 1 },
      fetchImpl,
    });
    await env.FUEL_TILES.put(
      metaKey,
      JSON.stringify({
        id: participantId,
        tokenHash,
        consentVersion: 1,
        enrolledAt: meta?.enrolledAt || nowIso,
        revokedAt: null,
      }),
      { httpMetadata: { contentType: 'application/json' } }
    );
    return { enrolled: true };
  }

  if (action === 'delete') {
    await forwardToSupabase({
      env,
      path: '/functions/v1/driving-research',
      headerName: 'x-research-token',
      token,
      body: { action: 'delete', participantId },
      fetchImpl,
    });
    await Promise.all([
      env.FUEL_TILES.put(
        metaKey,
        JSON.stringify({ id: participantId, tokenHash, enrolledAt: meta?.enrolledAt || null, revokedAt: nowIso }),
        { httpMetadata: { contentType: 'application/json' } }
      ),
      typeof env.FUEL_TILES.delete === 'function'
        ? env.FUEL_TILES.delete(`research/push/${participantId}.json`)
        : Promise.resolve(),
    ]);
    return { deleted: true };
  }

  // Enforce active enrollment for ALL post-enrollment actions so revoked or non-enrolled
  // participants cannot upload queued batches, register push tokens, or save test answers.
  let isActivelyEnrolled = Boolean(meta && meta.enrolledAt && !meta.revokedAt);
  if (!meta && env?.SUPABASE_URL && (env?.SUPABASE_PUBLISHABLE_KEY || env?.SUPABASE_ANON_KEY)) {
    // Support participants who enrolled directly on Supabase before the Cloudflare pivot:
    // verify active non-revoked consent against Postgres before caching enrollment in R2.
    const verified = await forwardToSupabase({
      env,
      path: '/functions/v1/driving-research',
      headerName: 'x-research-token',
      token,
      body: { action: 'control', participantId },
      fetchImpl,
    });
    if (verified && typeof verified === 'object') {
      isActivelyEnrolled = true;
      await env.FUEL_TILES.put(
        metaKey,
        JSON.stringify({ id: participantId, tokenHash, consentVersion: 1, enrolledAt: nowIso, revokedAt: null }),
        { httpMetadata: { contentType: 'application/json' } }
      );
    }
  }
  if (!isActivelyEnrolled) {
    throw new ServiceError('CONSENT_REVOKED_OR_NOT_ENROLLED', 403);
  }

  if (action === 'registerPush') {
    const deviceToken = String(input?.deviceToken || '').trim();
    const environment = String(input?.environment || 'production').trim();
    if (!DEVICE_TOKEN_RE.test(deviceToken) || !['sandbox', 'production'].includes(environment)) {
      throw new ServiceError('INVALID_PUSH_DEVICE', 400);
    }
    const upstream = await forwardToSupabase({
      env,
      path: '/functions/v1/driving-research',
      headerName: 'x-research-token',
      token,
      body: { action: 'registerPush', participantId, deviceToken, environment },
      fetchImpl,
    });
    await env.FUEL_TILES.put(
      `research/push/${participantId}.json`,
      JSON.stringify({ participantId, deviceToken, environment, updatedAt: nowIso }),
      { httpMetadata: { contentType: 'application/json' } }
    );
    return { registered: upstream ? Boolean(upstream.registered) : true };
  }

  if (action === 'control') {
    const upstream = await forwardToSupabase({
      env,
      path: '/functions/v1/driving-research',
      headerName: 'x-research-token',
      token,
      body: input,
      fetchImpl,
    });
    if (upstream && typeof upstream === 'object') return upstream;
    return { requestId: null, test: null };
  }

  if (action === 'testStatus') {
    const testId = String(input?.testId || '').toLowerCase();
    const status = String(input?.status || '');
    const label = input?.label;
    const responseAt = input?.responseAt;
    const nowSec = Date.now() / 1000;

    if (
      !UUID_RE.test(testId) ||
      !RESEARCH_TEST_STATUSES.has(status) ||
      (status === 'answered' ? !RESEARCH_VISIT_LABELS.has(label) : label !== undefined) ||
      ((status === 'answered' || status === 'dismissed') &&
        (!Number.isFinite(responseAt) || responseAt < 0 || responseAt > nowSec + 300))
    ) {
      throw new ServiceError('INVALID_TEST_RESPONSE', 400);
    }

    // Persist to Supabase Postgres (when configured) AND durably to R2 before acknowledging saved: true.
    const upstream = await forwardToSupabase({
      env,
      path: '/functions/v1/driving-research',
      headerName: 'x-research-token',
      token,
      body: {
        action: 'testStatus',
        participantId,
        testId,
        status,
        ...(label !== undefined ? { label } : {}),
        ...(responseAt !== undefined ? { responseAt } : {}),
      },
      fetchImpl,
    });

    const record = {
      participantId,
      testId,
      status,
      ...(label !== undefined ? { label } : {}),
      ...(responseAt !== undefined ? { responseAt } : {}),
      savedAt: nowIso,
    };
    await env.FUEL_TILES.put(
      `research/test-status/${participantId}/${testId}.json`,
      JSON.stringify(record),
      { httpMetadata: { contentType: 'application/json' } }
    );
    return { saved: upstream ? Boolean(upstream.saved) : true };
  }

  if (action === 'stations') {
    const lat = Number(input?.latitude);
    const lon = Number(input?.longitude);
    if (!Number.isFinite(lat) || !Number.isFinite(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180) {
      throw new ServiceError('INVALID_COORDINATE', 400);
    }
    const specs = tilesForCircle(lat, lon, 12);
    const tiles = await Promise.all(specs.map((s) => loadTile(s.key, { env, cache })));
    const stations = [];
    for (const tile of tiles) {
      if (!tile || !Array.isArray(tile.stations)) continue;
      for (const row of tile.stations) {
        const sLat = Array.isArray(row) ? row[1] : row?.station?.latitude;
        const sLon = Array.isArray(row) ? row[2] : row?.station?.longitude;
        if (!Number.isFinite(sLat) || !Number.isFinite(sLon)) continue;
        const dist = calculateDistanceMiles({ latitude: lat, longitude: lon }, { latitude: sLat, longitude: sLon });
        if (dist > 12) continue;
        stations.push({
          id: Array.isArray(row) ? row[0] : String(row.station.id),
          name: Array.isArray(row) ? row[3] : row.station.name || '',
          latitude: sLat,
          longitude: sLon,
        });
      }
    }
    return { stations, observedAt: nowIso };
  }

  if (action === 'upload') {
    const events = Array.isArray(input?.events) ? input.events : [];
    if (!events.length || events.length > 1000) throw new ServiceError('INVALID_BATCH', 400);
    const ids = events.map((e) => String(e?.id || '')).filter((eid) => UUID_RE.test(eid));
    const day = nowIso.slice(0, 10);
    const key = `research/events/${day}/${participantId}-${Date.now()}-${crypto.randomUUID().slice(0, 8)}.json.gz`;
    const compressed = await gzipJson({ participantId, receivedAt: nowIso, events });
    await env.FUEL_TILES.put(key, compressed, {
      httpMetadata: { contentType: 'application/json', contentEncoding: 'gzip' },
    });
    return { accepted: ids.length, ids };
  }

  throw new ServiceError('INVALID_REQUEST', 400);
}

async function loadBaselineInstallIds({ env, cache = null }) {
  const now = Date.now();
  if (baselineInstallCache && now - baselineInstallCache.loadedAt < 3_600_000) {
    return baselineInstallCache.ids;
  }
  const cacheUrl = `https://fuel-up-tiles.local/${BASELINE_INSTALL_IDS_KEY}?v=1.0.6`;
  let raw = null;
  if (cache) {
    const hit = await cache.match(cacheUrl);
    if (hit) raw = await hit.json();
  }
  if (!raw && env.FUEL_TILES) {
    const obj = await env.FUEL_TILES.get(BASELINE_INSTALL_IDS_KEY);
    if (obj) {
      raw = await obj.json();
      if (cache) {
        await cache.put(
          cacheUrl,
          new Response(JSON.stringify(raw), {
            headers: { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=3600' },
          })
        );
      }
    }
  }
  const list = Array.isArray(raw?.ids) ? raw.ids : Array.isArray(raw) ? raw : [];
  const ids = new Set(list.map((id) => String(id).toLowerCase()));
  baselineInstallCache = { loadedAt: now, ids };
  return ids;
}

export async function handleInstallCount({ env, cache = null }) {
  const cacheUrl = 'https://fuel-up-tiles.local/v1/install-count?v=1.0.6';
  if (cache) {
    const hit = await cache.match(cacheUrl);
    if (hit) return hit.json();
  }

  const baselineIds = await loadBaselineInstallIds({ env, cache });
  const seenNew = new Set();
  let cursor = undefined;
  let pages = 0;

  while (pages < 50 && env.FUEL_TILES && typeof env.FUEL_TILES.list === 'function') {
    pages += 1;
    const listed = await env.FUEL_TILES.list({
      prefix: 'telemetry/installs/',
      limit: 1000,
      include: ['customMetadata'],
      ...(cursor ? { cursor } : {}),
    });
    for (const obj of listed?.objects || []) {
      const key = String(obj?.key || '');
      if (!key.startsWith('telemetry/installs/') || !key.endsWith('.json')) continue;
      const id = key.slice('telemetry/installs/'.length, -'.json'.length).toLowerCase();
      if (!UUID_RE.test(id)) continue;
      if (obj?.customMetadata?.isSimulator === 'true') continue;
      if (baselineIds.has(id)) continue;
      seenNew.add(id);
    }
    if (!listed?.truncated || !listed?.cursor) break;
    cursor = listed.cursor;
  }

  const payload = {
    ok: true,
    version: '1.0.6',
    count: seenNew.size,
    updatedAt: new Date().toISOString(),
  };

  if (cache) {
    await cache.put(
      cacheUrl,
      new Response(JSON.stringify(payload), {
        headers: { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=10' },
      })
    );
  }
  return payload;
}
