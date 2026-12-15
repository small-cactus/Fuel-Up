import assert from 'node:assert/strict';
import { tileBatches } from './tileBatches.ts';

Deno.test('one tile request combines stations and history up to both Worker limits', () => {
  const stations = Array.from({ length: 2500 }, (_, id) => ({ id }));
  const dailySnapshots = Array.from({ length: 5000 }, (_, id) => ({ id }));
  assert.deepEqual([...tileBatches(stations, dailySnapshots)], [{ stations, dailySnapshots }]);
  assert.deepEqual([...tileBatches()], []);
});

Deno.test('oversized tiles send every station before history and retain the last partial batch', () => {
  const stations = Array.from({ length: 2501 }, (_, id) => ({ id }));
  const daily = Array.from({ length: 5001 }, (_, id) => ({ id }));
  const batches = [...tileBatches(stations, daily)];
  assert.deepEqual(batches.map(b => [b.stations?.length, b.dailySnapshots?.length]), [
    [2500, undefined], [1, undefined], [undefined, 5000], [undefined, 1],
  ]);
  assert.deepEqual(batches.flatMap(b => b.stations ?? []), stations);
  assert.deepEqual(batches.flatMap(b => b.dailySnapshots ?? []), daily);
});
