# ADR 0153 – Read EX points as one membership with dated parts

- Status: proposed until the PR merges
- Date: 2026-12-24 UTC
- Scope: the EX point pages of
  [Smart EX](https://github.com/risu729/kogane/issues/460). Trips, receipts and
  card charges are outside it.

## Context

[The member check](../sources/smart-ex.md#ex-point-pages-2026-12-24-utc) read
two pages. The balance page shows a total, a basic and a limited part, and the
amount valid through each day. The history page lists one month at a time
without a row id. No month contained a row that uses points, so its label for
the action, its sign and its reason are unknown.

## Options considered

- Keep only the total. That drops the expiry days, which are the reason to
  collect points.
- Publish each dated row as its own balance. The same points would then count
  in the row, the part and the total.
- Publish the total and its two parts as non-additive measures, and keep the
  dated rows as detail of their part. Chosen. WESTER and d POINT are read the
  same way ([ADR 0145](0145-wester-points-balance.md),
  [ADR 0143](0143-d-point-observations.md)).

## Decision

CORE 0163 registers the two datasets of the existing source `smart-ex`, which
enters `source-authority-v14` as a direct witness. The member reference
`smart-ex:member:points` and its slots `total`, `basic` and `limited` are one
reward account in `EX_POINT`. The reward program is `program:ex-point` in
`points:ex-point`.

Both version 1.0.0 parsers read a UTF-8 JSON projection of the labelled cells
with a null URL and a 256 KiB limit. Each accepts an independently successful
unit of a partial run, and binds the dataset, unit, file and month first.

- `smart-ex-points-balance` reads `points-balance.json`. The rows of a part must
  add up to the part and the parts to the total. Otherwise the page is refused,
  because a lost row would look like a smaller holding.
- `smart-ex-points-history` reads `points-history/YYYY-MM.json` from
  `points-history:YYYY-MM`. 反映日 is the day of the row and must lie in the
  month. 獲得 must be positive and 失効 negative. Any other action refuses the
  month until its meaning is seen. The [collector](#collection) stores
  the month even when it holds such a row, so that a later parser version can
  read it. For a ride, the day, the reservation number and the journey are kept
  apart, and a ride written in another form refuses the month. Any other reason
  is kept whole.
- The projection counts the items of the pager. More than one page has not been
  seen and is refused, because a month cut at its first page would hide rows
  that an earlier capture showed.
- An empty month needs the page's own empty message. Its claim, like that of a
  month with rows, is a window of unknown completeness.

The history joins `UNIT_CAPTURE_PARSERS`, so Transactions shows the newest
capture of each month that has rows ([docs/read-model.md](../read-model.md)).

## Consequences

Which activity sets or moves an expiry day was not checked. Keep
`rule:ex-point:validity` unsupported with `needs-rule-verification`. The
displayed days stay readable as provider facts, and no deadline is calculated.
No reward claim is promoted and no economic event follows. The first month with
used points will fail to parse visibly, and needs a new parser version.

## Collection

The owner asked at about 14:00 UTC on 2026-12-24 to move the open issues
forward. `kogane-smart-ex-collector` signs in once in Browser Run and follows
the menu's own link to the travel site. These alternatives were rejected:

- Replaying the sign-in over plain HTTP. The site keeps its page state in hidden
  fields and loads what is probably a bot-protection script, and nothing shows
  that a session made that way is accepted.
- Storing only what the parser accepts. A month with used points would then be
  lost, although the page offers only 12 months. The collector checks the shape
  of the projection, and the parser judges the text.

A scheduled run reads three months and a requested run all 12. CORE 0165 seeds
the daily job disabled at 08:00 JST. The sign-in from a new browser remains
unproven until the first production run. A request for a one-time code stops the
run and is never answered.

## Verification

Synthetic tests cover the sums, a part of zero, the signs, repeated rows, the
reason forms, the pager, the empty month and the refusals. A sealed run through
the Processor publishes the balance and two independent months, skips a failed
one, binds one member and lists a month captured twice once. Offline Chromium
tests drive the browser module through the sign-in, the new tab, both pages and
the refusals, and a run of the collector registers and publishes through the
Processor.
