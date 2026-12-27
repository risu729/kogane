# ADR 0160 – Collectors read their login from Recludat at sign-in

- Status: accepted (merged 2026-12-25 in
  [#2279](https://github.com/risu729/kogane/pull/2279)). The owner chose the
  main points of decision 1 on 2026-12-25: at 03:38 UTC a Worker binding with
  the address in Kogane's configuration and no list of sites in Recludat, and at
  05:17 UTC a check of the calling Worker. How the caller is checked
  (Cloudflare's identity token), the entrypoint's name, its other properties,
  decisions 2 to 8 and the order are an agent's design. Yodobashi's collector is
  the first to use it.
- Date: 2026-12-25 UTC
- Scope: how a collector gets a provider's username, password or passkey
  signature. Session keys, relay tokens and device identifiers stay Worker
  secrets. V Point uses no vault login and does not change.

## Context

Fourteen collectors hold a copy of their login in Worker secrets. Some of those
copies contain a passkey's private key. A copy goes stale when the password
changes, and the owner has to enter each new one. Six new collectors have no
login yet, so their first production run is still to come.

[Recludat](https://github.com/risu729/recludat) keeps the owner's Bitwarden
vault readable for its own Workers without storing the master password there.
Its shared package has the rules that match a login to a page's address, as a
browser extension does. The vault Worker did not use them when this was
decided.
[Credential delivery](../credentials.md) rejected any vault that Cloudflare can
reach and selected items by a fixed ID. It was written for one Vpass browser
issuer, before Recludat existed.

## Options considered

- Keep the copies. Nothing new can fail, but every password change needs the
  owner, and a stolen passkey key works until the passkey is removed.
- Copy from Recludat into Worker secrets on a schedule. The copies stay and can
  still be stale.
- Read at sign-in, with a list in Recludat of the sites Kogane may ask for. The
  list limits what a changed Kogane could read, but the same address is then
  kept in two places.
- Read at sign-in through a Worker binding, with the address in Kogane's
  configuration. Chosen by the owner.
- With or without a check in Recludat of which Worker calls. The owner chose the
  check, with no stored key and with each new collector registered in Recludat.

## Decision

1. A collector Worker has a service binding to an entrypoint of the Recludat
   vault Worker. Its `props` carry one fixed address, the provider's sign-in
   page. With each call the collector sends a short-lived
   [identity token](https://developers.cloudflare.com/workers/configuration/federated-credentials/oidc-tokens/)
   that Cloudflare signs for that Worker. Recludat answers only the Worker IDs
   it lists. It keeps no list of Kogane's sites, and Kogane holds no extra key.

   ```jsonc
   "services": [{
     "binding": "LOGIN",
     "service": "recludat-vault",
     "entrypoint": "KoganeLogin",
     "props": { "consumer": "kogane", "url": "https://<sign-in page>" }
   }],
   "oidc_tokens": [{ "binding": "IDENTITY", "audience": "<Recludat's audience>" }]
   ```

2. The code can't name another site: no call takes an address, an item ID or a
   search text. Recludat picks the item by the address. If several fit, a text
   field named `kogane` on the item marks the one to use. Otherwise Recludat
   returns a closed status and never guesses.

   The binding may also name extra fields to return, such as a branch number, or
   ask for every marked item where one provider has several logins. The mark's
   value then names the connection.

3. A passkey is used by asking Recludat for a signature. The private key never
   reaches Kogane.

4. A collector asks only when it really has to sign in, because Recludat
   downloads the whole encrypted vault for each read. It asks after it holds its
   lease. A login with a username or password is read before the provider is
   contacted. A signature can only be asked for after the site has sent its
   challenge.

5. Only a temporary failure to read a login is asked again, once and after 60
   seconds. More attempts could pass Cloudflare's limit of 32 Worker invocations
   for a request, because one read may use 13. A failed signature is not asked
   again. The run then ends as failed with its own closed code, and that sign-in
   is not submitted. There is no fallback to an old copy.

6. A failed read never counts as a refused sign-in: it neither starts nor clears
   a pause or cooldown that protects an account.

7. A collector that writes the login record of
   [ADR 0140](0140-login-notice-correlation.md) writes it once the login or
   signature is in hand and before it is submitted. Some write it before the
   site's challenge today.

8. A returned value stays in memory, and the identity token is sent only to
   Recludat. Both are registered with the trace as secrets and never stored or
   logged, and neither is the body of the sign-in request.

Collectors move one at a time, each in its own PR, Yodobashi first. A collector
that has not moved keeps its Worker secrets. The code never reads both. An old
secret is deleted only after a run through Recludat has succeeded, and with the
owner's approval for that deletion.

## Consequences

- Whoever can deploy Kogane can read any login in the vault by changing the
  address in the configuration, not only the logins Kogane uses. This includes
  every agent that merges here, because a merge deploys. The owner accepted the
  first sentence with decision 1.
- A changed password is used at the next sign-in without any step in Kogane.
- A new collector, or one whose Worker is created again, has to be listed in
  Recludat before it can sign in.
- When Recludat or Bitwarden is down, every collector that has to sign in fails
  that run. A lost connection to Bitwarden needs the owner to connect it again.
- The mark and the addresses of an item can be edited in the vault, also by an
  AI client that the owner lets use Recludat. A collector that can see which
  account it reached compares it with the expected one.
- JAL Mileage Bank, Mobile Suica and MyJCB sign in on the provider's own page.
  `packages/collection/src/passkey-bridge.ts` answers its passkey request with
  Recludat's signature, so the browser holds no private key.
- SMBC Direct reads its login several times during a session, and St.George
  compares a digest of its login before it takes the lease. The PRs that move
  them say how they meet decisions 4 and 8.

## Open until the first production run

- [Recludat's entrypoint](https://github.com/risu729/recludat/blob/main/docs/design.md#logins-for-kogane)
  is live since 2026-12-25 08:32 UTC and lists the IDs of the Yodobashi, WESTER,
  Recruit and Smart EX Workers. JAL's, Recruit's and WESTER's Workers have
  signed in with it since.
- Settled 2026-12-25: Kogane's release deploys this binding, and its deploy
  token has no rights on the vault Worker.
- Identity tokens are in beta. If the check of the calling Worker fails in use,
  the owner decides on another way, and no shared key is added before that.

## Verification

The shared reader and Yodobashi's collector are tested with a synthetic vault
only. The claims about the other collectors were checked against the code. Each
collector's PR records its first run through Recludat.

## Amendment 2026-12-25 UTC — the `kogane` field names the collector

Recludat's project changed
[the entrypoint](https://github.com/risu729/recludat/blob/main/docs/design.md#logins-for-kogane)
on 2026-12-25 at 10:06 UTC, and this record follows it. That each item says
which Worker may read it is the owner's decision of that day, recorded there.
The rest is an agent's design, and the owner's two choices in decision 1 stay.

- **Selection.** Decision 2 used the `kogane` field only to choose between
  several fitting items. It now holds the ID of the collector's Worker, or
  several IDs separated by commas, and Recludat returns only the fitting items
  that carry the ID of the calling Worker. A binding sends `consumer`, `url` and
  optionally `fields`, and nothing else.
- **Several accounts.** Accounts of one site carry the same ID and are all
  returned, told apart by their username. A collector signs in to each of them,
  or ends before any sign-in if it is written for one account. It never takes
  the first silently.
- **Consequences.** A new collector, or one whose Worker is created again, also
  needs its ID written into its vault items. Whoever can deploy Kogane can read
  the logins that carry the ID of one of its Workers, instead of any login.

First production runs, 2026-12-25, before that change:

- Kogane's release deployed the binding at 09:23 UTC. Its deploy token has no
  rights on the vault Worker and needed none.
- The Yodobashi Worker read its login at 09:29 and 09:38 UTC, each time at the
  first attempt and within four seconds. The check of the calling Worker
  accepted it. Both runs then ended before a sign-in for a reason of
  [the provider's](../sources/yodobashi.md#browser-run-visits-2026-12-25-utc).

## Amendment 2026-12-25 UTC — the field also says what a Worker gets

Recludat's project changed
[the entrypoint](https://github.com/risu729/recludat/blob/main/docs/design.md#logins-for-kogane)
again, on the
owner's decisions of 2026-12-25 at 13:05 and 13:40 UTC. The rest is an agent's
design.

- **What is released.** An item's `kogane` field names what the Worker gets, and
  the Worker's ID alone gives nothing. `+username`, `+password`, `+totp`,
  `+passkey` or `+` and the name of a custom field each release one thing. The
  binding's `fields` property is gone, so a binding sends `consumer` and `url`
  only. A collector that needs a username or password that the item does not
  release ends before it submits anything. A passkey that is not released is
  found only when the site asks for it.
- **Signature.** Decision 3 is the entrypoint's `assertion` call. It takes the
  page's own request (challenge, relying party, allowed credentials and user
  verification) and answers with one signature. The vault takes the origin from
  the binding's address, so a collector can't have it sign for another site.
- **In the browser.** The shared
  [bridge](../../packages/collection/src/passkey-bridge.ts) replaces the page's
  `navigator.credentials.get`. It passes on only the first request of the main
  frame at the expected origin, so one browser session signs in once at most.
  JAL, Recruit and JR West accepted this from Browser Run on 2026-12-25 and
  asked for no code. The answer is writable, because a page may change it
  ([Recruit's did](../sources/recruit-point.md#2026-12-25-utc--first-sign-in-from-browser-run)).
- **Attempts.** The read and the signature of one run can use 26 of the 32
  invocations. A collector that signs in with a passkey therefore reads a
  username, if it needs one, once and without the second attempt of decision 5.
- **Order.** JAL Mileage Bank is the first of these. It sends the member number
  before JAL asks for the passkey, so it writes the login record of decision 7
  before the number. A signature that then fails leaves a sign-in that was begun
  and not finished; it is not repeated in that run. Recruit ID's and WESTER's
  pages ask for the passkey by themselves when they open
  ([shared answer](../../packages/collection/src/offered-passkey.ts)), so those
  collectors need no username, and write the login record once they have the
  signature and before the page gets it.

## Amendment 2026-12-27 UTC — the old logins are deleted

The owner approved the deletion of the old logins on 2026-12-27 at 03:59 UTC.
Those of eleven Workers were deleted at 04:02 UTC, each after a successful run
through Recludat: PRESTIA, GLOBAL PASS, Vpass, Mizuho Bank, Sony Bank, SBI
Shinsei Bank, St.George, Money Forward, SBI Securities, Mobile Suica and MyJCB.
SBI VC Trade's was deleted at 09:35 UTC, after its first sign-in through
Recludat at 09:15 UTC. SMBC Direct's `SMBC_CREDENTIAL_JSON` is covered by the
same approval and goes after that collector's first sign-in through Recludat.

A rollback or revert of a collector to a version from before its move can no
longer sign in, because the login is gone from the Worker. Fix the collector
forward instead ([rollback](../ci-cd.md#rollback-plan-11-7)).
