// Which card a MyJCB product label names. The collector picks a card in the
// site's switch list by it (ADR 0137), and a card-use notice names its card
// with the same label (ADR 0159). A key is a pseudonym for the product name,
// not a claim about the issuer.

/**
 * Card key → the generic product-name hint its label must contain, compared
 * after NFKC normalisation.
 */
export const MYJCB_CARD_HINTS = {
  "jcb-card-w": "JCBカードW",
  "recruit-card": "リクルートカード",
  "kyoto-jcb-debit": "京銀JCBデビット",
  "mufg-jcb-debit": "三菱-JCBデビット",
  "mizuho-jcb-debit": "みずほJCBデビット",
} as const;

export type MyJcbCardKey = keyof typeof MYJCB_CARD_HINTS;

const MYJCB_CARD_KEYS = Object.keys(MYJCB_CARD_HINTS) as MyJcbCardKey[];

/**
 * The card each collected login shows first. The collector's
 * `MYJCB_CARD_SWITCH` names the same card, and a run stops when the site shows
 * another one (`card_switch_root_mismatch`).
 */
export const MYJCB_ROOT_CARDS: ReadonlyMap<string, MyJcbCardKey> = new Map([
  ["first-card", "jcb-card-w"],
]);

export function isMyJcbCardKey(value: unknown): value is MyJcbCardKey {
  return typeof value === "string" && (MYJCB_CARD_KEYS as string[]).includes(value);
}

/**
 * The card key a product label names: exactly one hint must occur in it.
 * `ambiguous` when several do, `undefined` when none does.
 */
export function myJcbCardKeyForLabel(label: string): MyJcbCardKey | "ambiguous" | undefined {
  const normalized = label.normalize("NFKC");
  const keys = MYJCB_CARD_KEYS.filter((key) => normalized.includes(MYJCB_CARD_HINTS[key]));
  if (keys.length > 1) return "ambiguous";
  return keys[0];
}

/** The connection id of a card reached by switching a login's display. */
export function myJcbSwitchedConnectionId(rootConnectionId: string, key: MyJcbCardKey): string {
  return `${rootConnectionId}--${key}`;
}

/** The card a statement's source account (`myjcb:<connection>:root`) belongs to, when known. */
export function myJcbCardOfAccount(sourceAccount: string): MyJcbCardKey | undefined {
  const connection = /^myjcb:([a-z0-9][a-z0-9-]{0,63}):root$/u.exec(sourceAccount)?.[1];
  if (connection === undefined) return undefined;
  const root = MYJCB_ROOT_CARDS.get(connection);
  if (root !== undefined) return root;
  return MYJCB_CARD_KEYS.find((key) =>
    [...MYJCB_ROOT_CARDS.keys()].some(
      (login) => connection === myJcbSwitchedConnectionId(login, key),
    ),
  );
}
