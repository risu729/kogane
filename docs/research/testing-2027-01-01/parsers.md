# Parser and cash experiments

[Testing record, 2027-01-01](README.md). The examples below used invented
statements and in-memory books. The parser property and the money oracle run
in CI. The exhaustive sweep and the fault injections in this note were local.

## MUFG occurrence IDs

The [fast-check property](../../../packages/parsers/test/mufg-card.test.ts)
varies the day, presence of a note and an integer amount from −10¹⁹ to 10¹⁹
yen. It checks the transaction IDs after reordering distinct purchases and
changing the spelling and layout. The second occurrence must keep its own
ID even when its row locator changes.

Replacing the occurrence number with the absolute row position in a scratch
copy passed the previous eight MUFG tests. The property shrank a failure
to January 1, 2096, no note, and amounts `[0, 1, 0]` rearranged as
`[0, 0, 1]`. The second zero moved from row 2 to row 1. The sequence of
identical purchases stayed the same.

After the [layout without payment columns](../../adr/0148-mufg-card.md)
arrived, we made two more changes **only in copies** of the parser.

| Mutation in the eight-column layout | Prior detection | [Cross-layout property](https://github.com/risu729/kogane/pull/2445) |
| --- | --- | --- |
| Include the absent count in the ID | Of 1,061 tests, only the parser digest check failed. | Detected unequal IDs for the same purchase. |
| Use the row position only on a duplicate | All 156 MUFG and coverage-contract tests passed. | Detected a duplicate suffix changing from 1 to 2. |

Both shrank to `[0n, 1, false]` (yen, day, note). We did not observe
these injected errors in the shipped parser.

The [finite sweep](mufg.mjs) checked the
[merged layout change](https://github.com/risu729/kogane/commit/b8ea393109b078b74302f561f5167e94d0ca2ad0)
and detected both mutations. Its 31 days × 13 notes (empty or a month) × 12
selected amounts gave 4,836 groups. For each group we placed the distinct
purchase in three positions and used two spellings and two layouts. All 58,032
statements and 174,096 rows passed. We checked exact text, safe conversion to a
number, date, note, coverage, row locator and three distinct stable IDs. The
payment count itself must be 1 or null according to the layout.

## What the coverage numbers measured

The [runtime split](https://github.com/risu729/kogane/pull/2423) separates
Node from Workers. The Bun baseline had 1,025 tests across 71 files.
For the following three measurements we used the same 95 source files,
Node 26.15.1, Vitest 5.1.2 and the Istanbul provider 5.1.2. These are
December 28 snapshots. The type-only module did not appear in coverage.

| Stage | Files with tests | Passed | Lines | Branches | Money lines | Money branches |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| [Vitest on Node](https://github.com/risu729/kogane/pull/2437) | 71 | 1,025 | 95.15% | 88.25% | 2/38 | 2/53 |
| [MUFG property](https://github.com/risu729/kogane/pull/2439) | 71 | 1,026 | 95.15% | 88.27% | 2/38 | 2/53 |
| [Money oracle](https://github.com/risu729/kogane/pull/2441) | 72 | 1,060 | 95.66% | 88.99% | 37/38 | 52/53 |

## The six money mutations that survived

The [oracle](../../../packages/parsers/test/money.oracle.test.ts) uses
BigInt division and remainder and Intl digit grouping. Its calibration
rounds `9007199254740993` cents through Number and must lose a cent.
Of 90 generated [money.ts](../../../packages/parsers/src/money.ts)
mutants, 80 were rejected initially. Treating exceptions as observable
results raised that to 84. The same six survived seeds 729 and 27356473.
For seed 729 the exact-amount law rejected 65 first and the verbatim law 19.

| Oracles 0.0.11 IDs | Change | Why it survived the sampled observations |
| --- | --- | --- |
| M33 | Skip the early return for non-integral numbers. | Conversion threw and the fallback returned the same display. |
| M48, M49 | Alter the return or conversion in the BigInt catch block. | Neither mutation ran. The original guards handled these inputs earlier. |
| M61 | Include zero in the positive scale branch. | Slicing from the end still yielded an empty fraction. |
| M68, M69 | Remove the absent-value guard or require both null and undefined. | The catch block still returned an unknown sign. |

An independent comparison saw identical displays and signs for 1,152
inputs per survivor. This finite check leaves equivalence on other inputs
open. The [dependency constraint](https://github.com/risu729/kogane/pull/2444)
kept fast-check in the supported range. In a separate trial with v5, fixing
the import made the MUFG tests pass but the oracle still failed to load
because it used `asyncDefaultReportMessage`.

## Sensitivity of cash histories

[Cash reconstruction](../../../packages/domain/test/cash-revisions.properties.test.ts)
passed all 24 seeds without mutations. We changed one behavior at a time
in [reconstruction.ts](../../../packages/domain/src/reconstruction.ts).
All 24 seeds detected each of these nine changes.

- Make the cut exclusive, apply a future replacement, or count a withdrawn
  revision.
- Reverse the posting direction, apply a pending request, or apply an item
  outside the period.
- Reverse the delta, retain only the first applied event reference, or collapse
  the account key.

More selective changes produced fewer witnesses. Treating every yen leg
as a decrease failed 14 seeds. Hiding revisions above three failed 21.
Discarding entries on March 30, 2026 failed 20. All twelve faults were
detected. We counted them separately from the 90 generated money mutants.

## Repeat the checks

From a checkout with [dependencies installed](../../ci.md#local-commands),
run the following. The dated scripts load the code under test from the
current working directory. To test an older tree, set `record` to the
absolute path of this directory before changing to that tree.

```sh
record="$PWD/docs/research/testing-2027-01-01"
mise exec -- node "$record/mufg.mjs"
KOGANE_TEST_COVERAGE=true mise run //packages/parsers:ci
mise run //packages/domain:ci
output="$(mktemp -d)"
for seed in 729 27356473; do
  mise run //packages/parsers:money-gaps -- --seed "$seed" --no-store --out "$output/$seed"
  cat "$output/$seed/summary.md"
done
```

Inspect the gaps even if the command succeeds. Later trees may change
test counts, coverage, mutation IDs and the set of generated variants.
