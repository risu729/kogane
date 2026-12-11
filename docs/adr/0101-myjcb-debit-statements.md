# ADR 0101: Read observed MyJCB debit statement rows separately from credit payments

- Status: accepted (merged 2026-11-11 in
  [#1276](https://github.com/risu729/kogane/pull/1276))
- Date: 2026-11-10
- Issue: [#1239](https://github.com/risu729/kogane/issues/1239)

## Context

The owner's authenticated, read-only observation confirmed MyJCB debit
statement pages, fifteen offered month positions, desktop/mobile copies of
the same rows, and two different desktop schemas. An ordinary transfer and
a negative difference can share their merchant and approval number.
The separate `od_details` route is a different statement surface: all fourteen
offered past months explicitly reported no charges in the observation.

## Options considered

1. Reuse the credit ledger/payment model. Rejected: debit transfer dates,
   difference dates and provider statuses carry different evidence.
2. Deduplicate by approval number. Rejected: that drops the observed difference.
3. Parse the sanitized desktop tables, retaining each section and its provider
   columns separately. Chosen.

## Decision

`myjcb-debit-ledger@1.0.0` reads dataset `debit-detail` as sanitized HTML.
The collector and parser share the same structural reader. It admits only the
observed six-column ordinary and seven-column difference schemas inside
`.pc-disp`, skipping `.sp-disp` duplicates. The only supported difference
status is `銀行振替済`; changed status, columns or row shape fails closed.

Each observation retains the original columns and section. Provider debit
amounts become outflow-negative transaction observations; a signed difference
retains its sign before that explicit conversion. Nothing creates a cash
reconciliation, a credit payment, an adopted purchase or a cross-account match.
Difference status `銀行振替済` is recorded verbatim in provider metadata and
maps to the closed observation status `bank-transferred`; ordinary rows use
`transferred`. Transaction-family registry v4 records fingerprint identity
and an unsupported purchase writer for these rows. Debit transfer rows are
not classified as credit-card settlements.

Registration v6 adds only `debit-detail` and `debit-other-detail` sanitized
HTML datasets. Versions v1 through v5 retain their earlier mappings, and debit
menus stay evidence-only. Parser releases are self-registered as usual.

External IDs fingerprint the section and complete row contents, with an
occurrence suffix for identical rows within one page. Month position and
capture time do not participate, so a row moving through the rolling selector
keeps its ID. Approval number alone never identifies a row.
The production transaction reader ranks `myjcb-debit-ledger` observations by
source, account, parser and external ID, retaining the newest witness across
overlapping month pages and later runs. Raw observations remain append-only;
ordinary and difference sections retain distinct identities.

Zero rows require exactly one observed `p.comment` no-details marker naming
the exact period selected in `select[name=seq]`. Missing tables or unfamiliar
empty wording remains unread/partial. Each daily run enumerates the currently
offered month positions and reads all of them without a cursor or request
window. Unknown months are retained as evidence and reported unread.

The separate difference/other menu is read after ordinary statement capture.
Every offered sequence in `1..14` is read with the official Shift_JIS-encoded
`inquiry` parameter. `myjcb-debit-other-statement@1.0.0` admits only the
observed explicit no-charges heading. A separate `:debit-other` terminal unit
is complete only when every offered period states that absence; unfamiliar
content is retained as sanitized evidence and the unit is partial. The parser
refuses nonempty/unrecognized pages and publishes no invented amount.

Migration `0090` adds eligibility-only policies (`unit_scope=unit`,
`snapshot_selection=0`) for the two new datasets. A successful connection or
other-statement unit can be parsed when a different connection failed in the
same run. It does not select one rolling month as a replacement for all the
other months, and changes no existing dataset policy.

The observation does not establish a safe display-switch implementation:
the relay response bodies and a stable per-card identity remain unproved.
Switching stays deferred. Each independently configured credential connection
can collect the observed debit routes. Adding credentials remains the owner's
action; no secret is read or changed. This PR is related to the issue and does
not close its all-confirmed-cards acceptance criterion.

## Consequences

The catalogue names the debit parser under both card usage and statements,
while retaining `partial`: unsupported difference statuses, document formats,
and unobserved routes are not complete collection. The separate nonempty
`od_details` schema remains unsupported. PDF/CSV bytes were not observed in
this work and are outside this parser contract.

Deploying code proves neither successful owner authentication nor a production
scheduled capture. Existing evidence is unchanged; future captures append new
objects and observations.

## Verification

Synthetic tests exercise offered-month enumeration, collection, sanitization,
shared evidence planning, parsing of persisted bytes, duplicate mobile markup,
signed differences sharing an approval, stable identity across month positions,
explicit empty periods, and refusal of unknown statuses and invalid dates.
Separate-route tests cover all fourteen offered periods, exact query encoding,
known-empty terminal coverage, and preservation/refusal of unknown content.
No provider values are used in fixtures.
The processor regression runs the real debit collectors through shared R2,
registration, metadata extraction, publication and the production transaction
reader. Two overlapping month pages followed by a later capture read as one
ordinary row and one signed difference, even when the approval number matches.
The collector's HTTP debit module is separate from browser authentication, so
the processor test checks its real collection boundary without importing a
browser runtime or browser DOM globals.

## Amendment 2026-12-10: switching is adopted

The 2026-12-09 observation established the relay responses and a stable
per-card identity, and [ADR 0137](0137-myjcb-in-run-card-switch.md) switches
one login's display to the cards `MYJCB_CARD_SWITCH` names. The deferral above
is withdrawn; a separately configured credential per card still works.

## Amendment 2026-12-10: a period's original files are kept, unparsed

The 2026-12-09 observation
([source notes](../sources/myjcb.md#display-switch-relay-and-card-labels-2026-12-09))
saw a nonempty ordinary period offer `debitDetailCsv.html?seq=N` and
`debitDetailPdf.html?seq=N`, and empty periods offer neither. Both files repeat
the period's page, whose rows this ADR's parser already publishes. The owner's
rule for such files (2026-12-09 22:01 UTC,
「情報が増えないなら解析はいいけど、原本としては取るべき」: "if they add no
information, no parsing is needed, but they should be kept as originals", first
applied in [ADR 0136](0136-mizuho-statement-files-as-originals.md)) applies:

- After a period's page is read and is the period it asked for (its selected
  `seq`), the collector requests each file that page offers by an anchor whose
  href is exactly the observed path with only `seq` equal to the page's own,
  CSV then PDF (`debit-csv`, `debit-pdf` in `src/policy.ts`, GET only).
- A file is kept only as the observed typed attachment
  (`text/csv;charset=Windows-31j` or `application/pdf`), at most 8 MiB and
  within the run's 32 MiB document budget that credit files share; a CSV must
  decode as CP932 and hold exactly one `◆ご利用明細内訳（お振替済分）` line
  directly followed by its observed header, a PDF must start `%PDF-1.4` and end
  `%%EOF` (`validateMyJcbDebitExport`). The run plan checks the bytes again.
- It is stored byte for byte as `provider_export` at
  `<connectionId>/debit-document-NN.{csv,pdf}` on the connection unit, beside
  the page. The registration table names no dataset for that key, so no parser,
  dataset policy, migration or registration version is involved and its rows
  are never published twice. The collector's manifest records it as
  `debit-csv` or `debit-pdf` with `statementState: debit`.
- A file that is refused, fails or finds the budget spent is logged as
  `myjcb-debit-document-skipped` with a closed code and never fails the period,
  the connection or the run: the page already carries its rows. The one
  exception is session denial: a file request answered with a redirect, 401,
  403 or 429 says the session is no longer usable (the collector's stop
  conditions), so, as for credit files, nothing further is read for the
  connection. Its debit stage stops at that period with stop code `debit`,
  keeping that period's page and every earlier one, and no other card is
  switched to ([ADR 0137](0137-myjcb-in-run-card-switch.md)).

Credit files keep their own per-file units
([ADR 0107](0107-myjcb-point-history-and-document-boundary.md)); a missing
debit file is only logged, as ADR 0136 does for Mizuho, because the period's
page, which is kept and parsed, already holds what the file repeats.

Verification: `test/debit-documents.test.ts` (offers, envelope, budget, skipped
files, session denial, run-plan checks) and the Processor's `myjcb-shared-r2`
debit regression, where the files register with no dataset and the parsed count
is unchanged.

## Amendment 2026-12-11: the empty other-statement page carries the site logo heading

The first production run that reached debit cards (2026-12-10 21:00 UTC,
through [ADR 0137](0137-myjcb-in-run-card-switch.md)) kept 28 other-statement
pages from two cards. They were byte-identical and carried the exact marker at
`div.main > div.main-header > h1.heading01-01`, with no table. They also carried
the site header's `h1.logo`, which the synthetic page behind the rule above did
not have. The check required the marker to be the page's only `h1`, so every
page read as unobserved (`debit_other_unobserved`) and the unit stayed partial.

`myJcbDebitOtherIsEmpty` now requires the following, and nothing else:

- exactly one `div.main`;
- exactly one `h1` directly under its `div.main-header`, and that `h1` is the
  exact marker;
- every other `h1` on the page has the class `logo` alone;
- no table anywhere on the page.

Because the module changed, both debit parsers are now version `1.0.1`; the
ledger's behaviour is unchanged.
