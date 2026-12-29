# ADR 0137: One MyJCB login collects the other cards it may show by switching its display

- Status: proposed
- Date: 2026-12-10
- Decided by: the owner, 2026-12-10 04:47 UTC (chose this design for
  [#1239](https://github.com/risu729/kogane/issues/1239) over adding one
  credential per card)
- Issue: [#1239](https://github.com/risu729/kogane/issues/1239)
- Carried by: `services/collector-myjcb/src/card-switch.ts`, `src/client.ts`
  (`postCardSwitchList`, `postCardSwitchSelect`, `postCardSwitchLogin`,
  `getCardSwitchForward`, `sessionStopStatus`), `src/policy.ts` (the four
  `card-switch-*` operations, `assertAllowedForm`), `src/collector.ts`
  (`collectSwitchedCards`), `src/worker.ts` (`MYJCB_CARD_SWITCH`, the switch
  deadline), `src/shared-collection.ts` (the `:card-switch` unit),
  [MyJCB source notes](../sources/myjcb.md#display-switch-relay-and-card-labels-2026-12-09),
  [collector README](../../services/collector-myjcb/README.md)
- Amends: [ADR 0101](0101-myjcb-debit-statements.md) ("Switching stays
  deferred"; dated note there)

## Context

The owner's MyJCB login shows one root credit card and offers four other
registered cards through its ID switch: one credit card and three JCB debit
cards
([MyJCB notes, 2026-11-10](../sources/myjcb.md#debit-statements-and-registered-display-alternatives-2026-11-10)).
The collector read only the card a login lands on. ADR 0101 deferred switching
because the relay responses and a stable per-card identity were unobserved, and
left the other cards to one owner-configured credential each.

An owner-authenticated, read-only observation on 2026-12-09 replayed the switch
with the official page's own requests and read every response
([MyJCB notes, 2026-12-09](../sources/myjcb.md#display-switch-relay-and-card-labels-2026-12-09)).
It showed the whole chain, that every existing read works on the switched
card, and that the list position (`listNum`) is relative to the card shown now:
the list leaves that card out, so one position names different cards after
each switch.

## Options considered

1. One credential per card in the collector secret. No code change, but four
   more passkeys or passwords for the owner to register and sync, and four more
   browser logins a day.
2. Switch in the run and name each card by its list position. Rejected: the
   position changes after every switch (observed).
3. Switch in the run and name each card by a keyed hash of its label. Same
   stability as option 4, but unreadable in units and config.
4. Switch in the run and name each card by a closed key whose generic product
   hint its label must contain, with the set of cards per login in plain Worker
   config. Chosen.

## Decision

- **Card keys.** `MYJCB_CARD_HINTS` (`packages/domain/src/myjcb-cards.ts`, in
  the collector until 2026-12-28) maps each key to one generic product-name hint
  compared after NFKC normalisation: `jcb-card-w` (`JCBカードW`), `recruit-card`
  (`リクルートカード`), `kyoto-jcb-debit` (`京銀JCBデビット`), `mufg-jcb-debit`
  (`三菱-JCBデビット`), `mizuho-jcb-debit` (`みずほJCBデビット`). A key is a
  pseudonym for a product name, not an issuer claim. A label is never stored,
  logged or put in a fixture; only its key is.
- **Which cards.** Worker variable `MYJCB_CARD_SWITCH` (plain config, keys
  only): `{ "<connectionId>": { "root": "<key>", "cards": ["<key>", …] } }`.
  A credential it does not name switches nothing, as before. The run refuses
  the config when it names an unknown connection or key, repeats a key, names a
  key in two plans, or derives an id that is invalid, longer than 64
  characters, or equal to a configured connection; a connection id with `--`
  cannot have a plan.
- **Root check.** With a plan, the login's mypage label (`p.user-stage >
  span.txt`) must name the root key; otherwise the connection stops with
  `card_switch_root_mismatch` before anything is stored, so a changed
  initial-display card never files another card's statements under the root.
- **Switch.** For each planned card in order: read the list again, take the
  one item whose label names the key (none: `card_switch_card_missing`; two, or
  an item naming two keys: `card_switch_card_ambiguous`), post the selection,
  read the relay's one `transitionId`, post it, follow exactly
  `userLoginForward.html` and then mypage (302, same origin, exact path, no
  query), read mypage and check its label names the key
  (`card_switch_card_mismatch` otherwise). The list and relay must have the
  observed shape (`card_switch_list_invalid`, `card_switch_relay_invalid`).
  After the last card, when a switch reached a card or landed on the wrong
  one and no stop or deadline intervened, the display is switched back to the
  root, best effort.
- **Each card is its own connection.** The card's id is
  `<root>--<key>` (for example `first-card--mizuho-jcb-debit`). Its credit,
  debit, J-POINT and discovery reads are the unchanged per-card body, so its
  R2 keys, units, parsers and `sourceAccount` (`myjcb:<id>:root`) work exactly
  as for a separately configured credential (ADR 0101). The manifest marks it
  `reachedBy: "switch"` with its `rootConnectionId`.
- **Failures stay per card.** A card the switch could not reach, or one that
  stopped before keeping anything, is its own failed unit with a closed code,
  and the next card is still tried. The read client records the first response
  that says the session is unusable (a redirect where a page was expected, or
  401, 403, 429); after one, every card left is failed with
  `card_switch_stopped`. A root connection that stops before its first month
  leaves a `card_switch_stopped` unit for each of its planned cards, never a
  missing one.
- **Switch unit.** The root's `cardSwitch` outcome (`cardCount`,
  `reachedCount`) is its own unit `<root>:card-switch` (`unitKind:
  card-switch`, no artifacts): `complete` when every planned card was reached,
  otherwise `partial` with `card_switch_incomplete`. It never changes the root
  unit's coverage, so a failed switch does not stop the root's statements from
  being parsed ([ADR 0026](0026-collector-unit-coverage.md)).
- **Time.** No switch starts more than nine minutes after the run started;
  each card left is failed with `card_switch_deadline`, and the run persists
  inside the 13-minute holder ([ADR 0085](0085-collection-lease-heartbeat.md)).
  Every read now has the 30-second timeout exports already had.
- **What is sent.** Four allowlisted operations: `card-switch-list` (POST, no
  body), `card-switch-select` (POST, exactly `smpFlg=false`, `listNum`,
  `ajaxResult=OK`, `isListEmpty=false`, empty `errorMessage` and `sosalogId`,
  in that order), `card-switch-login` (POST, only `transitionId`) and
  `card-switch-forward` (GET, no query). `smpFlg=false` is what the official
  `idSwitchLogin` sets. The transition id is held in memory and registered as
  a trace secret before it is sent. The switch changes which card the session
  shows; it changes no setting (initial display card, combination membership,
  payment method).

## Consequences

- One login reads up to five cards: about 180 more sequential requests a day
  than the root alone (Recruit's credit months, past months and exports, three
  debit menus of fifteen periods plus their other-statement periods, and about
  25 switch requests). The deadline bounds it.
- J-POINT stays `unsupported` on the four cards: the observed product check
  (`isObservedJPointProduct`) admits only the root's product. Whether the
  debit card that earns J-POINT shares the root's pool is unobserved.
  (Observed 2026-12-25: it has its own account, which is now collected. See
  [ADR 0107's amendment](0107-myjcb-point-history-and-document-boundary.md#amendment-2026-12-25-a-debit-card-with-its-own-j-point-account).)
- Debit statement files (CSV and PDF) were downloaded in the observation; since
  [ADR 0101's 2026-12-10 amendment](0101-myjcb-debit-statements.md#amendment-2026-12-10-a-periods-original-files-are-kept-unparsed)
  they are kept unparsed on the card's connection unit, with no dataset.
- New accounts appear, one per card (`myjcb:<root>--<key>:root`).
- A provider product rename shows as `card_switch_card_missing` on that card
  and a `partial` switch unit, never as silent loss.

## Verification

`services/collector-myjcb/test/card-switch.test.ts`: config refusals; label
mapping, including ambiguity; refusal of every deviation from the observed list
and relay shapes; a synthetic provider whose list omits the shown card, so the
same position names different cards (the run re-reads the list each time, ends
on the root, and persists one unit per card plus the switch unit, with no label
or transition id in the manifest, and every card's `discovery.json` passes the
Processor's discovery validator); a login landing on another card; a failing
card that does not stop the next; a switch landing on the wrong card, after
which the display is still switched back; a
session-ending list response; the deadline; a card missing from the list; and a
stopped root leaving failed units for its planned cards.
`test/policy.test.ts` refuses switch form bodies with any other field, order or
value. Acceptance in production: the first scheduled run after deploy shows the
five card units and `first-card:card-switch` `complete` in
`kogane.collection-quality.read`.
