require('react-native-url-polyfill/auto');
const { createClient } = require('@supabase/supabase-js');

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
    } catch (error) {
        return {};
    }
}

function pickFirstNonEmpty(...values) {
    for (const value of values) {
        const normalizedValue = String(value || '').trim();
        if (normalizedValue) {
            return normalizedValue;
        }
    }

    return '';
}

const expoExtra = getExpoExtra();
const extraSupabase = expoExtra?.supabase || {};
const supabaseUrl = pickFirstNonEmpty(
    process.env.EXPO_PUBLIC_SUPABASE_URL,
    extraSupabase.url,
    expoExtra.EXPO_PUBLIC_SUPABASE_URL
);
const supabaseAnonKey = pickFirstNonEmpty(
    process.env.EXPO_PUBLIC_SUPABASE_KEY,
    extraSupabase.key,
    expoExtra.EXPO_PUBLIC_SUPABASE_KEY
);
const hasSupabaseConfig = Boolean(supabaseUrl && supabaseAnonKey);

let supabase = null;

const { getFuelApiUrl, ensureRemoteConfigFresh } = require('./cloudflareApi');
const fuelApiUrl = getFuelApiUrl();
ensureRemoteConfigFresh();

if (hasSupabaseConfig) {
    try {
        const { networkStatus } = require('./networkStatus');
        const { apiTransport } = require('./apiTransport');
        const { createServiceChecks } = require('./serviceChecks');
        // Route all health checks to the Cloudflare Workers + R2 backend.
        networkStatus.configureHealthChecks(createServiceChecks({ url: fuelApiUrl, key: supabaseAnonKey, monitor: networkStatus, transport: apiTransport.fetch }));
        supabase = createClient(supabaseUrl, supabaseAnonKey, {
            global: { fetch: (input, init) => networkStatus.fetch(input, init, apiTransport.fetch) },
        });
    } catch (error) {
        console.error('Supabase client initialization failed:', error);
    }
} else {
    try {
        const { networkStatus } = require('./networkStatus');
        const { apiTransport } = require('./apiTransport');
        const { createServiceChecks } = require('./serviceChecks');
        networkStatus.configureHealthChecks(createServiceChecks({ url: fuelApiUrl, key: 'cloudflare-alpha', monitor: networkStatus, transport: apiTransport.fetch }));
    } catch { /* ignore in minimal test envs */ }
}

module.exports = {
    supabase,
    hasSupabaseConfig,
    isRealSupabaseModule: true,
};
