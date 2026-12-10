// Server-driven runtime configuration & unified health check for Fuel Up.
// Override any field on the fly by uploading `config/v1.json` to R2 (PUT /internal/r2/config/v1.json).

const CONFIG_KEY = 'config/v1.json';
const CONFIG_EDGE_CACHE_SECONDS = 300;
const ISOLATE_CONFIG_TTL_MS = 60 * 1000;
const CACHE_PREFIX = 'https://fuel-up-tiles.local/';

let isolateConfigEntry = null;

export function clearRuntimeConfigCache() {
  isolateConfigEntry = null;
}

export const DEFAULT_RUNTIME_CONFIG = {
  version: 1,
  // Optional zero-cost worker migration (client restricts to *.antmannacho.workers.dev).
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
    // null means accept all server-returned non-estimate providers.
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
    liveRefreshEnabled: null,
    maintenanceBanner: null,
  },
  telemetry: {
    flushIntervalSeconds: 15,
    maxEventsPerMinute: 120,
  },
  experiments: ['zoom_overview_all_focus_6k', 'radius_10_12'],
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
  for (const [k, v] of Object.entries(override)) {
    if (v === undefined) continue;
    if (v && typeof v === 'object' && !Array.isArray(v) && base[k] && typeof base[k] === 'object' && !Array.isArray(base[k])) {
      out[k] = mergeConfig(base[k], v);
    } else {
      out[k] = v;
    }
  }
  return out;
}

export async function loadRuntimeConfig({ env, cache = null }) {
  if (cache && isolateConfigEntry && Date.now() - isolateConfigEntry.storedAt <= ISOLATE_CONFIG_TTL_MS) {
    return isolateConfigEntry.config;
  }
  const cacheUrl = `${CACHE_PREFIX}${CONFIG_KEY}`;
  let override = null;
  if (cache) {
    const hit = await cache.match(cacheUrl);
    if (hit) {
      override = await hit.json().catch(() => null);
    }
  }
  if (override === null && env?.FUEL_TILES) {
    const obj = await env.FUEL_TILES.get(CONFIG_KEY);
    override = obj ? await obj.json().catch(() => ({})) : {};
    if (cache) {
      await cache.put(
        cacheUrl,
        new Response(JSON.stringify(override), {
          headers: { 'Content-Type': 'application/json', 'Cache-Control': `public, max-age=${CONFIG_EDGE_CACHE_SECONDS}` },
        })
      );
    }
  }
  const merged = mergeConfig(DEFAULT_RUNTIME_CONFIG, override);
  if (cache) {
    isolateConfigEntry = { config: merged, storedAt: Date.now() };
  }
  return merged;
}

export async function handleConfig({ env, cache = null }) {
  const cfg = await loadRuntimeConfig({ env, cache });
  const { healthOverrides: _ignored, ...publicConfig } = cfg;
  return publicConfig;
}

async function r2KeyExists(bucket, key) {
  if (!bucket) return false;
  if (typeof bucket.head === 'function') {
    return Boolean(await bucket.head(key));
  }
  return Boolean(await bucket.get(key));
}

export async function handleUnifiedHealth({ env, cache = null }) {
  const cfg = await loadRuntimeConfig({ env, cache });
  const overrides = cfg?.healthOverrides && typeof cfg.healthOverrides === 'object' ? cfg.healthOverrides : {};

  let manifestOk = false;
  let membershipsOk = false;
  try {
    [manifestOk, membershipsOk] = await Promise.all([
      r2KeyExists(env?.FUEL_TILES, 'manifest.json'),
      r2KeyExists(env?.FUEL_TILES, 'memberships/v1/by-state.json'),
    ]);
  } catch {
    manifestOk = false;
    membershipsOk = false;
  }

  const stateFor = (id, liveOk) => {
    if (typeof overrides[id] === 'boolean') return { ok: overrides[id] };
    return { ok: liveOk };
  };

  const services = {
    prices: stateFor('prices', manifestOk),
    history: stateFor('history', manifestOk),
    memberships: stateFor('memberships', membershipsOk),
    notifications: stateFor('notifications', true),
    research: stateFor('research', true),
    account: stateFor('account', true),
  };

  const allOk = Object.values(services).every((s) => s.ok === true);
  return {
    ok: allOk,
    service: 'fuel-up-api-alpha',
    runtime: 'cloudflare-workers-r2',
    services,
    timestamp: new Date().toISOString(),
  };
}
