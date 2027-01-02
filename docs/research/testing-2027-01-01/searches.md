# Did SQLite statement reuse change which failures we can see?

[Testing record, 2027-01-01](README.md). This experiment measures the
[test harness](../../../tests/support/interleavings.ts). It runs in Bun
using SQLite in memory. It measures neither live D1 latency nor billed rows.

## What changed

In
[the original helper](https://github.com/risu729/kogane/blob/852ab1ef2690a5774f626bdd4cae57675787da6d/tests/support/interleavings.ts)
a query with no arguments in a new world could still read `("first", 2)` after
the preceding world rolled back. Reusing a timed write without clearing its
parameters extended the bug to writes. The
[two regressions](../../../tests/interleavings.test.ts) expect two nulls on both
paths and check when a delayed write reads the clock.

[The fix](https://github.com/risu729/kogane/pull/2502) expands virtual D1
time at execution, reuses the resulting statement, binds nulls for omitted
arguments and allocates simulated errors only on failure. In separate
copies, freezing the clock, using actor time, applying a stalled write
twice, leaking a prior binding and dropping a late write each failed a test.

## What stayed the same

We ran the [container](../../../tests/container-run-interleavings.test.ts),
[lease](../../../tests/lease-interleavings.test.ts),
[dispatch](../../../tests/operation-dispatch-interleavings.test.ts)
and [alarm](../../../tests/schedule-alarm-interleavings.test.ts) scenarios
with each version of the helper. Sixteen breadth-first searches compared
equal on state counts, paths, counts by step name, shortest traces for
violations, SQL calls and the ordered digest of visited state keys.
The key includes the fault count and the scenario fingerprint. We hashed
it before duplicate elimination. A path that ends in a violation returns
or skips to the next path before producing a key.

Each timed execution used a new statement before the change. The table
counts executions and, separately, the statement objects first seen after
the change. A WeakSet spans one scenario file. Counts depend on sharing
within that file. They do not measure recompilation inside SQLite.
The [saved results](searches.jsonl) also give the distinct timed SQL
strings per search after expanding the clock (`uniqueTimed`), counts
by step (`taken`), the state digest and all seven shortest fault traces.
The operator search executed 96 distinct timed strings in 233,097 calls.

| Search | States | Paths | SQL calls | Timed calls | New timed objects after | Violations |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Container owner | 307 | 610 | 0 | 0 | 0 | 0 |
| Owner, collecting elsewhere | 210 | 437 | 0 | 0 | 0 | 0 |
| No owner, collecting elsewhere | 176 | 377 | 0 | 0 | 0 | 1 |
| No owner | 461 | 1,031 | 0 | 0 | 0 | 5 |
| Worker | 11,333 | 44,355 | 260,807 | 140,806 | 905 | 0 |
| Resettable Durable Object | 3,065 | 9,531 | 55,169 | 30,673 | 412 | 0 |
| Durable Object with settling action | 4,200 | 13,365 | 78,021 | 41,908 | 363 | 0 |
| Operator | 16,379 | 62,206 | 404,270 | 233,097 | 4,545 | 0 |
| Operator clock ahead | 1,641 | 4,762 | 30,539 | 18,569 | 752 | 0 |
| Shipped heartbeat | 2,457 | 9,305 | 93,283 | 75,287 | 363 | 0 |
| Stop after release | 8,364 | 24,752 | 134,300 | 85,018 | 751 | 1 |
| Collect, free lease | 2,382 | 6,386 | 103,649 | 0 | 0 | 0 |
| Refresh, free lease | 1,412 | 3,745 | 48,637 | 0 | 0 | 0 |
| Refresh, held lease | 1,545 | 2,934 | 75,053 | 0 | 0 | 0 |
| Alarm | 4,350 | 11,138 | 168,891 | 0 | 0 | 0 |
| Retried alarm | 3,800 | 9,689 | 116,462 | 0 | 0 | 0 |
| **Total** | **62,082** | **204,623** | **1,569,081** | **625,358** | **8,091** | **7** |

The seven violations are expected in deliberately broken configurations.
With no owner, one trace lets a browser run in both containers and five
others expose interference or missed cleanup. In the unsafe lease case,
A and B start, A acquires the lease, time advances, the tick reads and
releases A's stale lease and B acquires it while A still runs. The property
catches overlapping provider calls. The other searches found no violations
within their specified faults, clock choices and state limits. See the
[lease model assumptions](../../adr/0085-collection-lease-heartbeat.md).

## Repeat the comparison

Start at the root of the checkout containing this record. Use Bun 1.4.4,
Python 3.10 or later, full Git history and a filesystem supporting symbolic
links. Set `probe` here even if you then switch to the
[reference tree](https://github.com/risu729/kogane/tree/2277393af16f97259b7443d560de265e638c45c0)
in a separate worktree. Run both checks at the root of the tree under test
with its dependencies installed.

The [script](searches.py) prepares temporary copies of the same four scenario
files with the old and
[merged](https://github.com/risu729/kogane/commit/54f80c4301f8960e3c99fec055c583d7edb1ad94)
helpers. It uses the checked-out packages and services for both. Capture both
streams for timings and any timeout alongside the state comparison. Each
`SEARCH` line gives the measured counts, digest and traces for one row of
the table in order. The last two commands compare them with the saved
observations. Check the Python exit status even if the files match.

```sh
probe="$PWD/docs/research/testing-2027-01-01/searches.py"
work="$(mktemp -d)"
mise exec -- bun test tests/interleavings.test.ts
mise exec -- python3 "$probe" > "$work/result"
sed -n 's/^SEARCH //p' "$work/result" > "$work/searches.jsonl"
diff -u "$(dirname "$probe")/searches.jsonl" "$work/searches.jsonl"
```

In the original measured run the baseline recorded all 16 searches but
exceeded the operator test's 60-second budget. It passed 16 of 17 tests.
With the fix all 17 passed. In a later run on the reference tree all 17
passed with each helper and the same search counts. A test can print the
last state count just before a timeout. The script requires all 16 results
and reports both Bun exits even when the measured results agree. Keep
deadlines intact.
