# ADR 0144 – Preserve the dated Yodobashi Gold Point balance

- Status: accepted (merged 2026-12-23 in
  [#2164](https://github.com/risu729/kogane/pull/2164))
- Date: 2026-12-21 UTC
- Scope: [Yodobashi Gold Point](https://github.com/risu729/kogane/issues/508).
  The owner authorized official read-only checks and implementation of
  feasible routes at 14:27 UTC.

## Context

[The member check](../sources/yodobashi.md) reached the account page and
point history. A total can appear on both pages. Only the account widget
carried a through-day. Linkage to any particular store card is unknown.
The three-month history view was empty. The terms start a two-year term
at the last addition but the short window cannot establish that day.

## Options considered

- Accept any occurrence of the labelled points. A page header or the
  history page could then replace the dated view with a bare total.
- Compute a fresh expiry after a purchase or use. Neither establishes
  the last point addition. Even a correctly dated addition can predate a
  later adjustment.
- Preserve the dated account inquiry as a single observed balance.
  This retains both displayed facts and keeps missing evidence explicit.

## Decision

Use the third option. CORE 0152 registers a direct source under
`source-authority-v7`, a reward program with unverified calculation and a
run-scoped `coverage-v1` policy for `yodobashi-balance` version `1.0.0`.
Only a successful run containing the labelled account widget qualifies.
There is one member reference, `yodobashi:member:points`. Preserve its
reward quantity and displayed validity as one non-additive observation.
The widget is no evidence for another account, card, expiry lot or event.

## Consequences

A missing date, zero, unknown grouping or new layout requires fresh
evidence. A partial run leaves the last complete snapshot intact.
No reward claim, inferred renewal, spending activity, scheduled collector
or access to a provider account follows from this registration.
[Authentication and runtime](../sources/yodobashi.md#authentication-and-runtime)
still need verification in a fresh browser.

## Verification

Synthetic parser tests cover exact labels, malformed and missing fields,
large integer quantities, invalid dates and disabled partial-run admission.
The sealed-run test checks publication, member identity, the saved date and
preservation of the last balance after a later incomplete inquiry. It also
checks that the reader reports no transaction and no reward claim is promoted.

## Amendment 2026-12-24 UTC — collection and reward holding

- Status: proposed
- Scope: the collector for
  [Yodobashi Gold Point](https://github.com/risu729/kogane/issues/508).

### Context

The [sign-in form](../sources/yodobashi.md#sign-in-form-2026-12-24-utc) loads in
a Cloudflare browser and is an ordinary form. An earlier sign-in reached the
provider's retry limit. Nobody has seen a fresh browser complete one. On
2026-12-24 at 14:02 UTC the owner asked that scheduled runs make it noticeable
when something not collected so far starts to be used.

### Options considered

- Replay the sign-in over HTTP. The form carries per-page values that the
  site's scripts prepare, so this would rest on unobserved behavior.
- Reuse a signed-in desktop session. This moves private browser state and
  proves no renewal.
- Sign in with Browser Run and submit the visible form once.
- For history: fail the run when activity appears, ignore it, or report it
  beside the balance.

### Decision

Use Browser Run with at most one submit per run and stop at any refusal,
challenge or second password request. The limit is enforced on the browser's
requests, because an answer that reloads itself makes Chromium post the form
again. A 307 or 308 answer to another address is followed once. Seed the
schedule disabled in CORE 0172. Store only the validated projection above.

Open the history page after the balance and report whether it still says that
there is no history, as the usage check `point-history`
([ADR 0152](0152-usage-checks.md)). The parser still accepts the balance. Rows
stay unread until one has been observed.

Promote the one member slot to an `unclassified` reward holding of
`program:yodobashi`. The date is shown for the whole total, so it is the
holding's observed expiry. The validity rule stays unverified. The promotion
release is unchanged, because no earlier Yodobashi row exists.

### Consequences

A new kind of point in the widget, a zero balance or a changed layout fails the
run instead of giving a wrong total. One written differently or shown
elsewhere is not noticed. A
history page that always asks for the password again leaves activity unknown. A
change of the balance itself is still collected.

### Verification

Offline Chromium tests drive the real browser module and Puppeteer client
through the form checks, the single submit, answers that repeat it, refusals,
other widgets and every history state. The sealed run test covers registration,
the reward holding with its date and a refused sign-in. Deployment, a fresh
sign-in, the first provider read and production READ need separate verification.

## Amendment 2026-12-25 UTC — the browser's name

- Status: accepted (owner, 2026-12-25 12:06 UTC)

**Context.** Two production runs got no answer from the account page. The
provider
[answers an ordinary Chrome user agent and not `HeadlessChrome`](../sources/yodobashi.md#browser-run-visits-2026-12-25-utc),
which Browser Run sends. Another name hides that the browser is automated, so
[the collector guide](../new-collectors.md#1-order-of-work) asks the owner
first.

**Options considered.**

- Put this collector on hold and keep its schedule disabled. Recommended to the
  owner, because the missing answer looks like a limit the provider set.
- Use the ordinary name and try one sign-in. Chosen by the owner.

**Decision.** The collector replaces `HeadlessChrome` with `Chrome` in the user
agent of its page and keeps the version and system in it. A name set this way
also makes the browser leave out its `sec-ch-ua` client hints and empties
`navigator.userAgentData`; the collector fills in nothing for them, and
`navigator.webdriver` stays `true`. A refused page, a CAPTCHA or a code request
still ends the run unanswered. The owner allowed one sign-in attempt; its result
decides, with the owner, about the schedule or a hold. The decision covers this
collector only.

**Verification.** The browser test checks that every request of a whole visit to
the provider's member site carries one Chrome name without `Headless`.

**Consequences.** The provider can no longer tell from the name that the visit
is automated, and may close this way at any time. The run then ends as
`login-not-sent`, as before.

**Result.** The one attempt, on 2026-12-25 at 13:42 UTC, opened the sign-in form
and sent it once.
[The provider did not answer](../sources/yodobashi.md#browser-run-visits-2026-12-25-utc),
so the owner put the collector on hold the same day at 14:29 UTC. Its schedule
stays disabled and no further sign-in is made. An export or an API of the
provider, or an answer to Browser Run under its own name, could reopen it.
