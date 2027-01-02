# Testing capture order, amounts and failures

**2026-12-26 through 2027-01-01 UTC.** We used synthetic records and test
fixtures. A failure below describes a program run on those inputs. It says
nothing about the frequency of a provider response or losses on real accounts.
The
[reference tree](https://github.com/risu729/kogane/tree/2277393af16f97259b7443d560de265e638c45c0)
contains the regression tests except for the two PRESTIA changes, which
landed later. The [PRESTIA section](#prestia) links both changes.

| Local experiment | Observations and reproduction |
| --- | --- |
| [Parsers and cash](parsers.md) | MUFG's 58,032 statements, the six surviving money mutations and cash histories |
| [Reward claim order](rewards.md) | First counterexamples and comparison counts across 24,576 states |
| [Concurrency](searches.md) | State and path counts, fault traces and SQLite statement reuse in 16 searches |
| [PRESTIA](#prestia) | Six collection scenarios and the calendar check over 146,097 dates |
| [Local timeouts](local-runs.md) | Four runs of the 14 ownership cases and a missed request in the alarm test |

The scripts are dated research material. Use a disposable clone with the
[normal toolchain](../../ci.md#local-commands) and full Git history. They
read code from the checkout being measured and require no production
credentials. Their extra instrumentation and injected faults stay outside
CI.

## What exposed a defect

Keep the evidence fixed and change when each parse finishes. Check the
intermediate states too. A late write can leave two views consistent with
each other and both wrong. For example, the Suica balance and expiry
projection both agreed on 2,580. Adding the movements gave 2,480.

| Experiment | Failure on the previous implementation | What the regression checks |
| --- | --- | --- |
| [St.George](https://github.com/risu729/kogane/pull/2448) | From AUD 125, a debit of 5, a credit of 5 and a second debit of 5 should leave 120. A space in one description changed the occurrence count and only two rows survived. | [Keep both debits](../../../services/processor/test/st-george-row-identity.test.ts) across all four spacing pairs, including repeated captures. |
| [SMBC parse handoff](https://github.com/risu729/kogane/pull/2458) | A delayed claim reply let the expired worker mark its successor's pending parse as interrupted. Neither attempt published. | [Delay the reply after the write](../../../services/processor/test/parse-job-handoff.test.ts). Two attempts publish the JPY 123 balance once. Redelivering the job does nothing. |
| [Vpass and MyJCB](https://github.com/risu729/kogane/pull/2460) | Replaying an older bill changed 200 back to 100 while settlement kept 200. A correction from 250 on the tenth to 125 on the ninth also lost. Five of six publication orders per provider failed. | [Read each prefix](../../../packages/read-model/test/statement-replay-order.test.ts) and [the stored projection](../../../services/processor/test/statement-balance-projection.test.ts). Compare the amount and actual payment date within the payment month. |
| [Mobile Suica](https://github.com/risu729/kogane/pull/2486) | A later parse of an older capture lost the last debit from the balance despite retaining the transaction. | [Replay two and three captures](../../../services/processor/test/suica-balance-replay.test.ts). Check 22 prefixes against 2,000 + 1,000 − 420 − 100 and the corresponding shorter histories. Exclude the latest run too. |
| [Excluded rewards](https://github.com/risu729/kogane/pull/2487) | An excluded Ponta or Yodobashi balance of 1,550 still appeared in the expiry estimate, even after excluding both runs. | [Filter before ranking](../../../services/processor/test/reward-claim-visibility.test.ts). Expect 1,200 when the older run remains, then no claim when both are hidden. |
| [Equal timestamps](https://github.com/risu729/kogane/pull/2488) | A delayed Yodobashi promotion changed the estimate from 1,550 to 1,200. A Ponta decrease failed in the other direction. | Check the winning evidence, including both directions of publication and the different tie rule for V Point Pay events. |
| [PRESTIA](https://github.com/risu729/kogane/pull/2510) | A synthetic menu ahead of the collector's clock let a future PDF fail before either daily PDF was requested. | Keep the original form indices for the current and previous JST issue months. See the [calendar and transport observations](#prestia). |

[WESTER](https://github.com/risu729/kogane/pull/2501) illustrates why checking
a total misses the error. A single fact supplied two expiry amounts. Both
480 + 720 and 720 + 480 give 1,200. The Processor test reads each dated
amount back from storage and checks the reversal when the winner is hidden.
A mutation that kept one claim per fact passed 41 tests in two read-model
files but failed this assertion.

## Histories where we found no new product defect

- [Cash revisions](https://github.com/risu729/kogane/pull/2459) used the
  [domain generator](../../../packages/domain/test/cash-revisions.properties.test.ts)
  with seeds 1–24. A book of whole yen and US cents consumes commands only
  up to a cut. Reconstruction sees all revisions shuffled, including later
  withdrawals, corrections and reacceptances. Twenty cuts per seed and four
  account/currency pairs gave 1,920 comparisons. We checked event IDs,
  pending entries, residuals and deltas as well as totals. Review found
  that the first delta used its own cut as the baseline. Comparing
  with the empty book made all 24 seeds reject a zeroed first delta.
- [Monthly recaptures](https://github.com/risu729/kogane/pull/2485) drove
  [seven parsers](../../../services/processor/test/unit-recapture-histories.test.ts)
  through eight captures each. They covered d POINT, EPOS, JAL, confirmed
  and unconfirmed MUFG, Smart EX and WESTER. Nine tests made 862 assertions.
  An independent check tried 24 orders of four MUFG captures at 96 prefixes.
  Eleven SQL mutations and one additional registry entry each caused a
  failure. The extra entry exercises the completeness check for the fixture
  list.

## PRESTIA

The [daily collection policy](../../adr/0042-prestia-bank-worker.md) selects
this month and the previous month in Japan. It walks all eligible years on the
first day or on request. Real time made a daily fixture run the monthly path on
the first day.
[Fixing the fixture clock](https://github.com/risu729/kogane/pull/2505) made the
test repeatable. The
[boundary tests](https://github.com/risu729/kogane/pull/2509) checked both
ends of the first JST day of February 2040, each at the boundary and one
millisecond before it. In chronological order the year-list counts were
0, 6, 6, 0 and the PDF counts were 1, 72, 72, 0. Using UTC or shifting the
clock forward or back by one millisecond passed all 19 earlier activity
tests and failed two new cases each. Two wrong sign-off destinations
passed all 12 earlier client tests.
Checking the destination detected both changes.

The separate
[daily selection fix](https://github.com/risu729/kogane/commit/ef2bf10bf79578e88d4e0f6bcff9c9806985b4b6)
was compared with
[the prior planner](https://github.com/risu729/kogane/commit/0cf58d5abb28480f046009253fb8a5d8f715b386).
At 23:59:59.999 JST on 2039-11-30, a synthetic menu began with December,
November and October. A successful response at index 0 used to give three
downloads. HTTP 503 there stopped the walk with `statement-http-error` and zero
PDFs saved. After the fix both cases requested indices 1 and 2 and saved
November and October. A requested run and the next midnight still fetched 72
each. With the same menu, January 2 fetched December alone and February 2
fetched none. All six signed off. We have no evidence the bank actually listed a
future month.

A separate local check used Python's calendar to predict the indices or
years returned by the Bun planner over all 146,097 dates in 2000–2399.
Each menu had twelve descending months starting with the preceding, current
or following month. The following-month menu failed on all 141,297 days
other than the first before the fix. Afterward we saw zero differences in
5,086,692 daily row decisions (141,297 × 3 × 12), 14,400 first-day plans
and 438,291 requested plans. The first difference was 2000-01-02, indices
0, 1, 2 instead of 1, 2.

To repeat [both checks](prestia.py), use Python 3.10 or later. Set
`probe="$PWD/docs/research/testing-2027-01-01/prestia.py"` in this checkout
and keep it available. Run these commands at the root of each linked
planner revision in a separate worktree with dependencies installed.

```sh
mise exec -- python3 "$probe"
mise exec -- python3 "$probe" --transport
```

The merged fix has the same planner bytes as the tested PR. The first
command recognizes the source and checks the counts for that revision.
It compares only years or row indices. The second uses the original
in-memory provider from the activity tests. It checks the sign-off route
and compares each scenario with the [saved results](prestia-transport.jsonl).
`pdfs` counts attempts, including a refused request. The form indices
and saved months show at most the first four entries of each list.

## When the test harness changed the outcome

| Change | Observation on synthetic data |
| --- | --- |
| [Processor CPU sharing](https://github.com/risu729/kogane/pull/2480) | With one through four CPUs available, the local runner started 1, 1, 2 and 2 Bun workers, leaving capacity for workerd. A 24-file probe found no omission or overlap across the three hosted shards. |
| [Miniflare lifetime](https://github.com/risu729/kogane/pull/2484) | One deliberately late writer killed a runtime started in a hook. Three following readers failed with connection errors. Starting it at module load and waiting for the body to settle preserved the original failure and let the readers see the write. |
| [Card fixture](https://github.com/risu729/kogane/pull/2495) | Seeding 502 newer parses took 1,474 ms before and 169 ms after reusing prepared inserts. Returned IDs and the contents of all 143 tables matched. |
| [Ownership isolation](https://github.com/risu729/kogane/pull/2496) | Assigning a separate D1 to each of 14 cases reduced visits to statements and debits over 18 matching sweeps from 1,673 to 44. Forward and reverse orders passed 117 assertions each. Deliberately sharing one store failed 13 cases. |

The times are individual measurements on a shared machine. Isolation did not
eliminate timeouts. With the WESTER, exploration and both PRESTIA changes on
[this base](https://github.com/risu729/kogane/commit/0cf58d5abb28480f046009253fb8a5d8f715b386),
24 of 25 tests in three Processor files passed. A sole-personal declaration took
5.86 s against a 5 s limit. The [per-case measurements](local-runs.md)
show where the time went in a separate instrumented run. We could not
isolate the cause. No deadlines were extended.

## Interpreting the results

We used independent expected values, finite enumeration and deliberate
faults. A passing control run and a failing mutation demonstrate sensitivity
to that change. A surviving mutation can be indistinguishable on the chosen
inputs. These results do not establish correctness for arbitrary histories.
The regression tests run in the [normal suites](../../ci.md). The larger
comparisons and mutations were separate local experiments.
