const { getRemoteConfig } = require('../../lib/remoteConfig');
const DEFAULT_RADIUS_MILES = 10;
const DEFAULT_LIMIT = 24;
const DEFAULT_FUEL_TYPE = 'regular';
const STATION_CACHE_TTL_MS = 10 * 60 * 1000;
const AREA_CACHE_TTL_MS = 60 * 60 * 1000;
const { MAP_API_TIMEOUT_MS: REQUEST_TIMEOUT_MS } = require('../../lib/apiTimeouts');

function positiveNumber(value, fallback) {
    const n = Number(value);
    return Number.isFinite(n) && n > 0 ? n : fallback;
}

function getFuelServiceConfig() {
    const remote = getRemoteConfig();
    return {
        defaultFuelType: DEFAULT_FUEL_TYPE,
        defaultLimit: DEFAULT_LIMIT,
        defaultRadiusMiles: positiveNumber(remote?.search?.defaultRadiusMiles, DEFAULT_RADIUS_MILES),
        requestTimeoutMs: positiveNumber(remote?.timeouts?.mapMs, REQUEST_TIMEOUT_MS),
        stationCacheTtlMs: positiveNumber(remote?.cache?.stationTtlMs, STATION_CACHE_TTL_MS),
        areaCacheTtlMs: positiveNumber(remote?.cache?.areaTtlMs, AREA_CACHE_TTL_MS),
    };
}

module.exports = { getFuelServiceConfig };
