// Fuel Up Cloudflare Workers + R2 Alpha API entry point (full backend pivot).
import { ServiceError } from '../../../supabase/functions/_shared/gasPrices.mjs';
import {
  handleCorridor,
  handleIngestBatch,
  handleLocalHistory,
  handleNational,
  handleNearby,
  handleStats,
  handleSyncComplete,
} from './serving.mjs';
import {
  handleAlertOpensLookup,
  handleDrivingResearch,
  handleInstallCount,
  handleInstallationTelemetry,
  handleMemberships,
  handlePushToken,
  handleTelemetryDashboard,
} from './appEndpoints.mjs';
import { COUNTER_HTML } from './counterHtml.mjs';
import {
  clearSessionCookieHeader,
  createSessionCookieHeader,
  isDashboardAuthorized,
  renderLoginHtml,
  verifyDashboardSecret,
} from './dashboardAuth.mjs';
import { clearRuntimeConfigCache, handleConfig, handleUnifiedHealth } from './config.mjs';
import { gunzipJson } from './tiles.mjs';

const BASE_HEADERS = {
  'Content-Type': 'application/json',
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers':
    'authorization, apikey, content-type, x-client-info, x-region, x-fuel-ingest-key, x-installation-token, x-research-token, x-dashboard-key',
  'Access-Control-Allow-Methods': 'GET, POST, PUT, HEAD, OPTIONS',
};

function jsonResponse(body, { status = 200, cacheControl = 'no-store', extraHeaders = {} } = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      ...BASE_HEADERS,
      'Cache-Control': cacheControl,
      ...extraHeaders,
    },
  });
}

function timingSafeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

export default {
  async fetch(request, env, ctx) {
    if (request.method === 'OPTIONS') {
      return new Response(null, { headers: BASE_HEADERS });
    }

    const url = new URL(request.url);
    const cache = typeof caches !== 'undefined' ? caches.default : null;

    try {
      // Health & operational stats
      if ((request.method === 'GET' || request.method === 'HEAD') && (url.pathname === '/health' || url.pathname === '/')) {
        const manifestObj = env.FUEL_TILES ? await env.FUEL_TILES.get('manifest.json') : null;
        const manifest = manifestObj ? await manifestObj.json() : null;
        return jsonResponse({
          ok: true,
          service: 'fuel-up-api-alpha',
          runtime: 'cloudflare-workers-r2',
          tileDegrees: 1.0,
          liveRefreshEnabled: String(env.LIVE_REFRESH_ENABLED || 'false') === 'true',
          manifest,
        });
      }

      if (request.method === 'GET' && url.pathname === '/stats') {
        const stats = await handleStats({ env });
        return jsonResponse(stats, { cacheControl: 'no-store' });
      }

      // Private install counter & analytics dashboard (requires DASHBOARD_SECRET via cookie or Bearer header)
      if (request.method === 'POST' && url.pathname === '/dashboard/auth') {
        const contentType = request.headers.get('content-type') || '';
        let key = '';
        if (contentType.includes('application/json')) {
          const body = await request.json().catch(() => ({}));
          key = String(body?.key || '');
        } else {
          const form = await request.formData().catch(() => null);
          key = String(form?.get('key') || '');
        }
        const isSecure = url.protocol === 'https:';
        if (!verifyDashboardSecret(key, env)) {
          return new Response(renderLoginHtml({ error: true }), {
            status: 401,
            headers: {
              'Content-Type': 'text/html; charset=utf-8',
              'Cache-Control': 'private, no-store',
              'X-Robots-Tag': 'noindex, nofollow',
            },
          });
        }
        const cookie = await createSessionCookieHeader(String(env.DASHBOARD_SECRET).trim(), { secure: isSecure });
        return new Response(null, {
          status: 302,
          headers: {
            Location: '/dashboard',
            'Set-Cookie': cookie,
            'Cache-Control': 'private, no-store',
            'X-Robots-Tag': 'noindex, nofollow',
          },
        });
      }

      if (request.method === 'POST' && url.pathname === '/dashboard/logout') {
        const isSecure = url.protocol === 'https:';
        return new Response(null, {
          status: 302,
          headers: {
            Location: '/dashboard',
            'Set-Cookie': clearSessionCookieHeader({ secure: isSecure }),
            'Cache-Control': 'private, no-store',
            'X-Robots-Tag': 'noindex, nofollow',
          },
        });
      }

      if (request.method === 'GET' && url.pathname === '/v1/install-count') {
        if (!(await isDashboardAuthorized(request, env))) {
          return jsonResponse(
            { error: 'UNAUTHORIZED' },
            { status: 401, cacheControl: 'private, no-store', extraHeaders: { 'X-Robots-Tag': 'noindex, nofollow' } }
          );
        }
        const counter = await handleInstallCount({ env, cache });
        return jsonResponse(counter, {
          cacheControl: 'private, no-store',
          extraHeaders: { 'X-Robots-Tag': 'noindex, nofollow' },
        });
      }

      if (request.method === 'GET' && url.pathname === '/v1/dashboard') {
        if (!(await isDashboardAuthorized(request, env))) {
          return jsonResponse(
            { error: 'UNAUTHORIZED' },
            { status: 401, cacheControl: 'private, no-store', extraHeaders: { 'X-Robots-Tag': 'noindex, nofollow' } }
          );
        }
        const dashboard = await handleTelemetryDashboard({ env, cache });
        return jsonResponse(dashboard, {
          cacheControl: 'private, no-store',
          extraHeaders: { 'X-Robots-Tag': 'noindex, nofollow' },
        });
      }

      if (
        request.method === 'GET' &&
        (url.pathname === '/counter' ||
          url.pathname === '/counter/' ||
          url.pathname === '/dashboard' ||
          url.pathname === '/dashboard/')
      ) {
        const queryKey = url.searchParams.get('key');
        const isSecure = url.protocol === 'https:';
        if (queryKey && verifyDashboardSecret(queryKey, env)) {
          const cookie = await createSessionCookieHeader(String(env.DASHBOARD_SECRET).trim(), { secure: isSecure });
          return new Response(null, {
            status: 302,
            headers: {
              Location: '/dashboard',
              'Set-Cookie': cookie,
              'Cache-Control': 'private, no-store',
              'X-Robots-Tag': 'noindex, nofollow',
            },
          });
        }
        if (!(await isDashboardAuthorized(request, env))) {
          return new Response(renderLoginHtml({ error: false }), {
            status: 401,
            headers: {
              'Content-Type': 'text/html; charset=utf-8',
              'Cache-Control': 'private, no-store',
              'X-Robots-Tag': 'noindex, nofollow',
            },
          });
        }
        return new Response(COUNTER_HTML, {
          status: 200,
          headers: {
            'Content-Type': 'text/html; charset=utf-8',
            'Cache-Control': 'private, no-store',
            'X-Robots-Tag': 'noindex, nofollow',
          },
        });
      }

      // Unified single-request service health check
      if ((request.method === 'GET' || request.method === 'HEAD') && url.pathname === '/v1/health') {
        const health = await handleUnifiedHealth({ env, cache });
        return jsonResponse(health, { cacheControl: 'no-store' });
      }

      // Server-driven runtime app configuration (overridable via R2 config/v1.json)
      if (request.method === 'GET' && url.pathname === '/v1/config') {
        const config = await handleConfig({ env, cache });
        return jsonResponse(config, { cacheControl: 'public, max-age=300' });
      }

      // Health check aliases compatible with serviceChecks.js
      if (
        (request.method === 'HEAD' || request.method === 'GET') &&
        (url.pathname === '/rest/v1/station_prices' ||
          url.pathname === '/rest/v1/push_tokens' ||
          url.pathname === '/auth/v1/health')
      ) {
        return jsonResponse({ ok: true }, { cacheControl: 'no-store' });
      }

      // Memberships by US state (GET /v1/memberships, POST /v1/memberships, or RPC alias)
      if (url.pathname === '/v1/memberships' || url.pathname === '/rest/v1/rpc/fuel_memberships_for_state') {
        const body = request.method === 'POST' ? await request.json().catch(() => ({})) : null;
        const state = request.method === 'GET' ? url.searchParams.get('state') : body?.state ?? body?.p_state;
        const res = await handleMemberships({ state, env, cache });
        return jsonResponse(url.pathname.includes('/rpc/') ? res.ids : res, {
          cacheControl: 'public, max-age=86400',
        });
      }

      // Driving research (health + actions)
      if (
        url.pathname === '/functions/v1/driving-research/health' ||
        url.pathname === '/v1/driving-research/health' ||
        url.pathname === '/functions/v1/driving-research' ||
        url.pathname === '/v1/driving-research'
      ) {
        const res = await handleDrivingResearch({ request, env, cache });
        return jsonResponse(res, { cacheControl: 'no-store' });
      }

      // Installation telemetry + price watches + push device registration
      if (
        request.method === 'POST' &&
        (url.pathname === '/functions/v1/installation-telemetry' || url.pathname === '/v1/installation-telemetry')
      ) {
        const res = await handleInstallationTelemetry({ request, env });
        return jsonResponse(res, { cacheControl: 'no-store' });
      }

      // Legacy push token registration
      if (request.method === 'POST' && url.pathname === '/v1/push-tokens') {
        const body = await request.json().catch(() => ({}));
        const res = await handlePushToken({ body, env });
        return jsonResponse(res, { cacheControl: 'no-store' });
      }

      // Authenticated R2 bulk upload endpoint
      if (request.method === 'PUT' && url.pathname.startsWith('/internal/r2/')) {
        const expected = env.INGEST_SECRET;
        const provided = request.headers.get('x-fuel-ingest-key') || '';
        if (!expected || !timingSafeEqual(provided, expected)) {
          return jsonResponse({ error: 'UNAUTHORIZED' }, { status: 401 });
        }
        const key = url.pathname.slice('/internal/r2/'.length);
        const allowed =
          key === 'manifest.json' ||
          key === 'config/v1.json' ||
          key === 'memberships/v1/by-state.json' ||
          /^tiles\/v[12]\/-?\d+\/-?\d+\.json\.gz$/.test(key) ||
          /^national\/v1\/[a-z0-9]+-(all|e85)\.json$/.test(key);
        if (!allowed) {
          return jsonResponse({ error: 'INVALID_KEY' }, { status: 400 });
        }
        const bytes = await request.arrayBuffer();
        const isGz = key.endsWith('.gz');
        await env.FUEL_TILES.put(key, bytes, {
          httpMetadata: {
            contentType: 'application/json',
            ...(isGz ? { contentEncoding: 'gzip' } : {}),
            cacheControl: 'public, max-age=300',
          },
        });
        if (cache) {
          await cache.delete(`https://fuel-up-tiles.local/${key}`);
        }
        if (key === 'config/v1.json') {
          clearRuntimeConfigCache();
        }
        return jsonResponse({ ok: true, key, bytes: bytes.byteLength });
      }

      if (request.method !== 'POST') {
        return jsonResponse({ error: 'METHOD_NOT_ALLOWED' }, { status: 405 });
      }

      if (url.pathname === '/internal/sync-complete') {
        const expected = env.INGEST_SECRET;
        const provided = request.headers.get('x-fuel-ingest-key') || '';
        if (!expected || !timingSafeEqual(provided, expected)) {
          return jsonResponse({ error: 'UNAUTHORIZED' }, { status: 401 });
        }
        const body = await request.json();
        const result = await handleSyncComplete({ body, env });
        return jsonResponse(result);
      }

      if (url.pathname === '/internal/alert-opens') {
        const provided = request.headers.get('x-fuel-ingest-key') || '';
        const okPrimary = Boolean(env.ALERT_OPENS_SECRET) && timingSafeEqual(provided, env.ALERT_OPENS_SECRET);
        const okFallback = Boolean(env.INGEST_SECRET) && timingSafeEqual(provided, env.INGEST_SECRET);
        if (!okPrimary && !okFallback) {
          return jsonResponse({ error: 'UNAUTHORIZED' }, { status: 401 });
        }
        const body = await request.json().catch(() => ({}));
        const result = await handleAlertOpensLookup({ body, env });
        return jsonResponse(result);
      }

      if (url.pathname === '/internal/ingest-batch') {
        const expected = env.INGEST_SECRET;
        const provided = request.headers.get('x-fuel-ingest-key') || '';
        if (!expected || !timingSafeEqual(provided, expected)) {
          return jsonResponse({ error: 'UNAUTHORIZED' }, { status: 401 });
        }
        const rawBuf = await request.arrayBuffer();
        const bytes = new Uint8Array(rawBuf);
        const isGz = bytes.byteLength >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b;
        const body = isGz
          ? await gunzipJson(rawBuf)
          : JSON.parse(new TextDecoder().decode(bytes));
        const result = await handleIngestBatch({ body, env, cache });
        return jsonResponse(result);
      }

      if (
        url.pathname !== '/' &&
        url.pathname !== '/v1/gas-prices' &&
        url.pathname !== '/functions/v1/gas-prices'
      ) {
        return jsonResponse({ error: 'NOT_FOUND' }, { status: 404 });
      }

      const raw = await request.text();
      if (raw.length > 8192) throw new ServiceError('INVALID_INPUT', 400);
      let input;
      try {
        input = JSON.parse(raw);
      } catch {
        throw new ServiceError('INVALID_INPUT', 400);
      }

      const started = performance.now();
      let result;
      let cacheControl = 'no-store';
      if (input?.scope === 'national') {
        result = await handleNational({ input, env, cache });
        cacheControl = 'public, max-age=300';
      } else if (input?.scope === 'local-history') {
        result = await handleLocalHistory({ input, env, cache });
        cacheControl = 'private, max-age=300';
      } else if (input?.scope === 'corridor') {
        result = await handleCorridor({ input, env, cache });
        cacheControl = 'private, max-age=60';
      } else {
        result = await handleNearby({ input, env, ctx, cache });
        cacheControl = input?.forceRefresh ? 'no-store' : 'private, max-age=60';
      }
      const elapsedMs = Math.round(performance.now() - started);

      if (env.FUEL_ANALYTICS && typeof env.FUEL_ANALYTICS.writeDataPoint === 'function') {
        const quoteCount = Array.isArray(result?.quotes) ? result.quotes.length : 0;
        env.FUEL_ANALYTICS.writeDataPoint({
          indexes: [String(input?.scope || 'nearby')],
          blobs: [
            'api_gas_prices',
            String(input?.scope || 'nearby'),
            String(input?.fuelType || 'regular'),
            String(result?.source || 'r2'),
            quoteCount === 0 ? 'empty' : 'ok',
          ],
          doubles: [1, elapsedMs, quoteCount, Number(input?.radiusMiles || 0) || 0],
        });
      }

      return jsonResponse(result, {
        cacheControl,
        extraHeaders: { 'X-FuelUp-Edge-Ms': String(elapsedMs) },
      });
    } catch (error) {
      const status = error instanceof ServiceError ? error.status : 500;
      const code = error instanceof ServiceError ? error.code : 'INTERNAL_ERROR';
      return jsonResponse(
        { error: code },
        {
          status,
          extraHeaders: status === 429 ? { 'Retry-After': '30' } : status === 503 ? { 'Retry-After': '2' } : {},
        }
      );
    }
  },
};
