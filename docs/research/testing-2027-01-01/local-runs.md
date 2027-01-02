# Local timeouts during the test changes

[Testing record, 2027-01-01](README.md). These are individual local runs.
They used synthetic data. Load, branches and the number of other tests
running differed. The measurements cannot establish an effect on
production D1 or attribute a slowdown to a particular change.

## Ownership review

The [14 cases](../../../services/processor/test/ownership-review.test.ts)
stopped sharing one database. This eliminated writes to candidates from
earlier cases. Several tests still exceeded the five-second deadline.

The first four columns after the case name are elapsed seconds reported
by Bun. F means the runner failed that test. Cleanup can add to elapsed
time. The last three columns come from the instrumented run only.

- **Isolated** ran the Processor suite with the
  [separate stores](https://github.com/risu729/kogane/pull/2496) on
  [the earlier base](https://github.com/risu729/kogane/commit/e914e0637545fad605ef9081e2d504737b3a43de).
  All 1,571 active tests passed.
- **Shared** ran the Processor suite with the
  [WESTER regression](https://github.com/risu729/kogane/pull/2501) before
  isolation. The seven tests in the changed file passed. Elsewhere Bun
  reported 22 test timeouts, five hook timeouts and one socket closure.
- **Combined** ran three Processor files with the card fixture, isolation,
  WESTER and statement reuse changes together on
  [the later base](https://github.com/risu729/kogane/commit/852ab1ef2690a5774f626bdd4cae57675787da6d).
  Of 25 tests, 23 passed. The two failures were in this table.
- **Timed** used a temporary copy of those 14 ownership tests. We counted
  Miniflare D1 method calls and measured elapsed time from call to return.
  The last column sums time in `prepare` and `bind`. It includes local
  communication with the runtime and measurement overhead.

| Case | Isolated | Shared | Combined | Timed | Prepare | Bind | Prepare + bind (ms) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Unicode party and evidence | 2.32 | 4.83 | 3.69 | 3.96 | 145 | 135 | 1,319 |
| Sole-personal declaration lifecycle | 4.56 | 6.24 F | 6.07 F | 7.79 F | 234 | 229 | 2,781 |
| Candidate context and role | 1.45 | 3.72 | 2.30 | 3.46 | 100 | 96 | 1,276 |
| Aggregate or unresolved root | 2.63 | 7.53 F | 4.88 | 6.08 F | 205 | 196 | 2,148 |
| Account reclassification | 1.56 | 3.56 | 3.89 | 4.08 | 140 | 136 | 1,509 |
| Owner default | 3.03 | 6.41 F | 6.65 F | 6.61 F | 263 | 250 | 2,555 |
| Beneficial owner during personal commit | 1.68 | 2.49 | 4.86 | 3.60 | 141 | 135 | 1,448 |
| Contradiction during personal commit | 1.70 | 7.92 F | 4.06 | 3.14 | 141 | 135 | 1,171 |
| Beneficial owner during default commit | 1.83 | 5.44 F | 3.73 | 3.35 | 141 | 135 | 1,284 |
| Contradiction during default commit | 2.07 | 4.66 | 3.24 | 4.30 | 141 | 135 | 1,566 |
| Agent proposal and proof checks | 1.17 | 4.76 | 2.29 | 2.90 | 98 | 94 | 1,196 |
| Competing claim at batch time | 1.77 | 7.31 F | 2.97 | 2.55 | 132 | 128 | 980 |
| Changed publication at batch time | 1.48 | 6.09 F | 2.45 | 3.64 | 116 | 110 | 1,492 |
| Remapped account at batch time | 1.67 | 7.16 F | 3.39 | 3.01 | 109 | 104 | 1,249 |

All 14 instrumented cases returned. Bun recorded 117 assertions, 11 passes
and three timeouts. We counted 2,106 calls to `prepare`, 2,018 to `bind`
and 232 to `batch`. The three timeouts made 401–513 prepare and bind calls
each. The other eleven made 192–280 each. This association does not
identify the cause of the timeouts.

The second full run was slower across unrelated files too. Match the
first two runs by file and test name, take passes in both with an earlier
duration above 100 ms, and exclude the three changed test files
(`migration-setup`, `ownership-review` and `reward-claim-visibility`).
For those 875 tests the median of the individual second-to-first duration
ratios was 2.51. All 28 cases that failed in the second run had passed in
the first.

## A missed local request

A separate root run on a preliminary PRESTIA test branch passed 886 of 887
tests. In the
[alarm bootstrap test](../../../mise-tasks/_lib/alarm-bootstrap.test.ts) the
local server counted zero POSTs when it expected one. The test uses a 60 ms
total deadline. The failure did not recur in the later root checks for the two
PRESTIA changes. We did not determine the cause or change that deadline.
