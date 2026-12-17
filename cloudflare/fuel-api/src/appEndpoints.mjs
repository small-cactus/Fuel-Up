// Non-price Fuel Up endpoints hosted on Cloudflare Workers + R2 (memberships, installation telemetry,
// price watches, driving research, push tokens), with synchronous Postgres mirroring for alert & research state.
import { ServiceError } from '../../../supabase/functions/_shared/gasPrices.mjs';
import { calculateDistanceMiles } from '../../../supabase/functions/_shared/core.mjs';
import { decodePublicStationId } from '../../../supabase/functions/_shared/publicStationId.mjs';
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
  events = [],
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
    const newlyCountedSet = new Set(newlyCounted);
    const nextRecent = [...prevRecent, ...newlyCounted].slice(-RECENT_EVENT_ID_LIMIT);
    const mergedPrefs =
      incomingPrefs && Object.keys(incomingPrefs).length
        ? incomingPrefs
        : meta?.latestPreferences || {};
    const mergedProfile =
      incomingProfile && Object.keys(incomingProfile).length
        ? incomingProfile
        : meta?.profile || {};

    const prevStats = meta?.stats && typeof meta.stats === 'object' ? meta.stats : {};
    const nextStats = {
      highestOnboardingStep: Number.isFinite(Number(prevStats.highestOnboardingStep))
        ? Number(prevStats.highestOnboardingStep)
        : -1,
      onboardingCompleted: Boolean(
        prevStats.onboardingCompleted ||
          mergedPrefs?.hasCompletedOnboarding ||
          mergedProfile?.latestPreferences?.hasCompletedOnboarding
      ),
      stationSelectCount: Number(prevStats.stationSelectCount || 0),
      stationGoCount: Number(prevStats.stationGoCount || 0),
      trendsViews: Number(prevStats.trendsViews || 0),
      priceAlertOpens: Number(prevStats.priceAlertOpens || 0),
      emptySearches: Number(prevStats.emptySearches || 0),
      clientErrors: Number(prevStats.clientErrors || 0),
      apiFetchCount: Number(prevStats.apiFetchCount || 0),
      apiFetchMsSum: Number(prevStats.apiFetchMsSum || 0),
      lastApiFetchMs: prevStats.lastApiFetchMs ?? null,
      corridorFetches: Number(prevStats.corridorFetches || 0),
      reviewPromptsRequested: Number(prevStats.reviewPromptsRequested || 0),
      reviewPromptsVetoed: Number(prevStats.reviewPromptsVetoed || 0),
      reviewSettingsRateTaps: Number(prevStats.reviewSettingsRateTaps || 0),
      reviewSettingsIssueTaps: Number(prevStats.reviewSettingsIssueTaps || 0),
      lastReviewScore: prevStats.lastReviewScore ?? null,
      lastReviewTier: prevStats.lastReviewTier ?? null,
      reviewVetoCounts:
        prevStats.reviewVetoCounts && typeof prevStats.reviewVetoCounts === 'object'
          ? { ...prevStats.reviewVetoCounts }
          : {},
      reviewTierCounts:
        prevStats.reviewTierCounts && typeof prevStats.reviewTierCounts === 'object'
          ? { ...prevStats.reviewTierCounts }
          : {},
    };

    for (const ev of events) {
      const eid = String(ev?.id || '');
      if (eid && !newlyCountedSet.has(eid)) continue;
      let p = ev?.payload;
      if (typeof p === 'string') {
        try {
          p = JSON.parse(p);
        } catch {
          p = {};
        }
      }
      p = p && typeof p === 'object' ? p : {};
      const kind = String(ev?.kind || '');
      if (kind === 'onboarding_step') {
        const m = String(p.screen || '').match(/^onboarding\/(\d+)$/);
        if (m) nextStats.highestOnboardingStep = Math.max(nextStats.highestOnboardingStep, Number(m[1]));
      } else if (kind === 'onboarding_complete') {
        nextStats.onboardingCompleted = true;
        nextStats.highestOnboardingStep = Math.max(nextStats.highestOnboardingStep, 4);
      } else if (kind === 'ui_action') {
        if (p.action === 'station_select') nextStats.stationSelectCount += 1;
        if (p.action === 'station_go') nextStats.stationGoCount += 1;
      } else if (kind === 'screen_view' && p.screen === '/trends') {
        nextStats.trendsViews += 1;
      } else if (kind === 'price_alert_opened') {
        nextStats.priceAlertOpens += 1;
      } else if (kind === 'search_empty_state') {
        nextStats.emptySearches += 1;
      } else if (kind === 'client_error' || kind === 'onboarding_error') {
        nextStats.clientErrors += 1;
      } else if (kind === 'api_fetch_summary') {
        const ms = Number(p.durationMs);
        if (Number.isFinite(ms) && ms >= 0 && ms < 60_000) {
          nextStats.apiFetchCount += 1;
          nextStats.apiFetchMsSum += Math.round(ms);
          nextStats.lastApiFetchMs = Math.round(ms);
        }
        if (p.endpoint === 'corridor' || p.scope === 'corridor') {
          nextStats.corridorFetches += 1;
        }
      } else if (kind === 'review_prompt_requested') {
        nextStats.reviewPromptsRequested += 1;
        if (Number.isFinite(Number(p.reviewScore))) nextStats.lastReviewScore = Number(p.reviewScore);
        const tier = String(p.triggerTier || 'unknown');
        nextStats.lastReviewTier = tier;
        nextStats.reviewTierCounts[tier] = Number(nextStats.reviewTierCounts[tier] || 0) + 1;
      } else if (kind === 'review_prompt_vetoed') {
        nextStats.reviewPromptsVetoed += 1;
        if (Number.isFinite(Number(p.reviewScore))) nextStats.lastReviewScore = Number(p.reviewScore);
        const reasons = Array.isArray(p.vetoReasons) ? p.vetoReasons : [];
        for (const r of reasons.slice(0, 8)) {
          const rk = String(r || '').slice(0, 40);
          if (rk) nextStats.reviewVetoCounts[rk] = Number(nextStats.reviewVetoCounts[rk] || 0) + 1;
        }
      } else if (kind === 'review_prompt_signal') {
        if (Number.isFinite(Number(p.reviewScore))) nextStats.lastReviewScore = Number(p.reviewScore);
      } else if (kind === 'review_settings_tap') {
        if (p.action === 'rate_app') nextStats.reviewSettingsRateTaps += 1;
        if (p.action === 'report_issue') nextStats.reviewSettingsIssueTaps += 1;
      }
    }

    const nextMeta = {
      id,
      tokenHash,
      firstSeenAt: meta?.firstSeenAt || nowIso,
      lastSeenAt: nowIso,
      metaUpdatedAtMs: nowMs,
      profile: mergedProfile,
      latestPreferences: mergedPrefs,
      stats: nextStats,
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

const DASHBOARD_INDEX_KEY = 'telemetry/dashboard-index.json';
const DASHBOARD_INDEX_SYNC_MS = 300_000;

function compactMetaForIndex(id, meta) {
  if (!meta || typeof meta !== 'object') return null;
  const profile = meta.profile && typeof meta.profile === 'object' ? meta.profile : {};
  return {
    id,
    firstSeenAt: meta.firstSeenAt || null,
    lastSeenAt: meta.lastSeenAt || null,
    isSimulator: Boolean(profile.isSimulator),
    profile: {
      isSimulator: Boolean(profile.isSimulator),
      appVersion: profile.appVersion || null,
      timeZone: profile.timeZone || null,
      appearance: profile.appearance || null,
      contentSizeCategory: profile.contentSizeCategory || null,
    },
    latestPreferences: meta.latestPreferences && typeof meta.latestPreferences === 'object' ? meta.latestPreferences : {},
    stats: meta.stats && typeof meta.stats === 'object' ? meta.stats : {},
    eventCount: Number(meta.eventCount || 0),
  };
}

async function upsertDashboardIndex({ env, id, meta = null, watchState = null, nowIso }) {
  if (!env?.FUEL_TILES || typeof env.FUEL_TILES.get !== 'function' || typeof env.FUEL_TILES.put !== 'function') {
    return;
  }
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const existingObj = await env.FUEL_TILES.get(DASHBOARD_INDEX_KEY);
    if (!existingObj) return; // Only maintain once seeded so cold test buckets stay minimal
    let idx;
    try {
      idx = await existingObj.json();
    } catch {
      return;
    }
    if (!idx || typeof idx !== 'object') return;
    const devices = idx.devices && typeof idx.devices === 'object' ? { ...idx.devices } : {};
    const watchSet = new Set(Array.isArray(idx.watchIds) ? idx.watchIds : []);
    if (meta) {
      devices[id] = compactMetaForIndex(id, meta);
    }
    if (watchState === true) watchSet.add(id);
    else if (watchState === false) watchSet.delete(id);

    const nextIdx = {
      version: 1,
      updatedAt: nowIso,
      devices,
      watchIds: [...watchSet],
    };
    const putRes = await env.FUEL_TILES.put(DASHBOARD_INDEX_KEY, JSON.stringify(nextIdx), {
      ...(existingObj.etag ? { onlyIf: { etagMatches: existingObj.etag } } : {}),
      httpMetadata: { contentType: 'application/json', cacheControl: 'no-store' },
    });
    if (putRes !== null || !existingObj.etag) return;
  }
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
    const rawStationIds = [...new Set(body.stationIds.map(String))];
    const product = String(body?.product || 'regular_gas');
    const zone = String(body?.zone || 'America/New_York');
    if (
      rawStationIds.length > 40 ||
      !rawStationIds.every((sid) => STATION_ID_RE.test(sid)) ||
      !WATCH_PRODUCTS.has(product) ||
      !ZONE_RE.test(zone)
    ) {
      throw new ServiceError('INVALID_WATCH', 400);
    }
    const stationIds = [...new Set(rawStationIds.map(decodePublicStationId))];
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
      const freshMeta = { id, tokenHash, firstSeenAt: nowIso, lastSeenAt: nowIso, eventCount: 0, recentEventIds: [] };
      await env.FUEL_TILES.put(
        metaKey,
        JSON.stringify(freshMeta),
        { httpMetadata: { contentType: 'application/json' }, customMetadata: { isSimulator: 'false' } }
      );
      await upsertDashboardIndex({ env, id, meta: freshMeta, watchState: stationIds.length > 0, nowIso }).catch(() => {});
    } else {
      await upsertDashboardIndex({ env, id, watchState: stationIds.length > 0, nowIso }).catch(() => {});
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
    events,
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

  const prevIndexSyncMs = Number(meta?.metaUpdatedAtMs || 0);
  if (!meta || nowMs - prevIndexSyncMs >= DASHBOARD_INDEX_SYNC_MS) {
    await upsertDashboardIndex({ env, id, meta: nextMeta, nowIso }).catch(() => {});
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

async function loadBaselineInstallConfig({ env, cache = null }) {
  const now = Date.now();
  if (baselineInstallCache && now - baselineInstallCache.loadedAt < 3_600_000) {
    return baselineInstallCache;
  }
  const cacheUrl = `https://fuel-up-tiles.local/${BASELINE_INSTALL_IDS_KEY}?v=1.0.6-split2`;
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
  const allList = Array.isArray(raw?.ids) ? raw.ids : Array.isArray(raw) ? raw : [];
  const legacyList = Array.isArray(raw?.legacyIds) ? raw.legacyIds : allList;
  const preList = Array.isArray(raw?.preReleaseIds) ? raw.preReleaseIds : [];
  const ids = new Set(allList.map((id) => String(id).toLowerCase()));
  const legacyIds = new Set(legacyList.map((id) => String(id).toLowerCase()));
  const preReleaseIds = new Set(preList.map((id) => String(id).toLowerCase()));
  baselineInstallCache = {
    loadedAt: now,
    ids,
    legacyIds,
    preReleaseIds,
    releaseCutoff: String(raw?.releaseCutoff || '2026-12-09T01:37:37Z'),
  };
  return baselineInstallCache;
}

export async function handleInstallCount({ env, cache = null }) {
  const cacheUrl = 'https://fuel-up-tiles.local/v1/install-count?v=1.0.6';
  if (cache) {
    const hit = await cache.match(cacheUrl);
    if (hit) return hit.json();
  }

  const { ids: baselineIds } = await loadBaselineInstallConfig({ env, cache });
  const seenNew = new Set();

  // Fast O(1) path: read single maintained index object (0 R2 Class A ListObjects!)
  const idxObj = env.FUEL_TILES ? await env.FUEL_TILES.get(DASHBOARD_INDEX_KEY).catch(() => null) : null;
  const idx = idxObj ? await idxObj.json().catch(() => null) : null;
  if (idx && idx.devices && typeof idx.devices === 'object') {
    for (const [rawId, dev] of Object.entries(idx.devices)) {
      const id = String(rawId || '').toLowerCase();
      if (!UUID_RE.test(id)) continue;
      if (dev?.isSimulator || dev?.profile?.isSimulator) continue;
      if (baselineIds.has(id)) continue;
      seenNew.add(id);
    }
  } else {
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
        headers: { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=60' },
      })
    );
  }
  return payload;
}

function formatFuelGrade(prefs) {
  if (prefs?.requiresE85) return 'E85';
  const raw = String(prefs?.fuelGrade || prefs?.fuelType || '').toLowerCase();
  if (raw === 'regular' || raw === 'regular_gas') return 'Regular';
  if (raw === 'midgrade' || raw === 'midgrade_gas') return 'Midgrade';
  if (raw === 'premium' || raw === 'premium_gas') return 'Premium';
  if (raw === 'diesel') return 'Diesel';
  if (raw === 'e85') return 'E85';
  return null;
}

function formatNavApp(prefs) {
  const raw = String(prefs?.navigationApp || '').toLowerCase();
  if (raw === 'apple-maps' || raw === 'apple') return 'Apple Maps';
  if (raw === 'google-maps' || raw === 'google') return 'Google Maps';
  if (raw === 'waze') return 'Waze';
  return null;
}

function formatUsRegion(tz) {
  const s = String(tz || '');
  if (!s) return null;
  if (/New_York|Detroit|Indiana|Kentucky|Toronto|Eastern/i.test(s)) return 'Eastern';
  if (/Chicago|Menominee|North_Dakota|Central/i.test(s)) return 'Central';
  if (/Denver|Boise|Phoenix|Mountain/i.test(s)) return 'Mountain';
  if (/Los_Angeles|Pacific/i.test(s)) return 'Pacific';
  if (/Anchorage|Juneau|Nome|Sitka|Yakutat|Adak|Honolulu/i.test(s)) return 'AK / HI';
  return 'Other';
}

function isLargeDynamicType(cat) {
  const s = String(cat || '');
  return /XL|XXL|XXXL|Accessibility/i.test(s);
}

function sortedBreakdown(map) {
  return [...map.entries()]
    .map(([label, count]) => ({ label, count }))
    .sort((a, b) => b.count - a.count || a.label.localeCompare(b.label));
}

export async function handleTelemetryDashboard({ env, cache = null }) {
  const cacheUrl = 'https://fuel-up-tiles.local/v1/dashboard?v=1.0.6-2';
  if (cache) {
    const hit = await cache.match(cacheUrl);
    if (hit) return hit.json();
  }

  const { legacyIds, preReleaseIds, releaseCutoff } = await loadBaselineInstallConfig({ env, cache });

  let validMetas = [];
  let newInstallsCount = 0;
  let upgradedUsersCount = 0;
  const watchIds = new Set();
  let manifest = null;

  // Fast O(1) path: read single dashboard index + manifest (2 R2 Class B reads, 0 ListObjects, never exceeds 50 subrequests!)
  const [idxObj, manifestObj] = await Promise.all([
    env.FUEL_TILES ? env.FUEL_TILES.get(DASHBOARD_INDEX_KEY).catch(() => null) : Promise.resolve(null),
    env.FUEL_TILES ? env.FUEL_TILES.get('manifest.json').catch(() => null) : Promise.resolve(null),
  ]);
  manifest = manifestObj ? await manifestObj.json().catch(() => null) : null;
  const idx = idxObj ? await idxObj.json().catch(() => null) : null;

  if (idx && idx.devices && typeof idx.devices === 'object') {
    for (const wid of Array.isArray(idx.watchIds) ? idx.watchIds : []) {
      const id = String(wid || '').toLowerCase();
      if (UUID_RE.test(id) && !preReleaseIds.has(id)) watchIds.add(id);
    }
    for (const [rawId, dev] of Object.entries(idx.devices)) {
      const id = String(rawId || '').toLowerCase();
      if (!UUID_RE.test(id) || preReleaseIds.has(id)) continue;
      if (dev?.isSimulator || dev?.profile?.isSimulator) continue;
      const cohort = legacyIds.has(id) ? 'upgrade' : 'new_install';
      if (cohort === 'new_install') newInstallsCount += 1;
      else upgradedUsersCount += 1;
      validMetas.push({ ...dev, id, cohort });
    }
  } else {
    const newEntries = [];
    const upgradedEntries = [];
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
        if (preReleaseIds.has(id)) continue;
        const entry = { id, key, uploaded: obj?.uploaded ? new Date(obj.uploaded).getTime() : 0 };
        if (legacyIds.has(id)) {
          upgradedEntries.push(entry);
        } else {
          newEntries.push(entry);
        }
      }
      if (!listed?.truncated || !listed?.cursor) break;
      cursor = listed.cursor;
    }

    if (env.FUEL_TILES && typeof env.FUEL_TILES.list === 'function') {
      const wList = await env.FUEL_TILES.list({ prefix: 'watches/v1/', limit: 1000 });
      for (const obj of wList?.objects || []) {
        const key = String(obj?.key || '');
        if (!key.startsWith('watches/v1/') || !key.endsWith('.json')) continue;
        const id = key.slice('watches/v1/'.length, -'.json'.length).toLowerCase();
        if (!UUID_RE.test(id) || preReleaseIds.has(id)) continue;
        watchIds.add(id);
      }
    }

    // Strictly cap cold fallback reads at 30 so Workers Free's 50-subrequest limit can never be exceeded.
    const combined = [
      ...newEntries.map((e) => ({ ...e, cohort: 'new_install' })),
      ...upgradedEntries.map((e) => ({ ...e, cohort: 'upgrade' })),
    ].sort((a, b) => b.uploaded - a.uploaded);

    const sample = combined.slice(0, 30);
    const metas = await Promise.all(
      sample.map(async (item) => {
        try {
          const obj = await env.FUEL_TILES.get(item.key);
          if (!obj) return null;
          const data = await obj.json();
          return { ...data, cohort: item.cohort };
        } catch {
          return null;
        }
      })
    );

    validMetas = metas.filter((m) => m && !m.profile?.isSimulator);
    const simCountInSampleNew = metas.filter((m) => m && m.profile?.isSimulator && m.cohort === 'new_install').length;
    const simCountInSampleUpg = metas.filter((m) => m && m.profile?.isSimulator && m.cohort === 'upgrade').length;
    newInstallsCount = Math.max(0, newEntries.length - simCountInSampleNew);
    upgradedUsersCount = Math.max(0, upgradedEntries.length - simCountInSampleUpg);
  }

  const fuelMap = new Map();
  const navMap = new Map();
  const regionMap = new Map();

  let newSampleCount = 0;
  let onboardingCompletedNew = 0;
  const funnelCounts = [0, 0, 0, 0, 0, 0]; // Welcome(0), Location(1), Fuel(2), Brands(3), Alerts(4), Completed(5)

  let prefsKnownCount = 0;
  let alertsEnabledCount = 0;
  let radiusSum = 0;
  let radiusCount = 0;
  let withMembership = 0;
  let withBrandFilter = 0;
  let satelliteCount = 0;
  let darkModeCount = 0;
  let largeTextCount = 0;
  let profileKnownCount = 0;

  let stationGoTrips = 0;
  let stationSelects = 0;
  let trendsViews = 0;
  let corridorFetches = 0;
  let priceAlertOpens = 0;
  let emptySearches = 0;
  let clientErrors = 0;
  let apiFetchCount = 0;
  let apiFetchMsSum = 0;
  let lastApiFetchMs = null;
  let lastApiSeenMs = 0;

  let reviewPromptsRequested = 0;
  let reviewPromptsVetoed = 0;
  let reviewSettingsRateTaps = 0;
  let reviewSettingsIssueTaps = 0;
  let reviewScoreSum = 0;
  let reviewScoreCount = 0;
  const reviewTierMap = new Map();
  const reviewVetoMap = new Map();

  const recentActivity = [];

  for (const m of validMetas) {
    const profile = m.profile && typeof m.profile === 'object' ? m.profile : {};
    const prefs =
      (m.latestPreferences && Object.keys(m.latestPreferences).length ? m.latestPreferences : profile.latestPreferences) ||
      {};
    const stats = m.stats && typeof m.stats === 'object' ? m.stats : {};
    const hasPrefs = Object.keys(prefs).length > 0;
    const hasProfile = Object.keys(profile).length > 0;

    const fuel = formatFuelGrade(prefs);
    const nav = formatNavApp(prefs);
    const region = formatUsRegion(profile.timeZone);
    const completed = Boolean(stats.onboardingCompleted || prefs.hasCompletedOnboarding);
    const alertsOn = Boolean(prefs.priceAlertsEnabled) || watchIds.has(String(m.id || '').toLowerCase());

    if (m.cohort === 'new_install') {
      newSampleCount += 1;
      const hi = Number.isFinite(Number(stats.highestOnboardingStep)) ? Number(stats.highestOnboardingStep) : -1;
      const effHi = completed ? 4 : hi;
      for (let s = 0; s <= 4; s += 1) {
        if (effHi >= s) funnelCounts[s] += 1;
      }
      if (completed) {
        onboardingCompletedNew += 1;
        funnelCounts[5] += 1;
      }
    }

    if (hasPrefs) {
      prefsKnownCount += 1;
      if (alertsOn) alertsEnabledCount += 1;
      if (fuel) fuelMap.set(fuel, (fuelMap.get(fuel) || 0) + 1);
      if (nav) navMap.set(nav, (navMap.get(nav) || 0) + 1);
      const rad = Number(prefs.radiusMiles);
      if (Number.isFinite(rad) && rad > 0) {
        radiusSum += rad;
        radiusCount += 1;
      }
      if (Number(prefs.membershipCount || 0) > 0) withMembership += 1;
      if (Number(prefs.brandCount || 0) > 0) withBrandFilter += 1;
      if (prefs.satelliteView) satelliteCount += 1;
      if (String(prefs.themeMode || profile.appearance || '').toLowerCase() === 'dark') darkModeCount += 1;
    } else if (alertsOn) {
      // Price-watch-only upgrade record (no full event batch uploaded yet)
      prefsKnownCount += 1;
      alertsEnabledCount += 1;
    }

    if (hasProfile) {
      profileKnownCount += 1;
      if (region) regionMap.set(region, (regionMap.get(region) || 0) + 1);
      if (isLargeDynamicType(profile.contentSizeCategory)) largeTextCount += 1;
    }

    stationGoTrips += Number(stats.stationGoCount || 0);
    stationSelects += Number(stats.stationSelectCount || 0);
    trendsViews += Number(stats.trendsViews || 0);
    corridorFetches += Number(stats.corridorFetches || 0);
    priceAlertOpens += Number(stats.priceAlertOpens || 0);
    emptySearches += Number(stats.emptySearches || 0);
    clientErrors += Number(stats.clientErrors || 0);
    apiFetchCount += Number(stats.apiFetchCount || 0);
    apiFetchMsSum += Number(stats.apiFetchMsSum || 0);

    reviewPromptsRequested += Number(stats.reviewPromptsRequested || 0);
    reviewPromptsVetoed += Number(stats.reviewPromptsVetoed || 0);
    reviewSettingsRateTaps += Number(stats.reviewSettingsRateTaps || 0);
    reviewSettingsIssueTaps += Number(stats.reviewSettingsIssueTaps || 0);
    if (Number.isFinite(Number(stats.lastReviewScore))) {
      reviewScoreSum += Number(stats.lastReviewScore);
      reviewScoreCount += 1;
    }
    if (stats.reviewTierCounts && typeof stats.reviewTierCounts === 'object') {
      for (const [tk, tv] of Object.entries(stats.reviewTierCounts)) {
        reviewTierMap.set(tk, (reviewTierMap.get(tk) || 0) + Number(tv || 0));
      }
    }
    if (stats.reviewVetoCounts && typeof stats.reviewVetoCounts === 'object') {
      for (const [vk, vv] of Object.entries(stats.reviewVetoCounts)) {
        reviewVetoMap.set(vk, (reviewVetoMap.get(vk) || 0) + Number(vv || 0));
      }
    }

    const lastSeenMs = Date.parse(m.lastSeenAt || '') || 0;
    if (stats.lastApiFetchMs != null && lastSeenMs >= lastApiSeenMs) {
      lastApiSeenMs = lastSeenMs;
      lastApiFetchMs = Number(stats.lastApiFetchMs);
    }

    recentActivity.push({
      cohort: m.cohort,
      firstSeenAt: m.firstSeenAt || null,
      lastSeenAt: m.lastSeenAt || null,
      fuelGrade: fuel,
      region,
      navigationApp: nav,
      radiusMiles: Number.isFinite(Number(prefs.radiusMiles)) ? Number(prefs.radiusMiles) : null,
      onboardingCompleted: completed,
      priceAlertsEnabled: alertsOn,
      stationGoCount: Number(stats.stationGoCount || 0),
      stationSelectCount: Number(stats.stationSelectCount || 0),
      eventCount: Number(m.eventCount || 0),
    });
  }

  recentActivity.sort((a, b) => String(b.lastSeenAt || '').localeCompare(String(a.lastSeenAt || '')));

  const nowMs = Date.now();
  // Build clean hourly timeline since release (capped to last 48 hours) for the primary chart
  const releaseMs = Date.parse(releaseCutoff) || nowMs - 24 * 3600_000;
  const currentHourMs = Math.floor(nowMs / 3600_000) * 3600_000;
  const startHourMs = Math.max(
    Math.floor(releaseMs / 3600_000) * 3600_000,
    currentHourMs - 47 * 3600_000
  );
  const bucketMap = new Map();
  for (let t = startHourMs; t <= currentHourMs; t += 3600_000) {
    bucketMap.set(t, { ts: new Date(t).toISOString(), newInstalls: 0, upgrades: 0, active: 0 });
  }
  for (const m of validMetas) {
    const firstMs = Date.parse(m.firstSeenAt || '');
    const lastMs = Date.parse(m.lastSeenAt || '');
    if (Number.isFinite(firstMs)) {
      const h = Math.floor(firstMs / 3600_000) * 3600_000;
      const b = bucketMap.get(h);
      if (b) {
        if (m.cohort === 'new_install') b.newInstalls += 1;
        else b.upgrades += 1;
      }
    }
    if (Number.isFinite(lastMs)) {
      const h = Math.floor(lastMs / 3600_000) * 3600_000;
      const b = bucketMap.get(h);
      if (b) b.active += 1;
    }
  }
  let cumNew = 0;
  let cumUpg = 0;
  const hourlySeries = [...bucketMap.values()].map((b, idx, arr) => {
    cumNew += b.newInstalls;
    cumUpg += b.upgrades;
    return {
      ts: b.ts,
      newInstalls: b.newInstalls,
      upgrades: b.upgrades,
      active: b.active,
      cumulativeNew: cumNew,
      cumulativeTotal: cumNew + cumUpg,
      inProgress: idx === arr.length - 1,
    };
  });

  const lastSyncMs = manifest?.lastSyncedAt ? Date.parse(manifest.lastSyncedAt) : NaN;
  const latestSlotMs = manifest?.latestSlotAt ? Date.parse(manifest.latestSlotAt) : NaN;
  const freshnessLagMinutes = Number.isFinite(latestSlotMs)
    ? Math.round(((nowMs - latestSlotMs) / 60_000) * 10) / 10
    : Number.isFinite(lastSyncMs)
      ? Math.round(((nowMs - lastSyncMs) / 60_000) * 10) / 10
      : null;

  const pct = (num, den) => (den > 0 ? Math.round((num / den) * 100) : null);

  const payload = {
    ok: true,
    version: '1.0.6',
    releasedAt: releaseCutoff,
    updatedAt: new Date(nowMs).toISOString(),
    summary: {
      newInstalls: newInstallsCount,
      upgradedUsers: upgradedUsersCount,
      totalActive106: newInstallsCount + upgradedUsersCount,
      onboardingStarted: newSampleCount,
      onboardingCompleted: onboardingCompletedNew,
      onboardingRatePct: pct(onboardingCompletedNew, newSampleCount),
      priceAlertsEnabled: alertsEnabledCount,
      priceAlertsSampleSize: prefsKnownCount,
      priceAlertsRatePct: pct(alertsEnabledCount, prefsKnownCount),
      activePriceWatches: watchIds.size,
      stationGoTrips,
      stationSelects,
      trendsViews,
      corridorFetches,
      priceAlertOpens,
      emptySearches,
      clientErrors,
      avgApiFetchMs: apiFetchCount > 0 ? Math.round(apiFetchMsSum / apiFetchCount) : null,
      lastApiFetchMs,
      sampledDevices: validMetas.length,
      reviewPromptsRequested,
      reviewPromptsVetoed,
      reviewSettingsRateTaps,
      reviewSettingsIssueTaps,
    },
    reviewPrompts: {
      requestedCount: reviewPromptsRequested,
      vetoedCount: reviewPromptsVetoed,
      vetoRatioPct: pct(reviewPromptsVetoed, reviewPromptsRequested + reviewPromptsVetoed),
      promptCoveragePct: pct(reviewPromptsRequested, validMetas.length),
      avgScore: reviewScoreCount > 0 ? Math.round(reviewScoreSum / reviewScoreCount) : null,
      settingsRateTaps: reviewSettingsRateTaps,
      settingsIssueTaps: reviewSettingsIssueTaps,
      byTier: sortedBreakdown(reviewTierMap),
      byVetoReason: sortedBreakdown(reviewVetoMap),
    },
    funnel: [
      { step: 0, label: 'Welcome', count: funnelCounts[0] },
      { step: 1, label: 'Location', count: funnelCounts[1] },
      { step: 2, label: 'Fuel Grade', count: funnelCounts[2] },
      { step: 3, label: 'Brands', count: funnelCounts[3] },
      { step: 4, label: 'Price Alerts', count: funnelCounts[4] },
      { step: 5, label: 'Home Map', count: funnelCounts[5] },
    ],
    breakdowns: {
      fuelGrade: sortedBreakdown(fuelMap),
      navigationApp: sortedBreakdown(navMap),
      region: sortedBreakdown(regionMap),
      preferences: {
        avgRadiusMiles: radiusCount > 0 ? Math.round((radiusSum / radiusCount) * 10) / 10 : null,
        withMembershipPct: pct(withMembership, prefsKnownCount),
        withBrandFilterPct: pct(withBrandFilter, prefsKnownCount),
        satelliteViewPct: pct(satelliteCount, prefsKnownCount),
        darkModePct: pct(darkModeCount, prefsKnownCount),
        largeTextPct: pct(largeTextCount, profileKnownCount),
      },
    },
    recentActivity: recentActivity.slice(0, 16),
    hourlySeries,
    backend: manifest
      ? {
          stationCount: Number(manifest.stationCount || 0),
          tileCount: Number(manifest.tileCount || 0),
          freshnessLagMinutes,
          lastSyncErrors: Number(manifest.lastSync?.errors || 0),
          lastSyncedAt: manifest.lastSyncedAt || null,
          r2ProjectedPct: manifest.r2WriteBudget?.projectedPctOfFree ?? null,
        }
      : null,
  };

  if (cache) {
    await cache.put(
      cacheUrl,
      new Response(JSON.stringify(payload), {
        headers: { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=60' },
      })
    );
  }
  return payload;
}
