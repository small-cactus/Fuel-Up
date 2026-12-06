const test = require('node:test');
const assert = require('node:assert/strict');
const { createNetworkStatus, SERVICES } = require('../src/lib/networkStatus');
const { createServiceChecks } = require('../src/lib/serviceChecks');
const { createAPITransport } = require('../src/lib/apiTransport');
function setup(transport, timeoutMs = 100) {
    const store = createNetworkStatus({ timeoutMs });
    store.configureHealthChecks(createServiceChecks({ url: 'https://example', key: 'test', monitor: store, transport }));
    return store;
}
function healthOkResponse(overrides = {}) {
    const services = Object.fromEntries(SERVICES.map(s => [s.id, { ok: overrides[s.id] !== undefined ? overrides[s.id] : true }]));
    return { status: 200, async json() { return { ok: Object.values(services).every(v => v.ok), services }; } };
}
test('outage checks every displayed service in a single GET /v1/health call without replaying writes', async () => {
    const requests = [];
    const store = setup(async (url, init) => { requests.push({ url, ...init }); return healthOkResponse(); });
    await store.checkServices();
    assert.equal(requests.length, 1);
    assert.equal(requests[0].method, 'GET');
    assert(requests[0].url.endsWith('/v1/health'));
    assert(store.getSnapshot().services.every(s => s.status === 'responding' && !s.pending));
    await store.checkServices({ onlyUnhealthy: true });
    assert.equal(requests.length, 1, 'healthy services are not polled every five seconds');
});
test('unified health probe maps per-service server status accurately', async () => {
    const store = setup(async () => healthOkResponse({ notifications: false, history: false }));
    await store.checkServices();
    const byId = Object.fromEntries(store.getSnapshot().services.map(s => [s.id, s.status]));
    assert.equal(byId.prices, 'responding');
    assert.equal(byId.memberships, 'responding');
    assert.equal(byId.notifications, 'unresponsive');
    assert.equal(byId.history, 'unresponsive');
});
test('every service really times out, retries without overlap, and recovers through the fault-gated transport', async () => {
    let calls = 0;
    const transport = createAPITransport(async () => { calls++; return healthOkResponse(); });
    const store = setup(transport.fetch, 10);
    transport.setEnabled(true);
    const first = store.checkServices();
    assert(store.getSnapshot().services.every(s => s.pending));
    await store.checkServices();
    await first;
    assert.equal(calls, 0);
    assert(store.getSnapshot().services.every(s => s.status === 'unresponsive' && !s.pending));
    const retry = store.checkServices({ onlyUnhealthy: true });
    assert(store.getSnapshot().services.every(s => s.pending));
    transport.setEnabled(false);
    await retry;
    assert.equal(calls, 1);
    assert(store.getSnapshot().services.every(s => s.status === 'responding' && !s.pending));
});
test('health probes require success, not merely an auth or method error from a gateway', async () => {
    for (const status of [401, 403, 405, 429, 503]) {
        const store = setup(async () => ({ status }));
        await store.checkServices();
        assert(store.getSnapshot().services.every(s => s.status === 'unresponsive'));
    }
});
test('offline checks do not start requests; reconnect checks all services', async () => {
    let calls = 0;
    const store = setup(async () => { calls++; return healthOkResponse(); });
    store.setConnected(false); await store.checkServices(); assert.equal(calls, 0);
    store.setConnected(true); await store.checkServices(); assert.equal(calls, 1);
});
