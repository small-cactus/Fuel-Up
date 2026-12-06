// Single server-driven health probe (GET /v1/health) so the backend owns
// per-service health without forcing the client to know legacy REST/RPC paths.
function createServiceChecks({ url, key, monitor, transport }) {
    const baseUrl = String(url || '').replace(/\/+$/, '');
    const headers = {
        Accept: 'application/json',
        ...(key ? { apikey: key, Authorization: `Bearer ${key}` } : {}),
    };
    const resolveBaseUrl = () => {
        try {
            const { getRemoteConfig } = require('./remoteConfig');
            return getRemoteConfig()?.apiBaseUrl || baseUrl;
        } catch {
            return baseUrl;
        }
    };
    return {
        all: (targetIds) => monitor.probeUnifiedHealth(
            `${resolveBaseUrl()}/v1/health`,
            { method: 'GET', headers },
            transport,
            targetIds
        ),
    };
}
module.exports = { createServiceChecks };
