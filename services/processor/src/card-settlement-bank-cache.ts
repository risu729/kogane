// Tick-local sharing of complete bank windows. Entries belong to one CORE
// input revision, never merely a date. No result crosses a sweep invocation.
import type { CoreRevisionRow } from "../../../packages/read-model/src/source-revision.ts";

const MAX_DATES = 32;
const MAX_ROWS = 2000;

function revisionKey(row: CoreRevisionRow | null): string | null {
  if (
    !row ||
    !Number.isSafeInteger(row.source_revision) ||
    row.source_revision < 0 ||
    !Number.isSafeInteger(row.visibility_revision) ||
    row.visibility_revision < 0 ||
    typeof row.core_epoch !== "string" ||
    row.core_epoch.length === 0
  )
    return null;
  return JSON.stringify([row.source_revision, row.visibility_revision, row.core_epoch]);
}

/** Both readers use the same adapter, ordering, ownership and per-date limit.
 * A mutation during a miss leaves that query's normal result usable but never
 * tags it as belonging to either revision. Empty results are cacheable too. */
export function createSettlementBankReader<T>(
  readRevision: () => Promise<CoreRevisionRow | null>,
  readRows: (date: string) => Promise<readonly T[]>,
  windows?: {
    dates: readonly string[];
    read: (dates: readonly string[], maxRows: number) => Promise<ReadonlyMap<string, readonly T[]>>;
  },
): (date: string) => Promise<readonly T[]> {
  const cache = new Map<string, readonly T[]>();
  const upcoming = new Set(windows?.dates);
  let revision: string | null = null;
  let retainedRows = 0;
  return async (date) => {
    upcoming.delete(date);
    const before = revisionKey(await readRevision());
    if (before === null || before !== revision) {
      cache.clear();
      retainedRows = 0;
      revision = before;
    }
    const cached = cache.get(date);
    if (before !== null && cached !== undefined) {
      cache.delete(date);
      cache.set(date, cached);
      return cached;
    }
    // Missing revisions cannot authorize even a second date. For a valid
    // revision the first slot is always the requested date. Later windows
    // are reusable only after both revision checks, including on each hit.
    if (before === null) return readRows(date);
    const dates = [date];
    for (const next of upcoming) {
      if (!cache.has(next)) dates.push(next);
      if (dates.length === MAX_DATES) break;
    }
    const loaded =
      windows && dates.length > 1
        ? await windows.read(dates, MAX_ROWS)
        : new Map([[date, await readRows(date)]]);
    const rows = loaded.get(date);
    if (!rows) throw new Error("card_settlement_window_missing");
    const after = revisionKey(await readRevision());
    if (after !== before) {
      cache.clear();
      retainedRows = 0;
      revision = after;
      return rows;
    }
    // Never truncate a query result to make it fit; an oversized result simply
    // bypasses sharing. LRU eviction bounds both empty-date and row retention.
    for (const [key, group] of loaded) {
      if (cache.has(key) || group.length > MAX_ROWS) continue;
      while (cache.size >= MAX_DATES || retainedRows + group.length > MAX_ROWS) {
        const oldest = cache.keys().next().value;
        if (oldest === undefined) break;
        retainedRows -= cache.get(oldest)!.length;
        cache.delete(oldest);
      }
      cache.set(key, group);
      retainedRows += group.length;
    }
    return rows;
  };
}
