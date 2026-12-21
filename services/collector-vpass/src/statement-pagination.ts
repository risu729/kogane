import { providerCount } from "./provider-count";

export const MAX_PAGES_PER_MONTH = 100;

type FinalizedPage =
  | { kind: "complete" }
  | { kind: "limit" }
  | { kind: "invalid" }
  | { kind: "next"; cursor: string };

/** Start one month after the initial p03=1 request. The initial page counts
 * toward the limit and its cursor must never be requested again. */
export function finalizedPagination() {
  const seen = new Set([1]);
  return (detail: Record<string, unknown> | null, rowCount: number): FinalizedPage => {
    const allCount = providerCount(detail?.["allCnt"]);
    const candidate = detail?.["nextPageRow"];
    const next = providerCount(candidate);
    if (
      (allCount !== null && next !== null && allCount < next) ||
      (rowCount === 0 && seen.size > 1)
    )
      return { kind: "complete" };
    if (seen.size >= MAX_PAGES_PER_MONTH) return { kind: "limit" };
    // p03 starts at 1. Zero is a customized answer offset only.
    if (next === null || next === 0 || seen.has(next)) return { kind: "invalid" };
    // Compare by numeric row, but preserve the provider's original digits on the wire.
    seen.add(next);
    return { kind: "next", cursor: String(candidate) };
  };
}
