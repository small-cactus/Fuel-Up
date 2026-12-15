type Row = Record<string, unknown>;
type ReadPage = (afterJobId: number, offset: number) => Promise<{ rows: Row[]; count: number }>;

// PostgREST can split one job across several responses. Keep the job cursor
// fixed until every station in that ordered group has been read.
export async function* jobPages(readPage: ReadPage): AsyncGenerator<Row[]> {
  let afterJobId = 0;
  while (true) {
    let offset = 0;
    let expected: number | undefined;
    let lastJobId = afterJobId;
    const seen = new Set<string>();
    do {
      const { rows, count } = await readPage(afterJobId, offset);
      if (!Number.isSafeInteger(count) || count < 0 || (expected !== undefined && count !== expected)) {
        throw new Error('SYNC_GROUP_COUNT_CHANGED');
      }
      if (count === 0 && rows.length === 0) return;
      if (!rows.length || offset + rows.length > count) throw new Error('SYNC_INCOMPLETE_GROUP');
      expected = count;
      for (const row of rows) {
        const jobId = Number(row.job_id);
        if (!Number.isSafeInteger(jobId) || jobId <= afterJobId || jobId < lastJobId || !row.station_id) {
          throw new Error('SYNC_INVALID_CURSOR');
        }
        const key = jobId + '/' + row.station_id;
        if (seen.has(key)) throw new Error('SYNC_DUPLICATE_STATION');
        seen.add(key);
        lastJobId = jobId;
      }
      yield rows;
      offset += rows.length;
    } while (offset < expected);
    afterJobId = lastJobId;
  }
}
