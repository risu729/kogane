# ADR 0111: Accept requested V Point OTPs through a private durable owner offer

- Status: accepted ([PR #1317](https://github.com/risu729/kogane/pull/1317))
- Date: 2026-11-11 UTC

## Context

Fumi owns general mail archival, forwarding and fallback. Kogane owns V Point
authentication state and its domain-specific code parser. The owner requested
owner-maintained rules that Fumi adopts, with requested OTPs consumed once and
unrelated messages left for normal fallback. A static subject match is not a
claim.

The existing email handler separately asked whether a challenge was pending and
then submitted a code. That check could race another delivery. It had no durable
offer identity, receipt lookup or recovery record for a lost response.

## Options considered

- Put provider-specific state and parsing in Fumi: duplicates Kogane ownership
  and gives the general router provider authority.
- Wrap the existing pending check and completion calls: leaves the race and
  response-loss ambiguity intact.
- Add a private owner entrypoint and claim through the existing session object:
  keeps one authority for both legacy delivery and adopted offers. Selected.

## Decision

`FumiOffer` is a named `WorkerEntrypoint` on the existing collector. Its
`manifest`, `offer` and `receipt` methods are available only through an
administrator-created Service Binding capability. Default HTTP still exposes
only health; RPC-shaped URLs do not reach these methods. No credential or public
offer endpoint is added.

Kogane publishes the exact `FUMI_MANIFEST_JSON` bytes and their SHA-256 through
that entrypoint. Its CEL predicate matches only the observed subject. Match
input is `subject`; separately granted offer input is `subject`, trusted SMTP
`envelope` and at most 16 KiB of decoded `text`. The administrator pins the
owner manifest, version, digest and disclosure grants in Fumi. Mail cannot
select a service, recipient, credential or archive object. Header addresses are
not sender proof.

The `fumi-offer-v1` request carries stable operation/event/source identities,
the manifest pin and explicitly granted input. SHA-256 covers recursively
key-sorted UTF-8 JSON, excluding top-level `requestSha256` and mutable
`attempt`. Each attempt has an integer generation and an expiry at most ten
seconds ahead. The session object rechecks that expiry immediately before a new
atomic claim. Expired attempts are retryable without a claim. Existing receipts
remain readable after expiry.

The session object checks its durable operation receipt before considering a new
claim. Repeating an operation/hash returns its prior outcome; changing the hash
rejects it. Matching requires the exact subject, configured envelope recipient,
one observed four-to-six-digit preamble code, a current request and a received
time inside that request's one-minute acceptance interval. The request clock
starts before the provider's code-send POST. Unrelated, ambiguous, pre-request
and expired mail receives a durable `not_applicable` result without a provider
call. A request being created or another accepted job temporarily holds a new
offer for retry.

An accepted offer atomically removes the pending challenge and writes its
receipt, source-deduplication marker, queued job and alarm. `handled` means
durable owner responsibility, not successful provider authentication or
collection. The alarm marks an external phase started before calling it. It
removes code/challenge bytes from stored job state before submission, then
persists a valid session and queues collection. Shared collection retains its
existing execution lease, DATA objects and terminal-last persistence contract.

Legacy email delivery uses the same atomic gate but retains its synchronous
authentication and post-auth collection checks: a run without a durable terminal
still fails the email event. The two paths deduplicate the same raw-message
digest. They cannot submit two codes for one pending request. Existing
notification-email storage and legacy Gmail forwarding remain separate; an
adopted offer never forwards.

## Consequences

Receipts and source markers are retained indefinitely as small private
operational records; they are not silently expired into `not_found`. Queued
codes/challenge state live only in the private session object until the first
attempt or expiry. They enter neither DATA nor logs. Cookies remain in existing
session storage.

An interrupted external phase becomes internally `uncertain` at its watchdog; it
is not automatically submitted again. Authentication watchdogs are two minutes;
collection watchdogs are fifteen minutes, beyond the existing thirteen-minute
execution deadline. Failed/uncertain jobs keep the durable `handled` receipt, so
Fumi cannot reinterpret ownership as unmatched. Logs record only closed job
state and a generated run reference. Subsequent normal collection can request a
new challenge after the old job ends; this change adds no manual provider
execution.

`not_found` is a status-only answer with no durable claim. Fumi reconciles it
only after its original sending lease and attempt expiry, preventing a paused
old attempt from claiming after destination generation advances. Fumi must offer
immediately after durable MIME availability; its five-minute repair cadence
alone cannot meet the observed one-minute OTP validity.

Deployment, Service Binding adoption, private configuration and observed
production OTP acceptance remain separate. This implementation neither changes
Email Routing rules nor retires forwarding. Select one forwarding owner before
activating adopted specialist delivery, and retain independent raw archival and
normal fallback.

## Verification

Pure synthetic tests cover exact manifest grants, canonical hashes, bounded
fields, attempt expiry and the existing parser/auth form chain. Workers-runtime
tests use real session-object storage, eviction and alarms, mocked provider
responses and local DATA/D1. They cover duplicate/changed offers, two operations
on one challenge, legacy/owner exclusion, unrelated/expired mail, creation
races, interrupted phases, secret removal, and authenticated collection through
a durable terminal. Existing legacy terminal-failure assertions remain. No live
login or collection is a test.

## Amendment 2026-12-11: deliver V Point OTPs through Fumi, with a four-minute window

- Status: accepted
- Date: 2026-12-11 UTC

The owner decided that V Point authentication mail reaches Kogane only through
Fumi's adopted offer. Until now the `kogane-vpoint-auth` Email Routing rule
delivered `vpoint@` mail to this Worker's `email()` handler first. The legacy
path consumed the code and forwarded the message to Gmail, and Fumi received
that copy later. All 19 Fumi offers in the 30 days to 2026-12-11 therefore
answered `not_applicable`. Receipt to offer then took 16–21 s. Fumi ADR 0012
([Fumi PR #322](https://github.com/risu729/fumi/pull/322)) now offers from its
email handler, with retries at 0, 1, 3 and 7 seconds and a fifth attempt after
60 seconds.

The cutover points `kogane-vpoint-auth` at Fumi instead of this Worker. Fumi
owns that change and its rollback (pointing the rule back at
`kogane-vpoint-collector-poc`). The legacy `email()` OTP path stays deployed
until the first scheduled run after the cutover records a `handled` offer and a
successful V Point fetch. It is then removed in a separate change, together with
its Gmail forwarding; `kogane-vpoint-pay` delivery is unaffected.

The one-minute acceptance interval and "observed one-minute OTP validity"
above rested on a wrong reading of the provider email. A body search of the
mail archive on 2026-12-11 found no authentication email that states one
minute; every one read, the latest from 2026-12-10, states
`有効時間は5分間です` ("valid for 5 minutes"). `CHALLENGE_TTL_MS` is now four
minutes. A pending challenge, the received-time check and a queued job's
submission all use that window. The
remaining minute covers the provider submission after acceptance. Fumi's
60-second retry can now still claim a code. Expired mail keeps the same durable
`not_applicable` result, and a stuck challenge blocks a new request for at most
four minutes.

A legacy claim whose isolate stops before the synchronous submission leaves a
queued job; its watchdog alarm fires two minutes later. With the one-minute
window that alarm always failed the job. Within the four-minute window the alarm
now submits the code and collects through the owner path instead; the job stage
still prevents a second submission.

## Amendment 2026-12-11: remove the legacy `email()` OTP path

- Status: accepted
- Date: 2026-12-11 UTC

The cutover above was verified. `kogane-vpoint-auth` points at Fumi since
06:36 UTC. A manual collection at 12:10 UTC found the session expired and
requested a code; Fumi received the mail directly from Email Routing within
three seconds of sending, offered it, and fetch run 2517 succeeded eleven
seconds later. The first scheduled run through Fumi, at 21:15 UTC, did the
same: Fumi received the code mail at 21:15:13, the owner answered `handled` at
21:15:17 on the first attempt, and fetch run 2542 succeeded at 21:15:21.

The Worker's `email()` handler therefore no longer parses authentication codes,
claims challenges or runs a synchronous post-authentication collection. The
legacy claim mode and its two-minute watchdog alarm are gone; a claimed job is
always processed by the owner alarm, and the owner-path tests cover a job whose
collection writes no terminal. The handler still forwards mail it does not
store to `VPOINT_EMAIL_FORWARD_TO` without reading it. If the routing rule is
pointed back at this Worker, the code therefore still reaches Kogane through
Fumi's copy from Gmail, as it did before the cutover, only later. V Point Pay
notification storage (ADR 0115) is unchanged.

## Amendment 2026-12-23: manifest 1.1.0 also asks for V Point Pay notices

- Status: accepted
- Date: 2026-12-23 UTC

The same owner now also takes V Point Pay usage, charge and balance-addition
notices ([ADR 0115](0115-v-point-pay-email-sender-and-recipient-checks.md),
amendment 2026-12-23). Matching reads `subject` and `from`; the offer adds
`from` and `authenticatedDomain`. Nothing changes for authentication codes: the
same subject, recipient, code and request-window checks apply.

Fumi takes up a higher manifest version by itself, after two of its scheduled
reads return the same bytes. A code offered before that still carries the 1.0.0
pin, so the owner accepts exactly two pins: 1.1.0, and the exact bytes of 1.0.0.
An offer that Fumi already sent under 1.0.0 and holds for a retry when the pin
moves is not sent again: its granted fields changed, and Fumi reports an owner
failure for it. That window is minutes, so the deploy avoids the daily
collection at 21:15 UTC. The 1.0.0 pin can be dropped once Fumi reports 1.1.0 as
pinned and no offer under the old pin is open.

**Do not roll this Worker back past 1.1.0 once Fumi has pinned it.** An older
Worker refuses the `authenticatedDomain` field as an unknown key, so every
authentication code would fail until it expires, and Fumi never pins a lower
version by itself. Roll forward with a fixed version instead; the rollback
workflow refuses such a target. Deploying an older Worker anyway needs a
reviewed change of that gate, after a hand-written revision of Fumi's
configuration with the 1.0.0 manifest.

## Amendment 2027-01-02: accept offers without digests, an attempt or a manifest pin

- Status: accepted
- Date: 2027-01-02 UTC
- Decided by: the owner, 2027-01-02 04:57 UTC, on a card that asked whether
  Kogane may accept both forms (`両方受け取れるようにする`, "make it accept
  both")

Fumi reaches these entrypoints only through Service Bindings of the same
account, so the digests and the ten-second window protect a hop that nobody else
can use. Fumi is removing them
([Fumi issue #814](https://github.com/risu729/fumi/issues/814)) and waits until
each receiver accepts the shorter form. This covers all three Kogane receivers:
this owner, the login notices
([ADR 0140](0140-login-notice-correlation.md)) and the card-use notices
([ADR 0159](0159-card-use-notice-mails.md)).

| Call        | Fields of the shorter form                                                                                                                    |
| ----------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `offer()`   | `schemaVersion`, `kind`, `operationId`, `source` (`eventId`, `rawSha256`, `receivedAt`), `pluginId`, `manifestVersion`, `input` |
| `receipt()` | `schemaVersion`, `operationId`                                                                                                                |
| answers     | `schemaVersion`, `operationId`, `result`                                                                                                      |

1. **Each dropped field is optional on its own.** These are `requestSha256`,
   `manifestSha256` and `attempt`. An offer that Fumi first sent before its
   change and repeats after it still carries `manifestSha256` but neither of the
   others. A dropped field that is sent is checked as before: the digest must
   cover the body, the manifest digest must be an accepted one, and the attempt
   must still be open. The card-use receiver claims nothing and has never
   checked that last one.
2. **The operation id alone says that two offers are the same.** Without
   `requestSha256`, a stored operation is answered with its stored result and
   the bodies are not compared. With it, another digest is still `rejected`. The
   card-use receiver keeps no record of a mail it declines, so it judges the
   sender, subject and domain of every offer before it looks at what is stored.
3. **The answer has the form of the request.** Fumi refuses an answer without
   the digest it sent today, so the digest is returned when it was sent and left
   out otherwise.
4. **The body's digest is still stored.** The owner computes it as Fumi did,
   over the body without `requestSha256` and `attempt`. A repeat of the same
   body therefore has the same digest with or without those two, and no table or
   stored run changes its form. `manifestSha256` is part of the body: a request
   digest over a body that gained or lost it is another one.
5. **No time limit replaces the attempt.** An owner can store `handled` after
   Fumi stopped waiting. Fumi then reads it with `receipt()` or by repeating the
   operation, and no login or code is claimed twice. A `not_found` can therefore
   be followed by a late `handled`. At worst Fumi notifies the user of a mail
   that Kogane also handled. A code is still accepted only inside the window of
   its request.
6. **`manifestVersion` is information.** No offer is refused because of it. An
   accepted `manifestSha256` is no longer compared with the version beside it.

**Do not roll V Point or the Processor back past this change once Fumi sends the
shorter form.** An older Worker refuses every such offer: sign-in codes would
stop, and login and card-use notices would go unread. The rollback workflow does
not check this yet.

The earlier form, `FUMI_PREVIOUS_MANIFEST_JSON` and the checks of point 1 are
removed in a separate change, after Fumi reports that it sends only the shorter
form. That change also adds the rollback check.
