# ADR 0163 – Read the WESTER point history by month

- Status: accepted (merged 2026-12-26 in
  [#2386](https://github.com/risu729/kogane/pull/2386); owner, 2026-12-26 08:59
  UTC: collect the 13 months once and then add to them daily)
- Date: 2026-12-26 UTC
- Scope: the monthly search of
  [WESTER Points](https://github.com/risu729/kogane/issues/498). The breakdown
  behind `内訳`, limited and top-up-only points and the Wesmo! wallet are
  outside it.

## Context

The points page that the collector opens for the
[balance](0145-wester-points-balance.md) searches one month at a time, for the
current month and the 12 before it. Older months can't be read any more. The
[look of 2026-12-26](../sources/wester.md#16-2026-12-26-utc--history-search)
settled what kept the history out before: a decrease carries a minus sign, each
row is a table of its own, and the page has a pager, whose two words were no
control in any month. The page gives a row no id, and a month no count and no
balance after a row.

## Options considered

- Send the search over HTTP with the browser's session. It saves page loads, but
  the request would be the collector's own copy of a form that the page fills
  in.
- One unit for the whole history, whose rows get an id made of their day, texts
  and amount. A row that JR West corrects would get another id, and Transactions
  would list both.
- Press the page's own search button for each month, and store one unit per
  month, of which Transactions shows the newest capture, as for the
  [JMB activity](0156-jmb-mileage-activity.md). Chosen.

## Decision

CORE 0193 registers `wester-points-history` version 1.0.0 for the dataset
`points-history` of the source `wester`, with unit eligibility and no snapshot
selection. It reads `points-history/YYYY-MM.json` from the unit
`points-history:YYYY-MM`: the month and the day, place, content, points and
remark of each row as displayed.

- After the balance the run chooses a month and presses `検索`, one month after
  the other. The search only reads. No other control is pressed.
- A result counts only at the search's own address and with the asked month
  selected. A month is empty only when the page says
  `データが1件も検索されませんでした`. A pager with anything but its two plain
  words refuses the month with `history-paged`, because a further page was never
  seen, and so does a full page of 100 rows. Any other table, column or row form
  refuses it with `history-unsupported`.
- The amount is the displayed quantity in `WESTER_POINT` with its sign, on the
  account `wester:member:points`, because the row does not say which kind of
  point it changes. The status only repeats the sign (`reported-increase`,
  `reported-decrease`). The texts do not decide it, because an award can say
  `利用` too. Whether a decrease is a use, an expiry or a correction stands in
  the text alone, and no reader guesses it. A zero was never seen and is
  refused.
- The remark can name a shop or a booking. It is stored as displayed, because
  nothing else tells two uses of a day apart. No row text enters a log.
- The parser joins `UNIT_CAPTURE_PARSERS`
  ([docs/read-model.md](../read-model.md)). A month without rows never hides
  rows shown before.
- The family is `reward-exchange`, which has no event writer. The metric is
  non-additive: the balance is read on its own, and nothing is calculated from
  the rows.

A scheduled run searches the current month and the two before it, a requested
run all 13.

The balance and each month fail separately. The balance policy therefore moves
to unit eligibility, with version 1.1.0 of its parser, which accepts a complete
balance from a partial run. The reward promotion takes it from such a run too,
or the expiry list would keep older rows than the balance shows. A run without
the balance still counts as failed for its job, so that `limited-points` and
`unknown-section`
([ADR 0145](0145-wester-points-balance.md#amendment-2026-12-24-utc--collection))
stay as visible as before. A run that lacks only a month is completed and
partial, with the month's code.

## Consequences

The button was pressed by hand once, on the points page. That it works the same
on a result is first shown by the first requested run; a page that differs fails
its months with a code.

A lost row can't be noticed: no count or running balance would show it. A row
corrected more than two months back is noticed only by a requested run. If every
row of a month disappears, Transactions keeps the older ones.

The breakdown of an award, its kind of point and its own expiry, is not stored.
It takes one more request for each row, and the balance already shows what
remains by through-day.

## Verification

Synthetic tests cover signs, repeated rows, an empty month, a month too many and
refusals of another day, order, column or number form. Offline Chromium tests
drive the search from the balance page and from a result, and refuse another
month, an error page, a further page and a missing sentence. A Processor test
takes runs with a failed month through registration, shows a revised month once
and keeps the balance current. The page functions follow a look at the live page
in the owner's browser on 2026-12-26, of which only counts, shapes and the
labels in the source page were kept.
