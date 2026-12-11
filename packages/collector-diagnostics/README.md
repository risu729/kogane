# Collector operational diagnostics

This module emits structured `collector-diagnostic` events, correlated by an
internally generated run ID. Stage outcomes describe individual operations; only
`stage=terminal` describes the final collection status. A storage error can
follow successful source collection and must not be confused with a provider
failure; GLOBAL PASS and SBI VC still report their shared DATA write under the
`central-import` stage name, although no central import exists any more. SMBC
Direct additionally emits `collector-retry` with its existing retry decision;
logout has its own stage.

Source and stage names, error types and domain error codes use explicit
allowlists. HTTP status is retained only from a numeric error property (100–599)
or exact known collector error formats. Arbitrary exception messages, names,
stacks, URLs, provider bodies, account identifiers and credentials are never
copied into `collector-diagnostic` events. An unknown error remains unknown
rather than being guessed from text. Logging and inspection failures must not
replace the provider result or exception.

`src/trace.ts` emits the detailed `collector-trace` lines of
[ADR 0135](../../docs/adr/0135-collector-trace-logs.md): one per provider
request, per named operation or wait, per reported page and per count. Unlike
`collector-diagnostic` events, these may carry provider text (URL host and path,
query key names, page title, notice text, an exception's first line), always
after `src/redact.ts` has removed the secrets the collector registered and
masked query values, tokens, e-mail addresses, names before 様/さん and every
run of four or more digits (in a URL path, a provider screen name such as
`LOGBNK0000000B.do` is kept whole). They never carry a header, cookie, body,
typed value or stack. Operation, count and source names are kebab-case string
literals from the caller's code (anything else reads `unknown`), not an
allowlist here, because they name the collector's own steps. The current stage
and operation are one value per emitter, not an async context, so a collector
runs the operations of one emitter one at a time.

## Public API

`src/index.ts` (`.` in the package manifest's `exports`):

| export                                       | purpose                                                                                                                                                                           |
| -------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `createDiagnostics(source, runId, options?)` | The per-run emitter: `step(...)`, `failure(...)`, `finish(...)` and the retry event, with the source and run ID fixed; `options.onStage` tells a trace emitter the current stage. |
| `safeErrorDetails(error)`                    | Reduces an unknown thrown value to the allowlisted error type, domain error code and HTTP status, and to nothing else.                                                            |
| `closedErrorType`, `closedErrorName`         | A thrown value's name, or a name received as data, as a closed code.                                                                                                              |
| `safeShape(value)`                           | What a failure's `shape` may carry: closed keys, closed strings, booleans and counts.                                                                                             |
| `withDiagnosticShape(error, shape)`          | Attaches a closed shape to an error, so its failing `step` line carries it (kept only as `safeShape` allows).                                                                     |

`src/trace.ts` (`./trace`):

| export                                 | purpose                                                                                                                                                                                                                             |
| -------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `createTrace(source, runId, options?)` | One invocation's `collector-trace` emitter: `fetch(fetchImpl)`, `op(name, fn, opts)`, `secret(value)`, `setStage`, `page`, `response` (a browser page's response), `requestFailed`, `failure` (a failure no `op` wrapped), `count`. |
| `readPageContext(page, timeoutMs?)`    | A browser page's URL and title for a failed wait's `page` option; the title is dropped after `timeoutMs` (2 s), because a page with an open dialog never answers it.                                                                |
| `observePage(page, trace, { hosts })` (`./page`) | Writes a line for each document, XHR and fetch response and failure and each main-frame navigation of a Playwright or Puppeteer page; assets and a cancelled document load are left out, and with `hosts` so are requests to any other host (navigations are always written). |

`src/redact.ts` (internal to the package): `redactText`, `redactUrl`,
`MAX_TEXT_LENGTH`.

`SafeErrorDetails` is exported as a type for callers that store the result. The
source, stage, error-type and error-code allowlists stay internal: adding a
source or a stage is an edit here plus a failure-path test, not a consumer-side
string.

## Consumers

Every consumer is a collector Worker or, through the bundled copy of
`container.ts`, a collector container; nothing in `services/app`,
`services/processor` or `apps/` uses it.

| consumer                                     | uses                                                   |
| -------------------------------------------- | ------------------------------------------------------ |
| `services/collector-globalpass` (and its container) | `createDiagnostics`, `safeErrorDetails`; the container `createTrace`, `observePage`, `readPageContext` (bundled copy) |
| `services/collector-mobile-suica`            | `createDiagnostics`, `safeErrorDetails`, `createTrace` |
| `services/collector-myjcb`                   | `createDiagnostics`, `safeErrorDetails`, `createTrace` |
| `services/collector-sbi-securities`          | `createDiagnostics`, `safeErrorDetails`, `createTrace` |
| `services/collector-mizuho`                  | `createTrace`                                          |
| `services/collector-moneyforward`            | `createTrace`                                          |
| `services/collector-prestia-bank`            | `createTrace`                                          |
| `services/collector-sbi-shinsei` (container) | `createTrace`, `observePage`, `readPageContext` (bundled copy) |
| `services/collector-sbi-vc-trade`            | `createDiagnostics`, `createTrace`                     |
| `services/collector-smbc-direct`             | `createDiagnostics`, `createTrace`                     |
| `services/collector-sony-bank`               | `createTrace`                                          |
| `services/collector-st-george` (and its container) | `createDiagnostics`; the container `createTrace`, `observePage`, `readPageContext` (bundled copy) |
| `services/collector-vpass`                   | `createDiagnostics`, `safeErrorDetails`, `createTrace` |
| `services/collector-vpoint`                  | `createTrace`                                          |

A container that drives a browser itself cannot import this package:
`mise run //packages/collector-diagnostics:container-trace` bundles
`src/container.ts` (the emitter, `readPageContext` and `observePage`) into each
container listed in `scripts/container-trace.ts`, and
`test/container-trace.test.ts` fails when a copy is older than the sources or
writes different lines. Any change under `src/`, an allowlist entry in
`index.ts` included, needs that task run, and the new copy rebuilds the
container's image.

The API also supports PRESTIA GLOBAL PASS stages that the GLOBAL PASS Worker
does not emit yet. The GLOBAL PASS activity sanitizer's
`GlobalPassSanitizerError` and its four refusal codes (`globalpass_html_*`) are
on the error-type and code allowlists, so its `artifact-write` failure line
names which check refused a page (ADR 0026, 2026-09-27 amendment). Collectors
outside this repository are not covered.

## Boundaries

The API does not alter manifest schemas, storage bodies, retry decisions or
collection schedules. Changes to source or stage names update the allowlist and
the relevant failure-path tests together.

```sh
mise run //packages/collector-diagnostics:ci
```
