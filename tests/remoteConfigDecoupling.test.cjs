const test = require('node:test');
const assert = require('node:assert/strict');
const {
    applyRemoteConfig,
    resetRemoteConfig,
    refreshRemoteConfig,
    sanitizeApiBaseUrl,
} = require('../src/lib/remoteConfig');
const { getFuelServiceConfig } = require('../src/services/fuel/config');
const { apiRequestTimeout } = require('../src/lib/apiTimeouts');
const { getFuelApiUrl } = require('../src/lib/cloudflareApi');

test('remoteConfig applies dynamic TTLs, timeouts, and strictly validates zero-cost workers.dev failover', async () => {
    resetRemoteConfig();
    assert.equal(sanitizeApiBaseUrl('https://fuel-up-api.antmannacho.workers.dev/'), 'https://fuel-up-api.antmannacho.workers.dev');
    assert.equal(sanitizeApiBaseUrl('https://evil.example.com'), null);
    assert.equal(sanitizeApiBaseUrl('http://fuel-up-api.antmannacho.workers.dev'), null);

    await refreshRemoteConfig({
        baseUrl: 'https://fuel-up-api-alpha.antmannacho.workers.dev',
        force: true,
        fetchImpl: async () => ({
            ok: true,
            async json() {
                return {
                    apiBaseUrl: 'https://fuel-up-api-prod.antmannacho.workers.dev',
                    cache: { stationTtlMs: 120_000 },
                    timeouts: { mapMs: 8_000, defaultMs: 7_000 },
                    search: { defaultRadiusMiles: 12 },
                };
            },
        }),
    });

    assert.equal(getFuelApiUrl(), 'https://fuel-up-api-prod.antmannacho.workers.dev');
    assert.equal(getFuelServiceConfig().stationCacheTtlMs, 120_000);
    assert.equal(getFuelServiceConfig().defaultRadiusMiles, 12);
    assert.equal(apiRequestTimeout('https://example/v1/gas-prices', { body: '{}' }), 8_000);
    assert.equal(apiRequestTimeout('https://example/v1/memberships', {}), 7_000);
    resetRemoteConfig();
});

test('remote.js accepts new server providers and honors server-specified priceMaxAgeMs without client lock-in', async () => {
    resetRemoteConfig();
    const supaPath = require.resolve('../src/lib/supabase');
    const origSupa = require.cache[supaPath];
    const now = Date.now();
    const thirtySixHoursAgo = new Date(now - 36 * 60 * 60 * 1000).toISOString();
    require.cache[supaPath] = {
        id: supaPath,
        filename: supaPath,
        loaded: true,
        exports: {
            isRealSupabaseModule: false,
            supabase: {
                functions: {
                    async invoke() {
                        return {
                            error: null,
                            data: {
                                version: 1,
                                source: 'national-cache',
                                summary: { priceMaxAgeMs: 48 * 60 * 60 * 1000 },
                                quotes: [
                                    {
                                        providerId: 'state-dot-feed',
                                        providerTier: 'station',
                                        stationId: 'dot-1',
                                        stationName: 'Highway Fuel',
                                        latitude: 27.95,
                                        longitude: -82.8,
                                        fuelType: 'regular',
                                        price: 3.19,
                                        allPrices: { regular: 3.19 },
                                        updatedAt: thirtySixHoursAgo,
                                        isEstimated: false,
                                    },
                                    {
                                        providerId: 'estimate',
                                        providerTier: 'station',
                                        stationId: 'est-1',
                                        stationName: 'Estimated',
                                        latitude: 27.95,
                                        longitude: -82.8,
                                        fuelType: 'regular',
                                        price: 2.99,
                                        allPrices: { regular: 2.99 },
                                        updatedAt: new Date(now - 1000).toISOString(),
                                        isEstimated: true,
                                    },
                                ],
                            },
                        };
                    },
                },
            },
        },
    };
    try {
        const { fetchGasBuddyQuote } = require('../src/services/fuel/remote');
        const res = await fetchGasBuddyQuote({
            latitude: 27.95,
            longitude: -82.8,
            radiusMiles: 10,
            fuelType: 'regular',
        });
        assert.equal(res.quotes.length, 1);
        assert.equal(res.quotes[0].stationId, 'dot-1');
        assert.equal(res.quotes[0].providerId, 'state-dot-feed');
    } finally {
        if (origSupa) require.cache[supaPath] = origSupa;
        else delete require.cache[supaPath];
        resetRemoteConfig();
    }
});

test('fuelMemberships catalog and matching rules can be expanded via remote config', async () => {
    resetRemoteConfig();
    const { requiredFuelMembership, canUseFuelStation, normalizeFuelMemberships } = await import('../src/lib/fuelMemberships.js');
    applyRemoteConfig({
        memberships: {
            catalog: [
                { id: 'costco', label: 'Costco', patterns: ['^costco(?:\\s|$)'] },
                { id: 'fred-meyer', label: 'Fred Meyer Fuel', patterns: ['^fred\\s+meyer'] },
                { id: 'kroger-boost', label: 'Kroger Boost', grants: ['fred-meyer'] },
            ],
        },
    });
    assert.equal(requiredFuelMembership({ stationName: 'Fred Meyer Fuel Center' }), 'fred-meyer');
    assert.equal(canUseFuelStation({ stationName: 'Fred Meyer Fuel Center' }, []), false);
    assert.equal(canUseFuelStation({ stationName: 'Fred Meyer Fuel Center' }, ['kroger-boost']), true);
    assert.deepEqual(normalizeFuelMemberships(['fred-meyer', 'invalid']), ['fred-meyer']);
    resetRemoteConfig();
});
