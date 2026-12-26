# Epos / Epos Visa Prepaid family research

> Dated source research and implementation notes. Earlier runtime/schedule
> claims may be superseded by later changes. See the
> [research scope](README.md), [current status](../current-status.md) and
> [schedules](../schedules.md) before using these notes as operational
> instructions.

- Research date: 2026-08-26 (Australia/Sydney)
- Scope: エポスカード (Epos Card), エポスVisaプリペイドカード (Epos Visa Prepaid
  Card), エポスNet (Epos Net), エポスアプリ (Epos app), and additional cards
  included in the same statements
- Out of scope: other issuers' cards, external aggregators as initial data
  sources, payment processor/merchant services
- Safety conditions: public information and passive public host observations
  only. Did not obtain/record member IDs, card numbers, security codes, names,
  contact details, actual balances/usage amounts, cookie values, passwords, or
  OTPs. Performed no writes such as payments, top-ups, refunds,
  revolving/installment changes, points use, card settings, or personal
  information changes.

## Conclusion

For credit card history, PC Epos Net's `月別ご利用履歴照会` ("monthly usage
history inquiry") offers the most information and longest retention, exporting
monthly PDF/CSV from March 2006 onward. The invoice-equivalent
`ご利用代金明細書` ("card usage statement") is PDF; payment results are
viewable/printable for the past 12 months. The app excels at pending
notifications, monthly graphs, categorization, and viewing the past 24 months of
statements, but official material does not describe bulk CSV export.

Epos Visa Prepaid current balances and month-selected usage history are
available in Epos Net/app, but public primary sources do not specify maximum
retention, row limits, or CSV/PDF export. Do not assume inclusion in the same
CSV as credit cards.

Initial implementation: **E / cost 1–2** (owner-manually-obtained PC credit
CSV/PDF + local parsing). Safe default for prepaid/points: **E / cost 2** manual
recording. No official API established. As a next stage, read-only static
analysis of public Web JavaScript/legitimately obtained official APKs and
dynamic observation of communication metadata in owner-operated sessions are
worthwhile as **C candidates / cost 3–4**. Do not perform transactions/writes,
retain secrets/PII, or bypass authentication/WAF/certificate pinning or other
security controls.

## 1. Family and data ownership boundaries

### Primary member's credit card

- Epos Net handles expected payments, usage history, payment history, available
  credit, cash advance statements, points, etc.
- Credit cards have no deposit balance; collect available credit, expected
  billing, and usage/payment history. Available credit is restored after Epos
  confirms the bank's debit result, not immediately after the payment date.

### Family

- エポスファミリーゴールド (Epos Family Gold) is not a conventional dependent
  family card. Each person has an independent Epos Gold Card, credit limit,
  statements, and debit account.
- Only the cardholder can view individual usage. Do not treat it as a route for
  the representative to retrieve family members' personal statements.
- Family registrants can check `現在の家族合計利用金額` ("current total family
  usage amount") in app/Epos Net, but this is an aggregate, not individual
  transaction statements.

### Additional cards

- エポスETCカード (Epos ETC Card): one per parent card. Usage enters the same
  statements as parent-card shopping, etc.; Epos cannot issue ETC-only
  statements. Arrival depends on the road operator, roughly three weeks after
  use.
- エポスバーチャルカード (Epos Virtual Card) is added to a parent card, with
  available credit set within its limit; usage is billed together with the
  parent card.
- Epos Visa Prepaid is for the member alone, with balance/usage history inquiry
  paths separate from credit statements.

Primary sources:

- [Epos Net features](https://www.eposcard.co.jp/eposnet/index.html)
- [Inquiry/registration menu](https://www.eposcard.co.jp/eposnetuse/index.html)
- [Family Gold ownership/statement boundaries](https://www.eposcard.co.jp/family_gold/index.html)
- [Only cardholders can view individual family usage](https://faq.eposcard.co.jp/faq/show/1625)
- [ETC cards](https://www.eposcard.co.jp/eposcard/etc_use.html)
- [ETC-only statements unavailable](https://faq.eposcard.co.jp/faq/show/3418)
- [Virtual cards](https://www.eposcard.co.jp/virtual/index_01.html)
- [Visa Prepaid](https://www.eposcard.co.jp/prepaid/index.html)

## 2. Granularity, periods, exports, and tradeoffs by route

| Route                                                  | Granularity/state                                                                                                                                     |                                           Published period | Export                                             | Tradeoff                                                                                                |
| ------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------: | -------------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| PC Epos Net `月別ご利用履歴` ("monthly usage history") | Usage date, location, amount, payment classification, first payment month. Refunds show cancellation date and negative amount in original usage month |                                          March 2006 onward | PDF / CSV                                          | Longest, structured; requires month selection and differs semantically from early pending notifications |
| Epos Net `ご利用代金明細書`                            | Usage date, merchant, amount, payment count, current payment amount, revolving/installments                                                           | App FAQ says past 24 months; separate Web limit unverified | PDF                                                | Invoice-equivalent, includes payment count, but not CSV                                                 |
| Epos Net/app `支払履歴` ("payment history")            | Payment date, amount, method and breakdown                                                                                                            |                                             Past 12 months | PC printing; no official CSV/PDF description       | Good for checking actual payment, shorter retention than usage history                                  |
| Epos app `お支払照会` ("payment inquiry")              | Pending notifications, confirmed statements, monthly graphs, categories, payment change paths                                                         |            Statements 24 months; payment history 12 months | Screen/PDF viewing; no CSV description             | Timely and readable, but adjacent writes and weak structured export                                     |
| Visa Prepaid balance                                   | Current available balance                                                                                                                             |                                              Current value | No official export description                     | Good for immediate status, not historical snapshots                                                     |
| Visa Prepaid usage history                             | History by year/month; merchant data normally reflected in 2–14 days                                                                                  |                       Maximum past period/count unverified | No official CSV/PDF description                    | Separate from credit history; needs manual transcription or later transport research                    |
| エポスポイント (Epos Points)                           | Current balance, points nearing expiry, availability date                                                                                             |                 Ordinary points: two years from award date | No official export/full-history period description | Enough for expiry monitoring, no machine retrieval specification for changes ledger                     |

PC PDF/CSV fields/formats are also explicit in Epos Card's own personal
information disclosure guidance. Public information cannot establish maximum CSV
rows, page sizes, encoding, filenames, stability of repeat retrieval in the same
month, or complete prepaid history columns.

Primary sources:

- [Usage statement/history periods and formats](https://faq.eposcard.co.jp/faq/show/90)
- [Statement fields/output formats in official disclosure guidance](https://www.eposcard.co.jp/pdf/release_application.pdf)
- [Past 24 months of statements in app](https://faq.eposcard.co.jp/faq/show/3607)
- [Past 12 months of payment history](https://faq.eposcard.co.jp/faq/show/3505)
- [Prepaid history inquiry route](https://faq.eposcard.co.jp/faq/show/809)

## 3. Pending, confirmed, refunds, and installments

### Credit

- App `未確定` ("pending") means official usage information has not arrived from
  the merchant and billing is unconfirmed. Normally 2–14 days after
  notification, official information arrives, the pending display disappears,
  and the merchant name appears.
- Usage notifications may arrive even for an attempted use and do not mean
  billing confirmation. Do not double count notifications, pending statements,
  and confirmed statements as the same event.
- For payment on the 27th, usage from the previous month's 28th through current
  month's 27th is confirmed on the following month's 6th, paid on the 27th. For
  payment on the 4th, usage from the previous month's 5th through current
  month's 4th is confirmed on the current month's 11th, paid on the following
  month's 4th. Usage data arriving after confirmation enters the next bill.
- Refund/cancellation data may take about 1–4 weeks to arrive. Selecting the
  original usage month in monthly history displays the cancellation date in
  remarks and a negative usage amount. Arrival after closing may lead to a
  refund after an initial debit.
- Card usage statements include payment count, current payment amount,
  revolving/installments. Later installment/revolving changes are possible after
  official data arrives until the change deadline, but are writes; do not
  execute them from research screens.

### Visa Prepaid

- Generally deducted from balance immediately at use, but online shipment
  processing, communication conditions, foreign exchange, etc. may cause
  delays/amount changes.
- Hotel/rental deposits or small validity checks may temporarily cause
  duplicate/excess deductions, refunded immediately to at most 45 days later,
  leaving only the final amount.
- Returns/cancellations affect balance when merchant cancellation data arrives.
  Do not assume the same state machine as credit pending displays.
- Card balance expiry is the expiry printed on the card; user-convenience
  refunds are unavailable.

Primary sources:

- [App pending display](https://faq.eposcard.co.jp/faq/show/2690)
- [Usage notification does not mean billing confirmation](https://faq.eposcard.co.jp/faq/show/2679)
- [Statement reflection, closing/confirmation dates](https://faq.eposcard.co.jp/faq/show/138)
- [Credit refund displays](https://faq.eposcard.co.jp/faq/show/2429)
- [Conditions for later installment/revolving changes](https://faq.eposcard.co.jp/faq/show/3629)
- [Prepaid immediate deduction, deposits, refunds](https://www.eposcard.co.jp/prepaid/index.html)
- [Prepaid return balance reflection](https://faq.eposcard.co.jp/faq/show/828)

## 4. Epos Points and expiry

- Ordinary points last two years from accrual, through the day before the
  accrual date two years later. Those expiring soonest are used first.
- If points expire within three months, Epos Net/app displays an extension
  operation allowing all points to be extended to 24 months later. Extension is
  a write; do not execute it.
- Gold/Platinum Epos Points have no expiry. Expiry conditions on membership
  termination/loss of eligibility etc. remain.
- Epos Net displays balances and points nearing expiry. Accrual dates depend on
  payment dates; delayed merchant sales data also delays accrual.
- Points can move to Visa Prepaid, but top-up is a prohibited write. 0.5% of
  prepaid spending is credited as cashback to card balance in the middle of the
  following month.

Primary sources:

- [Points accrual dates, expiry, and inquiry](https://www.eposcard.co.jp/point/use.html)
- [Current points terms](https://www.eposcard.co.jp/rule/rule_point.html)
- [Points expiry FAQ](https://faq.eposcard.co.jp/faq/show/53)

## 5. Authentication, MFA, passkeys, and Bitwarden

### Established facts

- Ordinary Epos Net login requires Epos Net ID and password. The login ID is not
  an email address.
- Risk-based extra checks may require the three-digit security code on the card
  back. This is secret; do not pass it to automation.
- An optional service emails on every Epos Net/app login. Official FAQ says
  notifications also occur when linked household accounting services etc. log in
  to Epos Net irregularly.
- After initial Epos Net ID/password entry, the app offers Face ID, biometrics,
  and automatic login on supported devices. After changing phones, reinstall;
  extra authentication may be requested at login.
- Visa Secure 3-D Secure 2.0 is for online **payments**, sending an eight-digit
  SMS OTP to the registered phone when needed, valid two minutes. Do not
  conflate this with ordinary Epos Net login MFA.

### Passkeys / Bitwarden

As of 2026-08-26, official sites/FAQs/login screens did not establish Epos Net
WebAuthn/passkey support. App Face ID is convenient device login, but public
material alone does not equate it with synced passkeys/FIDO2 credentials.

Bitwarden generally supports URI-based ID/password autofill and passkey storage.
Epos-specific official compatibility is unverified, as are Epos passkeys. If
used, strictly match official HTTPS hosts; exclude card numbers, security codes,
and SMS OTPs from storage/autofill.

Unverified: ordinary-login extra authentication decisions, session TTL, refresh
mechanisms, device trust lifetimes, app token storage, device attestation, and
certificate pinning.

Primary sources:

- [Official login screen](https://www.eposcard.co.jp/memberservice/pc/login/login_certify_advertised.do)
- [Additional security code at login](https://faq.eposcard.co.jp/faq/show/1709)
- [Login notifications and linked services](https://faq.eposcard.co.jp/faq/show/844)
- [Initial Face ID registration](https://faq.eposcard.co.jp/faq/show/2443)
- [Authentication after changing phones](https://faq.eposcard.co.jp/faq/show/2485)
- [Visa Secure 3-D Secure 2.0](https://faq.eposcard.co.jp/faq/show/3408)
- [SMS OTP](https://faq.eposcard.co.jp/faq/show/1547)
- [Bitwarden URI match](https://bitwarden.com/help/uri-match-detection/)
- [Bitwarden autofill/passkey](https://bitwarden.com/help/auto-fill-browser/)

## 6. Passive CDN / WAF / anti-bot observations

Performed only DNS and HEAD/GET on public URLs on 2026-08-26. Did not save
cookie values.

- `www.eposcard.co.jp` CNAMEs resolve to `www.eposcard.co.jp.edgekey.net`, then
  `*.akamaiedge.net`, establishing Akamai edge delivery.
- Observed `Akamai-GRN`, `_abck`, `ak_bmsc`, and `bm_sz` cookie names on public
  home/login pages. Official Akamai material describes `edgekey.net` as an
  Akamai edge hostname and gives examples of Bot Manager cookies distinguishing
  humans/automation.
- Responses behind the static home page also indicated Amazon S3/CloudFront;
  login was Apache/JSESSIONID-based. These are passive observations, not a
  definitive origin architecture.
- `faq.eposcard.co.jp` CNAMEs to a separate FAQ platform; do not assume the same
  protection/session as the member site.
- Akamai use and bot-protection signals are established; product names such as
  Kona Site Defender, WAF rules, bot scores, rate limits, and challenge
  conditions are unverified. No challenge on public screens does not establish
  none after authentication.

Primary sources:

- [Akamai edge hostname explanation](https://techdocs.akamai.com/property-mgr/docs/key-concepts-terms)
- [Akamai Bot Manager cookie example](https://techdocs.akamai.com/identity-cloud/docs/hosted-login-cookies-and-local-storage-1)

## 7. Official app / APK / Web

- Official Android package: `jp.co.eposcard.epossupportapp`; iOS App Store ID:
  `1489130153`. App use requires Epos Net registration.
- Web excels at long-term monthly history, PDF/CSV, and payment/points/prepaid
  inquiries, but also hosts change procedures.
- The app excels at instant notifications, pending displays, graphs, categories,
  statements, and points/prepaid paths, but also hosts write UI for payment
  method changes.

The following read-only analyses are allowed as a next stage to clarify unknown
official transport.

1. Record hashes of APKs legitimately obtained from official stores; statically
   inspect Manifest, permissions, exported components, network security config,
   public strings, endpoint hostnames, schema/model names, and certificate
   pinning configuration presence.
2. Statically inspect public Web JavaScript bundle URLs/hashes, source map
   availability, endpoint strings, read/write route names, and CSRF/session
   processing.
3. In an owner-operated test session, use DevTools or normal device proxy
   settings to dynamically observe only HTTP method, hostname, path template,
   content type, status, and calling screen. Save no request/response bodies,
   cookies, tokens, card/member numbers, or actual values.
4. If TLS/pinning etc. prevents observation, stop there; do not disable, hook,
   root, or otherwise bypass security controls.

Primary sources:

- [Official app guidance](https://www.eposcard.co.jp/appli/index.html)
- [Official Google Play listing](https://play.google.com/store/apps/details?id=jp.co.eposcard.epossupportapp)
- [Official Apple App Store listing](https://apps.apple.com/jp/app/%E3%82%A8%E3%83%9D%E3%82%B9%E3%82%A2%E3%83%97%E3%83%AA/id1489130153)

## 8. Public API / third-party client transport and auth

- No customer-facing documented public API, API key, OAuth, or read-only scope
  was established on official sites.
- Official FAQ says linked household accounting services etc. may log in to Epos
  Net irregularly. This indicates at least some session-login integrations, but
  does not publish credential custodians, MFA handling, endpoints, or contracted
  API availability.
- GitHub searches by official host, login path, Android package, and service
  names found no maintained public client or concrete authentication
  implementation. Phishing lists, bookmarks, and mere links were not counted as
  clients.
- Thus no reproducible third-party transport/auth currently exists. The next
  experiment is identifying first-party Web/app read transport through the
  static/dynamic observations above. Even if private specifications are
  identified, separately evaluate terms, technical stability, and write
  isolation.

## 9. Read / write isolation

### Safe default

Give parsers no authenticated network capability after manual CSV/PDF export.
Inputs read-only, no outbound communication, originals outside Git; logs retain
only column names, counts, and periods, never values.

### Screen allowlist

- `お支払予定額照会` ("expected payment inquiry"), `月別ご利用履歴照会`,
  `お支払履歴照会` ("payment history inquiry"), `ご利用代金明細書照会` ("card
  usage statement inquiry")
- `利用可能額照会` ("available credit inquiry"), `ポイント照会` ("points
  inquiry")
- Visa Prepaid `残高照会` ("balance inquiry"), `利用履歴照会` ("usage history
  inquiry")
- `ファミリー合計利用金額` ("total family usage amount"; not individual
  statements)

### denylist

Prohibit as writes: payments, top-ups, points use/transfer/extension,
revolving/installment changes, `いつでもリボ` ("automatic revolving payments"),
cash advances, repayment, card applications/suspension/reissuance, available
credit changes, virtual card settings, prepaid PIN, notification settings,
address/account/ID/password changes.

### Isolation conditions after transport identification

- Map UI operations to network calls; allowlist read endpoint candidates by
  host + method + path template.
- Do not automatically treat `GET` as safe; confirm no side effects from
  official behavior or synthetic/empty data. Fix the operation type in bodies
  even when reads use POST.
- Initially observe without replay. If replaying, start with one explicit read,
  low frequency, same user, no response value retention.
- Explicitly deny write hosts/paths/actions. Do not log CSRF tokens/session
  credentials; label strong isolation unachieved unless read-only
  credentials/scopes are found.

## 10. Workers / Containers / OCI / Kubernetes suitability

- **Local CLI / OCI: suitable.** Pin CSV/PDF parsers as OCI images, with
  read-only input, no network, non-root, fixed digest. Smallest setup for one
  user.
- **Cloudflare Workers: technically possible for export parsing; premature for
  automated retrieval.** Scheduled handlers exist, but no official API/read-only
  credentials. No need to send financial PII to cloud, so default local.
  Reassess if a documented read-only API appears.
- **Cloudflare Containers: can run static analysis/browser-dependent processing,
  but do not solve authentication/bot/write isolation.** Usable for reproducible
  public APK/JS static analysis; do not input actual personal data.
- **Cloudflare Browser Run: technically supports browser operations/CDP.**
  Candidate for reproducing read-only observations; stop at Akamai
  challenges/extra authentication without bypassing. Authenticated scheduled
  retrieval only after safety boundary verification.
- **Kubernetes: excessive for one user.** CronJob, Secret, NetworkPolicy fit
  organizational offline processing of many exports, but introducing a cluster
  does not solve API/authentication problems.

Primary infrastructure sources:

- [Cloudflare Workers Scheduled handler](https://developers.cloudflare.com/workers/runtime-apis/handlers/scheduled/)
- [Cloudflare Containers](https://developers.cloudflare.com/containers/get-started/)
- [Cloudflare Browser Run](https://developers.cloudflare.com/browser-run/)
- [OCI Image Specification](https://specs.opencontainers.org/image-spec/)
- [Kubernetes CronJob](https://kubernetes.io/docs/concepts/workloads/controllers/cron-jobs/)

## 11. PR #5 common A–E / cost

Use only the common scale from
[PR #5](https://github.com/risu729/kogane/pull/5).

- A: direct documented export/API suitable for scheduled headless use
- B: stable read-only internal API with renewable/reusable sessions
- C: headless replay after browser/app bootstrap is realistic
- D: full browser/device automation probably required
- E: manual capture is the safe default
- Cost 1: small wrapper through cost 5: device-bound/adversarial automation

| Route                                             |                     Level / cost | Assessment                                                                   |
| ------------------------------------------------- | -------------------------------: | ---------------------------------------------------------------------------- |
| Manual monthly credit CSV/PDF export              |                      **E / 1–2** | Long-term, official, structured; monthly selection/manual retrieval required |
| Billing PDF / payment history printing            |                        **E / 1** | Easy, but parsing cost/retention differ from CSV                             |
| Manual prepaid balance/history and points capture |                        **E / 2** | Official export unknown; manual value masking needed                         |
| Public JS/APK static analysis                     | **Research for C candidate / 3** | Can clarify endpoint/auth/write boundaries without actual data               |
| Dynamic owner-session observation/replay          |              **C candidate / 4** | Akamai, extra authentication, sessions, mixed writes; stage from observation |
| Full app automation                               |                        **D / 5** | Device-bound; prove read-only boundaries first                               |
| Official read-only API                            |         Unassessed (A candidate) | Specification currently unverified                                           |

## 12. Read-only live verification and stop conditions

### Next experiments

1. User manually logs in to PC Epos Net; researcher checks only menu names,
   year/month selectors, and export buttons. Do not display/photograph/record
   actual values.
2. User manually saves one agreed month of CSV/PDF outside Git in a temporary
   area. Mask values immediately; check only headers, encoding, date format,
   payment classifications, and refund row representation. Do not commit
   originals.
3. On prepaid screens, check only year/month selectors and history column names;
   do not record balance/statement values. Check for CSV/PDF buttons without
   entering top-up paths.
4. Statically analyze hash-pinned official APKs/public JS, making candidate
   host/path and read/write classifications. Secrets, deobfuscation keys, and
   personal data are out of scope.
5. If needed, observe only communication metadata in DevTools/normal proxy
   during owner operation. Save no raw HAR, bodies, header values,
   cookies/tokens; retain only screen operation → method/path template mappings.
6. Verify local parsers/deduplication with synthetic fixtures. Prepare
   notifications, pending, confirmed, cancellation negative amounts as separate
   states; do not copy actual usage.

### Immediate stop conditions

- Researcher needs to enter/store IDs, passwords, card numbers, security codes,
  SMS OTPs, sessions/cookies/tokens, PII, or actual values.
- CAPTCHA, Akamai challenges, 403, 429, access restrictions, login failure/lock
  warnings. No repeated attempts/bypass.
- Security-control bypass becomes necessary: TLS interception, certificate
  pinning disablement, root/jailbreak, hooks, WAF bypass, etc.
- Writes needed for payments, top-ups, refunds, points use,
  revolving/installments, cash advances,
  card/personal/account/authentication/notification settings.
- Reads/writes cannot be distinguished in transport and absence of side effects
  cannot be confirmed.
- Actual values/secrets in export/traffic captures might remain in
  logs/Git/cloud before masking.

After stopping, return to established manual CSV/PDF or screen capture; record
unknowns as unknown.

## 13. Facts, hypotheses, and unverified items

### Facts

- PC monthly history: March 2006 onward, PDF/CSV. Payment history: 12 months;
  app statements: 24 months.
- Credit pending, confirmed, and cancellation negative amounts have officially
  described distinct displays.
- Prepaid balances/history have separate paths; generally immediate deduction,
  with delays/corrections/refunds.
- Ordinary points: two years; Gold/Platinum: no expiry.
- Web uses ID/password and conditional card security codes; app uses
  biometrics/automatic login after initial login; payments use Visa Secure SMS
  OTP.
- Passively observed Akamai edge and bot-protection cookie names.

### Hypotheses

- Public Web/app have authenticated HTTP transport, so static/dynamic analysis
  likely can identify read routes.
- Official household accounting integration descriptions establish session-based
  linking, but third parties may not be able to reproduce it safely.
- Monthly CSV appears the most stable collector input, but schema stability has
  not been verified on live samples.

### Unverified

- Public/contracted APIs, OAuth, read-only scopes.
- Complete CSV schemas, encoding, maximum rows, pagination, common transaction
  IDs, pending row inclusion.
- Prepaid history maximum periods/counts/columns, CSV/PDF export, refund
  representation.
- Points change history periods/exports.
- Session/token lifecycle, device binding, passkeys, app pinning/attestation.
- Family aggregate update frequency/exports.
- Concrete Akamai WAF/Bot Manager settings and rate limits.

## 2026-12-21 UTC — authenticated PC web route

The owner approved normal sign-in and read-only implementation on the observed
web surfaces at 14:27 UTC and prioritized EPOS at 14:30 UTC. This is the
[route check for EPOS](https://github.com/risu729/kogane/issues/480#issuecomment-7915844790).
It updates the earlier public assessment for this route only.

### What performed the sign-in

A tab in an established Chrome profile opened the
[official EPOS Net sign-in](https://www.eposcard.co.jp/memberservice/pc/login/login_certify_advertised.do).
**Pateat performed the sign-in.** The page changed from the ID and password
form to the authenticated member home. No one typed a password in the
investigation. The owner authorized checking the Pateat recipe and outcomes
directly in Cloudflare at 14:38 UTC.

- The active recipe used in this visit is revision 2 on
  `https://www.eposcard.co.jp`. On the sign-in path above it prepares the
  username field `#loginId` and the password field `#passWord`, then clicks
  the button labelled `ログイン` once. Its completion condition is the
  `ログアウト` control. The member home path observed here was
  `/memberservice/pc/webservicetop/web_service_top_preload.do`.
- The corresponding outcome was `authenticated` at 14:33 UTC with no
  recorded wait for a person. No visible CAPTCHA or extra prompt appeared in
  this visit. The same origin also had a previous `challenge` outcome and
  successful runs with a recorded wait for a person. Their cause is unknown.
  A [security code prompt](https://faq.eposcard.co.jp/faq/show/1709) is a
  reason to stop. It is outside the ordinary ID/password submission.
- No Pateat value, session, device registration or cookie is an input to a
  Kogane Worker. This observation establishes an ordinary browser route on
  an existing device. It does not establish unattended sign-in from Browser
  Run, a reusable session lifetime, an HTTP-only route or permission to
  submit a second time when the first submission is inconclusive.

### What the PC pages showed

Paths below are relative to `https://www.eposcard.co.jp/memberservice/pc/`.
Only inquiry links and a change of displayed month were used. The browser
decoded the history document as Shift_JIS. Capture the rendered, labelled
cells, leaving the rest of the member page and its controls out of storage.

- **Monthly usage** at `usehistoryreference/use_history_preload.do`.
  The year and month selectors are `monthSelectTagsDateYear` and
  `monthSelectTagsDateMonth`. Selecting a different month and following
  `履歴照会` reached `usehistoryreference/use_history_dispatch.do` and
  showed the selected period. Two `table.table01.narrow` tables sit inside
  `.js-moreTblWrap` containers. Each has a TH header row, then TD cells.
  The shopping headers, with whitespace removed, are `ご利用年月日`,
  `ご利用場所`, `ご利用内容`, `ご利用金額（元金）`, `支払区分`,
  `お支払開始月` and `備考`. Cash advances omit `ご利用内容`.
  Both showed the explicit empty row `ご利用履歴はございません。` spanning
  the table. An absent table or a bare header proves no such thing.
- The populated shopping table had a date `YYYY/MM/DD`, a place, a
  full-width dash `－` in the content column, an integer amount with optional
  comma grouping and `円`, a `1回払い` classification, a first payment
  month `YYYY/MM` and an empty remark. A cancellation was a separate
  negative row in the usage month with `お取消日` and a date in
  `YYYY年MM月DD日` form. The screen did not establish an immutable
  transaction id. Do not net rows, infer a refund pair from the amount or
  treat an authorization email as a second purchase. No nonempty cash
  advance table, other payment class or long page was verified.
- **Export** at `usehistoryreference/disp_use_history_preload_download.do`
  offered a start and end month from March 2006 onward, including a single
  month, and PDF or CSV. No download was requested. Encoding, maximum span
  and the entries available for each month remain unverified.
- **Payment inquiry** at
  `paymentamountreference/payment_reference_preload.do` had an empty
  corner, `今回お支払い分` and `次回お支払い分`. The
  `お支払い予定日` row showed Japanese dates, optionally followed by
  `(お引落し日 YYYY年MM月DD日)`. Keep that date separate from the scheduled
  day. The `お支払い予定額` row showed yen amounts with explicit
  `(確定)` or `(未確定)`. Neither status proves a debit occurred.
- **Points** at `cardpointreference/cardpointreference_preload.do` showed
  `現在のポイント残高` in `.refColL` and an integer with `ポイント` in
  the adjacent `.refColR`. The floating balance repeats that quantity.
  Six `.point-toggle-wrap .point-toggle-trigger` entries showed a year and
  month, `加算：` and `減算：` quantities in points. Those are monthly
  movements, not lots or an expiry schedule. The page's general statement
  about card tiers does not assign an expiry to a lot.

### Implementation boundary

Use a browser for sign-in and these same inquiry screens. A scheduled run
should remain disabled until the production path has been verified. Store
usage by month and keep bills, usage and the reward balance distinct.
Incomplete months, unrecognized shapes and additional authentication must be
visible as limits. A working login does not establish prepaid holdings or
history. No charge, payment, exchange, sign-up, card switch or settings
change was tested. No regular maintenance window was found (2026-12-24): Epos
announces dated maintenance in its
[news list](https://www.eposcard.co.jp/articles/archive), often for the app or
one feature only, though one stopped all of EPOS Net
([2024-07-18, 02:00 to 09:00](https://www.eposcard.co.jp/articles/news/240628.html)).
The [EPOS Net introduction](https://www.eposcard.co.jp/eposnet/index.html)
claims 24-hour service.

[EPOS documents that linked services can also cause notices](https://faq.eposcard.co.jp/faq/show/844).
The observed login mail states the login minute without naming the caller.
Receipt of that mail alone cannot attribute it to a collector or Money Forward.
[Login notice correlation](https://github.com/risu729/kogane/issues/2006) is
separate from the card data.

### Follow-up on prepaid inquiry at 14:46–14:48 UTC

The same member session then reached the prepaid inquiry. The earlier limit
on verifying the balance above now applies only to published observations.
The `照会・チャージ` link goes to
`prepaid/prepaid_card_reference.do`, and the page that shows the balance is
`prepaid/disp_prepaid_card_reference.do`. No charge control was used. In the
visible `table.mc37table` a single TH reads `現在の残高` followed on the
next line by `(YYYY/MM/DD現在)`, and the adjacent TD gives integer yen.
The registered name, card expiry and other rows are outside the capture.
This is a separate prepaid account.

The exact `利用履歴を照会する` link opened
`prepaid/prepaid_card_reference_dispatch.do`. Its history form uses
`monthSelectTagsDateYearPrepaid`, `monthSelectTagsDateMonthPrepaid` and
`選択する`, reaching `prepaid/prepaid_card_movehistory_dispatch.do`.
The selectors offer years from 2015 and all twelve months. The four
headers are `ご利用年月日`, `内容` (two columns), `金額` and `備考`.
Three consecutive displayed months had the explicit five-column empty row
`対象期間のご利用履歴はございません。`. The shape of a movement, time
of posting, extent of retention and completeness of earlier months remain
unknown.

For the card tables above, the cancellation amount starts with ASCII
`-`. The cancellation date follows the label on a new line without a
colon. The optional bank date uses ASCII parentheses. The point book's
credit and debit counters are unsigned and labelled separately.

### 2026-12-21 UTC — form and Worker boundary

The
[official entry page](https://www.eposcard.co.jp/memberservice/pc/login/login_certify_advertised.do)
has `loginForm` posting to `login/login_dispatch.do` beneath
`/memberservice/pc/`. Its `input[type=submit]` says `ログイン`. At 15:53 UTC,
following the normal sign-in link after a timed-out member inquiry led back to
the member home. Pateat's Cloudflare timing records confirm two authenticated
visits during the investigation, both on revision 2 with no recorded wait for a
person. This does not measure a reusable session lifetime. Stop an unattended
run on expiry.

The month selector of `useHistoryPForm` posts to the usage dispatch path
above. Its values are two digits even for single-digit months. The labels
are unpadded, for example `01` appears as `1月`. The payment inquiry and
history use a TH header row and TD values. The history's fourth cell is
empty. Other settings on the payment inquiry must not be captured.

The [Worker](../../services/collector-epos/README.md) takes the current
JST month plus two prior months and the four other supported views.
Production setup, runtime and cost remain to be measured. No official
fixed maintenance window was found. The disabled 07:45 JST job is
a proposed slot, not provider availability. The source is not a verified
replacement for MoneyForward.

### Route check, 2026-12-24 UTC: Browser Run login gets no answer

Two production collections were requested, at 14:53 and 17:05 UTC. Both failed
at the login with `login-unconfirmed` and stored nothing. The second one ran
with the single-submit guard and the login trace, which recorded:

- The login page answered 200, and so did the host's other requests, including
  the reports sent by the page's Akamai script.
- The browser sent the login form once. No repeat had to be stopped and no
  dialog opened.
- `login/login_dispatch.do` returned no response within 45 seconds. There was no
  refusal, error page or request for extra verification, and the page did not
  change.

The first run had no trace. It stopped at the 20-second limit then in use, which
fits the same picture. No EPOS notice about a lock or a sign-in from these runs
was found.

The likely cause is that EPOS's bot protection holds back an automated login
from Browser Run. This is an inference: nothing in the answers names a cause,
and a wrong stored secret was not ruled out, although that would normally give
an error page. The same login from another network was not tried. Hiding the
automation would bypass a protection mechanism and is not done.

What follows from it:

- No further login is sent, by any route, without the owner's approval.
- The 07:45 JST job stays disabled.
- MoneyForward stays the source for EPOS. Keep both of its links, the card and
  the Visa prepaid card.

### Route check, 2026-12-25 UTC: static analysis of the official app

The owner approved reading the Android app, without any login, to see whether it
exposes a read API the way Vpass's app does. The APK was taken from APKPure (a
third-party mirror, outside the official-store default of section 7, with the
owner's one-time approval for EPOS), its signatures and Play source stamp were
verified, and it was decompiled and read statically. The app was not run and no
login was attempted.

| Item | Value |
| --- | --- |
| Package | `jp.co.eposcard.epossupportapp` |
| versionName / versionCode | 6.34.1 / 147 (the version Google Play listed, updated 2026-12-23) |
| base APK SHA-256 | `7f23c805efa7eddac6b34f0325530bbd2a47a9b0c0ab2d2c3a33ce79aec3321b` |
| arm64 split SHA-256 | `4ade939ca3819a3a22dc5000e4e12b207323a257ca244bd01e9c70224742a6bc` |
| XAPK bundle SHA-256 | `b231635d65a05800762efbb9301b15dcebc7b2f31ec04d9d5ec8a1483c68a33c` |

The app talks to two kinds of host over an OkHttp/Retrofit JSON API, with each
request body encrypted (a `@EncryptRequest` interceptor adds an
`X-lifestyle0101-vi` header):

- **Login** (`login/eposid`, `login/first`, `login/apppw`, `login/auto`)
  posts to
  `https://www.eposcard.co.jp/memberservice/pc/webservice/lifeapp/login/...`
  — the same Akamai-fronted host that the web login uses and that did not
  answer from Browser Run. These calls are marked `@InspectRequest`, which adds
  an `X-acf-sensor-data` header. That is Akamai Bot Manager's mobile sensor; the
  app bundles Akamai's mobile SDK (`com.cyberfend.cyfsecurity`) to generate it.
  Login methods include password, CVV, and a captcha/puzzle variant.
- **Data** (`API/ls/usehistory`, home, fixed- and variable-cost lists, points,
  prepaid, and so on) posts to `https://gw.lifeapp-eposcard.com/` (AWS
  CloudFront, not Akamai), returns JSON, and carries no Akamai sensor. A
  successful login returns a `sessionId` that these calls then use.

No certificate pinning was configured (no `network_security_config` and no
`CertificatePinner` in the app's own code), so pinning is not the obstacle.

The conclusion is that the app does **not** open a route around the block.
Unlike Vpass, whose Android API lives on a different host, EPOS's app login goes
through the same Akamai-protected host and, on top of that, depends on Akamai's
mobile Bot Manager sensor generated by a native SDK. Reproducing that sensor
outside the genuine app on a real device is the same kind of bot-protection
bypass as synthesizing the web `_abck` cookie, which this repository does not
do.
The clean data API behind it is reachable only with a session that a blocked
login would have to produce. EPOS therefore stays on MoneyForward unless a
route is found that needs no such bypass.
