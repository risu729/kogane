# ADR 0164 – Keep a collector's browser cookies encrypted in CORE

- Status: proposed until the PR merges (owner, 2026-12-26 08:52 UTC: answer the
  bank's check once and let the browser be remembered; 12:10 UTC: make the key
  with a one-time workflow)
- Date: 2026-12-26 UTC
- Scope: [Sumishin SBI Net Bank](../sources/sumishin-sbi-bank.md), the first
  collector on Browser Run that has to be known again. Collectors with a session
  of their own in a Durable Object stay as they are.

## Context

Each Browser Run session starts without cookies. The bank asks such a browser
for a phone call after the passkey, and only the owner can take it. On
2026-12-26 a second browser with the cookies of one that had passed the check
was not asked. The cookies do not sign in: every run still needs its own
passkey signature.

[Credential delivery](../credentials.md) forbids an unencrypted cookie in any
store, and any session material, encrypted or not, in the shared `DATA` bucket.

## Options considered

- **A Durable Object of the Worker**, as SBI VC Trade has. The release creates
  no new namespace: its guards require the namespaces to exist before it. It
  would need a rollout of its own for one row that is read and written once a
  day, always under the source's lease.
- **A Worker secret for the cookies.** The Worker cannot write its own secrets
  without a Cloudflare token.
- **A CORE table with ciphertext.** The Worker already has the binding. Other
  Workers with it can read the row but not open it.

## Decision

CORE 0194 adds `collector_browser_cookies`, one row per source. The Worker seals
the cookies with AES-256-GCM under its secret `COOKIE_KEY`, with a new IV each
time and the source bound in, so that a row of another source is refused.

- A run loads the cookies before the login page opens. A run that reached the
  home page replaces them on closing, because the bank can renew them. They are
  also stored right after the owner passed the check, so that a run that ends
  early does not cost the owner another call. Only
  cookies of `netbk.co.jp` that last more than 25 hours are kept, not those of
  the visit.
- A scheduled run without usable cookies ends as `cookies-missing` or
  `cookies-unreadable` before the browser opens. A sign-in would only meet the
  check that nobody answers.
- A requested run goes on without them and waits for the owner, as in the trial.
  That is also the way back when the cookies, the row or the key is lost. No
  copy of the key exists.
- When the bank asks although the cookies were sent, the run ends as
  `verification-required` and the row stays. If the bank asks every day, the
  schedule is turned off again (owner, 2026-12-26 08:52 UTC).

## Consequences

- Whoever holds the row and the key could pass as the known browser, and would
  still need the passkey or the password. D1 keeps earlier states of the row in
  its history for up to 30 days, and a database export keeps the row for as long
  as the file exists. Both hold it encrypted.
- A rollback of the Worker to a release before this one leaves the row unused;
  the next new release reads it again, if the cookies have not expired.
- Another collector that needs this adds a row under its own source and a key of
  its own. The code moves to `packages/collection` with the second user.
