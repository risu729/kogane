// ADR 0138 (#1715) changed two readiness flags: a candidate stays
// `statement_current` and `bank_current` while the newest capture of its
// statement or debit states the same facts, not only while it cites that
// capture. Frozen texts that embed the readiness CTEs (digest-pinned, never
// edited) still compute the old flags. `withRecaptureReadiness` swaps, in such
// a text, the statement and debit CTEs and the two flag expressions for the
// current ones and leaves every other byte, so a differential test keeps
// comparing everything else the frozen text proves. The flags themselves are
// compared with migration 0122's view (card-settlement-readiness.test.ts).
import { cardSettlementReadinessCtes } from "../src/card-settlement-readiness";

/** The text from `start` (included) to `end` (excluded); throws when either is missing. */
function region(text: string, start: string, end: string): [number, number] {
  const from = text.indexOf(start);
  const to = from === -1 ? -1 : text.indexOf(end, from);
  if (from === -1 || to === -1) throw new Error(`readiness text without ${start} … ${end}`);
  return [from, to];
}

function swap(text: string, current: string, ends: [string, string, string]): string {
  const [legacyStart, currentStart, end] = ends;
  const [from, to] = region(text, legacyStart, end);
  const [currentFrom, currentTo] = region(current, currentStart, end);
  return text.slice(0, from) + current.slice(currentFrom, currentTo) + text.slice(to);
}

/** `text` with ADR 0138's statement and debit CTEs and flag expressions. */
export function withRecaptureReadiness(text: string): string {
  const current = cardSettlementReadinessCtes();
  const ctes = swap(text, current, [
    "), ready_statements AS MATERIALIZED (",
    "), ready_statement_captures AS MATERIALIZED (",
    "), statement_observed AS (",
  ]);
  const flags = "readiness AS (\nSELECT ready_candidate.id,\n";
  return swap(ctes, current, [flags, flags, " AS bank_current,\n"]);
}
