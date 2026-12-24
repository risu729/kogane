# ADR 0154 – Read recent months daily and everything twice a month

- Status: proposed until the PR merges. The owner approved the proposal on
  2026-12-24 14:45 UTC.
- Date: 2026-12-24 UTC
- Scope: [#1978](https://github.com/risu729/kogane/issues/1978). SBI VC Trade,
  SBI Securities and Sony Bank; Money Forward follows here.

## Context

Scheduled runs download the same past months every day. Between 2026-11-28 and
12-24 (stored counts and hashes only):

| Source        | Read again by every run | Files a run | Files in the period | Distinct contents |
| ------------- | ----------------------- | ----------- | ------------------- | ----------------- |
| Sony Bank     | the whole ledger        | 91          | 2,356               | 128               |
| SBI Sec.      | delivered PDFs          | 78          | 1,478               | 81                |
| Money Forward | twelve months, 4 links  | 48          | 1,284               | 84                |
| SBI VC Trade  | monthly report PDFs     | 11          | 283                 | 11                |
| SBI VC Trade  | profit/loss ZIPs        | 11          | 283                 | 283               |

The profit/loss ZIP changes its bytes on every download, so each run also
stores a new object. For Money Forward, 4,068 comparisons of a month three to
eleven months old between 08-31 and 12-23 found no change; the current month
changed in 35 of 436, the previous in 22 of 452, the one before in 1 of 452.

## Decision

- A scheduled run reads the recent months. On the 1st and the 15th in Tokyo it
  reads everything, and so does every requested run
  (`packages/collection/src/read-range.ts`).
- How many months are recent is each source's own number, taken from what was
  seen to change: SBI VC Trade documents 2, SBI Securities documents 2. None of
  the 81 SBI Securities documents stored from 12-02 to 12-24 changed, and the 6
  new ones came at most 6 days after their base date. Sony Bank's ledger 2: no
  stored row changed or went missing from 09-03 to 12-08
  ([ADR 0099](0099-sony-retained-history.md#amendment-2026-12-24-all-retained-history-twice-a-month-and-on-request)).
- Balances, holdings, sign-in checks and the lists that name what the provider
  offers are read whole every day.
- A run records only what it read. It has no unit for a document or month it
  skipped, and its terminal does not ask for a `full_snapshot`.

## Consequences

- A later correction of an old month is noticed about half a month late, or a
  month if that day's full read fails.
- Between two full reads the collection-quality page shows what the daily runs
  do not hold as `stale`: old documents, and for Sony Bank the later history
  pages and the CSV of a currency with no row in the window. They stay
  published, and balances and job status do not change.
- What a run reads follows from its date alone. The one exception is SBI
  Securities' cursor (ADR 0108): a walk that stopped at its bound is finished by
  the next run. If that cursor is lost, or a single old document fails, the rest
  waits for the next full read.
- After a change of what is linked or configured, request a run.

## Verification

- Tests cover the Tokyo dates that read everything, a windowed and a full
  document read, the January run whose previous month is in the older year's
  index, and that only a requested run asks for everything.
- After the deploy: request one run and compare its document units with the
  run before it. Then read the next scheduled run: `range: "recent"`, no
  failure, and the older documents still published.

## Alternatives

- Skip what is already stored. The collector would have to read the store, and
  a changed file under the same name would never be seen again.
- Read everything weekly. Four to five full reads a month for changes that were
  not seen once.
