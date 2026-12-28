# St.George collector

This service promotes the St.George browser PoC into Kogane's existing
collection, shared DATA storage, and observation-processing path. It reads the
authenticated portfolio and the seven years of history the bank keeps for each
observed account, and stores their eStatements as the bank's own PDFs.

## Runtime profile

- **Browser: entire collection.** Each run starts one Cloudflare Container
  (`StGeorgeCollectorContainer`, `basic` instance, at most 1 instance, APAC;
  `wrangler.jsonc`) from the Playwright base image in
  [`Dockerfile`](Dockerfile). Inside it, Playwright's Chromium runs headed under
  Xvfb and Playwright attaches over CDP (`container/browser.mjs`). A second
  container class is deployed but does not collect yet; see
  [The managed container](#the-managed-container).
- In the browser: the bank's normal login form with its own field blur and Logon
  handling, then the portfolio, each account's page, its history search and its
  eStatements.
  There is no handoff to Worker `fetch`. Whether the same reads work over direct
  HTTP has not been observed; the public login JavaScript's dynamic form state
  and device signals are described in the
  [source notes](../../docs/sources/st-george.md).
- Outside the browser: the Worker starts the Container, relays its port-443
  CONNECT traffic for the bank's allowlisted hosts through the authenticated
  `/tcp` WebSocket and the `TAMIA` VPC network binding (`EGRESS_MODE` `tamia`),
  validates the result and writes R2 (`src/worker.ts`).
- State: one SQLite Durable Object, `StGeorgeCollectionState` (binding
  `SESSION_STATE`, name `st-george`), serializes every run, keeps a validated
  snapshot whose storage is incomplete and holds the login pause described
  below.
- Execution: entrypoint `src/schedule-entrypoint.ts`, whose
  `ScheduledCollection.runScheduled` accepts only the `st-george` alarm job's
  cron `35 21 * * *` ([`config/alarm-jobs.json`](../../config/alarm-jobs.json));
  `runOperation` runs an accepted operations request the same way, except that
  it may also lift a login pause (see below). Each collection holds the
  `st-george` execution lease (`withCollectionLease` in `src/worker.ts`, D1
  `SCHEDULE_DB`) and writes shared DATA (`kogane-raw-evidence`) with the
  terminal last (`src/shared-collection.ts`). The Container is destroyed in a
  `finally` and sleeps after 30 seconds idle. There is no Cron Trigger.
- Retries: a refused or challenged login pauses later logins, and a later run
  retries storing a kept snapshot instead of logging in again (see
  [Configuration and operations](#configuration-and-operations)).
- Budgets: `wrangler.jsonc` sets no `limits`; the CPU, subrequest and Container
  budgets in effect are not recorded in the repository.

## Runtime

The Worker starts an isolated Chrome container and submits the normal bank login
form once using the configured credentials. It uses the bank's own field blur
and Logon button handling. Challenges, rejected requests and unfamiliar layouts
stop the run. It follows only the observed routes and never submits payment,
dispute, account-setting or export forms. The only search it presses is the
history's date range.

The selected egress is fixed for the run:

- `tamia` (default): Chrome TLS travels through a container-local CONNECT proxy,
  this Worker's authenticated `/tcp` endpoint and the existing Tamia Tunnel.
- `direct`: Chrome uses the container's normal network path.

The relay allows only the bank and its observed login resource hosts on port
443. It is not a general proxy. A refused CONNECT is answered 403 and drained,
and every local CONNECT socket keeps an `error` listener, so Chrome resetting a
tunnel never ends the Container process (before 2026-11-08 a reset on a refused
CONNECT was an unhandled `read ECONNRESET`). On shutdown the proxy logs one
`st-george-container-relay-summary` line with CONNECT requests by outcome
(`refused`, `established`, `upstreamFailed`, `upstreamTimeout`, …) and
`socketErrors` by closed code, never a host. There is no automatic network
switch or second login attempt after a rejection. The shared Tamia tunnel and
the user's WARP settings are not reconfigured.

The container is destroyed in a `finally` block, at once when the run loses its
lease, and has a 30-second idle sleep fallback (on `SIGTERM` the server answers
the request under way and exits). An image rollout ends the browser too, so it
leaves a container alone for its first 300 seconds. If the object driving it
stops, the container ends the browser at its own limit of 230 seconds, before
anyone may free the lease (ADR 0085). All runs use one container name, and only
the run that owns the container may use or end it, so the next run ends what an
interrupted one left. A Durable Object serializes collection,
records interrupted attempts, and retains only a validated financial snapshot
while its storage is incomplete. A later run (alarm or operations request)
retries storing that same snapshot rather than logging in again.

### The managed container

Cloudflare deprecated the scheduling policy of the container that collects. Its
replacement, `StGeorgeCollector` in `src/managed.ts` (application
`kogane-st-george-collector`), is deployed beside it and does not collect yet
([ADR 0043](../../docs/adr/0043-cf-container-deployment.md#amendment-2026-12-24-move-each-collector-to-a-durable-object-managed-application)).
It runs the same image without Internet access. The internal host
`relay.internal` leads to the `StGeorgeRelay` entrypoint, which opens the same
tunnel to Tamia as the public `/tcp` route without a token and for now admits
one host, this Worker's own, so the container cannot reach the bank.

After each run that was stored it is started, lets the collection's own Chrome
open this Worker's `/health` through that relay (`POST /relay-check` in the
container), and is stopped. One `st-george-managed-check` line gives the
`outcome` (`ok`, or `failed` with the `stage`), the times, the platform's
location codes, the image digest, and the Worker's and the Durable Object's
versions. `st-george-managed-container` lines record each start, exit and forced
stop. A collection first makes this container stand aside and fails without a
login if that is not possible; a stored alarm stops one that has run for 15
minutes.

A failed run keeps what the browser saw in its R2 manifest
(`failures[0].diagnostic`, 2026-11-08 UTC), because Worker logs last only 7
days: the closed `stage`, `errorType` and `refusal` labels, `loginPostCount`,
`durationMs`, and `notices`, the visible text of up to four alerts and headings
(`[role=alert]`, `.error`, then `h1`, `h2`) on the bank's page when the run
stopped. Before a login is submitted any page on the bank's origin is read,
since nobody is logged in yet; after a submit only the login page is read,
because any other page may greet the customer by name. The page itself is
checked again inside the browser, so a navigation in between cannot hand over
another page. Each notice is bounded to 160 characters, every run of numbers
(any script, with spaces, dots, slashes or hyphens between) becomes one `#`, and
email-shaped words become `[email]`; the container and the Worker both apply
this, and the Worker drops a diagnostic outside the closed shape (including a
longer notice) without failing the run. Form values are never read. The manifest
keeps its `collector_manifest` role, which the evidence registry treats as
generated, not provider content: a failed run has no provider artifact and is
not registered, so this text stays in the run's R2 objects. Exposing or sealing
a failed run's manifest must account for it.

When a collection failure is caught, the container attempts to emit one
`st-george-runtime-failure` event with `stage`, `errorType`, `refusal`,
`loginPostCount`, `durationMs` and `noticeCount` (never the notice text). Stage
and exception type are closed labels; exception messages, stacks, URLs, provider
text and credentials are excluded. `loginPostCount` observes browser-issued
requests to the known login POST route: 0 means none observed, 1 means one, and
2 means two or more. It does not prove bank receipt or acceptance. Logging
failure cannot replace the collection result or prevent cleanup. Public failure
codes and the single-login policy are unchanged. A validated zero-POST count in
a stage before the login click prevents the three ambiguous bank errors below
from creating a pause; it does not clear an existing stored pause. After
reaching the known portfolio route, the collector allows up to 10 seconds for
visible account cards to render. Every observation retains the existing route
and challenge checks; this wait does not navigate or submit another login. The
closed `refusal` label distinguishes response inspection, unrecognized route
components, a route changing during inspection, a non-portfolio landing route,
and absent portfolio markers. The known login POST destination is labeled but
remains disallowed as a landing/read route. Other failures use `unknown`. No
rejected URL or provider text is emitted, and a route refusal alone does not
establish whether authentication succeeded or a challenge was displayed.

## Configuration and operations

The login is read from Recludat once per run, matched by the address of the
sign-in page
([ADR 0160](../../docs/adr/0160-collector-logins-from-recludat.md)), after the
collection lease is taken and before a container starts.
[Recludat's entrypoint](https://github.com/risu729/recludat/blob/main/docs/design.md#logins-for-kogane)
has to list the ID of this Worker, and the vault item has to release
`<Worker ID>+username+password+Security number` in its text field `kogane`, with
the security number in the item's field `Security number`. A temporary failure
is asked again once after 60 seconds, so the read can take up to 3 minutes. When
the login cannot be read, the run ends with its `login-*` code and creates no
pause.

The Worker's one secret, declared in `env.d.ts`, is `RELAY_TOKEN`: a bearer
token of at least 32 characters for the constrained TCP relay. Its source is
GitHub ([Worker secrets](../../docs/ci-cd.md#worker-secrets)). Never place
credentials in the repository, terminal arguments, reports or logs.

Non-secret settings are `COLLECTOR_SCHEMA_VERSION`, `EGRESS_MODE` and
`RELAY_PUBLIC_URL`. The Worker has no Cron Trigger (`triggers.crons` is empty in
`wrangler.jsonc`): the Processor's `ScheduleAlarm` calls
`ScheduledCollection.runScheduled` (`src/schedule-entrypoint.ts`) for the
`st-george` job in [`config/alarm-jobs.json`](../../config/alarm-jobs.json),
daily at 06:35 JST (`35 21 * * *` in UTC). The alarm records each occurrence's
outcome and does not retry it. The same durable coordinator serializes
operations-request and alarm collection.

A refused, challenged or unrecognised login (`login-rejected`,
`authentication-challenge`, `human-required`, and `http-denied`,
`bank-request-error` and `unexpected-route`, unless a validated diagnostic
reports `loginPostCount: 0` in a stage before the login click for these last
three) **pauses** later logins, because another unattended login could lock the
account. There is no resume step
([ADR 0069 amendment](../../docs/adr/0069-collector-admin-retirement.md#retirement-of-the-last-two-admin-routes-2026-11-08),
owner, 2026-11-08 03:57 UTC). The pause ends by itself in either case:

- the credential changed: the pause keeps a salted PBKDF2 digest of the login
  that was refused (never the login), and the next alarm after the vault item
  is updated logs in again;
- a collection is requested through the operations API
  (`POST /api/ops/v1/collections` or MCP `kogane_ops_collection_request`,
  source `st-george`): one login, at most once per 24 hours whoever asks. A
  second refusal pauses again.

An alarm during a pause reads the saved login to compare it with that digest. If
it is unchanged, the alarm starts no container, does not contact the bank,
reports no run and records `st_george_paused_<reason>`. If the login cannot be
read, the pause stays as well, and the alarm records the code of the read, such
as `st_george_login_unavailable`. A requested collection that cannot read the
login does the same and does not use up the day's one login. Every other failure
(a browser or container crash, a network error, a deadline) is a failed run and
the next alarm tries again. The same applies to the three ambiguous bank errors
when the run failed before the login click and no login POST was observed: no
credential was sent, so the failure creates no pause. The POST count matches one
exact URL, so a zero count from the click on is not taken as proof. Counts 1 or
2, a stage from the click on, and a missing or invalid diagnostic keep the
conservative pause; `login-rejected`, `authentication-challenge` and
`human-required` always pause. A block stored before 2026-11-08 is read as a
pause without a digest; one whose reason no longer pauses is lifted on the next
run. A lease held by another execution answers `busy` and records no run. An
in-flight marker from an object reset mid-attempt does not block: the lease
outlives that attempt.

The Worker log records `st-george-collection-paused` (reason, run id,
`pausedSince`), `st-george-collection-skipped-paused` for each skipped alarm
with its `cause` (`credential-unchanged`, `no-credential-digest` or the code of
what ended the attempt),
and `st-george-pause-lifted` with its `cause` (`credential-changed`,
`requested-collection` or `not-a-login-refusal`).

The container writes `collector-trace` lines (ADR 0135) to the `containers`
dataset through its bundled copy of the emitter
(`container/collector-trace.mjs`, regenerated by
`mise run //packages/collector-diagnostics:container-trace`): the bank's
document, XHR and fetch responses and failures on the relayed hosts, main-frame
navigations and each wait, under the run id the Worker sends in the request
body. The login ID, security number, password and relay token are registered
before the first line.

A run also writes `collector-trace` lines with `kind: "structure"`
(`container/structure.mjs`, 2026-12-24) for the portfolio and each account page,
as soon as the page is open and before it is extracted: the forms with their
method, route and controls, the controls outside a form, the links, buttons and
elements with a click handler with their route, handler name and account card,
the tables with their row count and row shapes, each account card with its field
labels, the field labels outside the cards, the limits the page states and each
request that took three seconds or more (`slow`, its route and seconds). They
exist to find how to read what is not collected yet
([#1246](https://github.com/risu729/kogane/issues/1246),
[#1254](https://github.com/risu729/kogane/issues/1254),
[#1244](https://github.com/risu729/kogane/issues/1244)); what they showed is in
the [source notes](../../docs/sources/st-george.md#page-structure-2026-12-25).

Once every account is read, the run opens further pages
(`container/further-pages.mjs`, 2026-12-25): first the history of every account
([below](#evidence-and-coverage)), beginning with the last, whose page is still
open. Then come the [eStatements](#estatements). It follows the bank's own view
links and presses its history search and its "View eStatement"; the browser
refuses any other main-page address, any whose name says it requests, orders,
confirms or changes something, any write by a script or an inner frame other
than that search, and everything another tab would send. A `part: "step"` line
says how each ended and names a refused route; the page of a history or a
statement list that could not be read is described as well. A login page, an
HTTP 401, 403 or 429 or a request for a code ends these steps. They stop 215 s
after the run's start (the run may take 230 s; a page takes 10 to 20 s), and a
step that fails costs the run neither its balances nor another account's
history.

Describing a page makes no request. A line holds the ids, names, classes,
handler names and routes the page's markup gives, with digits written as `#`; a
name that has over three digits, or is 11 characters or more and looks like a
token, is `other`, and so is another company's address. Visible text and option
or radio values are not written: a line says only which words of a fixed list
they contain, a page size, or the pattern of a value made of digits and
separators (`#/#/#`). Other control values are not read. A row shape names the
kind of each cell (`date text text money empty money: 12`), `yearsBack` is the
age of the oldest row in whole years, and a limit is a number with its unit as
the page states it (`500 transaction`, `7 year`); `paged` says it counts a list
as `x to y of z`. A line stays under 4,096 characters, where Workers Logs would
cut it. The first read that fails or takes over a second ends these lines for
the portfolio and the account pages, and the collection goes on.

The `st-george` job is seeded enabled in `config/alarm-jobs.json`.

`GET /health` reports service configuration without contacting the bank. It and
the relay's `/tcp` are the only public routes. Collection runs only from the
alarm and from operations-API requests, both over the private
`ScheduledCollection` binding under the same lease. The bearer routes
`POST /trigger` and `POST /resume` and their `ADMIN_TRIGGER_TOKEN` were removed
on 2026-11-08.

## Evidence and coverage

A validated `account-snapshot.json` is a minimized projection of provider DOM
fields. It preserves financial text while excluding scripts, URLs, hidden form
state, session cookies and login credentials. BSB/account-number identity is
replaced by a stable source-namespaced hash. The terminal records the
sanitization and extraction, with the original provider DOM unretained for
security.

The service uses `packages/collection` to content-address artifacts and write
the terminal last. The existing Processor registers source `st-george` and
applies the versioned St.George parser to produce balance and transaction
observations. Only fixed status codes and counts enter operational responses.

The history comes from the bank's own date-range search
([#1246](https://github.com/risu729/kogane/issues/1246),
[#450](https://github.com/risu729/kogane/issues/450)): one search per account
from seven years ago until today in Sydney, every run. The bank gives at most
500 transactions for a search, so a full answer is asked for again in two halves
that share no day, down to a single day. The account page asks for a first view
by itself; the search waits for it, up to 15 s, or ends (`page-busy`). Only the
table of that search is read, never the alternate date tabs, and only once its
rows were drawn after the search and stand complete between the bank's opening
and closing balances, with every date inside the range. An answer without
transactions may as well be a failed one, so it is accepted only between two
others, where the balances would show a gap, or before the oldest when the
account starts at zero. Over 5,000 transactions, a row the snapshot contract
would refuse, or a snapshot over 2 MiB with them, leaves an account's history
out.

The snapshot says which days were searched (`historyFrom`, `historyTo`). Both
are null when the search gave nothing; the rows are then those of the
`#transaction-all` tab, if it had any. That table is accepted up to 500
transactions plus its optional opening and closing rows. The parser adds the
rows up from the opening to the closing balance. When they agree for every
account, the coverage claim is a complete window; a search that failed
(`page_missing`) or rows that do not add up (`container_unreadable`) make it
partial, with the reason as its failure cause.

Debit and credit direction comes from their respective columns. No provider
transaction ID was observed. The parser identifies repeated captures using a
derived row fingerprint and occurrence number, keeping identical legitimate rows
separate, so a row that every run reads again is published once. This is not a
provider identifier; changed provider text may produce a different fingerprint.
The bank's search answers without the space the first view has between two parts
of a description (2026-12-25), so the collector writes the parts apart by one
space, and the current-transaction read compares the descriptions without spaces
(`ST_GEORGE_ROW`, `packages/read-model/src/sql.ts`).
Pending rows have their own tab and are not collected; they appear in the
history once the bank posts them. AUD is an explicit source configuration, not a
currency label observed in the DOM.

The pending table is empty only when its single pending section has one
visible row with the observed empty message as its only cell. Hidden,
repeated or contradicted markers leave the pending state unknown. This
check is independent of the transaction history and never converts a
pending item into a posted row.

### eStatements

Each listed eStatement is stored once, as the PDF the bank sends
([#1254](https://github.com/risu729/kogane/issues/1254)): an artifact
`statement/<account key>/<YYYY-MM-DD>.pdf` with the role `provider_export` and
the date the bank lists it under. The original is kept unchanged and is not
parsed.

- For each account the run opens the eStatement page from that account's own
  page and asks for the last 23 months (the form allows two years at once) with
  "View eStatement". Once every account has its newest range, the run goes back
  in ranges of the same length, the least walked account first, to seven years
  ago, or to the account's first transaction when its history starts at zero: a
  zero opening balance seven years ago is taken for the account's start.
- The Durable Object keeps, under `statements`, which dates of which account are
  stored, which listed ones are `missing`, and back to which day each account's
  list was read. It is updated only once a run's files are in DATA. A run reads
  only what no run asked for, always asks for the newest range, and goes on from
  that day, so a first walk may take several runs.
- No file is read before every account's form has shown a choice of its own; it
  must keep it through the search. An account without an eStatement link
  therefore stops all of them. Every row of the form's one table below the
  heading must be a date in words inside the range with one file link, no file
  may be linked elsewhere, and the list must not be cut into pages, or nothing
  is taken from it. An empty list was never seen, so it counts as not read
  (`list-empty`) and its page is described.
- A file must begin like a PDF and is at most 2 MiB; a run takes at most 6 MiB.
  A statement that gives something else, or for which the bank does not answer,
  is remembered as `missing` and the others are read. Every run asks for the
  missing ones again after everything else, by a range of their own, so that
  they hold up nothing. One the bank no longer lists stays missing. Which
  account and which missing one comes first changes by the day, because the time
  or a refusal may end the run before the last.
- The terminal answers the usage check `unstored-statement`: `in_use` when a
  statement gave something else than such a file in this run, `unused` when
  every listed statement of every account is stored, `unreadable` otherwise,
  which includes a missing one and a first walk that is not finished.
- Nothing here costs the run its balances or its history. Statements are never
  ordered, and the delivery settings are never opened.
- During a release the Worker may meet the container of the release before,
  which refuses a request with the list of stored files before it opens a
  browser; the Worker then asks once without it. A container that is sent no
  such list, as by an older Worker, leaves the eStatements out. Roll the Worker
  back only when no run waits for persistence: an older one cannot read a
  waiting run with files.

### Usage checks

The terminal also answers the `term-deposit`
[usage check](../../docs/adr/0152-usage-checks.md): does the owner hold an
account of a kind the collector does not read
([#1244](https://github.com/risu729/kogane/issues/1244))? How the bank shows a
term deposit was never seen, so the check compares the portfolio with the one
observed on 2026-12-25.

- `in_use`: a card has other labels than the four known ones (BSB, account
  number, account and available balance), or names a term deposit or a maturity;
  or an account label stands outside the cards.
- `unreadable`: outside the cards the page has a table, a field label (`dt`)
  that names a term deposit or a maturity or whose value has a dollar sign or
  cents (but for the page's own `dt.ico` about the last transaction), or
  text about term deposits that is not a link or button and is followed within
  200 characters by an amount with cents or a date; or an account's page has no
  history tabs.
- `unused`: none of these. An account with exactly the known labels and history
  tabs but another product name reads as `unused`, and so does one listed
  outside the cards only by a link without a label. A text that names term
  deposits without an amount is taken for an offer.

A `part: "term-deposit"` line per run lists what the check saw (`card`, `label`,
`table`, `value`, `amount`, `mention`), so that an `unreadable` can be
explained.

A card without all four labels is left out of the snapshot, and the other
accounts are collected as before, only when it does not look like one of them:
every label has a value, and it names a term deposit or a maturity or has none
of the four labels. Any other incomplete card fails the run, because a snapshot
without an account ends that account's balance. So do a hidden card, a portfolio
without any known card, and a card with the four labels whose values or details
page cannot be read. A failed run answers nothing.

If the snapshot contract rejects a history date, amount or other field,
the Worker refuses the whole snapshot with `invalid-snapshot`. The failed
terminal retains that reason without publishing any account rows.

## Validation

From the repository root:

```sh
mise run //services/collector-st-george:ci
mise run //services/collector-st-george:dry-run
```

Tests use synthetic data and local services. The separate PoC performed a real
normal login and guarded portfolio/account-details GETs on 2026-09-13. That
Windows browser succeeded after the user disconnected WARP. Later, with the
user's WARP reconnected, a public login-page GET from Tamia returned HTTP 200
with the expected login controls. This establishes Tamia reachability; it does
not by itself prove the new Worker relay or cloud-container authentication.

See [source research](../../docs/sources/st-george.md) for the live evidence and
[the experiment](../../experiments/st-george-automation/README.md) for local CDP
diagnostics. Do not enable bank debugging, HAR, screenshots or raw body logging
when handling credentials.
