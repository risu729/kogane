# Which reward claim survives a late promotion?

[Testing record, 2027-01-01](README.md). Three captures A, B and C have
the same observation time. D is a day older but has the highest artifact
ID. The parser has published each capture before the experiment begins.
We change the order of inserting reward claims, leaving the original
evidence order alone.

## A counterexample

Promote A, C, B, D with no exclusions or replacements. For Ponta, A,
B and C report 563, 49 and 203 points. The previous query returned 49,
the last claim promoted at the newest instant. Balances returned 203,
the claim with the highest artifact ID at that instant. An earlier
attempt to choose the largest balance row ID would return 563. This
example deliberately assigns decreasing balance row IDs to A, B, C.

The [snapshot rule](../../rewards.md) gives C, B, A priority in that
order. Event balances such as V Point Pay instead use the highest source
row ID and therefore prefer A, B, C here. D can win a slot only when
all newer candidates for that slot are absent. If no candidate survives,
the slot disappears.

## Scope and observations

We ran
[the old query](https://github.com/risu729/kogane/commit/93f18bdfb142443052500cf287aeab668c5d5f00)
and the [corrected read](https://github.com/risu729/kogane/pull/2488) on
in-memory CORE stores. The [probe](rewards.ts) uses the repository's schema and
fixtures. Its expected result comes from filtering a fixed priority list for
each holder and bucket. No SQL computes that list.

Each profile had 24 promotion orders × 16 subsets of excluded captures ×
16 subsets of replaced parses. A replacement publishes a parse with no
claims. Each mask uses the low bit for A and the high bit for D. We count
both masks independently even when they hide the same rows.

| Profile | Old query disagreed, out of 6,144 states | First order | Old quantities | Expected and observed after |
| --- | ---: | --- | --- | --- |
| Ponta | 496 | A C B D | 49 | 203 |
| WESTER | 496 | A C B D | 37, 12 | 190, 13 |
| V Point Pay | 496 | A B C D | 203 | 563 |
| Sparse fixture | 512 | A C B D | 150, 151, 404 | 304, 151, 404 |

All four first examples have both masks zero. WESTER's two rows share
one balance observation. The sparse fixture assigns two holders and
three slots to a test program registered under Ponta. The Ponta parser
does not emit that shape. The three slots have candidates {A, B, C},
{A, B} and {A, C} at the newest instant, respectively.

The old query differed in **2,000 of 24,576 states** on one filtered
read per state. A separate permutation count using only candidate sets
gave the same total. For a single tied slot, exactly two of A, B, C
survive in 36 mask pairs (three choices of missing candidate × three
ways to hide it × four possibilities for D). The old winner is wrong
in half the orders, giving 432 states. All three survive in four mask
pairs and the old winner is wrong in 16 orders, giving another 64.

After the change, **147,456 comparisons agreed**. We compared holder,
bucket, parse ID, source row ID and exact quantity on the direct query,
the memo-backed query and the holdings page, each with and without a
program filter. These six reads per state are distinct from the single
read used to count old-query disagreements. A state with several wrong
rows counts once. The test starts with parsed evidence. Separate
[Processor tests](../../../services/processor/test/reward-claim-visibility.test.ts)
exercise parsing and stored projections.

## Controls

We modified copies of the corrected SQL one condition at a time. Each
count is the number of states in which the filtered direct read differed
from the model. A dash marks a control omitted for that profile.

| Change | Ponta | WESTER | V Point Pay | Sparse |
| --- | ---: | ---: | ---: | ---: |
| Ignore run visibility when breaking a tie | 464 | 464 | 464 | 512 |
| Allow a different observation time | 486 | 486 | 486 | 486 |
| Reverse the tie ordering | 32 | 32 | 32 | 32 |
| Use only row IDs for snapshots or prefer artifacts for events | 960 | 960 | 960 | 960 |
| Ignore the bucket | — | 496 | — | 496 |
| Ignore the holder | — | — | — | 496 |

## Replay locally

Use a complete clone with [dependencies installed](../../ci.md#local-commands).
Run from the root containing this record. Bun 1.4.4 loads the comparison
SQL from a second, detached checkout. The old checkout needs no install.
The [saved full run](rewards.jsonl) has one JSON line per profile with
counts and the first disagreeing inputs, expected rows and observed rows
for each control. Each row lists the holder, bucket, parse ID, source row
ID and quantity, in that order. A mismatch on a corrected read fails the
run.

```sh
probe="$PWD/docs/research/testing-2027-01-01/rewards.ts"
work="$(mktemp -d)"
git worktree add --detach "$work/old" 93f18bdfb142443052500cf287aeab668c5d5f00
mise exec -- bun --no-install "$probe" "$work/old" --quick
mise exec -- bun --no-install "$probe" "$work/old" --full > "$work/rewards.jsonl"
diff -u "$(dirname "$probe")/rewards.jsonl" "$work/rewards.jsonl"
git worktree remove "$work/old"
```

The quick sample uses eight mask pairs, 768 states, 4,608 comparisons and 260
old-query disagreements. It is a subset of the full run. The measurements used
[this post-fix tree](https://github.com/risu729/kogane/commit/e914e0637545fad605ef9081e2d504737b3a43de).
If the query text or schema has changed, run the same commands from that tree
with `probe` pointing to this script. Fixture changes can also change IDs in
the saved rows. The script rejects a control whose text replacement no
longer changes the query.
