import test from 'node:test';
import assert from 'node:assert/strict';
import { deliverNext, observe, probe, projectUrl } from '../scripts/price-api-monitor/health.mjs';

const config = { url: projectUrl };
const valid = { version: 1, source: 'national-cache', quotes: [], summary: { quoteCount: 0, pricePolicy: 'reported-last-24-hours' } };

test('the monitor exercises the production Cloudflare app route and accepts a valid empty result', async () => {
  assert.equal(projectUrl, 'https://fuel-up-api-alpha.antmannacho.workers.dev');
  const result = await probe(config, async (url, init) => {
    assert.equal(url, projectUrl + '/v1/gas-prices');
    assert.equal(init.method, 'POST');
    assert.equal(init.headers['x-region'], 'us-east-2');
    assert.equal(init.redirect, 'error');
    assert.deepEqual(JSON.parse(init.body), { latitude: 27.9659, longitude: -82.8001, radiusMiles: 2, fuelType: 'regular' });
    return Response.json(valid);
  });
  assert.equal(result, 'healthy');
  await assert.rejects(probe({ url: 'https://vjindchxfebaltbslqwc.supabase.co' }, assert.fail), /configuration/);
  await assert.rejects(probe({ url: 'https://example.com' }, assert.fail), /configuration/);
});

test('a denial, malformed body, broken contract or network failure is unhealthy', async () => {
  for (const [request, reason] of [
    [() => new Response('', { status: 503 }), 'HTTP 503'],
    [() => new Response('bad'), 'invalid JSON'],
    [() => Response.json({ ...valid, quotes: [{}] }), 'invalid response'],
    [() => { throw new TypeError('offline'); }, 'network error'],
  ]) assert.equal(await probe(config, request), reason);
});

const fail = (state, times) => times.forEach(time => observe(state, 'HTTP 503', time));

test('a success, long observation gap or backwards clock breaks an unconfirmed streak', () => {
  const state = { queue: [] };
  fail(state, [0, 20_000, 40_000]);
  observe(state, 'healthy', 59_000);
  fail(state, [60_000, 121_000, 119_000, 149_000, 179_000]);
  assert.equal(state.firstFailure, 119_000);
  assert.deepEqual(state.queue, []);
});

test('a sustained outage dispatches once, survives restart and rearms after recovery', async () => {
  let state = { queue: [] };
  fail(state, [0, 15_000, 30_000, 45_000, 60_000]);
  assert.deepEqual(state.queue, []);
  fail(state, [60_001, 75_000]);
  state = JSON.parse(JSON.stringify(state));
  fail(state, [90_000]);
  const sent = [];
  const transport = { send: async event => { sent.push(event.id); return true; }, save() {}, notify: assert.fail };
  await deliverNext(state, transport, 90_000);
  fail(state, [105_000, 120_000]);
  await deliverNext(state, transport, 120_000);
  observe(state, 'healthy', 135_000);
  fail(state, [150_000, 175_000, 195_000, 210_001]);
  await deliverNext(state, transport, 210_001);
  assert.deepEqual(sent, [0, 150_000]);
});

test('failed dispatch retries from disk after recovery and warns on repeated failures', async () => {
  let state = { queue: [] };
  fail(state, [0, 30_000, 60_001]);
  let sends = 0, warnings = 0;
  const transport = { send: async () => ++sends === 4, save() {}, notify: () => warnings++ };
  await deliverNext(state, transport, 60_001);
  observe(state, 'healthy', 65_000);
  state = JSON.parse(JSON.stringify(state));
  await deliverNext(state, transport, 65_000);
  assert.equal(sends, 1);
  for (let i = 0; i < 3; i++) await deliverNext(state, transport, state.queue[0].nextTry);
  assert.equal(warnings, 1);
  assert.equal(sends, 4);
  assert.deepEqual(state.queue, []);
  assert.equal(state.lastDelivery.id, 0);
});
