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

async function fetchGasBuddyQuote({ latitude, longitude, radiusMiles, fuelType, requiresE85 = false, config, forceLive }) {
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
        return { debugEntry, quotes };
    } catch (error) {
        debugEntry.error = error?.message || 'Gas price service unavailable.';
        debugEntry.failureCategory = 'network';
        return { debugEntry, quotes: [] };
    }
}
module.exports = { fetchGasBuddyQuote };
