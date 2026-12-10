// Server-driven runtime configuration fetched from GET /v1/config with instant local defaults.
// Allows tuning cache TTLs, timeouts, freshness policy, feature flags, memberships, links,
// and zero-cost worker failover (*.antmannacho.workers.dev) without a new App Store build.

const STORAGE_KEY = '@fuelup_remote_config_v1';
const REFRESH_MIN_INTERVAL_MS = 5 * 60 * 1000;
const ALLOWED_WORKERS_HOST_RE = /^https:\/\/[a-z0-9-]+\.antmannacho\.workers\.dev$/i;

const DEFAULT_REMOTE_CONFIG = {
    version: 1,
    apiBaseUrl: null,
    cache: {
        stationTtlMs: 10 * 60 * 1000,
        areaTtlMs: 60 * 60 * 1000,
        trendsSnapshotReuseMs: 5 * 60 * 1000,
    },
    timeouts: {
        defaultMs: 15_000,
        mapMs: 20_000,
        nationalMs: 20_000,
        researchMs: 20_000,
    },
    search: {
        defaultRadiusMiles: 10,
        minRadiusMiles: 2,
        maxRadiusMiles: 15,
    },
    prices: {
        maxAgeHours: 24,
        allowedProviders: null,
        trustServerFiltering: true,
    },
    trends: {
        preferServerSeries: true,
        allowedProviders: null,
    },
    features: {
        drivingAlertsEnabled: false,
        liveActivitiesEnabled: false,
        maintenanceBanner: null,
    },
    memberships: {
        catalog: [
            { id: 'costco', label: 'Costco', patterns: ['^costco(?:\\s|$)'] },
            { id: 'sams', label: 'Sam’s Club', patterns: ['^sams\\s+club(?:\\s|$)'] },
            { id: 'bjs', label: 'BJ’s Wholesale Club', patterns: ['^bjs(?:\\s+(?:wholesale(?:\\s+club)?|gas|fuel))?$'] },
            { id: 'walmart-plus', label: 'Walmart+', detail: 'Includes Sam’s Club gas access', grants: ['sams'] },
        ],
    },
    links: {
        supportUrl: 'https://sites.google.com/view/fuel-up-gas/support',
        privacyPolicyUrl: 'https://sites.google.com/view/fuel-up-gas/home',
        appStoreReviewUrl: 'itms-apps://apps.apple.com/app/id6759831421?action=write-review',
    },
    reviewPrompt: {
        configVersion: 1,
        enabled: true,
        minScore: 70,
        minDistinctDays: 2,
        minDistinctDaysHabit: 3,
        minHoursSinceInstall: 24,
        minGoAwayMinutes: 12,
        minHoursAfterGoForReturn: 0.5,
        minMinutesAfterCorridor: 30,
        cooldownDaysFirst: 45,
        cooldownDaysSecond: 90,
        maxPromptsPerYear: 3,
        onePromptPerVersion: true,
        crashVetoDays: 14,
        bounceVetoDays: 14,
        errorVetoDays: 7,
        emptyVetoDays: 7,
        manualRefreshVetoDays: 7,
        maxLoadMs: 2500,
        idealLoadMs: 1500,
        minStations: 4,
        minStationsHabit: 6,
        minSpreadCents: 25,
        maxDrivingSpeedMph: 10,
        settleDelayMs: 3500,
        alertDwellMinMs: 8000,
        weights: {
            completedGoTrip: 45,
            priceAlertOpened: 35,
            highwayCorridor: 25,
            distinctDay: 15,
            distinctDayCap: 45,
            priceAlertsEnabled: 15,
            trendsViewed: 10,
            customizedPreferences: 10,
        },
        tiersEnabled: {
            postGoReturn: true,
            priceAlertValue: true,
            highSpreadHabit: true,
            postCorridorReturn: true,
        },
    },
};

function mergeConfig(base, override) {
    if (!override || typeof override !== 'object' || Array.isArray(override)) return base;
    const out = { ...base };
    for (const [key, value] of Object.entries(override)) {
        if (value === undefined) continue;
        if (
            value &&
            typeof value === 'object' &&
            !Array.isArray(value) &&
            base[key] &&
            typeof base[key] === 'object' &&
            !Array.isArray(base[key])
        ) {
            out[key] = mergeConfig(base[key], value);
        } else {
            out[key] = value;
        }
    }
    return out;
}

function sanitizeApiBaseUrl(value) {
    const trimmed = String(value || '').trim().replace(/\/+$/, '');
    if (!trimmed) return null;
    return ALLOWED_WORKERS_HOST_RE.test(trimmed) ? trimmed : null;
}

let currentConfig = DEFAULT_REMOTE_CONFIG;
let lastFetchedAtMs = 0;
let inflightRefresh = null;
let hasHydratedStorage = false;
const listeners = new Set();

function publish() {
    listeners.forEach((listener) => {
        try { listener(currentConfig); } catch { /* ignore subscriber errors */ }
    });
}

function applyRemoteConfig(override) {
    if (!override || typeof override !== 'object') return currentConfig;
    const merged = mergeConfig(DEFAULT_REMOTE_CONFIG, override);
    merged.apiBaseUrl = sanitizeApiBaseUrl(merged.apiBaseUrl);
    currentConfig = merged;
    publish();
    return currentConfig;
}

function getRemoteConfig() {
    return currentConfig;
}

function resetRemoteConfig() {
    currentConfig = DEFAULT_REMOTE_CONFIG;
    lastFetchedAtMs = 0;
    inflightRefresh = null;
    hasHydratedStorage = false;
    publish();
}

function subscribeRemoteConfig(listener) {
    listeners.add(listener);
    return () => listeners.delete(listener);
}

function getAsyncStorage() {
    try {
        const mod = require('@react-native-async-storage/async-storage');
        return mod?.default || mod || null;
    } catch {
        return null;
    }
}

async function loadCachedRemoteConfig() {
    if (hasHydratedStorage) return currentConfig;
    hasHydratedStorage = true;
    const storage = getAsyncStorage();
    if (!storage || typeof storage.getItem !== 'function') return currentConfig;
    try {
        const raw = await storage.getItem(STORAGE_KEY);
        if (raw) {
            const parsed = JSON.parse(raw);
            applyRemoteConfig(parsed);
        }
    } catch { /* ignore corrupted cache */ }
    return currentConfig;
}

async function refreshRemoteConfig({ baseUrl, force = false, fetchImpl = globalThis.fetch } = {}) {
    await loadCachedRemoteConfig();
    if (!force && Date.now() - lastFetchedAtMs < REFRESH_MIN_INTERVAL_MS) {
        return currentConfig;
    }
    if (inflightRefresh && !force) return inflightRefresh;
    if (typeof fetchImpl !== 'function' || !baseUrl) return currentConfig;

    const url = `${String(baseUrl).replace(/\/+$/, '')}/v1/config`;
    inflightRefresh = (async () => {
        try {
            const response = await fetchImpl(url, {
                method: 'GET',
                headers: { Accept: 'application/json' },
            });
            if (!response || !response.ok) return currentConfig;
            const data = await response.json();
            if (data && typeof data === 'object' && !Array.isArray(data)) {
                lastFetchedAtMs = Date.now();
                applyRemoteConfig(data);
                const storage = getAsyncStorage();
                if (storage && typeof storage.setItem === 'function') {
                    await storage.setItem(STORAGE_KEY, JSON.stringify(data)).catch(() => {});
                }
            }
        } catch {
            // Keep defaults / cached config if offline.
        } finally {
            inflightRefresh = null;
        }
        return currentConfig;
    })();
    return inflightRefresh;
}

function getPriceMaxAgeMs() {
    const hours = Number(currentConfig?.prices?.maxAgeHours);
    return Number.isFinite(hours) && hours > 0 ? hours * 60 * 60 * 1000 : 24 * 60 * 60 * 1000;
}

module.exports = {
    DEFAULT_REMOTE_CONFIG,
    getRemoteConfig,
    applyRemoteConfig,
    resetRemoteConfig,
    subscribeRemoteConfig,
    loadCachedRemoteConfig,
    refreshRemoteConfig,
    getPriceMaxAgeMs,
    sanitizeApiBaseUrl,
};
