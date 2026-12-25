# Production evidence browser

> Historical record: initial production evidence-browser rollout. Scope, counts,
> resources and rollout instructions below describe that record, not a current
> production check. Use [current status](current-status.md),
> [rollout controls](rollout.md) and the [documentation index](README.md) for
> maintained references.

The read-only Worker in `services/app` serves the existing React
frontend in evidence mode and reads the central raw-evidence D1/R2 store. The
first enabled source is `sony-bank`. It introduces no migrations, parsed
observations, collector calls, or writes to the evidence store.

The production screen follows a sealed collection run to its paginated artifact
list, artifact details, and original stored bytes. A seal means the declared
inventory passed storage validation. It does not mean collection succeeded:
partial and failed results remain visible, with their original outcome and
timestamp basis. Synthetic and excluded runs, and runs without a seal, are
outside this view. An unavailable API is an error, never an empty balance.

## Versioned read contract

`packages/observation-shared/src/evidence-contract.ts` defines `evidence-v1`.
Its prefixed identifiers and cursors are opaque to clients. The local PoC's
numeric identifiers, parsed-observation API, and hash-only raw URLs retain
their existing meanings and are not used by this Worker.

| GET endpoint under `/api/evidence/v1`    | Result                                     |
| ---------------------------------------- | ------------------------------------------ |
| `/meta`                                  | Source and explicit read-only capabilities |
| `/sources/:sourceId/runs?cursor=...`     | Up to 50 sealed runs                       |
| `/runs/:runId/artifacts?cursor=...`      | Up to 50 artifacts from an authorized run  |
| `/runs/:runId/artifacts/:artifactId`     | Descriptor metadata and collection context |
| `/runs/:runId/artifacts/:artifactId/raw` | Protected attachment of the stored bytes   |

The browser validates nested responses and their relationship to requested
identifiers. Raw downloads resolve the artifact's run and source before reading
R2, and verify the object's size and checksum metadata. Provider HTML is never
rendered inline. Raw responses use an attachment disposition, `nosniff`, sandbox
policy, and no-store caching.

### Response headers

`secureResponse` in `src/http.ts` sets these on every answer of the Worker —
the app shell, its assets, every API answer and every refusal:
`Cache-Control: no-store`, `X-Content-Type-Options: nosniff`,
`Referrer-Policy: no-referrer`, `X-Frame-Options: DENY`,
`Cross-Origin-Resource-Policy: same-origin` (another site cannot load an
answer as an image, script or media subresource),
`Cross-Origin-Opener-Policy: same-origin` (a window of another origin keeps
no handle on a page of this Worker, nor it on that window) and
`Strict-Transport-Security: max-age=31536000` (after one answer over HTTPS a
browser uses only HTTPS for this host for a year; this host only, not
preloaded, [ADR 0131](adr/0131-strict-transport-security.md)). An answer without
its own policy gets `Content-Security-Policy: default-src 'self';
script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src
'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none';
form-action 'none'`; the raw download sets its own `sandbox` policy.
`test/api.test.ts` asserts `no-store`, `nosniff` and `frame-ancestors` on the
shell, both cross-origin policies on the shell, a read, a `404` and a
`401`, and `Strict-Transport-Security` on the shell, its `304`
revalidation, a `HEAD`, a read, a `404`, a `401`, a `405` and the raw
download. The Cloudflare Access login and the Managed OAuth endpoints an MCP
client uses are served by Access itself
([ADR 0047](adr/0047-mcp-client-connection.md)), not by this Worker, so
these headers are not on them.

### Methods

Every route serves either reads or writes, never both
([ADR 0130](adr/0130-http-method-contract.md)):

- A read serves `GET` and `HEAD`. `HEAD` runs the same route as the `GET`,
  behind the same Access and grant checks, and answers its status and headers
  without the body (`secureResponse` cancels it unread). That holds for every
  read route, the release postcheck's `GET /api/ops/v1/health`, the operations
  reads `GET /api/ops/v1/operations[/:id]` and the schedules page
  `GET /api/ops/v1/schedules` included, and for the app shell and its assets.
- A write serves `POST` only: the change lifecycle (`/api/command/v1/*`), the
  agent routes (`/api/agent/v1/*`), `/mcp`, the operations requests and the
  schedules settings writes, and the schedule bootstrap.
- Any other method is `405 method_not_allowed` with an `Allow` header naming
  what the route serves (RFC 9110 §15.5.6): `Allow: GET, HEAD` on a read and
  on every path the Worker's GET-only boundary refuses, unrouted ones
  included; `Allow: POST` on a write. One error type (`MethodNotAllowed` in
  `src/http.ts`) carries the list and the Worker's one error formatter
  (`errorResponse`) writes the header, so no route sets it itself. Under
  `/api/ops/v1` with the operations API on, a path that is neither an
  acceptance route nor a read names all three verbs, each of which answers
  it `404`. The check comes after the caller is proved, as before: an
  unproved caller is `401` whatever the method. The one exception is the
  schedule bootstrap, which checks the flag, the method, the query and the
  body before the deployment service token, as it did before ADR 0130.
- A verb the operations API routes (`GET`, `HEAD`, `POST`) on an operations
  path that does not take it is `404 not_found`, and `POST` to the schedules
  page itself is `404`; neither carries `Allow`. (`HEAD` on an operations
  acceptance route, such as `HEAD /api/ops/v1/collections`, is that `404`
  too; before ADR 0130 it was `405`.)

`test/method-contract.test.ts` checks the `405` and its `Allow` on every
route family, that the security headers stay on it, and that `HEAD` answers
what `GET` answers, status and headers, with no body.

## Authentication and operation

Cloudflare Access protects every route of this Worker through its Worker-scoped
application. The committed `ACCESS_ISSUER` and `ACCESS_AUDIENCE` match that
application. The Worker independently verifies the signed Access JWT
before serving either assets or data. Missing configuration denies access.
No ingest/admin token is accepted by the browser or embedded in its bundle.

The change lifecycle adds one authenticated POST path set,
`POST /api/command/v1/*` ([change-lifecycle.md](change-lifecycle.md)). It is
closed unless `COMMANDS_ENABLED` is exactly `"true"`, which the committed
configuration (`services/app/wrangler.jsonc`) sets. The operations routes
(`/api/ops/v1/*`, behind `OPS_API_ENABLED`, also `"true"` there;
[ops-api.md](ops-api.md)) and the agent paths (`/api/agent/v1/*`, `/mcp`;
[agent-api.md](agent-api.md)) take `POST`s too. On the command paths, as on
the operations `POST`s and every agent path, an `Origin` that is present and
not the Worker's own is `403 origin_not_allowed` before a grant is graded or
a body is read ([ADR 0078](adr/0078-own-origin-state-changing-routes.md)).

Who may act on these routes is a separate decision from who is signed in, and it
is two allow-lists of verified Access subjects: `OPERATOR_SUBJECTS` marks the
human operator, who may approve and commit, and `AGENT_GRANTS` marks subjects
that may plan and simulate but never approve or commit. The committed
configuration names one operator and leaves `AGENT_GRANTS` empty. A subject in
neither list is refused with `403 subject_not_granted`; naming the operator was
a deliberate deployment step ([rollout.md](rollout.md)). The subject is the
Access user id, so it changes whenever the operator signs in as a different
Access user: when the Access policies moved to the "Owner" group on 2026-11-07,
the operator's sessions became a new user and every operator-only page answered
`403 subject_not_granted` until the list named that user (2026-11-29). Change
the list together with any Access policy or identity-provider change. An MCP
client does not use these routes: since
[ADR 0084](adr/0084-mcp-operator-authority-without-delegation.md) it applies
operations on `/mcp` as itself, and no table grants or narrows it. A list that
is present but unreadable, or the same subject in both, refuses everyone with
`503 grants_misconfigured`; no configuration mistake widens anybody's
capabilities.

The Worker itself writes nothing: it forwards the verified subject to
`kogane-observation-pipeline` through the `PIPELINE` service binding, which
stays the only writer of the decision, approval, receipt and outbox tables.

The committed configuration enables the production `workers.dev` route and
keeps preview URLs disabled. Preserve these settings and the Access application
in deployment automation; do not deploy an unprotected route as a temporary
login workaround.

The application reuses the existing `default` Allow policy: an identity ending
in `@risunosu.com` and a Gateway connection are both required. Authentication
with the Cloudflare One Client (WARP) is enabled. The application session is 24
hours; the existing global WARP authentication session is 8 hours. This uses the
enrolled client identity, not the Cloudflare management account's email. See
[Cloudflare client sessions](https://developers.cloudflare.com/cloudflare-one/team-and-resources/devices/cloudflare-one-client/configure/client-sessions/).

### Deployment verification status

On 2026-09-07, the PR #81 implementation was deployed to
<https://kogane-evidence-browser.takuanimal.workers.dev> as Worker version
`f1707cdf-8054-4d7b-a924-8dd05193a277`. The saved Access application covers the
Worker's production and preview destinations, although preview URLs remain
disabled. Requests without an authenticated session redirect to Access.

Authenticated browser verification of the screen and production data remains
pending: the current browser reaches the Access sign-in screen despite a healthy
WARP connection. The cause has not yet been established. The successful
deployment and Access redirect do not establish that the live data flow has
passed verification. After completing Access sign-in, verify the screen,
`/api/evidence/v1/meta`, and the run/artifact navigation through the protected
application before declaring live verification complete.

Assets run through the Worker first, so authentication applies and direct raw
navigation cannot become the SPA fallback. Access identity via `ctx.access` is
not available through Cloudflare's Static Assets router. This service verifies
`Cf-Access-Jwt-Assertion` against the fixed issuer and audience instead. See
[Cloudflare's Access documentation](https://developers.cloudflare.com/workers/configuration/cloudflare-access/).
The owner agreed to keep this verification on 2026-12-10 at 05:25 UTC.

Lifting that limit would not be enough on its own. `ctx.access` has only the
application's `aud` string and `getIdentity()`, and `services/app/src/auth.ts`
needs more than that:

- the service token's `common_name`, for `HEALTH_PROBE_TOKENS` and
  `DEPLOYMENT_SCHEDULE_TOKENS`. workerd's comments say `getIdentity()` resolves
  to `undefined` for a service token
  ([`global-scope.h`](https://github.com/cloudflare/workerd/blob/5cedc7e287e6b3d0563051714569b76c2b7e3701/src/workerd/api/global-scope.h#L321));
- every audience the token names, to refuse a token that names both the
  browser and the MCP application
  ([ADR 0047](adr/0047-mcp-client-connection.md));
- the `type` claim, which must be `app`.

Local tests cannot show the production behaviour. With `access.dev` set,
Miniflare's access header crosses the assets router, so `ctx.access` is
populated locally although production leaves it `undefined`
([`entry.worker.ts`](https://github.com/cloudflare/workers-sdk/blob/bdc377106c230d7aa7ecf849304315059203d92e/packages/miniflare/src/workers/core/entry.worker.ts#L709-L714)
adds it before routing, and workerd parses it again at the user Worker in
[`worker-factory.c++`](https://github.com/cloudflare/workerd/blob/5cedc7e287e6b3d0563051714569b76c2b7e3701/src/workerd/server/factory/worker-factory.c%2B%2B#L944)).

Structured request logs include a request ID, fixed route name, duration,
status, typed error code and, on `/mcp`, the protocol path and revision from a
closed list. Tokens, provider content, full URLs, account
identity, and arbitrary exception messages are excluded. Invocation URL logging
is disabled; detailed application events remain enabled.

## Build and verification

```sh
mise run //apps/web:ci
mise run //services/app:ci
mise run check
```

The frontend job builds both modes and exercises synthetic browser responses.
The Worker job builds the production assets and tests local D1/R2 plus signed
synthetic JWTs. It does not query production or change Access configuration. The
regular `mise run //apps/web:build && bun src/serve.ts --demo` remains the
isolated local synthetic browser.

Transactions and balances can be connected only when a production observation
store and its provenance contract exist. Raw artifacts are not substituted for
parsed records; the production screen states that those capabilities are
not available.
