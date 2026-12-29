# My Digital Connect inquiry

[Scope](https://github.com/risu729/kogane/issues/458) ·
[Member observations](../../docs/sources/mufg-card.md) ·
[ADR 0148](../../docs/adr/0148-mufg-card.md)

## Runtime profile

The `kogane-mufg-card-collector` Worker reads the MUFG card member pages with
the `BROWSER` binding. Each login ID is one card. A run signs in to one of them
([ADR 0165](../../docs/adr/0165-one-account-per-run.md)). There is no Container,
Durable Object, saved login or stored browser state.

The Worker opens the sign-in page, checks the form, records the
`my-digital-connect` sign-in attempt, presses the button once, answers the
dialog with the last four digits of the registered phone number, and presses its
button once. The page itself then sends the password twice: in the background
check of the first button and in the form post that signs in.

A guard on the page's requests lets exactly the page's two background checks and
that one form post through:

- The page takes a check that failed for one that passed. The guard reads each
  answer first, and without the provider's "no error" answer the next step is
  not sent.
- A page that reloads itself after a post makes the browser repeat it with the
  password. The guard refuses that and every other post to the sign-in address.
  After one refusal it lets nothing more through.

The guard needs the connection to the browser. If that breaks while the second
check is open, the page can still send its form post. It also watches one tab
only. The page's form must name no other tab, and a tab that opens anyway is
closed as soon as the browser reports it. That can be after its post was sent.

It then opens the inquiry from the member page's own link and reads the
overview, the confirmed months and the unconfirmed month through the page's own
link and month form. No payment, instalment, point or setting control is used.
Nothing at the provider
is retried.

The Processor owns the schedule, with one daily job for each login:
`mufg-card-3` at 06:45 JST, `mufg-card-2` at 07:30 and `mufg-card` at 08:15. The
trigger value of the job says which card to read (`CARDS` in
[`connections.ts`](src/connections.ts)). A scheduled run reads the two newest
confirmed months; a requested run (`runOperation`) reads every month offered.
Both use the `SCHEDULE_DB` lease. Only `GET /health` is public. Each page wait
and each background check is limited to 20 seconds, and nothing new starts 9
minutes into a run. The wait for the vault, up to three minutes with its one
repeat, counts. Logs contain counts, closed codes and a redacted trace.

## The logins

The Worker reads its logins from
[Recludat](../../docs/adr/0160-collector-logins-from-recludat.md) at the start
of each run, before anything contacts the provider, and keeps no copy. The
binding `LOGIN` names the sign-in page, and the vault answers with every login
of that page that is released to this Worker. Each login needs four values. The
last two stand in the vault item's text field `kogane` itself, behind the names
of what it releases:

| Value        | What it is                                                                |
| ------------ | ------------------------------------------------------------------------- |
| `username`   | The login ID                                                              |
| `password`   | Its password                                                              |
| `phoneLast4` | The last four digits of the registered phone number                       |
| `card`       | The alias that names the card in every key and observation, as below      |

The alias is `card-` and sixteen lowercase letters, chosen at random once and
**never changed or given to another card**. It is not derived from the login ID,
which the owner can change. When the vault gives no login, or any login is not
usable, no browser starts: a card left out silently would look collected. The
same holds for a login whose card no job reads. To add a login, first add its
job and the SHA-256 of its alias to `CARDS`.

The vault does not mention an item that is not released to this Worker or whose
address does not match. The job of such a card fails as `configuration-invalid`;
the other jobs go on.

## What gets stored

UTF-8 JSON with role `sanitized_provider_capture`, in the
[projections](../../docs/sources/mufg-card.md#projection-contract) the two
parsers read. The terminal is written last, under `runs/mufg-card/`, by producer
`collector-mufg-card`.

| Unit                          | Artifact                           | Dataset             |
| ----------------------------- | ---------------------------------- | ------------------- |
| `overview:{alias}`            | `overview/{alias}.json`            | `billing-overview`  |
| `confirmed:{alias}:YYYY-MM`   | `confirmed/{alias}/YYYY-MM.json`   | `confirmed-usage`   |
| `unconfirmed:{alias}:YYYY-MM` | `unconfirmed/{alias}/YYYY-MM.json` | `unconfirmed-usage` |

`unconfirmed` is the month whose bill the provider has not confirmed yet. It is
read last, so its failure leaves the bills alone. A month the page says has no
bill has no unit. The card's name, its number, the
cardholder's name and the bank never leave the page. A month is stored only when
its lines add up to `当月ご請求額`, so a line shown elsewhere is noticed.

## What a run says about data it does not store

Each run adds three
[usage checks](../../docs/collection.md#usage-checks-adr-0152) per card, with
the alias as scope:

| Check                  | `unused`                                                                            | `in_use`                             |
| ---------------------- | ----------------------------------------------------------------------------------- | ------------------------------------ |
| `other-payment-method` | In the newest confirmed bill only `通常払い` has a name or an amount, or no bill    | Another method's row is filled       |
| `revolving-plan`       | `登録型リボ「楽Ｐａｙ」` shows `未登録`                                             | It shows that the plan is registered |
| `unread-usage`         | Every month a daily run reads is stored, or has no bill                             | The content of one was refused       |

Anything else is `unreadable`. A check never fails a unit. `unread-usage` is
there because a failed unit alone does not show in the status view. A refused
older bill, which only a requested run opens, does not count.

## What a failed unit says

| Code                                         | Meaning                                                                                     |
| -------------------------------------------- | ------------------------------------------------------------------------------------------- |
| `login-none`, `login-missing`, `login-unsupported`, `login-refused`, `login-disconnected`, `login-unavailable` | The vault gave no login ([what each means](https://github.com/risu729/recludat/blob/main/docs/design.md#logins-for-kogane)) (unit `connections`) |
| `configuration-invalid` | A login has no usable alias, ID, password or phone digits, two share one, there are more than eight, or the login of this job is missing (unit `connections`) |
| `login-unassigned` | No job reads one of the logins (unit `connections`) |
| `browser-unavailable`                        | No Browser Run session                                                                      |
| `login-form-unsupported`                     | The form or the dialog is not the observed one; nothing further was sent                    |
| `login-rejected`                             | The page showed the provider's reason for refusing the ID, password or phone digits, and asked for no code         |
| `login-unconfirmed`                          | A check had no usable answer, or the page shows neither a member page nor a reason          |
| `verification-required`                      | A CAPTCHA, or a page or a refusal that speaks of a code or an identity check                |
| `access-refused`                             | The provider's page says that it detected something improper and cut the connection. The run does nothing about it |
| `navigation-failed`                          | A page after the sign-in did not open, or shows another month                               |
| `inquiry-unsupported`                        | A page has another layout or a value the reader refuses, for example a foreign purchase     |
| `total-mismatch`                             | The lines of a month do not add up to its bill                                              |
| `run-deadline`, `not-attempted`              | Out of time, or an earlier failure stopped this card's months                    |

### The structure of a page that was not understood

When a step fails, or the content of an overview or a month is refused, the run
also writes a `collector-trace` line with `kind: "structure"`
([ADR 0148](../../docs/adr/0148-mufg-card.md#amendment-2026-12-26-personal-data-is-removed-from-the-structure-line)).
It keeps the page's own words. [`structure.ts`](src/structure.ts) removes
personal data and every number from them first.

- `at` names the step, or `overview-refused`, `month-refused` or
  `unconfirmed-refused`, and `code` the failure.
- `part` is what a page function did not find as expected, such as `card`.
  `refused` counts the parts the reader refuses, such as `note` or
  `day-after-payment`. It is empty when only the parts together are refused, for
  example a payment day in another month than the one asked for.
- `found` has the title, headings, lines, links, frames, forms, controls and
  tables, each text cut at 200 characters. A number of any length is `#`, or
  `＃` in full-width digits. Only a code after `エラー` or `error code` keeps
  its digits.
- `<text>` stands for a value whose label says who, where or which card, such as
  `ご利用店名`, `カード番号`, `氏名` or `お支払方法`, and for a table cell that
  nothing names. The label is the head of the table, the `dt`, the first of two
  cells, or what stands before it in the line or up to three lines above. In a
  line, everything after the label goes up to the next sentence. A sentence is
  no such value. In a table with the head `ご利用日` or `お取引日`,
  a cell goes too when its head is none of the known ones for a day, a count, an
  amount, a currency, a rate, a kind or a note, and so does what stands alone in
  its row below the heads, unless it is a sentence.
- `<secret>` is a login's value, or a value with such a label or before `様`
  where the page shows it again. `<name>`, `<address>`, `<email>` and `<token>`
  were found by their form.
- The lines leave out table cells and the options of a select. A cell with a
  form, a heading or another table is empty in `tables`, and its text is in the
  lines.
- A table row starts with how often it occurs and whether it is shown. A cell
  starts with `th:` or `td:`. Its column and row span and its controls follow,
  when it has any. `moreRows` counts the kinds of rows after the 25th and the
  rows after the 300th.
- Of an address the path stays for the two provider hosts, without its numbers.
  A part of it with other characters than ASCII letters, digits, `_`, `.` and
  `-`, or with a login's value, is `*`. Any other host is `other-host`. Of an
  address with another scheme only the scheme stays.
- `found` is `no-answer` when the page did not answer within a second, and
  `failed` when it could not be read, for example during a navigation. The
  failed step's `durationMs` includes this second, and up to one more for the
  check whether the page says `access-refused`.

A `login-rejected` writes no such line, because the page stated its reason.

A `login-rejected` is not tried again within a run, but the next scheduled run
tries it. Disable the job until the owner has corrected the vault item,
because repeated wrong passwords can lock the login.

## First production check

1. Check that the release applied the
   [ingest bootstrap](../../infra/bootstrap/ingest-clients.sql).
   [Recludat's entrypoint](https://github.com/risu729/recludat/blob/main/docs/design.md#logins-for-kogane)
   has to list the ID of this Worker, and each vault item needs the address of
   the sign-in page and has to release its login to it:
   `<Worker ID>+username+password+card=<alias>+phoneLast4=<four digits>` in the
   visible text field `kogane`. A Worker that is deleted and created again has a
   new ID and needs both again.
2. Follow the
   [operations preflight](../../docs/ops-api.md#requesting-a-collection-as-an-agent)
   and request one collection for `mufg-card` and each `job`, one at a time and
   well apart. The first one, on
   2026-12-26, showed that a sign-in from Browser Run is accepted, but did not
   read every card
   ([what it found](../../docs/sources/mufg-card.md#2026-12-26-utc--first-collection)).
   If the provider asks for a verification, stop and keep the job disabled.
3. Check that the runs together have one `overview:` unit for each of the
   owner's cards. Check registration, publication and the balances and usage in
   READ, and that each alias has the bills of the card it was given to. Then
   enable the jobs. Report only counts, stages and closed codes.

## Local verification

Run `mise run //services/collector-mufg-card:ci` and
`mise run //services/collector-mufg-card:dry-run`. The browser tests use the
repository's locked Playwright Chromium or `CHROMIUM_PATH`, and every request is
answered locally in an offline context from synthetic pages.
`services/processor/test/mufg-card-pipeline.test.ts` takes a run of this
collector through the ingest bootstrap, registration, parsing and publication.
