# ADR 0148 – Keep My Digital Connect payment states and item rows apart

- Status: accepted (merged 2026-12-23 in
  [#2169](https://github.com/risu729/kogane/pull/2169))
- Date: 2026-12-21 UTC
- Amended: 2026-12-24 UTC,
  [the observed usage lines](#amendment-2026-12-24-the-observed-usage-lines) and
  [collection](#amendment-2026-12-24-collection); 2026-12-26 UTC,
  [the structure of a page](#amendment-2026-12-26-the-structure-of-a-page-that-was-not-understood),
  [cards without points](#amendment-2026-12-26-cards-without-points-and-the-spelling-of-days),
  [lines that lower the bill](#amendment-2026-12-26-lines-that-lower-the-bill)
  and
  [a cut connection and a card on hold](#amendment-2026-12-26-a-cut-connection-ends-the-run-and-a-card-on-hold);
  2026-12-28 UTC,
  [a usage table without a payment count](#amendment-2026-12-28-a-usage-table-without-a-payment-count);
  2026-12-29 UTC,
  [the structure of an unconfirmed month in use](#amendment-2026-12-29-the-structure-of-an-unconfirmed-month-in-use)
  and
  [the usage of the unconfirmed month](#amendment-2026-12-29-the-usage-of-the-unconfirmed-month)
- Scope: [MUFG Card](https://github.com/risu729/kogane/issues/458).
  The owner approved official read-only checks and implementation at
  14:27 UTC.

## Context

The [member check](../sources/mufg-card.md) established a separate
browser tab for the inquiry. A bill amount, a purchase and a bank debit
can all refer to one obligation. The card label and partially masked
number on this page do not give a safe durable key. Several brands and
reward programs share the service. The confirmed table also has two
header rows and a cardholder separator inside its body.

## Options considered

- Download each file and use its monthly totals. The two exports were
  offered but their encoding, revisions and row coverage are unverified.
- Keep the full page for later parsing. It includes holder, bank and
  card-related text unrelated to the inquiry.
- Read just the labelled cells within a stable card scope. This admits
  the payment states and known domestic layout without making the
  current member's default selection a durable identity.

## Decision

Use the third option. CORE 0156 adds two version 1.0.0 parsers to
`mufg-card`. Require a private, immutable, source-local account alias
of the form `card-` followed by sixteen lowercase ASCII letters. An
operator must establish its binding to one card before any collection.
Do not derive the alias from the number, holder, list order or current
default. Carry it in the projection, unit key and artifact path and
require exact agreement. No capture URL is admitted.

- `billing-overview` binds `overview:{alias}` to `overview/{alias}.json`. Keep
  the provisional and confirmed payment amounts with their explicit dates and a
  separate exchangeable point amount. The provisional payment day must be later
  than the confirmed one, otherwise the two rows may be swapped. All three are
  non-additive. Each capture is indivisible.
- `confirmed-usage` binds `confirmed:{alias}:YYYY-MM` to
  `confirmed/{alias}/YYYY-MM.json`. The payment day states the month. A line
  carries its own usage day. Project the ten cells of both header rows, with
  `""` for a cell the line does not show. Admit only a populated single-payment
  line with a date, place, payment count, blank instalment number and unsigned
  yen magnitude. Any overseas cell with text, or a note other than the month
  label of the [amendment](#amendment-2026-12-24-the-observed-usage-lines),
  refuses the whole month, because it can mark a refund, a foreign purchase or a
  changed payment. Omit holder separators. A detail with no bill does not imply
  zero purchases.

Three details of `confirmed-usage` were assumptions, not observations: the
detail page states its payment day under `お支払日`, a single payment
shows the count `1`, and its instalment cell is blank. The first and the
last hold; the count does not
([amendment](#amendment-2026-12-24-the-observed-usage-lines)). A page that
differs is refused. One instalment line therefore refuses its whole month
until that layout is checked.

Use unit-scoped complete, nonempty snapshot membership for each container.
Partial runs require a clean independent unit. Coverage describes only the
projected cells. A fingerprint and occurrence inside a capture distinguish
duplicates without promoting a card purchase in transaction registry v7. The
fingerprint is not a provider id: a corrected row gets another one. The
Transactions read therefore shows only the newest published capture of each card
and month (`UNIT_CAPTURE_PARSERS`, [docs/read-model.md](../read-model.md)). A
capture without a line is refused, so it never replaces one that has lines.
Authority v11 ranks the direct statement above a mirror only after separate
evidence establishes a match. No registration contract, producer grant,
scheduled job or live connection changes here.

## Consequences

The card and its displayed exchangeable quantity stay separate.
The point program has an unsupported expiry rule and no promotion.
The layouts do not establish the card issuer's complete history,
cross-card membership, foreign usage, refunds, payment-method changes
or JAL and J-WEST compatibility. Unconfirmed usage, exports and
additional layouts remain on the issue. A new hosted sign-in must stop
on challenges or uncertain submission. The Chrome check used Pateat.

## Verification

Synthetic tests bind card, period and labels, refuse other layouts and
unknown notes or filled overseas cells, and retain equal purchases. A migrated
store tests publication, identity, a month captured again, prior snapshot
retention and the lack of reward promotion.
Review card binding and collection access separately before deployment.

## Amendment 2026-12-24: the observed usage lines

The
[second member check](../sources/mufg-card.md#2026-12-24-utc--sign-in-form-and-16-months)
read every confirmed month one login offers. Version 1.0.0 would have refused
each month that has a line:

- The payment count is the full-width `１`, not `1`.
- Every line has a month in `摘要`, such as `１月分`.

Version 1.0.1 of both parsers accepts exactly that count and one month label
from `１月分` to `１２月分` in `摘要`. The label is kept as shown in
`extra._kogane.note`; the page does not say what the month dates, so nothing is
derived from it. Any other note still refuses the month, because it can mark a
refund or a changed payment, and so does a blank one, which was never seen. The
overseas cells must still be blank.

CORE 0177 moves the snapshot policy to 1.0.1. No capture was stored under
1.0.0, so nothing is parsed again.

## Amendment 2026-12-24: collection

- Status: accepted (merged 2026-12-25 in
  [#2261](https://github.com/risu729/kogane/pull/2261))
- Scope: [My Digital Connect](https://github.com/risu729/kogane/issues/458),
  after the owner asked at about 14:00 UTC to move the open issues forward.

**Context.** The reader has no collector. The owner has three login IDs, each
with one card. The
[sign-in and the month pages](../sources/mufg-card.md#2026-12-24-utc--sign-in-form-and-16-months)
were observed on 2026-12-24 for one of them. The owner also asked at 14:02 UTC
that a scheduled run notices when something left out comes into use
([ADR 0152](0152-usage-checks.md)).

**Options considered.**

- Post the sign-in and the month forms over plain HTTP. A month request with a
  hidden value of our own was refused, and the sign-in page carries a script
  that looks like bot detection. Imitating it is ruled out.
- Answer the dialog with the birth month. The issuer changes that fact in spring
  2027; the phone digits stay.
- One Worker or one job per login. The logins share the pages, the parsers and
  the release, and separate runs would sign in at the same time.
- One Browser Run Worker that takes the logins in turn.

**Decision.** The last option, in `kogane-mufg-card-collector`. One secret lists
the logins with the operator's alias for each card. Every login gets a browser
of its own, so no session carries over. Each signs in once. The page itself
sends the password twice for that, in a background check and in the form post; a
guard on its requests refuses any further one, and holds the form post back
unless the page's checks were answered without an error. A refusal the page
states concerns that login only, unless it speaks of a code or an identity
check. A challenge on any page, an unfamiliar form or
an outcome the page does not state stops the run before the next login.

A scheduled run reads the overview and the two newest confirmed months, because
a confirmed bill does not change; a requested run reads every month offered. A
month is stored only when its lines add up to the billed total. CORE 0178 seeds
the daily job disabled.

What is left out is watched per card by three usage checks: payment methods
other than `通常払い`, the registered revolving plan, and the unconfirmed month.
Points have no check: the owner already holds some, so
[the issue](https://github.com/risu729/kogane/issues/458) tracks their expiry
and history.

**Consequences.** The unconfirmed month is reported as in use from the first
purchase until its bill is confirmed, which is when its lines are stored. A
foreign purchase, an instalment, a refund or a second cardholder refuses that
month and the run says so. The other two cards may show a layout that was never
seen. The sign-in from Browser Run remains unproven until the first production
run.

**Verification.** Offline Chromium tests drive the real browser module through
the sign-in, its refusals, a page that repeats its post, both hosts and the
month pages. Worker tests check the terminal, its codes, the secret's shape and
the log. A Processor test registers and publishes a run of this collector.

## Amendment 2026-12-25 UTC: the logins come from Recludat

- Status: accepted (merged 2026-12-26 in
  [#2369](https://github.com/risu729/kogane/pull/2369))
- Scope: the owner decided on 2026-12-25 that collectors read their logins from
  Recludat ([ADR 0160](0160-collector-logins-from-recludat.md)). How this
  collector does so is an agent's design.

**Decision.** The secret with the list of logins is gone. It was never set. The
Worker reads every login of the sign-in page that is released to it, and signs
in to each. The alias and the phone digits are two further values of the vault
item, `card` and `phoneLast4`. Since 2026-12-26 they stand inside its text field
`kogane`, as `+card=<alias>` and `+phoneLast4=<four digits>` (the owner's choice
of that day), and not in custom fields of their own. If one login is not usable,
none is tried, because a card that is left out would not be noticed. An item
that is not released to the Worker at all stays invisible, so the first
production check compares the number of cards.

**Options considered** for the alias, which has to stay the same for good:

- Derive it from the login ID. The owner can change that ID, and the card would
  then start a second history.
- Keep a list from login ID to alias in Kogane. That is a copy of part of the
  login, which ADR 0160 ends.
- Keep it on the vault item, next to the login that it names. Chosen.

**Consequences.** A new value of `card` starts a new history for
that card, and two swapped values file each card's bills under the other one.
The Worker cannot notice either, because the pages show no name for the card
that Kogane may keep. They are therefore written once and left alone.

## Amendment 2026-12-26: the structure of a page that was not understood

- Status: accepted (merged 2026-12-26 in
  [#2391](https://github.com/risu729/kogane/pull/2391)). Its first point, the
  fixed list of words, was replaced by
  [the amendment below](#amendment-2026-12-26-personal-data-is-removed-from-the-structure-line)
- Scope: what the collector logs when it can't read a page. An agent's design.

**Context.** The
[first collection](../sources/mufg-card.md#2026-12-26-utc--first-collection)
left one overview, nine months and the page after one sign-in unread. The closed
codes say that a page differs, not how. Only one of the three logins was ever
looked at in a browser.

**Options considered.**

- Look at the pages in the owner's Chrome. It fills in one login, and it can't
  show what the collector's own browser got.
- Store the refused page. [ADR 0026](0026-collector-unit-coverage.md) and the
  decision above keep such pages out of the store, because they name the holder.
- Log the structure, as
  [St.George does](0135-collector-trace-logs.md#amendment-2026-12-24-stgeorge-names-the-structure-of-its-pages).

**Decision.** The last option, for good and not only for this question, because
the provider will change its pages again. A failed step and a refused overview
or month write one `structure` line:

- Its texts are made in the page from a fixed list of the provider's words.
  Every other letter becomes `x` and every number `#`. The first draft kept
  headings, labels and links as text and relied on the redaction of ADR 0135.
  The review showed that a name before `様`, a card name, a linked place and a
  login ID with digits still got through, so nothing is kept by default.
- Names from the markup (fields, forms, a heading's class) and the paths of the
  two provider hosts pass that redaction, with the login's own values, and lose
  their numbers, queries and unusual parts. Of any other address only
  `other-host` or the scheme stays, because a `javascript:` link can carry a
  line's values.
- It names the parts of a view that the reader refuses, found by putting each
  part alone into a view the reader accepts. The reader itself is unchanged, so
  the parsers keep their version.
- When a sign-in step fails, the guard on the page's requests closes before the
  page is described. An answer that comes late could otherwise still make the
  page send its form.

**Consequences.** A word the list lacks shows as `x`, so a new page can need a
longer list before it can be read. A name in the markup or a provider path that
holds a value in plain letters, such as a person or a place, would be logged.
The pages seen so far have none.

## Amendment 2026-12-26: cards without points, and the spelling of days

- Status: accepted (merged 2026-12-26 in
  [#2399](https://github.com/risu729/kogane/pull/2399))
- Scope: version 1.0.2 of both parsers and the collector's overview reader.

**Context.** The
[second collection](../sources/mufg-card.md#2026-12-26-utc--first-collection)
showed why two overviews and nine bills were refused: the two cards have no
point table, and the usage days and month notes seem to use other zeros than the
reader expected. The log shows only that these cells were refused and their
form.

**Decision.**

- `points` is `null` for a card without the point table. The parser then reports
  the two payment amounts and no point balance, not a zero. The page function
  returns `null` only when neither the shown text nor the text of a shown image
  names `交換可能ポイント` or `ポイント照会`, the start of the menu's link to
  the point pages. A page that names either without the expected table has moved
  it, and the overview is refused. A page that renames both, drops them together
  or shows them in another way is read as a card without points; the balance
  then ends without a failure.
- The month and the day of a usage day may have one digit, and the month of the
  note may have a leading `０`. Both have one meaning in either form. The parser
  gives the padded day and the note without its zero, so that a line keeps its
  identity if the page changes the spelling. The stored projection keeps the
  text as shown. Every other note and every overseas cell still refuses the
  month.

Results of 1.0.1 stay in use until 1.0.2 has read the same capture, because it
only admits more pages. No snapshot policy pins a version, so no migration is
needed
([the rule](../parser-coverage.md#when-a-release-pins-its-parser-version)).

## Amendment 2026-12-26: lines that lower the bill

- Status: accepted (merged 2026-12-26 in
  [#2401](https://github.com/risu729/kogane/pull/2401))
- Scope: version 1.0.3 of both parsers and the collector's month reader. An
  agent's design.

**Context.** The original decision and the amendment of 2026-12-24 refuse a
negative amount and a blank note, because neither had been seen and either could
mark a refund or a changed payment. The
[third collection](../sources/mufg-card.md#2026-12-26-utc--first-collection)
saw both on one card: every line has a blank note, and some have a `-`.

**Options considered.**

- Keep refusing such months. Every bill of that card would stay unread.
- Give a negative line a status of its own, as EPOS does with
  `reported-cancellation`. EPOS states a cancellation day. The provider's
  [public FAQ](../sources/mufg-card.md#2026-08-26-utc--public-research) says
  that refunds appear as negatives, but this page states no reason, and a
  discount would look the same.
- Keep the line with its sign and conclude nothing. Chosen.

**Decision.** A usage line and the overview's confirmed amount may have a
half-width `-` in front of a number that is not zero. For the overview this is
inferred from the month page, which shows the same bill; the provisional amount
still takes no sign. The sign is the provider's: a negative line
lowers the bill. The status stays `reported-usage`. A blank note is admitted and
reported as `null`. The check that the lines add up to `当月ご請求額` counts the
sign, so a sign that was read wrongly refuses the month. A payment count other
than `１`, another note and every overseas cell still refuse the month.

The log's list of words gets those an error page may use, but only for the
title and the lines of a page without table cells, because a shop can have such
a name. In the `支払回数`
column of the usage table, and nowhere else, a cell that is exactly one of a few
short words, such as `ﾘﾎﾞ`, is shown as it is.

**Consequences.** A refund is not linked to the purchase it belongs to. Results
of 1.0.2 stay in use, for the reason given in the amendment above.

## Amendment 2026-12-26: a cut connection ends the run, and a card on hold

- Status: accepted (merged 2026-12-26 in
  [#2404](https://github.com/risu729/kogane/pull/2404))
- Scope: the collector. No parser change. An agent's design. What to do about
  the third login is the owner's choice and still open.
- Replaced: the hold and the order of the logins, by
  [ADR 0165](0165-one-account-per-run.md) (one login for each run).

**Context.** After a password and digits it accepts, the provider answers one of
the three logins in most runs with
[a page](../sources/mufg-card.md#2026-12-26-utc--first-collection) that says it
detected something improper and cut the connection. The decision above says that
a refusal the page states concerns that login only. The two other cards are
read, and their daily job should not wait for that choice.

**Options considered** for such a page: go on with the next login, as after a
refused password; sign in again; stop. For the card: leave its login out of the
vault's answer, which is a change for the owner to make and to undo; skip a
position in the list, which the vault can change; name the card in the Worker's
configuration.

**Decision.** Stop, with the code `access-refused`, on any page and before the
next login. The notice speaks of the connection and not of the login, and what
sets it off is not known, so another sign-in could make it worse. The run
neither repeats the sign-in nor changes how it connects.

`HELD_CARD` in the Worker's configuration is the SHA-256 of one card's alias.
The repository is public, so it does not hold the alias itself. No run,
scheduled or requested, signs in to that card. Its overview unit fails with
`on-hold` and the other logins go on. A hold that fits none of the logins stops
the run before any sign-in, because the card it was meant for would be tried.

**Consequences.** A login that comes before another in the list can keep the
later ones from being read. What was read before stays. While a card is on hold,
every run is `partial` and the daily job counts as `degraded`, because the
card's usage checks stay `unreadable`. So the gap stays visible. A rollback to a
release before this one also drops the hold: disable the job first.

## Amendment 2026-12-26: personal data is removed from the structure line

- Status: accepted (merged 2026-12-26 in
  [#2416](https://github.com/risu729/kogane/pull/2416)). The owner chose on
  2026-12-26 at 21:03 UTC to remove
  personal data instead of keeping known words.
- Scope: the `structure` line of this collector. It replaces the fixed list of
  words of the amendments above. The rules below are an agent's design.

**Context.** With the list, a page nobody had seen came out as `x` in the places
that mattered. The page that cuts the connection took two longer lists and two
more sign-ins to read, and one payment count is still unknown. The owner decided
that a log keeps its text and that personal data is found and removed instead,
as data loss prevention tools do, with a library or without.

**Options considered.** Tried on 2026-12-26 with 15 synthetic Japanese lines:

- [`@openredaction/core`](https://www.npmjs.com/package/@openredaction/core)
  2.0.10 found one card number and one mobile number (as a British one).
- [`@himorishige/noren-core`](https://www.npmjs.com/package/@himorishige/noren-core)
  with its Japanese plugin 0.6.4 found card numbers, phone numbers, postal
  codes, an account number and an e-mail address.
- Neither found a name, an address or a shop. What they found, the redaction of
  [ADR 0135](0135-collector-trace-logs.md) masks already.
- A model that recognises names, such as
  [OpenAI's Privacy Filter](https://openai.com/index/introducing-openai-privacy-filter/)
  (1.5B parameters), does not fit into a Worker. Sending the page to a hosted
  one would pass on the data that must not leave.
- Own rules that use what the page says about its values. Chosen, without a new
  dependency.

**Decision.** The page function returns the texts to the Worker, and
`services/collector-mufg-card/src/structure.ts` makes the line:

- A value goes when its label says who, where or which card. The label is the
  table's head, the `dt`, the first of two cells, or what stands before it in
  the line or up to three lines above. In a line, everything after the label
  goes. A table cell that nothing names goes too. A sentence stays, because it
  is what the provider says.
- The same value is then removed everywhere else on the page, also without its
  spaces and its other parts of three or more characters, as are the login's own
  values.
- Names before `様`, `さま`, `さん` or `殿`, names in Latin capitals or
  half-width kana, addresses with a prefecture or block numbers, e-mail
  addresses and tokens go by their form.
- Every number becomes `#`. Only an error code stays, because it is what an
  error page is read for.
- The rest of the text stays as the provider wrote it.

**Consequences.** A new page can be read from its first log line. The log is
kept for seven days, and some personal data can still get into it:

- a name, a shop or a card in running text that nothing names, neither there nor
  elsewhere on the page, such as a card's name in a heading;
- a name or a shop of one or two characters outside its own place;
- a name in mixed Latin letters without a label;
- a value after a note in the same line, such as
  `お名前 ※全角で入力してください 架空`, and one that ends like a label itself,
  such as `普通口座`.

The rules err on the side of removing: a sentence can lose the words before a
name, and a short menu item the three lines after a label. They stay in this
collector until another one logs the texts of a page; a change in the shared
package rebuilds every container image.

## Amendment 2026-12-28: a usage table without a payment count

- Status: accepted (merged 2026-12-28 in
  [#2443](https://github.com/risu729/kogane/pull/2443))
- Scope: version 1.0.4 of both parsers and the collector's month reader. An
  agent's design.

**Context.** The first read of every month of the third login
([2026-12-28](../sources/mufg-card.md#2026-12-28-utc--a-usage-table-without-a-payment-count))
refused every bill it has. Their usage table starts with a column `ご利用者`,
which holds the end of the card's number, and has no `支払回数` and `何回目`.
After the lines stands one without a day, whose amount adds the others up:
`通常払いご利用合計`.

**Options considered.**

- Fill the two missing columns with `１` and a blank. The page says no count,
  and its note says that the ordinary payment (`通常払い`) covers every bill but
  revolving and instalment payments, so another count can be among them.
- Store the sum and the column `ご利用者`. The sum repeats the lines and is no
  usage, and digits of a card number are not stored.
- Project the columns the table has, without the user. Chosen.

**Decision.**

- The projection has the headers and cells of the table it came from: eight
  cells for each line instead of ten. The reader takes one of the two header
  rows, and lines only with the headers of their own table. `paymentCount` is
  `null` when the table has no such column.
- The page function leaves out the user and the sum. It refuses the month when
  the lines name more than one user, as it does for a second cardholder line.
  The last line has to be named `通常払いご利用合計` and to equal the sum of the
  others. Its note is not read; one with a number refuses the month.
- The log hid the name of the last line, as it does for every shop. The owner's
  own record of the same page has it. If the page writes it differently, the
  month stays refused and `part` in the log is `sum`. It is `remark` for a
  number in the note and `difference` for another amount.
- The unconfirmed month counts as in use for this table as well.

**Consequences.** The lines still have to add up to `当月ご請求額`. The identity
of a line does not depend on its table, so the lines read before keep theirs.
A purchase paid in several parts, if this table lists one without saying so,
would be one line in each bill, and nothing here tells that they belong
together.
Results of 1.0.3 stay in use, because 1.0.4 only admits more pages; no migration
is needed.

## Amendment 2026-12-29: the structure of an unconfirmed month in use

- Status: accepted (merged 2026-12-29 in
  [#2461](https://github.com/risu729/kogane/pull/2461)). The log line of a month
  in use was replaced by a reader in
  [the amendment below](#amendment-2026-12-29-the-usage-of-the-unconfirmed-month);
  the rules for a table with a day stay.
- Scope: the collector's log. The owner asked on 2026-12-29 at 04:30 UTC to
  collect the usage that is not confirmed yet. How to find its layout is an
  agent's design.

**Context.** Every run opens the unconfirmed month for its usage check. For one
login the check says that the month has lines. Nobody has looked at such a page,
so its headings, columns and totals are not known.

**Options considered.**

- Look at it in the owner's Chrome, which fills in one login. Whether that one
  has lines is not known.
- Write a reader for a layout like the confirmed one and correct it after its
  first refusal. The decision about these lines would then rest on a guess.
- Log the structure of the page that is open anyway. Chosen.

**Decision.** An unconfirmed month that says anything but that it has no bill
writes the `structure` line too, in every run, until a reader takes its lines.
Units and checks stay as they are.

Such a page is full of shops, and its heads may have other words than the ones
the redaction knows. So in a table with the head `ご利用日` or `お取引日`:

- A cell keeps its text only under a head that is, as a whole, a known word for
  a day, a count, an amount, a currency, a rate, a kind or a note.
- What stands alone in its row below the heads goes, unless it is a sentence,
  because the cardholder stands there on the confirmed page.

**Consequences.**

- The words of a new column are hidden, there and everywhere else on the page,
  and its head has to be added first. The heads themselves are shown.
- A note keeps its text, because a changed payment would be named there. A place
  or a person in it would be logged, and kept for seven days. So would a shop
  outside a table that no label names, and one in a table whose day has another
  name.

## Amendment 2026-12-29: the usage of the unconfirmed month

- Status: accepted (merged 2026-12-29 in
  [#2463](https://github.com/risu729/kogane/pull/2463))
- Scope: the parser `mufg-card-unconfirmed-usage`, version 1.0.5 of the parsers,
  the collector and the Transactions read. The owner asked on 2026-12-29 at
  04:30 UTC to collect the usage that is not confirmed yet. The rules are an
  agent's design.

**Context.** The
[structure of the page](../sources/mufg-card.md#2026-12-29-utc--the-unconfirmed-month-in-use)
is known since the run of 2026-12-29 at 05:55 UTC. It has the tables of a
confirmed month: payment day, total, payment methods and lines. Only the heading
says `未確定分`, and a box about revolving payments stands above. The lines are
those of the bill that is confirmed a month or less later. Showing both would
count each purchase twice. The provider's
[public FAQ](../sources/mufg-card.md#2026-08-26-utc--public-research) says that
entries can disappear for some days between the closing on the 15th and the
confirmation around the 21st.

**Options considered.**

- Store the unconfirmed page in the unit of the confirmed one. The newest
  capture would then win without a new rule, but one key would hold two kinds of
  evidence, and a failed read could not be told from a failed bill.
- Give each line an identity and replace it one by one. The page has no id for a
  line, and a corrected line gets another fingerprint.
- Drop the unconfirmed rows by their age or when the page is empty. Purchases
  would be missing in the days before the confirmation.
- One slot for a card and a payment month, in which the confirmed capture wins.
  Chosen.

**Decision.**

- The collector reads the unconfirmed month with the function for the confirmed
  one, after the bills. Its lines have to add up to `当月ご請求額` too. It
  stores `unconfirmed/{alias}/YYYY-MM.json` in the unit
  `unconfirmed:{alias}:YYYY-MM`. A page that is refused fails this unit, and the
  run is `partial`. A page that says it has no bill has no unit.
- The reader is told which of the two months it gets and refuses the other
  heading. The lines have the status `reported-unconfirmed-usage`.
- Transactions takes the rows of one capture for each card and payment month:
  the newest confirmed one with rows, otherwise the newest unconfirmed one with
  rows (`UNIT_CAPTURE_CTES`).
- The usage check `unconfirmed-usage` goes, because the data it watched is
  collected. `unread-usage` replaces it: `in_use` when the content of a month
  that a daily run reads, confirmed or not, was refused. Without it a refused
  month would show in its unit only, and the job would look healthy.

**Consequences.**

- A purchase appears some days or weeks earlier, and can still change, move to
  the next month or go.
- An unconfirmed line that is withdrawn stays listed when its page becomes empty
  before the next capture with rows or the confirmed bill. If the month is then
  confirmed without a bill, no capture replaces it, and it stays for good. The
  page of such a month states only that there is no bill, which the page also
  says while lines are only missing for some days.
- An instalment, a revolving payment or a foreign purchase in the open month
  fails that unit every day until the month is confirmed or a reader is written.
  Its last failure stays on the cell page of the
  [collection quality](../read-model.md) after that, because the unit is never
  read again.
- An App from before this change does not know the slot and would list every
  unconfirmed capture and the confirmed one. Fix it forward, or disable the
  three jobs and expect repeated lines until the App is current again.
- Neither kind of line is added to a bill, and the card purchases stay without a
  writer.
- Results of 1.0.4 stay in use, because 1.0.5 reads the confirmed page in the
  same way.
