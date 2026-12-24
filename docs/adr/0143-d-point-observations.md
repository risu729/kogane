# ADR 0143 – Keep d POINT member observations separate from reward claims

- Status: accepted (merged 2026-12-23 in
  [#2158](https://github.com/risu729/kogane/pull/2158))
- Date: 2026-12-21 UTC
- Scope: [d POINT CLUB](https://github.com/risu729/kogane/issues/463).
  At 14:27 UTC the owner authorized read-only investigation and
  implementation of feasible routes.

## Context

[Two member checks](../sources/d-point.md) exposed point details, a
one-year expiry preview and monthly activity. Both used an existing
Chrome profile. A fresh sign-in and renewal remain unverified.
The limited quantity is part of the displayed total. Future losses
lack a category. An award's stated deadline gives no remaining quantity.

## Options considered

- Add the total and the split. That counts part of the same membership
  twice, even before considering linked displays at other providers.
- Allocate future losses by matching quantities or dates. Equal values
  do not establish a link to an award or a point category.
- Read the three views as observations with separate scopes and preserve
  each date's original meaning. Chosen.

## Decision

CORE 0146 registers `d-point` as a direct witness in
`source-authority-v6`. Bind only the fixed member reference and its
three balance slots to the same source account. Leave displays from
other providers and any second membership unresolved. Use `D_POINT`
as the unit of observation and `points:d-point` for the reward program.

Both version 1.0.0 parsers read a UTF-8 JSON projection of the observed
cells with a null URL and a 1 MiB limit. Each accepts an independently
successful unit of a partial run. Validate the exact fields and the
binding between source, dataset, selected month, unit and file before
publishing any rows.

- `d-point-balance` reads `balance.json` from unit `balance` of dataset
  `balance`. Retain the total, the included limited points and their
  exact difference as three non-additive measures. Reject an impossible
  split. Only the two displayed inputs and their arithmetic difference
  define the snapshot. The optional one-year expiry list stays on the
  total as unclassified context of unknown completeness. A missing
  inquiry is unknown. An empty list has no verified shape.
- `d-point-history` reads `history/YYYY-MM.json` from `history:YYYY-MM` of
  dataset `history`. Require the all filter and keep repeated rows. The
  reflection day belongs to the chosen month. The usage day and any award
  deadline remain separate civil dates. Preserve only explicitly marked limited
  status. An unmarked row is unclassified. The marker and the usage date are
  each optional on an award and on a use, and an absent one stays absent. An
  expiry is accepted only on a marked award, the one row type where it was seen.
  Any other combination refuses the whole month. Require the observed empty
  message for a zero-row response. Even then the coverage claim is a window of
  unknown completeness. No capture proves that an earlier row was wrong.

No row has a provider id, so the same row in two captures of one month
can't be recognised, and matching by value would merge true repeats. The
Transactions read therefore shows one capture per month: the newest
published one that has rows (`UNIT_CAPTURE_PARSERS`,
[docs/read-model.md](../read-model.md)). An empty message alone proves
nothing about a month, so it never hides rows shown before. Older captures
and their rows stay stored as evidence. `epos-monthly-usage` has the same
gap and the same meaning of an empty month
([ADR 0141](0141-epos-inquiry-observations.md)), so it uses the rule too.

## Consequences

[The documented validity rules](../sources/d-point.md#expiry-policy-checked-on-2026-12-21)
do not establish qualifying activity for every row. Keep
`rule:d-point:validity` unsupported and unverified. No inferred
deadline, remaining lot, reward claim, debit from an upcoming loss or
economic event follows. None of the parsers introduces a producer,
schedule or unattended sign-in. A new layout, category or authentication
step needs separate evidence before use. Both displayed balance fields
must be present: whether the page omits the limited block at zero was not
observed, and such a page is refused.

## Verification

Synthetic refusal and coverage tests check the selected month, filter,
dates, signs, icons, duplicate rows, split and missing inquiry. A sealed
run through the Processor publishes a balance and two independent months,
skips a failed month, binds one member, returns three measures and
promotes no reward claim. A month captured again is listed once.
`packages/read-model/test/unit-captures.test.ts` compares the selection with
a separate model and with the collection quality read, and checks its plan.
