import {
  PRESTIA_ACTIVITY_MAX_QUERIES,
  PrestiaActivityError,
  type PrestiaActivityQuery,
} from "../../../packages/parsers/src/parsers/prestia-bank-activity";

/**
 * A period's rows as queries under the provider's row cap, oldest first.
 * `read` asks for the whole days `fromDay` to `toDay` and answers null when the
 * provider's list reached the cap. Such an answer is never accepted: the
 * period is split into two whole-day halves. A single day at the cap, or more
 * queries than one capture may hold, is `activity-cap-reached`.
 */
export async function walkActivityPeriod(
  fromDay: number,
  toDay: number,
  read: (fromDay: number, toDay: number) => Promise<PrestiaActivityQuery | null>,
): Promise<PrestiaActivityQuery[]> {
  const queries: PrestiaActivityQuery[] = [];
  async function walk(from: number, to: number): Promise<void> {
    // Every call adds at least one query; the capture holds a bounded number.
    if (queries.length >= PRESTIA_ACTIVITY_MAX_QUERIES)
      throw new PrestiaActivityError("activity-cap-reached");
    const query = await read(from, to);
    if (query !== null) {
      queries.push(query);
      return;
    }
    if (from === to) throw new PrestiaActivityError("activity-cap-reached");
    const middle = Math.floor((from + to) / 2);
    await walk(from, middle);
    await walk(middle + 1, to);
  }
  await walk(fromDay, toDay);
  return queries;
}
