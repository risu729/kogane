# Plan: detailed step logs in every collector

- Status: **in progress** (approved by the owner 2026-12-09 21:42 UTC). PR 1
  (package, [ADR 0135](../adr/0135-collector-trace-logs.md), SMBC Direct
  pilot) is this plan's first change; the rest follow one PR per row below.
- Asked by the owner 2026-12-09 15:56 UTC, on
  [#1844](https://github.com/risu729/kogane/pull/1844) (in Japanese: "make
  every collector do this, and not just the stage: detailed logs").

## Goal

Every collector writes `collector-trace` lines (ADR 0135) for each provider
request, each named logical step and wait, and the counts it reads, so a
failed or stalled run shows which request or wait stopped, with its status,
timing, page and the provider's own message.

## Order

| PR  | scope                                                                                                                       | what it needs first                                                                                                                                                                                              |
| --- | --------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | package (`createTrace`, redaction, cap, `onStage`), ADR 0135, docs; SMBC Direct                                             | —                                                                                                                                                                                                                |
| 2   | Mizuho, Sony Bank, PRESTIA bank, Money Forward, SBI VC Trade                                                                | they already take one injectable fetch (`sbi-vc-trade-client` for SBI VC)                                                                                                                                        |
| 3   | SBI Securities                                                                                                              | one transport parameter in place of 21 global `fetch` calls                                                                                                                                                      |
| 4   | Vpass                                                                                                                       | one transport parameter for the Worker's module-level `fetch` calls                                                                                                                                              |
| 5   | Mobile Suica, MyJCB: `trace.fetch` for their direct requests, browser page events (`requestFailed`, `page`) and named waits | page event callbacks take the stage from the emitter's pointer, not an async context; no `dialog` listener                                                                                                       |
| 6   | GLOBAL PASS, SBI Shinsei, St.George containers                                                                              | a dependency-free copy of the emitter in each `container/`, checked equal to the package by a test; St.George's `runId` in the POST body (its relay URL refuses a query); GLOBAL PASS's own page tracer replaced |
| 7   | V Point, V Point Pay                                                                                                        | —                                                                                                                                                                                                                |

Mobile Suica's login currently fails after the passkey assertion; PR 5 may
move up to right after PR 1. It replaces the closed login-return shape of
[#1853](https://github.com/risu729/kogane/pull/1853). Fixing Mobile Suica or
SBI Securities is not this plan's work.

Each collector PR wraps the collector's transport with `trace.fetch`,
registers every credential, login ID and one-time code it holds with
`trace.secret`, names its logical steps with `trace.op` (login form, one-time
code, account list, each history page, each statement), passes
`onStage: trace.setStage` to `createDiagnostics`, and adds a test in which a
failing fake provider produces the expected lines and no configured secret.

## Checked on the first production runs

SMBC Direct runs only when the owner approves its login, so these are checked
on the daily runs of PR 2's collectors (Mizuho, Sony Bank, PRESTIA bank,
Money Forward, SBI VC Trade) instead. PR 1 is
[#1858](https://github.com/risu729/kogane/pull/1858), PR 2
[#1863](https://github.com/risu729/kogane/pull/1863), PR 3
[#1865](https://github.com/risu729/kogane/pull/1865), PR 4
[#1867](https://github.com/risu729/kogane/pull/1867), PR 5
[#1868](https://github.com/risu729/kogane/pull/1868).

- That a failed trace line (`console.warn`, no `Error` object) creates no
  Workers Issues occurrence.
- Lines and bytes one invocation writes, and whether Workers Logs keeps
  all of them (no per-invocation cap is documented); the 600-line cap is
  tuned from that.

## Not in this plan

Moving Mizuho, Sony Bank, Money Forward, V Point, V Point Pay, PRESTIA and SBI
Shinsei's own phase and result events onto `collector-diagnostic`. Its failure
lines are `console.error`, so the move would make their failures Workers Issues
occurrences, which [operations](../operations.md#workers-issues-error-grouping)
says they are not today. That is a separate decision; `event` equals
`collector-trace` already finds every adopting collector's lines in one query.
