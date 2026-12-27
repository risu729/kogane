# Existing Tools and Reuse

Kogane does not start from zero. Several existing tools — some our own,
some third-party — already solve parts of the collection and parsing
problem. This document catalogs them, maps each onto Kogane's four layers
(see `docs/design.md`), and records which are adopted, which are reused as
references, and which are rejected as a store of record.

The guiding rule from the design still applies: **evidence is preserved
byte-exact and re-processable; everything above it is disposable.** A tool
is only adopted wholesale if it respects that boundary, and adapted (not
adopted) if it collapses raw evidence into finished records.

## Repository toolchain

Separate from the collection tools below, the repository itself runs on a small,
fixed toolchain:

- **mise** pins every CLI (`mise.toml` + `mise.lock`, Linux x64 and Windows x64)
  and is the **only task runner**. No `package.json` carries a `scripts` field;
  each workspace owns a `mise.toml`, discovered through native mise monorepo
  config roots and addressed as `//<workspace>:<task>`. Repository-wide tasks
  are `[tasks]` tables in the root `mise.toml`, and the executable file tasks
  (`automation:release-*`) and the modules tasks run live in `mise-tasks/`,
  one of mise's default task directories, so no `[task_config] includes` is
  set (risu, 2026-12-18 18:04 UTC). Dependencies are
  installed by the `bun` deps provider (`bun install --frozen-lockfile`), never
  by a task that downloads a tool on demand. The three Container relays under
  `services/*/container` keep their own npm trees; each service's `mise.toml`
  installs one with a `[deps.npm]` provider (`npm ci --ignore-scripts`), which
  mise runs before that service's tasks, so the `container` tasks no longer run
  `npm ci`. mise installs its npm-published tools (`oxfmt`) with its embedded
  aube, the default, which keeps each tool's dependency graph under
  `.mise/locks/` and is the only installer that checks npm provenance.
  Tool lockfiles use format version 5, which pins each npm tool that publishes
  provenance to its source repository (`[tools.oxfmt.provenance]`, written by
  `mise install`): later installs, including the version an update moves to,
  must show npm provenance from that repository. They use mise's default
  `lockfile_mode`, `generate`, which rebuilds them from current requests while
  reusing unchanged artifacts. mise 2026.12.11 is the minimum because it is the
  first release whose registry has `arbitre`; 2026.11.15 is the first that
  reads format 5 (older ones refuse the lockfile);
  `lockfile_mode` defaults to `generate` from 2026.10.19, and the minimum also
  includes native `skip_if` (from 2026.10.10), which the web browser-install
  task uses: it installs Chromium only in CI without `CHROMIUM_PATH`. Locally,
  supply an installed Chromium through that variable. The owner decided on
  2026-11-17 at 02:55 UTC to raise `min_version` when the repository relies on a
  newer mise default or feature, instead of keeping default-equal settings for
  older mise.
  An Oxfmt update that rewrites a file in a parser's digest closure changes
  that parser's code digest, so it ships with that parser's version bump and
  the re-parse the bump implies
  ([parser releases](release-adoption.md#transform-manifest-and-input-fingerprint)).
  The owner accepted that cost for oxfmt 0.82.0 on 2026-12-11 at 10:53 UTC
  (`バージョン上げるのもまぁ仕方ない`, "bumping the versions can't be helped").
- **Bun** manages packages and runs most host-side tests. The
  repository is one Bun workspace with a single root `bun.lock` and
  `linker = "isolated"`, so a workspace sees only what it declares and
  conflicting pins (TypeScript 6.0.3 and 7.0.2) coexist instead of being
  reconciled by hoisting; every workspace that declares Wrangler pins the same
  exact version in its `package.json`, and Renovate's `cloudflare workers`
  group (`.github/renovate.json5`) moves those pins together, so the lockfile
  resolves a single Wrangler. Every workspace pins TypeScript
  7.0.2 except `services/collector-globalpass`, and both it and the root
  manifest stay below 7 (6.0.3 today). Both need the in-process TypeScript
  compiler API, which 7.0 no longer ships (its `typescript` entry point exports
  only the version) and TypeScript 6 is the last release to ship: the root for
  dependency-cruiser ([package layout](package-layout.md)), and
  collector-globalpass because its Turnstile capture analysis scripts parse
  JavaScript with `ts.createSourceFile`
  (`analyze-turnstile-capture.mjs`, `analyze-turnstile-debugger-capture.mjs`,
  `compare-turnstile-probes.mjs`). A Renovate rule keeps both manifests
  below 7. Porting those scripts off the compiler API is a separate decision;
  until then that workspace is type-checked by TypeScript 6.0.3.
- **hk** is the complete local verification entrypoint: `hk check --all` runs
  lint presets plus native tasks for repository guards, typechecks, tests,
  builds and Worker dry runs. The heavy suites run their files in parallel, one
  suite at a time. Hosted CI runs every lint step and an exact guarded native
  partition union: the remainder, three groups of heavy suites and three native
  Bun processor shards, each on its own runner. Each runner reuses its own
  preparation; hosted runner isolation adds repeated setup and generated types.
  `hk fix` and the staged pre-commit hook retain only lint/format steps.
- **Vitest** runs the parser tests on Node, including the two suites that
  use in-memory `node:sqlite` for snapshot SQL. Run them with
  `mise run //packages/parsers:ci`. The tests read the same frozen observations
  and parser digests as before. Shared test helpers use Node APIs so Bun
  consumers such as the read model can still import them. The parser
  digest and fixture generators still run under Bun.
- **Vitest** with `@cloudflare/vitest-plugin` runs the Workers-runtime tests.
  **Wrangler** generates Worker types and validates deployments with
  `--dry-run` through workspace mise tasks in both local checks and CI.
  Production uploads retain the pinned `risu729/wrangler-deploy-action`.

[Development checks and CI](ci.md) describes the native monorepo task names, the
shared hk check and how to add a workspace; `infra/dependency-resolution.md`
records how the single lockfile resolves.

## Summary

```text
tool                  owner       role in Kogane
--------------------  ----------  ----------------------------------------
kuebiko               risu729     raw capture (A). Already the raw layer.
smcc-meisai-scraper   risu729     card CSV parser (A→B). Adapt the parser.
pnsk-lab/mnie         3rd (MIT)   fetch-based provider clients + auth.
                                  Reuse providers + auth-bitwarden.
hirano00o/acctf       3rd (MIT)   scraper reference only (Go/Playwright).
```

## kuebiko — raw capture (owned)

[kuebiko](https://github.com/risu729/kuebiko) is already treated as the raw
layer in `docs/collection.md`: a Kuebiko run directory maps 1:1 onto
`fetch_run` / `fetch_artifact` / `raw_object`, and `metadata.ndjson` records
the internal JSON APIs each site's frontend calls. Nothing changes here; it
remains the phase-0 collector and the source of endpoint intelligence for
later automation.

## smcc-meisai-scraper — card statement parser (owned)

[smcc-meisai-scraper](https://github.com/risu729/smcc-meisai-scraper)
downloads Vpass (Sumitomo Mitsui Card) monthly statement CSVs and parses
them. It is small (~600 lines, TypeScript) and splits cleanly into three
parts:

```text
downloader.ts  Vpass internal CSV endpoint
               (web_meisai_csv_exec/v1?seikyuym=YYYYMM), Downloads polling
date.ts        statement availability window (11th 21:00 JST, prev 15 mo)
parser.ts      Vpass CSV -> typed transactions
```

`parser.ts` is the valuable part and already agrees with Kogane's design:

- usage amount and payment amount kept as separate fields (observed values
  not conflated),
- foreign use decomposed into amount / currency / rate / exchange date and
  never flattened into a JPY figure (provider FX rate kept distinct),
- the CSV total row is reconciled against the parsed sum and mismatches are
  warned (differences are signal, not bugs).

Its only dependencies are `fast-csv` / `valibot` / `luxon`, so the parser is
portable to Workers as-is.

**Plan:**

- **Adopt `parser.ts`** as the SMCC-card observation parser (A→B, phase 3).
  Two additions are required to satisfy the design: record
  `parser_name` / `parser_version` and the `raw_object` locator on every
  observation, and stop discarding unrecognized note lines (`log.warn`) —
  carry them into the observation instead.
- **Adapt `downloader.ts`.** As written it deletes the source file
  (`unlink`) and decodes Shift-JIS + `normalize("NFKC")` _before_ saving.
  Kogane needs the opposite order: save the raw bytes first
  (`exports/<date>/smcc-card/`, content-addressed), then decode in the
  parser. This is exactly the "browser downloads are not reliably captured
  via CDP" gap that `docs/collection.md` calls out, so this scraper
  complements kuebiko rather than competing with it.
- **Drop `index.ts` / `config.ts`.** The `aggregated_meisai.csv` output is a
  finished-ledger shape the design rejects, the interactive card-switching
  loop cannot be scheduled, and `config.ts` hardcodes WSL paths.

`smcc-direct` (bank) in mnie and this card scraper do not overlap: one is
SMBC bank, the other is the Vpass card. Both are needed.

## pnsk-lab/mnie — fetch-based provider clients (third-party, MIT)

[pnsk-lab/mnie](https://github.com/pnsk-lab/mnie) is a self-hosted personal
finance system (a MoneyForward-style app: server, UI, CLI, MCP, OAuth). It
is not adopted as a whole — it is a "finished ledger" app, which is exactly
the shape `docs/design.md` argues against as a store of record. But two
parts are directly reusable, and its type model is strong prior art.

### Provider clients are pure `fetch`

Every provider in mnie is implemented with the platform `fetch` — no
Playwright, Puppeteer, or CDP anywhere in the tree. Shift-JIS is handled by
`iconv-lite`; SMBC's QR by `uqr`; sessions by a small per-origin cookie jar.
This is the "replay the site's internal API" approach that
`docs/collection.md` ranks second (below official exports, above browser
automation) — already implemented for several Japanese institutions:

```text
package                  target                     capabilities
-----------------------  -------------------------  -----------------------
provider-sbi-sec         SBI Securities             accounts/balances/
                                                    transactions/investments
                                                    (+ trade)
provider-smbc-direct     SMBC (bank direct)         accounts/balances/
                                                    transactions/transfers
provider-mobile-suica    Mobile Suica (SF history)  accounts/transactions/
                                                    transit-cards
provider-paypay          PayPay wallet balance      accounts/balances
provider-paypay-bank     PayPay Bank                accounts/balances/txns
provider-paypay-sec      PayPay Securities          + investments
client-nissay-401k       Nissay DC pension          pension read
starbucks-jp             Starbucks JP               points/prepaid balance
```

For Kogane these packages short-circuit phase 1 (capture analysis) for the
sources they cover: the endpoints, request shapes, and encodings are already
worked out, so the "characterize each site from captures" step is done for
SBI Securities, SMBC, Mobile Suica, and PayPay balances.

**Gap: no raw-evidence layer.** mnie's providers `fetch` and parse straight
to typed objects; the response bytes are not retained (its only SHA-256 use
is hashing an account id). That violates Kogane's first principle. Because
the transport is plain `fetch`, the fix is small: wrap `fetch` so the raw
response is written to `raw_objects` (keyed by SHA-256) _before_ the
provider parses it. A Playwright-based tool could not be adapted this way;
mnie can.

**Plan:** depend on the provider packages, inject a raw-capturing `fetch`,
and treat their parse output as observations (recording the parser
version). The cleanest upstream contribution is a transport-injection hook.
Constrain adopted capabilities to read-only — `provider-sbi-sec` and
`provider-paypay-sec` expose `investments:trade`, which Kogane must never
enable.

### auth-bitwarden — credential source

`packages/auth-bitwarden` opens a local Bitwarden `data.json` (the desktop
app's synced state, not an export), derives the user key from the master
password (PBKDF2 or Argon2id), and can mint WebAuthn assertions from
vault-stored passkeys (`node:crypto` only) — used to log into SBI
Securities headlessly.

This fits local experiments (Bitwarden + SBI Securities), especially where a
stored passkey is required. It is not the deployed collector's credential
source: `credentials(userKey, origin?)` and `passkeys(userKey, rpId?)` filter
what they return, but the process still holds a key capable of decrypting the
whole vault. Its cookie jar `export()` / `import()` can support an explicitly
local session handoff; it must not be used to copy a vault key or broad cache
into Cloudflare.

The auth architecture that follows from this is important enough to have its
own section below.

## hirano00o/acctf — scraper reference only (third-party, MIT)

[hirano00o/acctf](https://github.com/hirano00o/acctf) scrapes banks and
brokers (Sumishin SBI Net Bank, WealthNavi; exact list to verify) for
transaction history, holdings, **cost basis**, and current price. It is
Go + Playwright.

- **Useful as a reference**: it captures acquisition cost, which most
  aggregators drop, and it covers Sumishin SBI Net Bank — the institution
  with the most easily-missed separate balances (purpose accounts, SBI
  hybrid deposit).
- **Not adopted**: Go does not run on Workers, and Playwright is browser
  automation (the lowest-preference collection method, and hard to run on
  Cron). Read it for _which DOM nodes / endpoints hold which data_, then
  implement via replayed internal APIs where possible.

## Type model as prior art

mnie's `packages/mnie-types` arrives independently at nearly the same
conclusions as `docs/design.md`, and is worth reading as a design review of
phases 3, 6, and 7:

```text
mnie                                     kogane design
---------------------------------------  ------------------------------------
TransactionObservation ("one account's   observation: "source X says Y"
  view, not a claim another account
  observed the same event")
source.fingerprint / revision /          pending -> posted is a link,
  firstSeenAt / lastSeenAt                 not an update
EconomicEvent + Posting (debit/credit,   economic_events + event_legs
  role source/dest/fee/tax)
MatchEvidence (same-amount /             observation_links
  time-distance / account-link /           (method / confidence)
  reference-id)
Amount = money | points(programId,unit)  reward units are not currencies
Money.value as decimal string            never REAL for money
completeness: partial | complete         events not forced to balance
```

These are interface definitions only (no storage, no raw layer), so they
inform the schema without constraining it.

## Auth and execution: browser session issuer plus cloud replay

Reusing `auth-bitwarden` raises the question of where credentials and
scraping live. `auth-bitwarden` remains useful prior art for local passkey
access, but copying the desktop vault or its derived user key into the cloud
would give a collector far more authority than it needs.

For sources that pass both bootstrap and replay tests, authenticated fetching
may run in a short-lived Cloudflare Container. Vpass currently passes replay
on Linux after importing a valid session. Password bootstrap has been observed
to pass only in visible Windows Chrome, including established and fresh
profiles, but closely related fresh-profile controls also failed. There is no
stable repeated baseline. Therefore the password issuer is still unselected
and the password and session consumer have separate trust boundaries.

```text
Issuer (after a credential change or session expiry)
  - interactively unlock Bitwarden CLI
  - copy only the selected item's username/password to the accepted persistent
    browser issuer
  - log in with a repeatedly validated persistent profile and publish an
    encrypted, source-scoped session generation

Linux/Cloudflare consumer (scheduled)
  - start a source-specific consumer with only the encrypted session envelope
  - validate the session and fetch authenticated JSON without password login
  - ingest raw bytes, then stop the instance
```

Normal Workers still cannot provide native `impit` TLS/HTTP impersonation,
while Containers can. For Vpass, test ordinary post-auth Worker/Chrome fetch
before requiring `impit`: the experiments prove that Linux can consume a
valid session, not that native impersonation is required after authentication.
If a valid session works from OCI but fails from Cloudflare, the collector may
then carry its TLS stream as opaque bytes through an allowlisted Workers VPC
Tunnel path. An HTTPS MITM or binding `fetch()` replaces the client-side TLS
fingerprint and is not equivalent to an opaque bridge.

`kuebiko` capture and any APK/endpoint reverse-engineering also stay local by
nature. A source that fails bootstrap but passes replay may use the split
issuer/consumer design; a source that fails replay stays manual.

See `docs/authenticated-collectors.md` for the runtime, egress, and TLS design,
and `docs/credentials.md` for the Bitwarden-to-issuer and encrypted-session
handoff decisions.

## Preference order, revised

The source-onboarding order in `docs/collection.md` is unchanged, but the
existing tools change what "cheapest" means per source:

1. Official CSV / OFX export — still first where it exists.
2. Replayed internal API — **already implemented** by mnie for SBI Sec,
   SMBC, Mobile Suica, PayPay; by smcc-meisai-scraper for the Vpass card.
3. Email statements.
4. Browser automation — acctf as a _reference_ for what to extract.
5. Manual entry / kuebiko-only capture for long-tail sources.
