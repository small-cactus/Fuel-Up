const { sanitizeStationQuotesForFuelType } = require('./stationData');
const { visibleReportedQuote } = require('./reportedPrices');
const { invokeGasPrices, rememberBundledLocalHistory, rememberBundledLocalTrends } = require('../../lib/cloudflareApi');
const { getRemoteConfig, getPriceMaxAgeMs } = require('../../lib/remoteConfig');

function isAllowedQuoteProvider(providerId) {
    const id = String(providerId || '').trim().toLowerCase();
    if (!id || id === 'estimate' || id === 'predicted') return false;
    const allowlist = getRemoteConfig()?.prices?.allowedProviders;
    if (Array.isArray(allowlist) && allowlist.length > 0) {
        return allowlist.includes(id);
    }
    return true;
}

function acceptServerQuote(quote, serverMaxAgeMs) {
    if (!quote) return null;
    const trustServer = getRemoteConfig()?.prices?.trustServerFiltering !== false;
    const effectiveMaxAgeMs = Number.isFinite(serverMaxAgeMs) && serverMaxAgeMs > 0
        ? serverMaxAgeMs
        : getPriceMaxAgeMs();
    // When server specifies a non-default freshness window (e.g. 36h/48h in config/v1.json),
    // honor the server window instead of dropping quotes at a hardcoded 24h client cutoff.
    if (trustServer && effectiveMaxAgeMs !== 24 * 60 * 60 * 1000) {
        const posted = Date.parse(quote.updatedAt || '');
        const now = Date.now();
        const fresh = quote?.providerTier === 'station' && !quote.isEstimated &&
            !quote.validation?.usedPrediction && !quote.validationByFuelType?.[quote.fuelType]?.usedPrediction &&
            Number.isFinite(quote.price) && quote.price > 0 &&
            Number.isFinite(posted) && posted <= now && now - posted <= effectiveMaxAgeMs;
        if (fresh) return quote;
    }
    return visibleReportedQuote(quote);
}

function expandBundledLocalHistory(localHistoryByStation, quotes, fuelType) {
    if (!localHistoryByStation || typeof localHistoryByStation !== 'object') return null;
    const byId = new Map(quotes.map(q => [String(q.stationId), q]));
    const rows = [];
    for (const [stationId, points] of Object.entries(localHistoryByStation)) {
        if (!Array.isArray(points)) continue;
        const quote = byId.get(String(stationId));
        for (const pt of points) {
            if (!Array.isArray(pt) || pt.length < 3) continue;
            rows.push({
                station_id: String(stationId),
                station_name: quote?.stationName || '',
                latitude: quote?.latitude ?? null,
                longitude: quote?.longitude ?? null,
                provider_id: quote?.providerId || 'gasbuddy',
                fuel_type: fuelType,
                price: Number(pt[0]),
                created_at: pt[1],
                updated_at_source: pt[2],
            });
        }
    }
    return rows;
}

function emitFetchTelemetry(kind, fields) {
    try {
        const mod = require('../../lib/installationTelemetry');
        const fn = mod?.trackInstallationEvent || mod?.default?.trackInstallationEvent;
        if (typeof fn === 'function') void fn(kind, fields);
    } catch { /* Non-fatal in Node unit test environments without native modules. */ }
}

async function fetchGasBuddyQuote({ latitude, longitude, radiusMiles, fuelType, requiresE85 = false, config, forceLive }) {
    const startedMs = Date.now();
    const debugEntry = {
        providerId: 'gasbuddy', providerTier: 'station', enabled: true,
        quoteReturned: false, failureCategory: null, requests: [], summary: {}, error: null,
    };
    try {
        const result = await invokeGasPrices({
            latitude, longitude, radiusMiles, fuelType, requiresE85,
            ...(forceLive ? { forceRefresh: true } : {}),
        });
        if (result.error) throw result.error;
        const data = result.data;
        if (data?.version !== 1 || !Array.isArray(data.quotes)) throw new Error('Invalid gas-prices response.');
        const serverMaxAgeMs = Number(data?.summary?.priceMaxAgeMs);
        const quotes = sanitizeStationQuotesForFuelType(
            data.quotes
                .filter(q => isAllowedQuoteProvider(q?.providerId))
                .map(q => acceptServerQuote(q, serverMaxAgeMs))
                .filter(Boolean),
            fuelType
        );
        // Hydrate bundled 7-day local history AND server-computed localTrends so Trends loads instantly.
        const queryKey = { latitude, longitude, radiusMiles, fuelType, requiresE85 };
        const bundledRows = expandBundledLocalHistory(data.localHistoryByStation, quotes, fuelType);
        if (bundledRows) {
            rememberBundledLocalHistory(queryKey, bundledRows);
        }
        if (data.localTrends && typeof data.localTrends === 'object') {
            rememberBundledLocalTrends(queryKey, data.localTrends);
        }
        debugEntry.summary = { ...data.summary, source: data.source, totalQuoteCount: quotes.length };
        debugEntry.quoteReturned = quotes.length > 0;
        debugEntry.requests.push({
            step: 'gas-prices', url: 'cloudflare://v1/gas-prices', status: 200,
            output: { source: data.source, count: quotes.length }, error: null,
        });
        if (!quotes.length) {
            debugEntry.error = 'No nearby GasBuddy prices are available.';
            debugEntry.failureCategory = data.summary?.resultCount === 0 ? 'location' : 'price';
        }
        const { incrementApiStat } = require('../../lib/devCounter');
        incrementApiStat(data.source === 'live' ? 'gasbuddy' : 'supabase');
        const rawCount = Array.isArray(data.quotes) ? data.quotes.length : 0;
        const staleDropped = Math.max(0, rawCount - quotes.length);
        emitFetchTelemetry('api_fetch_summary', {
            endpoint: 'gas_prices',
            cacheTier: String(data.source || 'r2_tile').slice(0, 40),
            durationMs: Math.max(0, Date.now() - startedMs),
            statusCode: 200,
            timedOut: false,
            stationCount: rawCount,
            pricedCount: quotes.length,
            staleDroppedCount: staleDropped,
            fuelGrade: String(fuelType || 'regular'),
            radiusMiles: Number(radiusMiles) || 10,
        });
        return { debugEntry, quotes };
    } catch (error) {
        const msg = error?.message || 'Gas price service unavailable.';
        const timedOut = /timeout|timed out|abort/i.test(msg);
        emitFetchTelemetry('api_fetch_summary', {
            endpoint: 'gas_prices',
            cacheTier: 'error',
            durationMs: Math.max(0, Date.now() - startedMs),
            statusCode: Number(error?.status) || 0,
            timedOut,
            stationCount: 0,
            pricedCount: 0,
            errorCode: String(error?.code || (timedOut ? 'TIMEOUT' : 'FETCH_ERROR')).slice(0, 80),
            fuelGrade: String(fuelType || 'regular'),
            radiusMiles: Number(radiusMiles) || 10,
        });
        debugEntry.error = msg;
        debugEntry.failureCategory = 'network';
        return { debugEntry, quotes: [] };
    }
}
async function fetchCorridorGasPrices({ points, bufferMiles = 3.5, fuelType = 'regular', requiresE85 = false }) {
    try {
        const result = await invokeGasPrices({
            scope: 'corridor',
            points,
            bufferMiles,
            fuelType,
            requiresE85,
        });
        if (result.error) throw result.error;
        const data = result.data;
        if (data?.version !== 1 || !Array.isArray(data.quotes)) {
            return { quotes: [], summary: null };
        }
        const serverMaxAgeMs = Number(data?.summary?.priceMaxAgeMs);
        const quotes = sanitizeStationQuotesForFuelType(
            data.quotes
                .filter(q => isAllowedQuoteProvider(q?.providerId))
                .map(q => acceptServerQuote(q, serverMaxAgeMs))
                .filter(Boolean),
            fuelType
        );
        return { quotes, summary: data.summary || null };
    } catch {
        return { quotes: [], summary: null };
    }
}

module.exports = { fetchGasBuddyQuote, fetchCorridorGasPrices };
