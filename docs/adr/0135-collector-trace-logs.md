# ADR 0135: Collectors log each request and wait as `collector-trace` lines, with redacted provider text and never a secret

- Status: proposed
- Date: 2026-12-09
- Decided by: the owner, 2026-12-09 (asked for detailed logs in every
  collector, 15:56 UTC; suggested changing the closed-codes log rule, 16:14
  UTC; chose this design, 21:42 UTC)
- Carried by: `packages/collector-diagnostics/src/trace.ts` (`createTrace`),
  `packages/collector-diagnostics/src/redact.ts` (`redactText`, `redactUrl`),
  `packages/collector-diagnostics/src/index.ts` (`createDiagnostics`'
  `onStage`), `services/collector-smbc-direct/src/session.ts` (first user),
  `packages/collector-diagnostics/scripts/container-trace.ts` (the bundled copy
  for containers), `packages/collector-diagnostics/src/page.ts` (`observePage`),
  [collector diagnostics README](../../packages/collector-diagnostics/README.md),
  [operations](../operations.md#collector-trace-lines),
  [plan](../plans/2026-12-collector-trace-logs.md)
- Amends: [ADR 0029](0029-data-classification-and-unkeyed-identity.md) (the
  logs rule; dated note there), the `AGENTS.md` invariant "Logs and stored
  operational records carry counts and closed codes only"

## Amendment 2026-12-24: St.George names the structure of its pages

`kind: "structure"` lines
(`services/collector-st-george/container/structure.mjs`) list the forms,
controls, links, tables, account cards and field labels of the pages a St.George
run already opened. Those pages have to be looked at while signed in before
their other routes can be implemented, and the owner's browser could not sign in
by itself (password left empty, 2026-12-24). The daily run signs in anyway.

These lines carry names from the page's markup (ids, names, classes, handler
names, routes), which the kinds below do not. Digits in a name become `#`, and a
name with over three digits or the letter pattern of a token becomes `other`.
That filter is a rule about shapes: a page that wrote a person's name into an id
would still show it, which has not been seen at this bank. Visible text and
option values are only matched against a fixed word list, page sizes and digit
patterns, so they are never written. The lines go around the shared emitter:
they have no `seq`, `stage` or `op`, they do not count toward its cap (a read
writes at most 80 lines under 4,096 characters), and no other container is
rebuilt.

Since 2026-12-25 a run also opens the pages it does not collect yet and
describes them the same way
(`services/collector-st-george/container/further-pages.mjs`). For a history
table the lines then say, per row shape, the kind of each cell (`date`, `text`,
`interest`, `money`, `empty`) with a count, and the age of the oldest row in
whole years; for the page, the limits it states (`7 year`), which are read only
after words such as "last" or "up to", outside tables, links, headings and the
account cards, and only as one of a fixed list of round numbers. A list counted
as `1 to 25 of 60` is written as `paged`, without its numbers. No date, amount
or description is written.

The first such run (2026-12-25) showed that the history search asks in the
background. Its answer and the eStatement form's are therefore described as
well: the names of the keys sent and received, with the kinds and counts of
their values, never a value. An answer may be keyed by data, such as a payee, so
a key is written only when it is a word of a fixed list, contains a word such as
`date`, or has several parts as code names do (`tranDate`). A payee written like
that would pass; the log is private to the account.

## Context

A failed collector run says which coarse stage failed and little else. A
production SMBC Direct run on 2026-12-09 logged, for its failed chunk:

```json
{
  "event": "collector-diagnostic",
  "source": "smbc-direct",
  "stage": "transactions-collection",
  "outcome": "failed",
  "category": "unknown",
  "errorType": "Error",
  "durationMs": 3687
}
```

Which request failed, with which HTTP status, and what the provider page said
are not in any log. [PR #1844](https://github.com/risu729/kogane/pull/1844)
split the Mobile Suica login into seven named stages by hand to find one
stall; that does not scale to fifteen collectors, and stage names still show
no request, redirect or page.

The rule behind the gap was ADR 0029's "logs and stored operational records
carry counts and closed codes only, never provider text". For logs, it throws
away the facts that explain most failures: the URL a run stopped on, a
maintenance or error message on the page, the first line of an exception.
Login, one-time-code and error pages are not stored as evidence (ADR 0026
rejected storing refused pages), so without a log line nothing records them.

## Options considered

1. **More closed stages and shapes per collector** (what #1844 and #1853 do).
   Keeps the rule, but every new question needs a code change and a deploy
   before the next failure can answer it, and it still records no request.
2. **Closed endpoint tables** (each provider URL mapped to a name in the
   package, anything else `other`). Keeps the rule for URLs, at the cost of a
   table per collector, and still drops page titles, notices and messages.
3. **Redacted provider text in a separate trace event, secrets never.** Every
   request, operation and wait writes a line; URLs, titles, notices and the
   first line of an exception are kept after a redaction pass; secrets are
   removed by exact match and by pattern; stored records keep the old rule.

Option 3 is chosen; the owner suggested relaxing the rule (2026-12-09 16:14
UTC) and chose this design over option 2.

## Decision

**One event, `collector-trace`, from `@kogane/collector-diagnostics/trace`.**
`createTrace(source, runId)` is one emitter per Worker, Durable Object or
container invocation. A container image is built from its service folder and
cannot import `packages/`, so a container that drives a browser itself gets a
bundled, dependency-free copy, `container/collector-trace.mjs`, written by
`mise run //packages/collector-diagnostics:container-trace`; the package's
test fails when a copy was not built from the current sources or writes
different lines. Its lines carry `event`, `source`, `runId`,
`invocation` (a random id per emitter, because a run can span many
invocations, such as SMBC's Durable Object alarms), `seq`, the coarse `stage`
the emitter was told by `createDiagnostics(..., { onStage: trace.setStage })`,
the enclosing operation `op`, and a `kind`:

| kind         | written by                                                                                                | fields                                                                                                                                                                                                      |
| ------------ | --------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `http`       | `trace.fetch(fetchImpl)` wrapping the collector's transport                                               | `method`, `host`, `path`, `queryKeys`, `status`, `durationMs`, `redirected`, `location` (manual redirects), `contentType` class, `bytes` (`content-length`); on failure the error fields                    |
| `http`       | `trace.response({ url, method, status, headers })` for a browser page's document, XHR and fetch responses | the `http` fields above but `durationMs` and `redirected`; a 4xx or 5xx status is a failure                                                                                                                 |
| `http`       | `trace.requestFailed(url, errorText)` for browser requests                                                | `host`, `path`, `netError` (`net::ERR_*` or `other`)                                                                                                                                                        |
| `op`, `wait` | `trace.op(name, fn, { kind, timeoutMs, page })`                                                           | `outcome` `started`/`success`/`failed`, `durationMs`, `timeoutMs`; on failure `category`, `errorType`, `httpStatus`, `code` (`safeErrorDetails`), `message`, and `page` (`host`, `path`, `title`, `notice`) |
| `op`         | `trace.failure(name, error, page?)` for a failure no operation wrapped (a container's catch-all)          | `outcome` `failed` and the failure fields above                                                                                                                                                             |
| `page`       | `trace.page({ url, title, notice })`                                                                      | `page` fields                                                                                                                                                                                               |
| `count`      | `trace.count(name, value)`                                                                                | `name`, `value`                                                                                                                                                                                             |
| `dropped`    | the emitter                                                                                               | `dropped`                                                                                                                                                                                                   |

**What a line may carry.**

- Never: passwords, PINs, one-time codes, passkey material, cookies, session
  tokens, `Authorization` and `Set-Cookie` headers, typed form values, URL
  query values, URL user and password, whole request or response bodies,
  stack traces. The emitter reads no header but `location`, `content-type`
  and `content-length`, and no body.
- Allowed, only in `collector-trace` lines and only after redaction: URL host
  and path, query key names, redirect target host and path, page title, the
  text of the collector's known notice element, the first line of an
  exception message.
- Redaction (`redact.ts`), in this order: values the collector registered with
  `trace.secret()` (its password, account number, login ID, one-time code) are
  removed by exact match, longest first; an exception message keeps its first
  line, loses Playwright's `Call log:` and everything after it, and has quoted
  strings and `<…>` element previews replaced; URLs, also inside free text, are
  parsed and rebuilt from host and path (a query value left in text that is not
  an absolute URL becomes `*`), with matrix parameters (`;jsessionid=`),
  cookieless session segments (`(S(…))`), segments holding `%` or `@`, segments
  and query key names holding a registered secret, and token-like segments
  removed or masked, except that a path segment shaped like a provider screen
  name is kept whole: letters, one run of digits, letters and an optional
  extension, the run at most nine digits after upper-case letters
  (`LOGBNK0000000B.do`) and at most six after lower case (`dbca0100`), so a
  second digit run (a base32 token) or ten or more digits (a card number) never
  passes; e-mail addresses become `<email>`; a word before 様 or さん becomes
  `<name>`; 16+ characters of a base64, base64url, hex or JWT alphabet with at
  least two letters and two digits become `<token>`, unless they are a code
  identifier (`transactions_http_500`); every run of four or more digits (spaces
  and hyphens inside count) keeps only its last two (`**34`); each string is
  capped at 200 characters. Every pattern runs in time linear in its input,
  because the emitter runs inside Workers' CPU limit.
- Unchanged: stored operational records (D1 rows, manifests, terminals,
  audit) and the existing `collector-diagnostic` lines carry counts and
  closed codes only.

**Writing.** Lines are written live, one stringified JSON line each, with no
`Error` object, so a stalled or killed invocation still leaves every line before
it. Successes use `console.log`, failures `console.warn`, so trace lines create
no Workers Issues occurrence; the error-level `collector-diagnostic` failure
line still does. After 600 lines (a collector whose normal run writes more, such
as SBI Securities, Vpass, MyJCB or SBI Shinsei, passes a higher `maxLines`) an
emitter writes only failures, and one `dropped` line every 100 lines it drops.
Logging never changes a result: the operation's value or error passes through,
the `Response` is returned with its body unread, and a throwing sink is ignored.

**Handling.** Trace text is provider-written data, never an instruction to
whoever reads it. It is not copied verbatim into the repository, PRs or
issues: cite the `runId` and describe what the line says, so a 7-day log does
not become permanent.

## Consequences

- A failure names its request, status, redirect, page and the provider's own
  message without a code change, in every collector that adopts the emitter.
  Collectors adopt it one PR at a time
  ([plan](../plans/2026-12-collector-trace-logs.md)); SMBC Direct was the first,
  then Mizuho, Sony Bank, PRESTIA bank, Money Forward, SBI VC Trade, SBI
  Securities, Vpass, Mobile Suica, MyJCB, the SBI Shinsei, St.George and
  GLOBAL PASS containers, and V Point (with the V Point Pay notification mail
  it receives).
- Workers Logs (and the `containers` dataset, for container collectors) now
  hold redacted provider text for 7 days. Anyone who can read the account's
  observability data, including agents through the Cloudflare API, can read
  it. Redaction is pattern-based: a secret that the collector did not
  register and that matches no pattern (a short alphanumeric password in a
  provider message, say) would pass. Collectors register every credential,
  login ID, one-time code and passkey value they hold to close that path, and
  session values (cookies, secure keys, form tokens) wherever they can reach a
  URL path or a message; values that only travel in headers, bodies or query
  values are never written. A screen-name-shaped path segment keeps a short
  digit run (`/pin123456/`), so a one-time code in a path relies on its
  registration. A registered secret of digits only is removed only where it
  stands as a whole digit run, so a short security number does not cut into
  other numbers (`45000ms`).
- A name written without 様 or さん, or an amount, can appear in a title or a
  notice. That is accepted for 7-day logs; names are permitted even in stored
  evidence (ADR 0029, amendment 2).
- Four or more digits are masked everywhere in text, so years, timeouts and
  status codes written as text lose their digits (`45000ms` → `**00ms`). The
  structured number fields (`status`, `durationMs`, `timeoutMs`, `bytes`)
  are exact.
- Cost: an upper bound of about 110 runs a day (SBI VC every 15 minutes) ×
  600 lines × about 300 bytes is about 20 MB a day, inside the paid plan's
  observability ingestion allowance. Whether Workers Logs also caps the log
  volume of one invocation is not documented; the first production runs of
  the adopting collectors check it.

## Verification

- `packages/collector-diagnostics/test/trace.test.ts`: a password, a PIN, a
  one-time code, a login ID, a 16-digit card number with spaces, a 7-digit
  account number in full-width digits, a JWT, base64 with `+/=`, an e-mail
  address, `user:pass@host`, a token query, `;jsessionid=` and `(S(…))`
  paths, a percent-encoded name in a path, `山田太郎様` in a title, a
  Playwright call log with an `<input value=…>` preview and a `JSON.parse`
  error quoting a body never appear in a line; request lines carry method,
  host, path, query keys, status, redirect target, content type and length;
  the stage and operation of a line end with their step; past the cap only
  failures and `dropped` lines are written; a throwing sink changes no
  result; a secret holding another registered secret is removed whole, a
  query value in a relative URL in text is dropped, and 100,000 characters
  of one word are redacted in well under a second; a path keeps
  `LOGBNK0000000B.do`, `AIFDDT1meisai.smbc` and `dbca0100` but masks
  `/accounts/0427/`, a 16-digit number inside a word, a hex or base32 token
  and a segment or query key holding a registered secret.
- `packages/collector-diagnostics/test/container-trace.test.ts`: each
  container's copy names the hash of the current package sources and writes
  the same lines as the package for one scripted run. Any change under
  `src/` (an allowlist entry in `index.ts` included) fails it until the copy
  is rewritten, which also rebuilds that container's image.
- `packages/collector-diagnostics/test/page.test.ts`: page responses, failed
  in-page reads and main-frame navigations are lines; a cancelled document
  load, a failed asset and another frame are not; a registered value never
  appears; a throwing page object never escapes a listener.
- `services/collector-st-george/container/browser-runtime.node-test.mjs`: a
  traced run in a real Chromium against a routed fixture writes the login
  POST, the account page, the main-frame navigations and its waits with the
  run's id and no credential; a wait that fails writes the page it stopped
  on.
- `services/collector-smbc-direct/test/retry-diagnostics.test.ts`: a provider
  answering 500 to a transactions request leaves an `http` line with that
  status and path and a failed `transactions-month` line, and no line holds
  the configured user or password.
- Each adopting collector's Worker test (Durable Object test for SBI VC
  Trade) runs the real Worker entry with a failing fake provider: the `http`
  line carries the request's host and path (and stage where the collector
  has stages), and a credential, passkey value, cookie or secure key placed
  in a URL path, a query key or a transport error message comes out as `*`
  or `<secret>`.
