# ADR 0115: V Point Pay notification provenance: the parser checks the sender, the collector checks the recipient

- Status: accepted (merged 2026-11-18 in
  [#1391](https://github.com/risu729/kogane/pull/1391))
- Date: 2026-11-18
- Decided by: owner, 2026-11-18 04:42 UTC (the recipient check moves out of
  the parser; the collector checks at receipt) and owner, 2026-11-18 04:47 UTC
  (what is checked is the sender, not the recipient)
- Stacked on: [PR 1384](https://github.com/risu729/kogane/pull/1384)
  (synthetic routing addresses in the collector tests)
- Carried by: `validateProvenance` in
  `packages/parsers/src/parsers/v-point-pay.ts`
  (`v-point-pay-notification-event@1.1.0`), `prepareVPointPayEmail` and the
  `email` handler in `services/collector-vpoint/src`,
  [V Point Pay source notes](../sources/v-point-pay.md#layer-b-financial-observations-from-notification-events),
  [observations](../observations.md#v-point-pay-the-parser-checks-the-sender-not-the-recipient-notification-event-110)

## Context

`services/collector-vpoint` stores each official V Point Pay notification as a
pair: the message (`notification.eml`) and a normalized event
(`normalized-event.json`). Since schema `vpoint-pay-email-event-v2` the event
carries a Layer A `sourceProvenance` block: the delivery form (`direct`, or
`forwarded-rfc822` when the owner forwarded the notification as an attached
message), the SMTP envelope sender and recipient, and the outer message
digest. `v-point-pay-notification-event` reads only the normalized event.

Before this decision the checks were split as follows.

- **Recipient.** The collector parses V Point Pay mail only when the SMTP
  recipient is its configured `VPOINT_PAY_EMAIL_RECIPIENT`, and
  `prepareVPointPayEmail` refuses any other recipient
  (`vpoint_pay_email_envelope_invalid`) before anything is stored. Parser
  1.0.2 also required the recorded `envelopeTo` to equal a constant in its
  source, which was the real routing address. A parser takes no
  configuration (`parse` reads only the bytes and the artifact metadata), so
  the constant duplicated deployment configuration in parser code, and a
  routing change would have needed a parser release.
  [PR 1384](https://github.com/risu729/kogane/pull/1384) pinned the
  constant to the deployed config with a test and wrote it down as a limit.
- **Sender.** The collector accepts a candidate message only when its
  RFC 5322 From is the provider's public notification address, for both forms
  (the stored message is the inner forwarded part when forwarded), and for
  direct delivery also requires that address as the SMTP envelope sender
  (`vpoint_pay_email_envelope_sender_invalid`). Parser 1.0.2 checked the
  envelope sender of direct events only. The normalized event did not record
  the stored message's From, so a forwarded event, whose envelope names the
  forwarder, reached the parser with no sender it could check.

Cloudflare's EmailEvent exposes the SMTP envelope and raw MIME but no trusted
SPF, DKIM or DMARC result, so every sender comparison here is a shape check
on what the message and envelope say, not authentication
(`authenticationProvenance=not-exposed-by-cloudflare-email-event`,
`sourceVerification=source_unverified`).

## Options considered

1. Keep the parser constant and pin it to the deployed config with a test
   (PR 1384). Rejected by the owner (04:42 UTC): the routing address stays
   in parser source and a routing change still needs a parser release.
2. Give parsers configuration. Rejected: a parse result would depend on
   deployment configuration and no longer be a function of the stored
   evidence alone, so a re-parse could change with a deploy.
3. Remove the recipient from the provenance, or stop validating it.
   Rejected: the evidence would stop recording where the mail went, and the
   provenance block is an exact schema whose drift the parser refuses.
4. Keep `envelopeTo` required and well formed, remove only the equality, and
   make the sender the parser's provenance check in both forms by recording
   the stored message's From. Chosen.

For forwarded events stored before this change, which record no From:

- (a) refuse them. Rejected: a re-parse would retract observations whose
  sender the collector checked at receipt, without any new evidence against
  them.
- (b) accept them as before and write the gap down as a limit. Chosen.
- (c) check the From in the paired `notification.eml`. Not possible: a
  parser reads only its own artifact's bytes and metadata, and this parser
  accepts only `normalized-event.json`.

## Decision

- **The collector is the only recipient check.** It compares the SMTP
  recipient with its configured `VPOINT_PAY_EMAIL_RECIPIENT` at receipt, as
  before: mail to any other mailbox is not parsed as V Point Pay and is never
  stored (`prepareVPointPayEmail` refuses it with
  `vpoint_pay_email_envelope_invalid`).
- **The parser records the recipient but does not compare it.**
  `v-point-pay-notification-event@1.1.0` removes the routing-address
  constant and the equality. `sourceProvenance.envelopeTo` must still be
  present and a bounded mailbox (at most 320 characters, one `@`, no
  whitespace), so the evidence keeps recording where the mail went.
- **The sender is the parser's provenance check.** Direct delivery still
  needs the official sender as `envelopeFrom`. The collector now writes
  provenance `vpoint-pay-email-source-provenance-v2`, which adds
  `messageFrom`: the RFC 5322 From of the stored message (the notification
  itself when direct, the inner forwarded part otherwise). For provenance v2
  the parser requires `messageFrom` to be the official sender in both forms.
  The official sender is a public provider address and stays a parser
  constant. At receipt, mail whose From is not the official sender is never
  parsed as a candidate, as before; the collector
  also throws `vpoint_pay_email_message_sender_invalid` before storage if a
  candidate's recorded From is not the official sender, a guard that
  receipt-time parsing already makes unreachable.
- **Provenance v1 keeps its reading.** A v1 direct event is checked by its
  envelope sender, as before. A v1 forwarded event carries no sender the
  parser could check; it is accepted on the collector's check at receipt.
- Every other refusal is kept: the event schema and exact keys, identity,
  canonical instants, event types and subject agreement, amount bounds and
  signs, run preconditions, the provenance schema and exact keys, both
  delivery forms with their stored-message scope and outer digest, mailbox
  shapes, `sourceVerification` and `authenticationProvenance`.

## Consequences

- **The routing address leaves the code.** It remains only in the deployed
  configuration (`services/collector-vpoint/wrangler.jsonc` and
  `cloudflare.config.ts`). Parser tests use synthetic addresses only, and
  PR 1384's test that read the deployed recipient into the parser tests is
  dropped.
- **Re-parse under 1.1.0.** Observations do not depend on the provenance, and
  every event 1.0.2 accepted is accepted by 1.1.0 with the same complete
  result (`expected-1.0.2.json` freezes 1.0.2's outputs for the anonymous
  fixtures as v1 events and as v2 events in both forms). A v2 event 1.0.2
  refused only because its recorded recipient differed from the constant
  would now be read; every stored v2 event passed the collector's comparison
  with its configured recipient at receipt, so this changes nothing for mail
  that passed that check unless the configured recipient itself changed.
  Production was not read for this decision. Existing raw objects, parse
  runs and observations remain append-only; the processor registers the
  release and the repair lane re-parses stored evidence.
- **New mail is stored with provenance v2, and the collector can write it
  before the processor reads it.** The release uploads every collector
  before the Processor (ADR 0039; `infra/deploy-order.json` puts
  `vpoint-worker` before `processor`, and `mise-tasks/_lib/deploy-order.test.ts`
  holds the workflow to it), so the deploy order does not make 1.1.0 active
  first. Parser 1.0.2 refuses a provenance-v2 event as schema drift: an
  event stored between the two uploads, or while a Processor-only rollback
  (`rollback.yml` with `targets`) runs a commit before 1.1.0, gets a 1.0.2
  `error` parse run (`parser_rejected`, not retried at that version) and no
  observation yet. Nothing is lost or stored twice: the raw pair is stored
  once, and parse jobs are keyed by parser version, so the repair lane's
  cyclic scan (`repairScan` in `services/processor/src/worker.ts`) creates a
  1.1.0 job for that artifact as it does for every stored artifact after the
  version bump, and the 1.1.0 result is published. No operator step is
  needed; the bounded `ops sweep repair` or a replay plan only makes it
  sooner ([observation lanes](../observation-lanes.md#bounded-operator-replay)).
  Writing provenance v2 only after 1.1.0 is active would need a second
  release (a collector flag or a split PR); it was not done because the
  window delays a reading and loses nothing.
- **A redelivery across the deploy boundary conflicts.** The normalized event
  of a message changes with provenance v2, so a mail stored before the deploy
  and delivered again with the same bytes after it produces a different run
  terminal for the same run id; `persistRun` compares the terminal before
  writing anything and answers `conflict`, the handler logs
  `vpoint-pay-email-persisted` with `terminalOutcome: conflict` and the
  existing `terminalKey`, and fails the delivery instead of storing a second
  version, as it already does after a `COLLECTOR_SCHEMA_VERSION` bump. The
  first stored pair is unchanged and holds the same message bytes, so no
  evidence is lost and nothing needs repair; the failed delivery is expected
  for this case and needs no operator action.
- **Limits.** A v1 forwarded event has no parser sender check (the collector
  checked it at receipt; the paired `notification.eml` holds the From). A
  legacy `vpoint-pay-email-event-v1` event has no provenance at all, as
  before. The sender check is a shape check, not authentication. The
  recipient guard is in the collector alone: a defect there is no longer
  caught by the parser.

## Verification

- `packages/parsers/test/v-point-pay-refusals.test.ts`: the recipient is
  recorded but not compared (any synthetic mailbox is accepted; empty,
  missing, malformed or oversized values are refused); provenance v2 requires
  the official sender as `messageFrom` in both forms and refuses a forwarder,
  a lookalike or a malformed value; provenance v2 without `messageFrom` and
  v1 with it are drift; every other provenance contradiction is still
  refused; 1.1.0 reproduces the frozen 1.0.1 and 1.0.2 results. The sender
  and recipient tests failed against 1.0.2 before the parser change.
- `services/collector-vpoint/worker-test/vpoint-pay-recipient.test.ts` runs
  the Worker's email handler against the recipient the deployed Wrangler
  config binds: an official notification sent to it is stored, and the same
  notification sent to another mailbox on the same domain, a subdomain, the
  Web OTP alias or an unrelated mailbox is never stored.
- `services/collector-vpoint/test/vpoint-pay-email.test.ts`: provenance v2 is
  written exactly, a forwarded notification records the inner official From,
  and storage is refused for another recipient or a non-provider From.
- `experiments/observation-pipeline-local/test/v-point-pay-parser.test.ts`:
  a provenance-v2 forwarded event with a synthetic recipient is read without
  propagating the provenance, and a forwarder as `messageFrom` is refused.

## Amendment 2026-12-23: take the notices from Fumi's owner offer

- Status: accepted
- Date: 2026-12-23 UTC
- Decided by: owner, 2026-12-23 10:32 UTC (Kogane acts as Fumi's owner for V
  Point Pay instead of receiving the mail with a Worker of its own)
- Carried by: `services/collector-vpoint/src/vpoint-pay-offer.ts`,
  `VPointSession.fumiPayNotice`, `v-point-pay-notification-event@1.2.0`

### Context

The Email Routing rule `kogane-vpoint-pay` delivers V Point Pay mail to this
collector's `email()` handler. Fumi therefore receives neither the original nor
the owner's copy directly, although it receives every other address of the
domain. Fumi already offers V Point authentication codes to this collector
([ADR 0111](0111-fumi-vpoint-owner-offers.md)), and an offer carries decoded
fields only, never the original message.

### Options considered

1. Keep the rule and the `email()` handler. Rejected by the owner: a second
   mail receiver for one address.
2. Delete the rule and stop recording the notices. Rejected by the owner: the
   notices are the only V Point Pay evidence Kogane has.
3. Let Fumi hand over the original message. Not chosen: it needs a new grant in
   Fumi's protocol, and the fields the event needs are already offerable.
4. Record the notice from the offered fields and leave the original in Fumi's
   archive. Chosen.

For the owner identity: a second owner (`kogane-vpoint-pay`) would need its own
binding and adoption in Fumi. The existing `kogane-vpoint-otp` owner is extended
instead, because Fumi takes up a higher manifest version by itself. The plugin
id is an identifier and keeps its name.

### Decision

- **What is asked for.** Manifest 1.1.0 also matches mail whose From is the
  official sender and whose subject is a usage, a charge or a balance-addition
  notice. A declined use is not matched. It moves no money and may need the
  owner to act, so Fumi's own rules decide.
- **What is checked before anything is stored.** `authenticatedDomain` is
  `prepaid.smbc-card.com`; the RFC 5322 From is the official sender; the
  envelope recipient is the configured `VPOINT_PAY_EMAIL_RECIPIENT` (never the
  `To` header, which a copy relayed by Gmail keeps); the text states an amount,
  and every value is within the parser's bounds, so nothing is stored that the
  parser would refuse. Otherwise the answer is `not_applicable`, and
  Fumi's rules decide how the owner hears of the mail.
- **What is stored.** One `v-point-pay-email` run per message, with
  `fumi-offer-input.json` (the exact offered input, the source identity and the
  manifest version) and `normalized-event.json`. The run id and the event id are
  Fumi's SHA-256 of the original message, the same identity the `email()` path
  uses. The input artifact is a `reencoded` derivation that names no input
  ([ADR 0021](0021-collector-registration-contract.md)), and it is not called
  `notification.eml`, because it is not the message.
- **Provenance v3.** `vpoint-pay-email-source-provenance-v3` records
  `delivery: fumi-offer`, `sourceVerification: sender_domain_authenticated`, the
  authenticated domain, Fumi's event id and `occurredAtBasis: fumi-received-at`.
  Fumi reads the domain from the authentication verdict Cloudflare wrote when it
  received the mail, so this is the first form with an authenticated sender. An
  offer carries no `Date` or `Message-ID`: the event is dated by Fumi's receipt
  and `sourceMessageId` is null. Parser 1.2.0 checks these values; versions 1
  and 2 read as before.
- **When `handled` is answered.** Only once the terminal is in DATA. A write
  that fails answers `retryable_error`; repeating it is safe because the run id
  is the message digest. A terminal that already exists for the message under
  other bytes is a conflict: the stored one stays and the answer is `handled`.

### Consequences

- The original `.eml` of an offered notice exists only in Fumi's archive. Kogane
  can re-read the figures from `fumi-offer-input.json`, but not the headers.
- Fumi does not notify the owner of a notice Kogane answered `handled`.
- Until the rule is deleted, direct mail still takes the `email()` path. The two
  paths cannot both record one received message, since the rule sends it to one
  of them. The handler and its Gmail forwarding are removed in a separate change
  once a notice has arrived through Fumi.
- The collectors are uploaded before the Processor. An event stored in between
  gets a 1.1.0 `error` parse run, and the repair lane reads it under 1.2.0, as
  described for provenance v2 above.

### Verification

- `services/collector-vpoint/worker-test/vpoint-pay-offer.test.ts`: the stored
  pair and terminal, every refusal, a refused write followed by a retry, a lost
  answer, a conflicting input, an expired attempt and both manifest pins.
- `packages/parsers/test/v-point-pay-refusals.test.ts`: provenance v3 reads to
  the same result as v1 for all four fixtures, and any changed value is refused.
- `services/processor/test/collector-plans.test.ts`: an offered notice registers
  and seals, and the parser reads the collector's own bytes.

## Amendment 2026-12-25: remove the `email()` handler

- Status: accepted
- Date: 2026-12-25 UTC
- Decided by: agent, under the owner's instruction to remove implementations
  that are no longer used (2026-12-24 18:06 UTC)
- Carried by: `services/collector-vpoint/src/worker.ts`,
  `services/collector-vpoint/src/vpoint-pay-notice.ts`

### Context

The amendment of 2026-12-23 kept the `email()` handler and its Gmail forwarding
until a notice had arrived through Fumi. The Email Routing rule
`kogane-vpoint-pay` was
[deleted on 2026-12-24 at 13:14 UTC](https://github.com/risu729/infra/pull/694),
so no mail reaches the handler any more. A notice is sent only for a real
payment or charge, and none has arrived since. Nobody knows when the next one
comes.

### Options considered

1. Keep waiting for a notice. Not chosen: the handler protects nothing while no
   rule delivers mail to it. Using it again needs a new rule in risu729/infra,
   and that change can come with a revert of this one.
2. Remove the handler now. Chosen.

### Decision

The Worker has no `email()` handler. The code that parsed, stored and forwarded
a delivered message, the `VPOINT_EMAIL_FORWARD_TO` requirement, its place among
the [secrets a release sends](../ci-cd.md#worker-secrets) and the `postal-mime`
dependency are removed. What reads the figures of an offered
notice stays.

### Consequences

- The path through Fumi is still not confirmed with a real notice. If Kogane
  answers `not_applicable`, Fumi's own rules handle the mail. If storing fails,
  the answer is `retryable_error`. In both cases the original stays in Fumi's
  archive. A `not_applicable` answer is final for that message.
- The first real notice is still to be checked: the log line
  `vpoint-pay-notice-offer` should say `handled`, and the `v-point-pay-email`
  run should exist. If it was not stored, the logged reason says what to correct
  in the offer path. To record the missed message itself, revert this change,
  add the rule `kogane-vpoint-pay` again in risu729/infra, and forward the
  original from Fumi's archive to the address as a `message/rfc822` attachment,
  the form the handler stored.
- Runs stored by the handler (`notification.eml`, provenance v1 and v2) stay,
  and the Processor and the parser accept them as before.
- Old notices can no longer be backfilled by forwarding them from Gmail.
- A deploy does not delete a secret, so `VPOINT_EMAIL_FORWARD_TO` stays on the
  live Worker, unused, until it is deleted separately. The same holds for a copy
  in GitHub's `production` environment, if one was set. After that, a rollback
  to a commit that still requires it is refused at upload.

### Verification

- `services/collector-vpoint/test/vpoint-pay-notice.test.ts`: the figures of
  each offered notice type, and every malformed or borrowed value refused.
- `services/collector-vpoint/worker-test/vpoint-pay-offer.test.ts`: the
  recipient and sender checks against the configured binding.
- `services/processor/test/collector-plans.test.ts`: a run in the handler's form
  still registers and seals.
