// Fuel Up Cloudflare Workers + R2 Alpha API entry point.
import { ServiceError } from '../../../supabase/functions/_shared/gasPrices.mjs';
import { handleIngestBatch, handleLocalHistory, handleNational, handleNearby, handleStats, handleSyncComplete } from './serving.mjs';

const BASE_HEADERS = {
  'Content-Type': 'application/json',
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, apikey, content-type, x-client-info, x-region, x-fuel-ingest-key',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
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

    if (request.method === 'GET' && (url.pathname === '/health' || url.pathname === '/')) {
      const manifestObj = env.FUEL_TILES ? await env.FUEL_TILES.get('manifest.json') : null;
      const manifest = manifestObj ? await manifestObj.json() : null;
      return jsonResponse({
        ok: true,
        service: 'fuel-up-api-alpha',
        runtime: 'cloudflare-workers-r2',
        liveRefreshEnabled: String(env.LIVE_REFRESH_ENABLED || 'false') === 'true',
        manifest,
      });
    }

    if (request.method === 'GET' && url.pathname === '/stats') {
      const stats = await handleStats({ env });
      return jsonResponse(stats, { cacheControl: 'no-store' });
    }

    if (request.method === 'PUT' && url.pathname.startsWith('/internal/r2/')) {
      const expected = env.INGEST_SECRET;
      const provided = request.headers.get('x-fuel-ingest-key') || '';
      if (!expected || !timingSafeEqual(provided, expected)) {
        return jsonResponse({ error: 'UNAUTHORIZED' }, { status: 401 });
      }
      const key = url.pathname.slice('/internal/r2/'.length);
      const allowed =
        key === 'manifest.json' ||
        /^tiles\/v1\/-?\d+\/-?\d+\.json\.gz$/.test(key) ||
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
      return jsonResponse({ ok: true, key, bytes: bytes.byteLength });
    }

    if (request.method !== 'POST') {
      return jsonResponse({ error: 'METHOD_NOT_ALLOWED' }, { status: 405 });
    }

    try {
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

      if (url.pathname === '/internal/ingest-batch') {
        const expected = env.INGEST_SECRET;
        const provided = request.headers.get('x-fuel-ingest-key') || '';
        if (!expected || !timingSafeEqual(provided, expected)) {
          return jsonResponse({ error: 'UNAUTHORIZED' }, { status: 401 });
        }
        const body = await request.json();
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
      if (raw.length > 2048) throw new ServiceError('INVALID_INPUT', 400);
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
      } else {
        result = await handleNearby({ input, env, ctx, cache });
        cacheControl = input?.forceRefresh ? 'no-store' : 'private, max-age=60';
      }
      const elapsedMs = Math.round(performance.now() - started);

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
          extraHeaders: status === 503 ? { 'Retry-After': '2' } : {},
        }
      );
    }
  },
};
