const { sanitizeStationQuotesForFuelType } = require('./stationData');
const { visibleReportedQuote } = require('./reportedPrices');
const { invokeGasPrices, rememberBundledLocalHistory } = require('../../lib/cloudflareApi');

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
                provider_id: 'gasbuddy',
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
        const quotes = sanitizeStationQuotesForFuelType(
            data.quotes
                .filter(q => ['gasbuddy', 'afdc', 'e85prices', 'thorntons'].includes(q.providerId))
                .map(q => visibleReportedQuote(q))
                .filter(Boolean),
            fuelType
        );
        // Hydrate bundled 7-day local history so Trends loads instantly without a second request.
        const bundledRows = expandBundledLocalHistory(data.localHistoryByStation, quotes, fuelType);
        if (bundledRows) {
            rememberBundledLocalHistory({ latitude, longitude, radiusMiles, fuelType, requiresE85 }, bundledRows);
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
