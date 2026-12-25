# EPOS Net inquiries

[EPOS scope](https://github.com/risu729/kogane/issues/480) ·
[Member observations](../../docs/sources/epos.md) ·
[ADR 0141](../../docs/adr/0141-epos-inquiry-observations.md)

## Runtime profile

The `kogane-epos-collector` Worker opens a fresh desktop browser with the
`BROWSER` binding. Browser Run handles both the normal sign-in and the
inquiries. There is no Container, Durable Object, saved login, local session
transfer or credential in R2. The owner supplies `EPOS_USER_ID` and
`EPOS_PASSWORD` as Worker secrets. Missing configuration, or a value with a line
break or another control character, stops before launch. The live device used
for the [route check](../../docs/sources/epos.md) had Pateat. This Worker has no
dependency on that extension.

The Worker validates the EPOS Net origin, login page, named form, controls
and POST destination before filling each field and again before one submit.
An answer that reloads itself would make the browser send the login again, so
every later POST to that address is stopped before it leaves
([guard](../../packages/collection/src/single-submit.ts)).
It records the `epos-net` attempt just before submission. A visible challenge,
expired session, different navigation or missing member proof ends the walk.
There is no challenge handling, reauthentication or retry. The browser is
closed on both success and failure. Failure to close has a separate report.

The Processor owns the schedule. CORE 0134 seeds a **disabled** daily job at
07:45 JST (`45 22 * * *` in UTC). Manual requests use the same
`ScheduledCollection` entrypoint and `SCHEDULE_DB` lease. Only `GET /health` is
public. Each navigation has a 20-second timeout, except the login submission,
which has 45 seconds. No new inquiry starts after 150 seconds from the start of
the run. The Worker inherits account limits. Logs contain counts, codes and a
redacted trace of named operations. The trace has a line for each document, XHR
and fetch response from `www.eposcard.co.jp`, the number of login submissions,
stopped repeats and dialogs, and, when a login fails, the page it
stopped on. If that is the login form, its title and first
refusal line are added. Of any other page, only the word that reads as a
refusal is.

## What gets stored

The only stored documents are validated UTF-8 JSON projections. Each has
role `sanitized_provider_capture` and a redaction record. A document is
limited to 1 MiB. Raw HTML, form values, member identity and other settings
are outside the projection. The merchant text of a shopping line belongs
only to the private evidence and observations.

| Unit | Key | Scope |
| --- | --- | --- |
| `usage:YYYY-MM` | `usage/YYYY-MM.json` | Selected JST month, shopping and cancellations. The cash advance section must explicitly show no history. |
| `payments` | `payments.json` | The two displayed bills, including each date, amount and stated finality |
| `payment-history` | `payment-history.json` | Card-side payments as displayed in the last 12 months |
| `points` | `points.json` | Current total and six visible monthly movements |
| `prepaid-balance` | `prepaid-balance.json` | Dated Visa prepaid balance in yen |

The first row is requested three times, for the current month and its two
predecessors, fixed at run start. An unfamiliar inquiry or unavailable
month fails just that unit. A visible empty marker must span the full table.
No statement is inferred from a blank view. Each run writes the objects
before its terminal under `runs/epos/` in `DATA`. The manifest identifies
`epos` and `collector-epos`. A partial run leaves individual successful
units eligible under the unit policy. History outside these windows,
prepaid movements, PDFs, CSVs, other payment methods and point expiry
are still unverified.

## First production check

The login got no answer in both production collections of 2026-12-24
([route check](../../docs/sources/epos.md#route-check-2026-12-24-utc-browser-run-login-gets-no-answer)).
Do not request another one without the owner's approval. The steps below apply
once a route is approved.

1. Verify that the Worker, the Processor binding and the disabled schedule
   deployed. Check that the release applied the
   [ingest bootstrap](../../infra/bootstrap/ingest-clients.sql) and the owner
   provisioned both secrets. Never paste values into an issue. The first
   deployment deliberately has no required secret bindings. The pinned CLI
   refuses a new Worker with required secrets that have never been provisioned.
   Keep the job disabled and the runtime check in place. After provisioning,
   declare both names in `secrets.required` in `wrangler.jsonc` and as
   `bindings.secret()` in `cloudflare.config.ts`, regenerate the resource ledger
   and verify the deployment before enabling the schedule. The example file
   supplies synthetic values for local tests only.
2. Follow the
   [operations preflight](../../docs/ops-api.md#requesting-a-collection-as-an-agent)
   and request a single `collect` for `epos`. If the provider asks for
   verification, stop. Keep the schedule disabled until this route works.
3. Check registration and each of the seven terminal units against parser
   publication, the two separate rewards and the card observations in READ.
   Report only counts, stages and closed reasons. Verify the disabled job
   remains disabled. A member visit in a desktop profile proves none of these
   production stages.

## Local verification

Run `mise run //services/collector-epos:ci` and
`mise run //services/collector-epos:dry-run`. The page tests use the
repository's locked Playwright Chromium or `CHROMIUM_PATH`. Every request
is fulfilled locally in an offline context using synthetic fixtures.
The Processor's `test/epos-pipeline.test.ts` exercises the actual bootstrap,
registration, parsing, publication and promotion on migrated local databases.
