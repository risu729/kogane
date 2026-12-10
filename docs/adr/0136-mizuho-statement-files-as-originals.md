# ADR 0136: Mizuho keeps the recent-statement CSV and PDF unchanged, without parsing

- Status: accepted (merged 2026-12-10 in
  [#1881](https://github.com/risu729/kogane/pull/1881))
- Date: 2026-12-10
- Decided by: the owner, 2026-12-09 22:01 UTC
  (「情報が増えないなら解析はいいけど、原本としては取るべき」: "if they add no
  information, no parsing is needed, but they should be kept as originals"); the
  storage design below follows it
- Issue: [#441](https://github.com/risu729/kogane/issues/441)
- Carried by: `services/collector-mizuho/src/client.ts` (`downloadStatement`),
  `services/collector-mizuho/src/storage.ts` (`mizuhoRunPlan`),
  [collection](../collection.md#mizuho-bank-servicescollector-mizuho-kogane-mizuho-collector),
  [source notes](../sources/mizuho-bank.md#statement-file-downloads-observed-on-2026-12-10-utc)

## Context

Mizuho Direct's ordinary-account history page offers `CSVダウンロード` and
`PDFダウンロード` for the period it shows. Since 2026-11-09, the collector reads
that page for the bank's whole window: from the first day of the second
preceding month to today. The two files repeat that period and those rows, so
they add no information that the collector does not already publish. Until now
the collector kept only sanitized HTML (`sanitized_provider_capture`, a
`redacted` step); nothing Mizuho sent was kept byte for byte. Mizuho Direct
Passbook, the only longer history, covers only time after enrollment, and
enrolling is a settings change, so it is not used.

Both downloads were observed on 2026-12-10, in an owner-approved read-only
session
([source notes](../sources/mizuho-bank.md#statement-file-downloads-observed-on-2026-12-10-utc)).
Each is a POST of the history form itself. The response is 200 at the same path,
`application/octet-stream`, `attachment`. The download leaves `_TOKEN` and
`POSTKEY` usable. A new PDF is generated on every download. The CSV is Shift_JIS
and starts with a preamble.

## Options considered

1. Parse the CSV into transactions: it would duplicate the HTML history's rows
   under a second identity, and the owner asked for no parsing.
2. Keep the files with a metadata-only parser and a `dataset_snapshot_policies`
   row, as SBI Shinsei's monthly reports do
   ([ADR 0097](0097-sbi-shinsei-monthly-report-evidence.md)). Mizuho artifacts
   carry `dataset = NULL` on purpose: the parsers select them by key and unit
   (`descriptors.ts`). So a unit-scope policy would match only after a new
   registration contract maps Mizuho datasets. That would re-register older
   runs and risk listing Mizuho transactions twice. The parser would only
   re-check a digest and a size that the terminal already records.
3. Keep the files as unmodified `provider_export` artifacts, with no parser,
   dataset, migration or registration change (chosen).

## Decision

After an account's history page has been read and parsed, the client posts the
two observed downloads with that page's current form state and period:
`/servlet/ACCHST0411003B.do` (CSV), then `/servlet/ACCHST0411004B.do` (PDF).
Each download:

- starts only while 20 seconds remain of the run's 60-second budget for itself,
  plus 20 seconds for each account whose HTML reads are still to come;
- has its own bound of 15 seconds, cut short so that it never eats into the
  later accounts' 20 seconds each (and leaves itself 10 seconds of the rest);
- is not tried at all after a download in the same run timed out, failed on
  the network, answered a non-200 status or answered something other than a
  file (`statement-skipped-budget` is recorded instead), so a slow or refusing
  bank costs statement files, never a later account's balance or history;
- is refused unless:
  - it answers 200 with no redirect;
  - its type is `application/octet-stream`;
  - it is an `attachment` with the expected extension;
  - it is at most 2 MiB;
  - a PDF starts `%PDF-`;
  - a CSV decodes as Shift_JIS, starts with the `支店名,` label and contains the
    observed header row `明細通番,日付,お引出金額,お預入金額,残高,お取引内容`.

An HTML page in the response (an error or sign-in page) is refused, never
stored. The download does not navigate, so the form state is kept. Cookie
updates in a download's response apply as they would in a browser, whether or
not the file is kept. The run plan checks once more that each file's key,
unit, dataset, media type and first bytes agree before writing it.

Each kept file is stored byte for byte:

| Field         | Value                                                         |
| ------------- | ------------------------------------------------------------- |
| Artifact key  | `ordinary/<branch>-<account>/statement/<from>-<to>.csv\|.pdf` |
| Role          | `provider_export`                                             |
| Media type    | `text/csv` or `application/pdf`                               |
| Steps         | none (the descriptor's fidelity is `exact`)                   |
| Unit          | `ordinary:<branch>:<account>:statement-csv\|pdf:<from>:<to>`  |
| Unit kind     | `document`, `complete`                                        |
| Period format | `<from>` and `<to>` are the requested bounds, as `YYYYMMDD`   |

The provider's filename is not kept. DATA objects stay content-addressed.

A download that yields no file is not a failed unit. It writes no unit and
records a closed code. The `mizuho-collection-result` log record carries them
as `statementIssueCount` and the distinct `statementIssueCodes`, beside
`statementFileCount`. The codes are
`statement-skipped-budget`, `statement-timeout`, `statement-network-error`,
`statement-http-error`, `statement-unexpected-response`,
`statement-too-large`, `statement-invalid-pdf` and `statement-invalid-csv`.
Mizuho has no unit scope, so a failed unit would make the run partial, and the
parsers refuse a partial run's artifacts. One missing file would then stop that
day's balance and history publication. The next run's window overlaps by about
two months, so one missed day loses no file coverage.

Every daily run downloads both files. The window's end moves each day, so the
bytes differ each day anyway. A monthly rule would need a CORE checkpoint, or
would lose a month when its one run failed. The cost is two small files per
account per day: the observed empty-window PDF was about 3.8 KB, and the CSV
417 bytes.

## Consequences

- The bank's files for each day's window are kept as private evidence and can
  be fetched through the raw evidence read. Nothing is parsed or published from
  them. A populated window's row format and any row limit remain unobserved,
  and they are not needed for this.
- The `provider-data-types-v1` catalogue keeps Mizuho `document` as
  `not_collected` (#441). That status means that no parser publishes the type,
  and none does, by this decision. Its comment says that the files are kept.
- `kogane.collection-quality.read` does not list the files, because Mizuho
  artifacts carry no dataset. The log record is where a repeated download
  failure shows. `mizuho-collection-result` stays `console.log`, like the rest
  of this collector's result record, so it creates no Workers Issue.
- The existing HTML, parser, registration and publication paths are unchanged.
  The largest run grows from 11 to 31 artifacts and registers by resuming in a
  second invocation of the per-invocation operation budget, as partial runs
  with many failed units already do.

## Verification

- `services/collector-mizuho/test/client.test.ts` ("statement files"):
  - both observed routes are posted with the history page's state and period;
  - the bytes are kept unchanged under the keys and units above;
  - the form state stays current, and the next account's reads still work;
  - an HTML page, an inline file, the other extension, a redirect, a 5xx, a
    non-PDF body and an oversized file are refused without failing the account;
  - a CSV without the observed header is refused, and the PDF is still kept;
  - a transport failure stops later downloads;
  - a hanging request and a stalled body time out on their own bound, and the
    second account's history is still read;
  - the later accounts' reserve holds, and a low budget skips downloads;
  - downloads use the refreshed state after the period read.
- `services/collector-mizuho/worker-test/collection.test.ts`: the terminal
  holds the files as `provider_export`, with no transformation and `document`
  units, and DATA returns the same bytes. A statement issue leaves the run a
  `success` and appears in the result record.
- `services/processor/test/mizuho-registration-budget.test.ts`: the 31-artifact
  run registers within two invocations.
- Production, 2026-12-10 21:25 UTC (the first run after deploy): the run was a
  `success` with 4 artifacts; `mizuho-collection-result` had
  `statementFileCount: 2` and `statementIssueCount: 0`, and both downloads
  traced HTTP 200 (`statement` phase 1,952 ms). The fetch run registered.
