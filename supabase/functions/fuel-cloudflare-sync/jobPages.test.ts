import assert from 'node:assert/strict';
import { jobPages } from './jobPages.ts';

Deno.test('a response ending inside a job preserves every remaining station before advancing', async () => {
  const jobs = [990, 1250, 1000, 595, 1000].map((size, index) =>
    Array.from({ length: size }, (_, i) => ({ job_id: index + 1, station_id: String(i + 1) })));
  const requests: number[][] = [];
  const received = [];
  for await (const page of jobPages((after, offset) => {
    requests.push([after, offset]);
    const group = jobs.slice(after, after + 4).flat();
    return Promise.resolve({ rows: group.slice(offset, offset + 1000), count: group.length });
  })) received.push(...page);
  assert.deepEqual(received, jobs.flat());
  assert.deepEqual(requests, [[0, 0], [0, 1000], [0, 2000], [0, 3000], [4, 0], [5, 0]]);
});

Deno.test('a missing, repeated or changing page fails the sync instead of acknowledging a partial group', async () => {
  const row = { job_id: 4, station_id: 'a' };
  for (const second of [
    { rows: [], count: 2 },
    { rows: [row], count: 2 },
    { rows: [{ ...row, station_id: 'b' }], count: 3 },
    { rows: [{ ...row, job_id: 3 }], count: 2 },
  ]) {
    const pages = jobPages((_, offset) => Promise.resolve(offset === 0 ? { rows: [row], count: 2 } : second));
    assert.deepEqual((await pages.next()).value, [row]);
    await assert.rejects(pages.next(), /SYNC_/);
  }
});
