type Row = Record<string, unknown>;
export type TilePayload = { stations?: Row[]; dailySnapshots?: Row[] };

// The Worker replaces a whole tile on each write. Send its parts in order so
// concurrent writes cannot lose stations. History needs the station to exist.
export function* tileBatches(stations: Row[] = [], daily: Row[] = []): Generator<TilePayload> {
  if (stations.length <= 2500 && daily.length <= 5000) {
    if (stations.length || daily.length) yield { stations, dailySnapshots: daily };
    return;
  }
  for (let i = 0; i < stations.length; i += 2500) {
    yield { stations: stations.slice(i, i + 2500) };
  }
  for (let i = 0; i < daily.length; i += 5000) {
    yield { dailySnapshots: daily.slice(i, i + 5000) };
  }
}
