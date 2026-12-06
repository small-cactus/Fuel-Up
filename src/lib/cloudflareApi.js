const DEFAULT_FUEL_API_URL = 'https://fuel-up-api-alpha.antmannacho.workers.dev';
const { getRemoteConfig, refreshRemoteConfig } = require('./remoteConfig');

function getExpoExtra() {
    try {
        const constantsModule = require('expo-constants');
        const constants = constantsModule?.default || constantsModule;
        return (
            constants?.expoConfig?.extra ||
            constants?.manifest2?.extra ||
            constants?.manifest?.extra ||
            {}
        );
    } catch {
        return {};
    }
}

function getBootstrapFuelApiUrl() {
    const extra = getExpoExtra();
    const candidate =
        process.env.EXPO_PUBLIC_FUEL_API_URL ||
        extra?.fuelApi?.url ||
        DEFAULT_FUEL_API_URL;
    return String(candidate || DEFAULT_FUEL_API_URL).trim().replace(/\/+$/, '');
}

function getFuelApiUrl() {
    const remoteOverride = getRemoteConfig()?.apiBaseUrl;
    if (remoteOverride) return remoteOverride;
    return getBootstrapFuelApiUrl();
}

function ensureRemoteConfigFresh() {
    try {
        const { apiTransport } = require('./apiTransport');
        void refreshRemoteConfig({
            baseUrl: getBootstrapFuelApiUrl(),
            fetchImpl: apiTransport?.fetch || globalThis.fetch,
        });
    } catch { /* ignore in minimal test envs */ }
}

// In-memory store for compact 7-day local history AND server-computed localTrends bundled
// in the single nearby response, so Trends hydrates immediately with zero extra round-trip.
const bundledLocalHistory = new Map();
const bundledLocalTrends = new Map();
const MAX_BUNDLED_ENTRIES = 24;

function bundledHistoryKey({ latitude, longitude, radiusMiles, fuelType, requiresE85 = false }) {
    return `${Number(latitude).toFixed(3)}:${Number(longitude).toFixed(3)}:${Number(radiusMiles)}:${fuelType}:${requiresE85 ? 1 : 0}`;
}

function rememberBundledLocalHistory(query, rows) {
    if (!Array.isArray(rows)) return;
    const key = bundledHistoryKey(query);
    if (bundledLocalHistory.size >= MAX_BUNDLED_ENTRIES && !bundledLocalHistory.has(key)) {
        const oldestKey = bundledLocalHistory.keys().next().value;
        if (oldestKey) bundledLocalHistory.delete(oldestKey);
    }
    bundledLocalHistory.set(key, { rows, receivedAt: Date.now() });
}

function getBundledLocalHistory(query, maxAgeMs = 5 * 60 * 1000) {
    const entry = bundledLocalHistory.get(bundledHistoryKey(query));
    if (!entry) return null;
    const age = Date.now() - entry.receivedAt;
    if (age < 0 || age > maxAgeMs) return null;
    return entry.rows;
}

function rememberBundledLocalTrends(query, localTrends) {
    if (!localTrends || typeof localTrends !== 'object') return;
    const key = bundledHistoryKey(query);
    if (bundledLocalTrends.size >= MAX_BUNDLED_ENTRIES && !bundledLocalTrends.has(key)) {
        const oldestKey = bundledLocalTrends.keys().next().value;
        if (oldestKey) bundledLocalTrends.delete(oldestKey);
    }
    bundledLocalTrends.set(key, { localTrends, receivedAt: Date.now() });
}

function getBundledLocalTrends(query, maxAgeMs = 5 * 60 * 1000) {
    const entry = bundledLocalTrends.get(bundledHistoryKey(query));
    if (!entry) return null;
    const age = Date.now() - entry.receivedAt;
    if (age < 0 || age > maxAgeMs) return null;
    return entry.localTrends;
}

function clearBundledLocalHistory() {
    bundledLocalHistory.clear();
    bundledLocalTrends.clear();
}

async function invokeFuelApi(path, body = null, { method = 'POST', signal, serviceId } = {}) {
    ensureRemoteConfigFresh();
    const baseUrl = getFuelApiUrl();
    const url = `${baseUrl}${path.startsWith('/') ? path : `/${path}`}`;
    const init = {
        method,
        headers: { 'Content-Type': 'application/json' },
        ...(signal ? { signal } : {}),
        ...(body != null && method !== 'GET' && method !== 'HEAD' ? { body: JSON.stringify(body) } : {}),
    };
    try {
        const { networkStatus } = require('./networkStatus');
        const { apiTransport } = require('./apiTransport');
        const response = await networkStatus.fetch(url, init, apiTransport.fetch, { serviceId });
        const text = await response.text();
        let data = null;
        try { data = text ? JSON.parse(text) : null; } catch { data = null; }
        if (!response.ok) {
            return {
                data: null,
                error: new Error(data?.error || `HTTP ${response.status}`),
                status: response.status,
            };
        }
        return { data, error: null, status: response.status };
    } catch (error) {
        return { data: null, error, status: 0 };
    }
}

async function invokeGasPrices(body, { signal } = {}) {
    // Allow existing unit tests that stub src/lib/supabase.js in require.cache to intercept cleanly.
    try {
        const supaMod = require('./supabase');
        if (supaMod && !supaMod.isRealSupabaseModule && typeof supaMod.supabase?.functions?.invoke === 'function') {
            return await supaMod.supabase.functions.invoke('gas-prices', { body, region: 'us-east-2', signal });
        }
    } catch { /* ignore */ }
    return invokeFuelApi('/v1/gas-prices', body, { method: 'POST', signal, serviceId: 'prices' });
}

module.exports = {
    DEFAULT_FUEL_API_URL,
    getBootstrapFuelApiUrl,
    getFuelApiUrl,
    ensureRemoteConfigFresh,
    invokeFuelApi,
    invokeGasPrices,
    rememberBundledLocalHistory,
    getBundledLocalHistory,
    rememberBundledLocalTrends,
    getBundledLocalTrends,
    clearBundledLocalHistory,
};
