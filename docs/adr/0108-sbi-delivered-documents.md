# ADR 0108: SBI delivered-document evidence and bounded continuation

- Status: accepted (merged 2026-11-13 in
  [#1281](https://github.com/risu729/kogane/pull/1281))
- Date: 2026-11-11

## Context

[Issue 1248](https://github.com/risu729/kogane/issues/1248) requests scheduled
archival of electronically delivered reports. The
[dated observations](../sources/sbi-securities.md#2026-11-11-observed-bootstrap-producer-and-current-mailbox-contract)
establish the new mailbox's literal bootstrap grammar, counted current list,
eight representative single-PDF detail shapes and selected native PDF
responses. They do not prove an HTTP-only session or a scheduled archive.

The existing source already has an HTTP-only session, a private DATA binding,
a source execution lease and terminal-last persistence. Original documents
must remain immutable evidence without creating duplicate financial facts.
An unbounded in-memory walk would compete with existing financial collection
and the thirteen-minute lease-holder deadline.

## Options considered

1. Execute provider JavaScript or use a browser in production. This adds an
   execution surface and runtime absent from the existing collector.
2. Require every report to finish in each run. This can indefinitely starve a
   suffix after a memory or execution bound.
3. Extract only witnessed DOM/AST shapes, archive independently validated PDFs,
   and resume a bounded round-robin walk after durable terminal persistence.

## Decision

Use option 3. Existing domestic and foreign collection runs first. The mailbox
uses the remaining budget until collection start plus eleven minutes, leaving
time for terminal persistence within the existing holder limit.
The existing financial terminal is persisted before mailbox work begins.
Mailbox artifacts, failures, units and ranges belong to a separate terminal
with run ID `<financial-run-id>-mailbox`, sharing the acquisition reference and
start time. A mailbox refusal therefore cannot change financial run-scope
eligibility. The operation reports every known durable run ID even if mailbox
collection, persistence, cursor commit or the enclosing lease later fails.
This prevents a new instance of
[issue 1296](https://github.com/risu729/kogane/issues/1296); existing financial
supplementary-unit isolation remains that issue's separate scope, and a failed
financial core remains ineligible.

Only exact observed navigation destinations and POST forms are admitted.
Redirects are manual, bounded and never replay a secret-bearing POST. HTML
follows HTTP/meta charset declarations; parse5 extracts forms and Acorn checks
the entire observed bootstrap grammar without evaluation. Cookies are scoped
by origin/domain/path/secure, and invalid-domain responses are refused. All
handoff material remains request-local and is excluded from artifacts and logs.

The current list needs closed schemas, unique row identities, an exact stated
count and independent issued-summary agreement. Supported single-PDF details
are checked individually; unsupported kinds and sibling failures remain visible
without suppressing verified documents. Multiple files and non-PDF formats
remain unsupported. Null/string detail variants are limited to the observed
fields; no document field receives a financial interpretation.

Each original PDF has its own unit and kind/date/stable-row/content-hash
artifact locator. The stable row hash includes the provider's business/user,
kind, base date and sequence fields, independently of read state, title and
PDF bytes. Raw identifiers and titles remain private metadata. Identical bytes
reuse one content-addressed DATA object, distinct identities keep separate
references, and changed bytes create another immutable revision.

The operational-mutable `sbi_mailbox_progress` table stores only a next-identity
hash and the last persisted run ID. Under the existing source lease, a current
list is sorted by identity hash, starts at the pointer and wraps once. The
pointer is updated only after terminal persistence, including a persisted
partial provider outcome, with a previous-run comparison and idempotent retry. A
failed persistence never advances it. A missing cursor target chooses its sorted
successor, wrapping if needed. Completed cycles refetch earlier PDFs; no
provider identity is assumed to imply immutable bytes. The original lease abort
signal gates every mailbox request and loop iteration, cancels response
streaming, and is checked again before cursor commit. Early lease loss leaves
the pointer unchanged while already verified evidence may still be persisted.
Unrelated financial transports retain their existing behavior.

Responses are bounded before buffering: 256 KiB HTML, 2 MiB JSON, 4 MiB per PDF,
and 48 MiB retained PDF bytes per run. Reaching the whole-run byte/deadline
budget stops further downloads and records partial units, with the first
unretained identity as the next pointer. An oversized individual response fails
only that document, preserving progress to valid siblings. No request window
or new public operation is added.

Registration v11 adds only `delivered-document-pdf`, freezing v1–v10 meanings.
Migration 0099 grants its metadata parser independent unit eligibility on
partial parents. The parser emits evidence-only coverage and no observations,
economic events or replacement financial snapshots. The catalogue stays partial.

## Consequences

The new mailbox can progress across bounded runs without overwriting evidence
or claiming unsupported legacy coverage. Cursor storage adds operational state
to the collector's existing D1 lease usage. A failed cursor commit is an
operational error after durable archival; the prior pointer remains safe to
repeat. Only a successful scheduled run can establish the actual HTTP session,
current archive coverage, publication and execution budget. Multi-group, legacy,
multi-file and other-format behavior remains unproved or unsupported.

## Verification

Synthetic tests cover whole-AST/form refusal, scoped redirects and cookies,
token rotation, stream bounds, count corroboration, sibling preservation,
round-robin continuation, cursor comparisons, native byte persistence, duplicate
object reuse, metadata registration/publication and absence of financial facts.
Required workspace/root and repository checks validate the implementation;
no provider collector execution or deployment is part of these checks.

## Amendment 2026-11-18: the current list is bounded by the terminal's unit capacity

Status: accepted (merged 2026-11-19 in
[#1397](https://github.com/risu729/kogane/pull/1397)).

The mailbox terminal states one unit per listed row plus `mailbox-index`, and
a terminal manifest holds at most 1,000 units (`packages/collection`). The
collector accepted lists of up to 1,000 rows, so a list of exactly 1,000 rows
needed 1,001 units: the terminal could not be planned, the archive and the
index failure were both lost behind a generic `operation_failed`, and the
cursor never moved.

Options considered:

1. Refuse above 999 rows with the existing `sbi_mailbox_response_unobserved`.
   This makes the terminal plannable, but an operator could not tell a
   too-large mailbox from an unobserved response shape.
2. Refuse above 999 rows with a distinct closed code.
3. Accept longer lists and archive at most 999 rows per terminal, continuing
   through the existing cursor, or split one acquisition across several
   mailbox terminals. No collector does either today: every other collector's
   unit count is bounded by its own months, pages or connections. Both would
   accept list sizes nobody has observed (whether the unpaged list, its count
   corroboration and the 2 MiB JSON bound hold there is unknown, ADR 0004), and
   option 3's first form leaves listed rows with no unit in the terminal that
   carries their inventory.

Decision: option 2. A well-formed list of more than 999 rows, or a declared
`allCountKen` or issued summary (the sum of the groups' `kofuKensu`) above 999,
is refused with `sbi_mailbox_rows_over_bound`; malformed lists and counts stay
`sbi_mailbox_response_unobserved`. The declared and issued counts are checked
even when fewer rows came back: they are the provider's own statement of the
mailbox's size, and the list was observed unpaged
([SBI Securities source notes](../sources/sbi-securities.md)), so no page is
assumed and a mailbox the terminal cannot hold is named as such rather than as
an incomplete inventory. The refusal is the `mailbox-index` unit's code in its
own mailbox terminal. With no document archived, that terminal's provider
outcome is `failed` and the same code is its run-level safe error code,
registered as the run's provider failure code and as the failed `mailbox-index`
unit report. The financial terminal is unaffected: when it succeeded, the
collection reports `partial` and its scheduled or operation result is
`completed` with both run ids and no failure code, so the refusal is read from
the mailbox run's registration. No document is walked, so no pointer is reported
and the stored cursor is left unchanged.

Consequences: a mailbox of 1,000 or more current rows is not archived, on
every run, until it shrinks below the bound or option 3 is adopted. This is an
open limit, not an observation of the provider; it is visible as the closed
code above, never as a generic failure or an empty archive. A list response
larger than 2 MiB is refused as `sbi_mailbox_response_unobserved` before its
rows are counted.

Verification: `test/mailbox-terminal-bound.test.ts` persists synthetic 999- and
1,000-row lists (the first fills 1,000 units and reports a `null` pointer for a
finished cycle, the second persists the refusal, reports none and still yields a
`completed` scheduled result), and `test/mailbox-contract.test.ts` covers the
row, declared-total and issued-summary bounds (one group past it, or groups that
each fit but sum past it) and the malformed counts that stay unobserved; no
provider was contacted.

## Amendment 2026-12-04: the current mailbox is collected; legacy is out of scope

The 2026-12-02 21:00 UTC scheduled run was the first to archive the whole
current list over the HTTP-only transport: the mailbox terminal stored 151
artifacts (the inventory, plus a PDF and its metadata for each of 75 rows) with
no failure, and by 2026-12-03 03:00 UTC every `delivered-document-pdf` unit was
current under `sbi-delivered-document-metadata`. Earlier runs had stopped on
two provider changes, a new list-row field and the same field required on the
detail and PDF forms; both are now part of the contract.

On 2026-12-04 15:26 UTC the owner ruled the legacy archive (documents on or
before 2022-04-22, a separate link beside the mailbox) out of scope. The
catalogue therefore lists `document` for `sbi-securities` as `collected`,
replacing "The catalogue stays partial" above. Multi-file, non-PDF,
unknown-kind and multi-group details stay refused per document, leaving that
unit partial, and lists over 999 rows stay refused (amendment 2026-11-18).
None of these shapes has been seen on the current list, so they are unobserved
semantics rather than known gaps (ADR 0004); `collected` does not claim
completeness for shapes that never appeared (ADR 0087).

## Amendment 2026-12-24: a daily run downloads recent documents

Status: accepted (merged 2026-12-25 in
[#2306](https://github.com/risu729/kogane/pull/2306)). See
[ADR 0158](0158-recent-months-daily.md). "Completed cycles refetch earlier
PDFs" above now holds for the 1st and the 15th in Tokyo and for requested runs.
Other runs download the documents dated in the current or previous month. A
stored cursor means that a walk stopped at its bound, so the next run walks the
whole list from there, whatever its day.
