# ADR 0140: Claim a provider's login notice only with evidence of its cause

- Status: accepted (merged 2026-12-11 in
  [#1944](https://github.com/risu729/kogane/pull/1944))
- Date: 2026-12-11 UTC
- Decided by: the owner approved the direction on 2026-12-11 16:49 UTC (claim
  the login notices Kogane causes through Fumi; leave every other one as a
  non-urgent review). The matching rules, the records and the names below are
  an agent's design.
- Related: [ADR 0111](0111-fumi-vpoint-owner-offers.md) (the first Fumi owner
  offer, same protocol)

## Context

Five providers send a mail whenever someone logs in: SBI証券, SBI VC トレード,
JRE ID (Mobile Suica), マネーフォワード ID and the V Point site. Kogane's
collectors cause about five of them a day; SBI VC and V Point log in only when
their stored session has died. Fumi, the mail router, drops all mail with those
senders and subjects, so any other login to these accounts reaches nobody.
Between 2026-12-01 and 12-11 the SBI証券 address alone received 17 notices
outside Kogane's 21:00 UTC run, among them the owner's phone (`株アプリ`),
`SBI証券Plus` and MoneyForward ME's linked refresh (asset-management service
`マネーフォワード`).

What each notice carries (2026-12 samples):

| Provider     | Sender                          | What states the login time                                             | Other facts                                                      |
| ------------ | ------------------------------- | ---------------------------------------------------------------------- | ---------------------------------------------------------------- |
| SBI証券      | `info@sbisec.co.jp`             | body `■ログイン日時` `2026/12/11 6:00` (JST, minutes)                  | `■ログインチャネル`, `■他社提供の資産管理サービス`               |
| SBI VC       | `no-reply@sbivc.co.jp`          | none; the mail arrives seconds after the login                         | none                                                             |
| JRE ID       | `noreply@id.jreast.co.jp`       | none; about 1 s                                                        | the account address                                              |
| MoneyForward | `do_not_reply@moneyforward.com` | body `ログイン日時： 2026年12月11日 06時15分03秒` (JST)                | device, `パスキー`, IP                                           |
| V Point      | `mytc@tsite.jp`                 | subject `Vポイントサイトログインのお知らせ  2026/12/11 21:10:43` (JST) | none                                                             |

The SBI証券 collector logs in twice on each run, with the `kabu-app` and the
`foreign-kabu-app` passkey channels
(`services/collector-sbi-securities/src/sbi.ts`). Every daily run from 12-01 to
12-11 produced exactly one notice, with channel `米国株アプリ` and
asset-management service `-`; no notice for the `kabu-app` login was observed.

Fumi offers a matching mail to an exclusive owner, which answers `handled` (it
takes the mail; no notification) or `not_applicable` (the mail goes on to Fumi's
rules)
([Fumi ADR 0012](https://github.com/risu729/fumi/blob/main/docs/adr/0012-offer-exclusive-owners-at-ingress.md),
[0014](https://github.com/risu729/fumi/blob/main/docs/adr/0014-offer-sign-in-codes-and-links-to-pateat.md),
[0015](https://github.com/risu729/fumi/blob/main/docs/adr/0015-name-owners-once-and-trust-their-manifests.md)).
The owner's manifest decides what it matches and which fields it is offered.
Fumi verifies DKIM itself and offers the From domain as `authenticatedDomain`
only when an aligned signature over `From` and `To` verifies, else `null`. An
owner's call times out after 5 s; an owner that fails is notified as a
non-urgent owner failure.

## Options considered

- **Make Fumi's rules non-urgent reviews and change nothing in Kogane.** Every
  Kogane login then reaches the owner and hides the rare real one.
- **A Kogane read "recent logins" that the woken inbox agent checks.** No
  protocol, but every Kogane login wakes the agent, which the ignore rules
  existed to avoid.
- **Claim a notice when a Kogane run window covers its time.** Rejected in
  review: many runs do not log in (SBI VC and V Point reuse their session, a
  healthy session refresh returns at once, a lease-refused run contacts
  nobody), retries and abandoned operations stretch the windows to an hour,
  and the run times are public in `config/alarm-jobs.json`. A stranger's login
  timed into such a window would be silenced.
- **Claim a notice only when the collector recorded that very login before
  submitting it.** Chosen.

## Decision

1. **Login records.** Before each provider login submission, a collector writes
   one row to `provider_logins` in the core D1 (every collector concerned
   already binds it as `SCHEDULE_DB`): source, login channel and the instant.
   The write happens before the submission, so the record exists before the
   provider can send its notice. A failed write is logged and the login goes
   ahead: the notice then stays unmatched, which is the safe direction. The
   logins recorded:
   - SBI証券: each passkey token request, with channel `kabu-app` or
     `foreign-kabu-app`;
   - SBI VC: each passkey re-login of the session object (keepalive, session
     refresh or collection);
   - Mobile Suica: each JRE ID passkey assertion;
   - MoneyForward: each passkey login;
   - V Point: each code submission of the session object, which runs after the
     scheduled run has returned.

2. **The owner.** The Processor Worker (`kogane-observation-pipeline`) exposes a
   named entrypoint `FumiLoginNotice` with `manifest()`, `offer()` and
   `receipt()` in the `fumi-offer-v1` protocol of
   [ADR 0111](0111-fumi-vpoint-owner-offers.md). The plugin ID is
   `kogane-login-notice`.

3. **The manifest.** It matches on `from` and `subject` only, for the five
   senders and their login subjects; V Point matches only subjects that start
   with `Vポイントサイトログインのお知らせ`, so its code mail stays with
   `kogane-vpoint-otp`. The owner is offered `from`, `subject`, `text` (16 KiB
   at most) and `authenticatedDomain`; nothing else is needed. Unknown input
   keys are ignored, not rejected, so a Fumi addition cannot turn every notice
   into an owner failure.

4. **When a notice is `handled`.** All of these hold; anything else, including
   a body that cannot be parsed, is `not_applicable`:
   - `authenticatedDomain` equals the provider's fixed domain (`sbisec.co.jp`,
     `sbivc.co.jp`, `id.jreast.co.jp`, `moneyforward.com`, `tsite.jp`). `null`
     never matches.
   - The body states nothing that contradicts Kogane. SBI証券: the
     asset-management service is `-` and the channel is the notice channel of a
     recorded login channel; the only mapping is `米国株アプリ` ↔
     `foreign-kabu-app`, the one observed (an unobserved mapping stays
     unsupported, [ADR 0004](0004-payment-type-shapes-from-evidence.md)).
     MoneyForward: the method is `パスキー`.
   - An unclaimed login record of that provider lies in the notice's window:
     - a stated time with seconds (MoneyForward, V Point): the record is at
       most 2 min before and 30 s after it;
     - a stated time in minutes (SBI証券): the record is in that minute, or up
       to 2 min before it;
     - no stated time (SBI VC, JRE ID): the record is at most 5 min before and
       30 s after the offer's `source.receivedAt` (Fumi's receipt time, never
       the time of the offer).
   - The record has not been claimed by another notice. One recorded login
     explains one notice. When several unclaimed records fit, the latest one
     not after the notice's time (for a time in minutes, the end of that
     minute) is claimed, else the earliest after it.

   The recipient is not checked: a genuine notice of another account delivered
   here could at worst take a Kogane record, which turns Kogane's own notice
   into a review.

5. **The claim.** CORE migration 0127 adds `provider_logins`
   (with a `claimed_by` column) and `login_notice_offers`. An offer row holds
   the operation ID, the request digest, the provider, the login time used, the
   result, the claimed login, the reason code of a decline and the decision
   time; no mail text and no address.
   - The attempt's `expiresAt` is checked immediately before the claim; an
     expired attempt is `retryable_error` with nothing written.
   - The claim is one D1 batch: an `UPDATE provider_logins SET claimed_by = ?
     WHERE id = ? AND claimed_by IS NULL` and the offer row, whose result is
     `handled` only when that update changed a row; otherwise the offer is
     stored as `not_applicable` (`claimed_elsewhere`).
   - An offer with the same operation ID returns the stored result; the same
     ID with another request digest is `rejected`; `receipt()` reads the row.
   - A D1 error while reading (the stored offer or the login records) is
     `retryable_error`, with nothing written; an error from the write (the
     decline row or the claim batch) is thrown, which Fumi treats as an
     unknown result and resolves through `receipt()`.

   Each decision writes one `login-notice-offer` log line with the provider,
   the result and the reason code. These records are operational, not
   financial evidence.

6. **Answers from the start.** Kogane answers with its real verdict from the
   day Fumi adopts the owner. While Fumi's rules for these senders stay
   `ignore`, `handled` and `not_applicable` lead to the same silence. Before
   Fumi changes those rules to non-urgent reviews, the records are checked
   with aggregate queries and the log lines: every daily run's notice should be
   `handled`.

## Consequences

- A forged notice must pass Fumi's DKIM check for the provider's domain, name a
  time within minutes of a login Kogane recorded, and win that record's single
  claim. At worst it silences itself and turns Kogane's real notice into a
  review.
- A stranger who logs in close to a Kogane login produces a second notice,
  which finds the record claimed and reaches the owner. If the stranger's
  notice comes first, Kogane's own notice is the one reported.
- A login path that records nothing yet, or a provider that starts sending a
  notice for a channel with no mapping, shows up as non-urgent reviews, the
  safe direction.
- Notices from before the records existed cannot match: when Fumi re-routes
  past mail after adopting the owner, they are answered `not_applicable`, and
  Fumi decides how they are notified.
- A relayed copy of a notice finds its record claimed and becomes a review.
  So does the same mail offered again under a new operation ID: the owner keeps
  no link from a claim to the mail it came from.
- A record is written before the login is submitted and is never withdrawn.
  When that login fails before the provider accepts it, or the provider sends
  no notice for it (the SBI証券 `kabu-app` login), the record stays unclaimed:
  a notice of the same provider and channel inside its window claims it. For
  SBI VC and JRE ID, which state no time and no channel, that is any login
  notice Fumi receives up to 5 min after the record, so a stranger's login in
  those minutes is silenced. The SBI証券 `kabu-app` records never match,
  because no notice channel maps to them.
- The owner reads one indexed range of `provider_logins` (by source and time)
  and writes one batch per offer; no scheduled statement is added.
- The same records can later serve collector health: a recorded login with no
  notice, or a notice with no login.

## Verification

- Parser tests per provider on synthetic notices shaped like the samples,
  including an SBI証券 notice from another channel and one that names an
  asset-management service.
- D1 tests of the claim: two notices for one record, two records in one
  window, an expired attempt, a replay and a changed request digest.
- Protocol tests: an unknown input key, a `null` `authenticatedDomain`, another
  provider's domain.
- Collector tests that each login path writes its record before it submits the
  login, and goes ahead when the write fails.
- In production, after Fumi adopts the owner: each daily run's notice is
  `handled` with its recorded login, and the owner's own app logins are
  `not_applicable`.

## Amendment 2026-12-12: PRESTIA sign-on notices

- Status: accepted
- Date: 2026-12-12 UTC
- Decided by: the Fumi side asked, through the owner, for the PRESTIA
  (SMBC信託銀行) and エポスNet login notices to be matched by this owner; which
  of them to match, and how, is an agent's design.

PRESTIA mails `[SMBC信託銀行] サインオン認証成功のお知らせ` from
`service@smbctb.co.jp` (DKIM `smbctb.co.jp`) for every sign-on, including each
daily run of the PRESTIA bank collector. The notice arrives about five minutes
after the sign-on and states its instant to the second in JST, without a year,
together with the channel. The collector, which signs on as the smartphone app,
reads `スマホアプリ`; the other sign-ons seen read `プレスティア オンライン` or
`プレスティア モバイル`. The owner's own use of the smartphone app would also
read `スマホアプリ`, and only the missing record tells it apart.

1. **Login record.** The PRESTIA bank collector writes a `provider_logins` row
   (source `prestia-bank`, channel `mobile-app`) after the bootstrap page and
   immediately before its single sign-on POST, under the same rules as the
   other collectors.
2. **Manifest.** The manifest, now version `1.1.0`, adds
   `(from == "service@smbctb.co.jp" && subject == "[SMBC信託銀行] サインオン認証成功のお知らせ")`.
   Fumi pins a higher manifest version by itself.
3. **When a PRESTIA notice is `handled`.** In addition to the domain check, the
   body must state exactly one sign-on, its channel must map to a recorded
   channel (only `スマホアプリ` ↔ `mobile-app`, the one observed), and an
   unclaimed `prestia-bank` record must lie at most 2 min before and 30 s after
   the stated second. The year is that of Fumi's receipt in JST, or the year
   before when that would put the sign-on more than a day after the receipt.
   The owner's own sign-ons through other channels are `body_unsupported`; an
   app sign-on with no record is `no_recorded_login`.
4. **The notice also covers a failed one-time-password step.** The collector
   never submits a one-time password (it stops at that challenge page), so
   this does not widen what a record explains.
5. **Rollout.** Until Fumi pins `1.1.0`, its offers name `1.0.0` and the owner
   rejects them (`manifest_mismatch`) for every provider, as for any manifest
   bump; Fumi re-reads the manifest within five minutes of the deploy.

At that time エポスNet login notices (`info@01epos.jp`) were outside the
manifest because no Kogane submission could explain one. The December 21
EPOS amendment below changes that decision.

## Amendment 2026-12-21: MoneyForward named by SBI Securities

- Status: proposed
- Date: 2026-12-21 UTC
- The owner requested attribution of MoneyForward ME logins at 14:28 UTC,
  including for providers without a direct collector
  ([#2006](https://github.com/risu729/kogane/issues/2006)).

SBI Securities can explicitly identify the service responsible for a login.
A notice seen in Fumi stated both `メインサイト` under `■ログインチャネル`
and `マネーフォワード` under `■他社提供の資産管理サービス`. Requiring
a Kogane login would leave this notice unexplained. Using only a recent
MoneyForward run could suppress an unrelated sign-in.

The existing sender, exact subject and authenticated domain checks still
apply. Require exactly one of each heading, this exact pair of values and
one valid `■ログイン日時` in JST. The beginning of that minute must be
at most five minutes before Fumi received the notice and never after it.
Missing fields, an unknown pair, contradictory or repeated headings, and
stale or future minutes stay with Fumi. The app login path still requires
the service to be `-`. Neither path consumes a record from the other.

For this pair only, write the provider's report in `provider_logins`
with channel `moneyforward-reported`. Its time is the reported minute,
distinct from a collector's submission time. Its stable key covers the
provider and minute. Insert it already claimed in the transaction that
stores the receipt. Another operation for that minute has no claim, even
if the requests race. This may leave a second real refresh for review.
Neither the manifest nor its inputs change. A service that gives only
a time still requires independent evidence. No MoneyForward request or
provider refresh runs on receipt.

The Processor's login notice tests use synthetic reports, including replay,
a second operation, an overlapping app login, unsupported or repeated fields,
invalid times, expired offers and unauthenticated senders. After rollout,
check the counts of claims by channel and ensure that this channel never has
an unclaimed row.

## Amendment 2026-12-21 · EPOS Net and MoneyForward institution minutes

- Status: the manifest entry and point 1 are in force; points 2 to 4 were
  replaced on 2026-12-26 by
  [MoneyForward's planned update](#amendment-2026-12-26--moneyforwards-planned-update-explains-an-epos-notice)
- [Notice correlation](https://github.com/risu729/kogane/issues/2006)
- [EPOS Net inquiries](https://github.com/risu729/kogane/issues/480)

The owner requested EPOS support and attribution of MoneyForward refreshes
even for a service with no direct Kogane collector. Ten recent authenticated
samples each contained one JST minute and arrived within five minutes of
the start of that minute. They did not identify a specific service. Generic
references to household accounting apps do not explain a login.

Manifest `1.2.0` adds exactly `info@01epos.jp` and
`エポスＮｅｔより「ログインのお知らせ」`. Require Fumi's verified
`01epos.jp` domain and one valid `ログイン日時：YYYY年M月D日 HH:MM` line.
Do not match card usage notices. Offer the same four input fields. Fumi
pins the new version on its next manifest refresh. Until then an offer
bearing an older digest is rejected for every provider, as with the
2026-12-12 amendment.

1. The reported minute must have started by receipt and be at most five
   minutes old then. Prefer an unclaimed `epos-net` record for this source
   in that minute, through receipt. The owner signing in separately,
   including through Pateat, does not create a Kogane login record.
2. Otherwise consider only the latest registered MoneyForward run.
   Require a visible successful run with zero failures, a published
   `moneyforward-link-status` read and exactly one link at the exact
   institution minute. The index capture must follow the start of that
   minute and be available by the decision. Both capture and decision
   must be within five minutes of the stated minute's start. The
   link must be healthy with no failure reason or time. A newer failed
   run or pending index blocks any older evidence.
3. Match the index ordinal to one same-run v2 detail. Require all current review
   chains for its key to identify EPOS with eligible v2 evidence. A verified
   institution without a direct number or source can qualify. An unidentified
   institution, contradictory numbers or an excluded witness cannot. Only the
   exact provider and detail shape in
   [ADR 0133](0133-processor-account-connection-reviews.md) qualify. No actual
   EPOS Web detail has been verified. This creates no account mapping. A link
   visible only on another screen or without a supported provider review cannot
   be explained by this route.
4. Insert one already claimed `moneyforward-refresh` row keyed by provider
   and minute. The proof, insert and receipt are in one D1 batch. Any
   existing submission for that source in that minute blocks the insert,
   even when already claimed. A second offer cannot reuse the refresh.
   This is an inference from institution and time, distinct from the
   service explicitly named by SBI Securities. Its remaining risk: if the
   refresh itself sent no notice, or one stating a neighbouring minute, a
   sign-in by someone else in the refresh minute would be handled.

The collector currently reads a periodic index. The notice can precede
publication, and the Web index covers only the links it displays. No
evidence by decision time means `not_applicable`. Never log in, request
a refresh, wait for another collection, or silence a historical notice
on a later match. The test cases use synthetic notices and the migrated
schema. No mail body, account number, link key or balance is added to the
receipt or logs.

## Amendment 2026-12-24 · A recorded press explains the notice

- Status: replaced on 2026-12-26 by
  [MoneyForward's planned update](#amendment-2026-12-26--moneyforwards-planned-update-explains-an-epos-notice).
  MoneyForward refuses the presses, and the collector has sent and recorded none
  since 2026-12-25
  ([ADR 0132](0132-moneyforward-link-status.md#only-the-list-of-every-link-is-read-2026-12-25-utc)).
  Merged 2026-12-24 in [#2198](https://github.com/risu729/kogane/pull/2198)
- Decided by: the owner asked for it on 2026-12-24 13:40 UTC. The window below
  is an agent's design.

The amendment above explains an EPOS notice only when a stored MoneyForward
index already shows an update in the stated minute. Notices arrive within
minutes, and the index is registered later, so that evidence is usually missing.
Kogane now presses MoneyForward's 更新 once a day
([ADR 0132](0132-moneyforward-link-status.md#every-healthy-link-updated-before-the-collection-2026-12-24-utc)),
so it can record the cause before the login happens.

1. Just before it presses a link whose institution name starts with `エポス`,
   the collector writes one `provider_logins` row with source `epos` and channel
   `moneyforward-refresh`. A failed write does not stop the press.
2. For an EPOS notice, an unclaimed `epos-net` row in the stated minute is still
   taken first. Otherwise an unclaimed `moneyforward-refresh` row explains it
   when it was recorded from four minutes before the start of the stated minute
   to the end of that minute, and not after receipt. MoneyForward works through
   the pressed links in its own order, so the login can follow the press by
   minutes.
3. One row explains one notice. MoneyForward holds two EPOS links, the card and
   the prepaid card, and pressing both on 2026-12-24 gave two notices a minute
   apart. A second login in the same window stays `not_applicable`: a press
   recorded in the window, claimed or not, rules out the index evidence above,
   which would show the same login again.
4. Without a recorded press in the window, the index evidence still applies.

The remaining risk is a sign-in by someone else within those five minutes of the
daily run when MoneyForward's own login sent no notice, which includes a press
that MoneyForward refused.

EPOS is the only provider added, because it is the only one whose notice a press
caused without naming MoneyForward: of 28 links pressed on 2026-12-24, EPOS and
SBI Securities sent login notices, and SBI Securities names the service, which
the amendment of 2026-12-21 already handles.

## Amendment 2026-12-26 · MoneyForward's planned update explains an EPOS notice

- Status: accepted (in [#2395](https://github.com/risu729/kogane/pull/2395))
- Decided by: the owner chose it on 2026-12-26 11:57 UTC over leaving these
  notices to Fumi, knowing the risk stated below. The details are an agent's
  design.

The two earlier rules for EPOS never explained a notice in production. The
stored index comes hours after the notice, and MoneyForward refuses the presses.
But each collector run stores the list of every link
([ADR 0132](0132-moneyforward-link-status.md#only-the-list-of-every-link-is-read-2026-12-25-utc)),
which states when MoneyForward will next update each one, to the second, days
ahead. On 2026-12-26 three healthy links were updated on plan: two finished 5
and 7 seconds after their planned times, and the EPOS notice stated the planned
minute.

1. A recorded login is taken first: an unclaimed `epos-net` record in the stated
   minute or the two before it, and not after receipt. Until now only the stated
   minute counted, which misses a login submitted just before the minute turned.
   The rule below applies to a notice without such a record.
2. Take the `link-list.json` of the latest registered, sealed MoneyForward run
   that ended at least two minutes before the stated minute. An update replaces
   the plan it followed, so a later list no longer shows it.
3. A link counts when its name starts with `エポス`, its `status_code` is 0, it
   is not suspended, and its last update succeeded. The plans of two
   failing links passed without an update, so such a plan says nothing.
4. The notice is `handled` when such a link's plan lies in the stated minute or
   the two minutes before it, and not after receipt. The earliest unused plan is
   taken.
5. The claim is one already claimed `provider_logins` row with channel
   `moneyforward-planned`, keyed by provider and planned time. One plan explains
   one notice. A second notice needs a second plan, which the card and the
   prepaid card can give. Two plans for the same second count as one.
6. A list that is lost or can't be read gives `retryable_error` with nothing
   written. No list, or one of another shape, holds no plan.

This is a prediction, not a record of a login, and the options above rejected
claiming a notice by a run window. The differences that make it acceptable: the
window is three minutes instead of an hour, the planned times are not public,
they vary and come days apart, and each explains one notice.
The remaining risk: when somebody else signs in within those minutes and
MoneyForward's own login sends no notice, that sign-in is not reported.

These EPOS notices still reach the owner: one of an update that somebody starts
with 更新, one of a retry after an update that failed, and one of two that are
decided at the same moment and choose the same plan.

EPOS is the only provider here. When 28 links were pressed on 2026-12-24, only
EPOS and SBI Securities sent login notices, and SBI Securities names the
service. A further provider needs one entry in `MONEYFORWARD_LINKS`, after a
notice of it was seen at an update by MoneyForward.

## Amendment 2026-12-26 · WESTER, リクルートID and ドコモSMTBネット銀行

- Status: accepted (in [#2395](https://github.com/risu729/kogane/pull/2395))
- Decided by: the owner asked on 2026-12-26 11:58 UTC that every login by
  MoneyForward or a collector be matched here, so that Fumi sends no notice of
  it. The rules are an agent's design.

The mail that Fumi received around the recorded logins of 2026-12-24 to
2026-12-26 was compared with them. Three providers of the new collectors send a
notice that this owner did not match. All three write only about a new browser
or environment, which a collector's browser always is:

| Provider             | Sender and DKIM domain                                   | Stated time (JST)                            | What names the collector                                               |
| -------------------- | -------------------------------------------------------- | -------------------------------------------- | ---------------------------------------------------------------------- |
| WESTER               | `admin@mail.auth.westjr.co.jp`, `mail.auth.westjr.co.jp` | `日時：` with seconds                        | service `WESTER会員サポート`; the member's own page is `WESTERポータル` |
| リクルートID         | `member@point.recruit.co.jp`, `point.recruit.co.jp`      | `・ログイン日時：` with minutes              | service `リクルートID` for `recruit-point`, `PontaWeb` for `ponta`     |
| ドコモSMTBネット銀行 | `post_master@netbk.co.jp`, `netbk.co.jp`                 | in a sentence, `午前` or `午後` with minutes | nothing                                                                |

1. The collectors already record these sign-ins (`wester-web`, `recruit-id`,
   `netbk-web`), so no collector changes. The windows are those of decision 4
   for a time in seconds or in minutes.
2. Another service, a repeated or missing field and an impossible time are
   `body_unsupported`.
3. Manifest `1.3.0` adds the three senders with their subjects. リクルートID
   puts the time in its subject, so that one is matched by its beginning. Fumi
   pins the version by itself, as in the 2026-12-12 amendment.

No login notice followed the other collectors' runs on those days: Vpass, MyJCB,
Mizuho, Sony Bank, SBI Shinsei, St.George, GLOBAL PASS, JAL, MUFG Card, Smart EX
and Yodobashi. SMBC Direct did not run, so it could not be judged. A
collector whose provider sends one adds it here as part of
[its own work](../new-collectors.md#1-order-of-work).

## Amendment 2027-01-02 · Offers without digests or an attempt

- Status: accepted
- Decided by: the owner (2027-01-02 04:57 UTC)

Fumi is dropping `requestSha256`, `manifestSha256` and `attempt`. The owner
accepts offers and receipts with or without each of them, as
[ADR 0111](0111-fumi-vpoint-owner-offers.md#amendment-2027-01-02-accept-offers-without-digests-an-attempt-or-a-manifest-pin)
describes. In decision 5, the expiry is checked only when an attempt is sent,
and a repeat without a request digest gets the stored result. The stored
`request_sha256` is then the digest of the body, computed here.
