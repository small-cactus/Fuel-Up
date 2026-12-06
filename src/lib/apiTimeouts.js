// The fallback and its UI share one deadline; the overlay has no error timer.
const { getRemoteConfig } = require('./remoteConfig');

const NATIONAL_API_TIMEOUT_MS = 20_000;
const MAP_API_TIMEOUT_MS = NATIONAL_API_TIMEOUT_MS;
const DEFAULT_API_TIMEOUT_MS = 15_000;

function positiveMs(value, fallback) {
    const n = Number(value);
    return Number.isFinite(n) && n >= 1000 ? n : fallback;
}

function apiRequestTimeout(input, init) {
    const timeouts = getRemoteConfig()?.timeouts || {};
    const defaultMs = positiveMs(timeouts.defaultMs, DEFAULT_API_TIMEOUT_MS);
    const mapMs = positiveMs(timeouts.mapMs, MAP_API_TIMEOUT_MS);
    const nationalMs = positiveMs(timeouts.nationalMs, NATIONAL_API_TIMEOUT_MS);
    const researchMs = positiveMs(timeouts.researchMs, 20_000);
    const url = String(input?.url || input);
    if (url.includes('/functions/v1/gas-prices') || url.includes('/v1/gas-prices')) {
        let body;
        try { body = JSON.parse(init?.body || '{}'); } catch { /* Local request default. */ }
        return body?.scope === 'national' ? nationalMs : mapMs;
    }
    if (url.includes('/functions/v1/driving-research') || url.includes('/v1/driving-research')) return researchMs;
    return defaultMs;
}
module.exports = { MAP_API_TIMEOUT_MS, NATIONAL_API_TIMEOUT_MS, DEFAULT_API_TIMEOUT_MS, apiRequestTimeout };
