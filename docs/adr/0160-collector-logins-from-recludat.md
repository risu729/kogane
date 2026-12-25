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
   search text. Recludat returns the items that fit the address and that are
   meant for the calling Worker: a text field named `kogane` on the item holds
   that Worker's ID. Several accounts of one site carry the same ID and are all
   returned, told apart by their username. A collector signs in to each of them,
   or ends before any sign-in if it is written for one account. It never takes
   the first silently. The binding may also name extra fields to return, such as
   a branch number.

   The first release of the entrypoint uses the field only to choose between
   several fitting items. The shared reader works with both forms, and no
   binding of Kogane sends the properties `many` and `name`, which only the
   first form knows.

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

- Whoever can deploy Kogane can read every login that carries the ID of one of
  its Workers. With the first form of the entrypoint, that is any login in the
  vault, by changing the address in the configuration; the owner accepted that
  with decision 1. Both include every agent that merges here, because a merge
  deploys.
- A changed password is used at the next sign-in without any step in Kogane.
- A new collector, or one whose Worker is created again, has to be listed in
  Recludat, and its new ID written into its vault items, before it can sign in.
- When Recludat or Bitwarden is down, every collector that has to sign in fails
  that run. A lost connection to Bitwarden needs the owner to connect it again.
- The `kogane` field and the addresses of an item can be edited in the vault,
  also by an AI client that the owner lets use Recludat. A collector that can
  see which account it reached compares it with the expected one.
- JAL Mileage Bank, Mobile Suica and MyJCB's passkey connections load the
  private key into the browser today. They need a way to answer the page with
  Recludat's signature, which is untried.
- SMBC Direct reads its login several times during a session, and St.George
  compares a digest of its login before it takes the lease. The PRs that move
  them say how they meet decisions 4 and 8.

## First production runs

- [Recludat's entrypoint](https://github.com/risu729/recludat/blob/main/docs/design.md#logins-for-kogane)
  is live since 2026-12-25 08:32 UTC and lists the IDs of the Yodobashi, WESTER,
  Recruit and Smart EX Workers.
- Kogane's release deployed the binding on 2026-12-25 at 09:23 UTC. Its deploy
  token has no rights on the vault Worker and needed none.
- The Yodobashi Worker read its login at 09:29 and 09:38 UTC, each time at the
  first attempt and within four seconds. Both runs then ended before a sign-in
  for a reason of
  [the provider's](../sources/yodobashi.md#browser-run-visits-2026-12-25-utc).
- Identity tokens are in beta. If the check of the calling Worker fails in use,
  the owner decides on another way, and no shared key is added before that.

## Verification

The shared reader and Yodobashi's collector are tested with a synthetic vault;
the runs above are the only ones against the real one. The claims about the
other collectors were checked against the code. Each collector's PR records its
first run through Recludat.
