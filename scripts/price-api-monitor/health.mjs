export const projectUrl = 'https://fuel-up-api-alpha.antmannacho.workers.dev';
export const intervalMs = 15_000;
const timeoutMs = 20_000; // Same deadline as the app's nearby-price request.
const maxSampleGap = intervalMs + timeoutMs + 5_000;

export async function probe({ url }, request = fetch) {
  const normalizedUrl = String(url || '').replace(/\/+$/, '');
  if (normalizedUrl !== projectUrl) throw new Error('Invalid price monitor configuration');
  const signal = AbortSignal.timeout(timeoutMs);
  try {
    const response = await request(normalizedUrl + '/v1/gas-prices', {
      method: 'POST', redirect: 'error', signal,
      headers: { 'Content-Type': 'application/json', 'x-region': 'us-east-2' },
      body: JSON.stringify({ latitude: 27.9659, longitude: -82.8001, radiusMiles: 2, fuelType: 'regular' }),
    });
    if (response.status !== 200) {
      await response.body?.cancel();
      return 'HTTP ' + response.status;
    }
    const data = await response.json();
    if (data?.version === 1 && data.source === 'national-cache' && Array.isArray(data.quotes) &&
        data.summary?.quoteCount === data.quotes.length && data.summary.pricePolicy === 'reported-last-24-hours') return 'healthy';
    return 'invalid response';
  } catch (error) {
    if (signal.aborted) return 'timeout';
    return error instanceof SyntaxError ? 'invalid JSON' : 'network error';
  }
}

// Keep queued alerts across recovery so a short incident cannot disappear before delivery.
export function observe(state, result, now) {
  const previous = state.checkedAt;
  state.checkedAt = now;
  state.result = result;
  if (result === 'healthy') {
    delete state.firstFailure;
    delete state.openIncident;
    return;
  }
  if (state.openIncident !== undefined) return;
  if (state.firstFailure === undefined || now < previous || now - previous > maxSampleGap) state.firstFailure = now;
  if (now - state.firstFailure <= 60_000) return;
  state.openIncident = state.firstFailure;
  state.queue.push({ id: state.firstFailure, confirmed: now, result, attempts: 0, nextTry: now });
}

// Called serially. Failed delivery stays on disk even if the API recovers or the Mac restarts.
export async function deliverNext(state, { save, send, notify }, now = Date.now()) {
  const event = state.queue[0];
  if (!event || event.nextTry > now) return;
  event.attempts++;
  event.nextTry = now + Math.min(15, 2 ** Math.min(event.attempts - 1, 4)) * 60_000;
  save();
  if (await send(event)) {
    state.lastDelivery = { id: event.id, status: 'completed', report: 'incident-' + event.id + '.txt' };
    state.queue.shift();
  } else if (event.attempts === 3) {
    notify();
  }
  save();
}
