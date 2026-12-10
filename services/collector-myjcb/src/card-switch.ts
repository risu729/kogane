// Switching one login's display to the other cards it may show (ADR 0136,
// docs/sources/myjcb.md "Display switch relay and card labels (2026-12-09)").
//
// MyJCB lists, beside the card a login shows, the other cards registered for
// switching. The list's position (`listNum`) is relative to the card shown
// now and changes after every switch, so a card is named by its product
// label instead: one closed hint per card key. The label itself is never
// stored, logged or returned; only the key is.
import { parse, parseFragment, type DefaultTreeAdapterMap } from "parse5";
import { decodeMyJcbHtml, type MyJcbReadClient } from "./client";
import { allowedUrl } from "./policy";
import { StopConditionError } from "./types";

type Node = DefaultTreeAdapterMap["node"];
type Element = DefaultTreeAdapterMap["element"];

/**
 * Card key → the generic product-name hint its label must contain, compared
 * after NFKC normalisation. A key is a pseudonym for the product name, not a
 * claim about the issuer.
 */
export const CARD_HINTS = {
  "jcb-card-w": "JCBカードW",
  "recruit-card": "リクルートカード",
  "kyoto-jcb-debit": "京銀JCBデビット",
  "mufg-jcb-debit": "三菱-JCBデビット",
  "mizuho-jcb-debit": "みずほJCBデビット",
} as const;

export type CardKey = keyof typeof CARD_HINTS;

const CARD_KEYS = Object.keys(CARD_HINTS) as CardKey[];
const CONNECTION_ID = /^[a-z0-9][a-z0-9-]{0,63}$/u;
/** The list never offered more positions than the debit menu's 0..14. */
const MAX_LIST_ITEMS = 15;

/** Which cards one root connection's login switches to, in order. */
export interface CardSwitchPlan {
  readonly root: CardKey;
  readonly cards: readonly CardKey[];
}

/** The connection id a switched card's unit and keys use. */
export function switchedConnectionId(rootConnectionId: string, key: CardKey): string {
  return `${rootConnectionId}--${key}`;
}

/**
 * `MYJCB_CARD_SWITCH`: `{ "<connectionId>": { "root": "<key>", "cards": ["<key>", …] } }`.
 * A credential it does not name switches nothing. Refused at the start of
 * the run: an unknown connection or key, a repeated key, a root among its
 * own cards, a key in two plans, or a derived id that is invalid, too long or
 * equal to a configured connection.
 */
export function parseCardSwitchConfig(
  value: string | undefined,
  connectionIds: readonly string[],
): ReadonlyMap<string, CardSwitchPlan> {
  const plans = new Map<string, CardSwitchPlan>();
  if (value === undefined || value.trim() === "") return plans;
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    throw new Error("MYJCB_CARD_SWITCH must be JSON");
  }
  if (!isRecord(parsed)) throw new Error("MYJCB_CARD_SWITCH must be an object");
  const configured = new Set(connectionIds);
  const used = new Set<string>();
  for (const [connectionId, entry] of Object.entries(parsed)) {
    if (!configured.has(connectionId))
      throw new Error("MYJCB_CARD_SWITCH names an unknown connection");
    if (connectionId.includes("--"))
      throw new Error("MYJCB_CARD_SWITCH connection ids must not contain --");
    if (!isRecord(entry) || Object.keys(entry).some((name) => name !== "root" && name !== "cards"))
      throw new Error("MYJCB_CARD_SWITCH entry is malformed");
    const root = entry["root"];
    const cards = entry["cards"];
    if (!isCardKey(root)) throw new Error("MYJCB_CARD_SWITCH root is not a known card");
    if (
      !Array.isArray(cards) ||
      cards.length === 0 ||
      cards.length > MAX_LIST_ITEMS - 1 ||
      !cards.every(isCardKey)
    )
      throw new Error("MYJCB_CARD_SWITCH cards are malformed");
    const keys = [root, ...cards];
    if (new Set(keys).size !== keys.length) throw new Error("MYJCB_CARD_SWITCH repeats a card");
    for (const key of keys) {
      if (used.has(key)) throw new Error("MYJCB_CARD_SWITCH names a card in two plans");
      used.add(key);
    }
    for (const key of cards) {
      const derived = switchedConnectionId(connectionId, key);
      if (!CONNECTION_ID.test(derived) || configured.has(derived))
        throw new Error("MYJCB_CARD_SWITCH derives an invalid connection id");
    }
    plans.set(connectionId, { root, cards });
  }
  return plans;
}

function isCardKey(value: unknown): value is CardKey {
  return typeof value === "string" && (CARD_KEYS as string[]).includes(value);
}

/**
 * The card key a product label names: exactly one hint must occur in it.
 * `ambiguous` when several do, `undefined` when none does.
 */
export function cardKeyForLabel(label: string): CardKey | "ambiguous" | undefined {
  const normalized = label.normalize("NFKC");
  const keys = CARD_KEYS.filter((key) => normalized.includes(CARD_HINTS[key]));
  if (keys.length > 1) return "ambiguous";
  return keys[0];
}

/**
 * The label of the card mypage shows now: the one `p.user-stage > span.txt`
 * (the same element the J-POINT product check reads). `undefined` when
 * there is not exactly one.
 */
export function currentCardLabel(html: string): string | undefined {
  const labels: string[] = [];
  visit(parse(html), (node) => {
    if (
      node.nodeName === "span" &&
      hasClass(node, "txt") &&
      node.parentNode !== null &&
      node.parentNode.nodeName === "p" &&
      hasClass(node.parentNode as Element, "user-stage")
    )
      labels.push(text(node).trim());
  });
  return labels.length === 1 && labels[0] !== "" ? labels[0] : undefined;
}

/** The key of the card mypage shows now, or `undefined`. */
export function currentCardKey(html: string): CardKey | undefined {
  const label = currentCardLabel(html);
  if (label === undefined) return undefined;
  const key = cardKeyForLabel(label);
  return key === "ambiguous" ? undefined : key;
}

export interface CardSwitchList {
  readonly items: readonly { readonly listNum: number; readonly label: string }[];
}

const LIST_FIELDS = ["ajaxResult", "isListEmpty", "errorMessage", "sosalogId"] as const;
const SWITCH_ONCLICK = /^idSwitchLogin\('(\d{1,2})'\);return false;$/u;

/**
 * The list fragment as observed: the four hidden fields exactly once
 * (`ajaxResult` `OK`, `isListEmpty` `true`/`false`, the other two empty),
 * and one `ul.list-card-change > li > a` per card whose `onclick` calls
 * `idSwitchLogin('<n>')`, the positions 0..k-1 once each. The label is the
 * anchor's own text, without its `span.icon`. Anything else is refused.
 */
export function readCardSwitchList(html: string): CardSwitchList {
  const fragment = parseFragment(html);
  const fail = (): never => {
    throw new StopConditionError(
      "MyJCB card switch list is not the observed shape",
      "card-switch-list",
    );
  };
  const fields = new Map<string, string>();
  const anchors: Element[] = [];
  let inputCount = 0;
  visit(fragment, (node) => {
    if (node.nodeName === "input") {
      inputCount += 1;
      const id = attr(node, "id");
      if (
        id === undefined ||
        !(LIST_FIELDS as readonly string[]).includes(id) ||
        attr(node, "name") !== id ||
        attr(node, "type") !== "hidden" ||
        fields.has(id)
      )
        fail();
      fields.set(id!, attr(node, "value") ?? "");
    }
    if (node.nodeName === "a") anchors.push(node);
  });
  if (inputCount !== LIST_FIELDS.length || fields.size !== LIST_FIELDS.length) fail();
  if (fields.get("ajaxResult") !== "OK") fail();
  if (fields.get("errorMessage") !== "" || fields.get("sosalogId") !== "") fail();
  const empty = fields.get("isListEmpty");
  if (empty !== "true" && empty !== "false") fail();
  const items = anchors.map((anchor) => {
    const match = SWITCH_ONCLICK.exec(attr(anchor, "onclick") ?? "");
    const item = anchor.parentNode as Element | null;
    const list = item && "parentNode" in item ? (item.parentNode as Element | null) : null;
    if (
      !match ||
      item?.nodeName !== "li" ||
      list?.nodeName !== "ul" ||
      !hasClass(list as Element, "list-card-change")
    )
      return fail();
    const label = anchor.childNodes
      .filter((child) => child.nodeName === "#text")
      .map(text)
      .join("")
      .trim();
    if (label === "") fail();
    return { listNum: Number(match[1]), label };
  });
  if (items.length > MAX_LIST_ITEMS) fail();
  if ((empty === "true") !== (items.length === 0)) fail();
  const positions = items.map((item) => item.listNum).sort((a, b) => a - b);
  if (positions.some((position, index) => position !== index)) fail();
  return { items };
}

/**
 * The relay page the selection returns: exactly one `form#form1[name=form1]`
 * posting to the switch login path, holding exactly one hidden
 * `transitionId`. Returns that value, which is held in memory only.
 */
export function readCardSwitchRelay(html: string, pageUrl: URL): string {
  const fail = (): never => {
    throw new StopConditionError(
      "MyJCB card switch relay is not the observed shape",
      "card-switch-relay",
    );
  };
  const forms: Element[] = [];
  visit(parse(html), (node) => {
    if (node.nodeName === "form") forms.push(node);
  });
  if (forms.length !== 1) fail();
  const form = forms[0]!;
  if (attr(form, "id") !== "form1" || attr(form, "name") !== "form1") fail();
  if ((attr(form, "method") ?? "").toLowerCase() !== "post") fail();
  let action: URL | undefined;
  try {
    action = new URL(attr(form, "action") ?? "", pageUrl);
  } catch {
    fail();
  }
  const target = allowedUrl("card-switch-login");
  if (
    action!.origin !== target.origin ||
    action!.pathname !== target.pathname ||
    action!.search !== "" ||
    action!.hash !== ""
  )
    fail();
  const inputs: Element[] = [];
  visit(form, (node) => {
    if (node.nodeName === "input" || node.nodeName === "select" || node.nodeName === "textarea")
      inputs.push(node);
  });
  if (inputs.length !== 1) fail();
  const input = inputs[0]!;
  const value = attr(input, "value") ?? "";
  if (
    input.nodeName !== "input" ||
    attr(input, "name") !== "transitionId" ||
    attr(input, "type") !== "hidden" ||
    !/^[\x21-\x7e]{1,256}$/u.test(value)
  )
    fail();
  return value;
}

/**
 * Switches the session's display to `key` and returns the new mypage: read
 * the list, find the one label for the key, select it, post the relay, follow
 * the two fixed redirects, read mypage and check it shows that card. The
 * transition id goes to `secret` before it is sent, so a trace can never
 * write it.
 */
export async function switchToCard(
  client: Pick<
    MyJcbReadClient,
    | "get"
    | "postCardSwitchList"
    | "postCardSwitchSelect"
    | "postCardSwitchLogin"
    | "getCardSwitchForward"
  >,
  key: CardKey,
  secret: (value: string) => void = () => {},
): Promise<string> {
  const listResponse = await client.postCardSwitchList();
  const list = readCardSwitchList(decodeMyJcbHtml(listResponse.body, listResponse.contentType));
  const keyed = list.items.map((item) => ({ ...item, key: cardKeyForLabel(item.label) }));
  const matches = keyed.filter((item) => item.key === key);
  if (
    matches.length > 1 ||
    (matches.length === 0 && keyed.some((item) => item.key === "ambiguous"))
  )
    throw new StopConditionError(
      "MyJCB card switch list names the card ambiguously",
      "card-switch-ambiguous",
    );
  if (matches.length === 0)
    throw new StopConditionError(
      "MyJCB card switch list does not offer the card",
      "card-switch-missing",
    );
  const relay = await client.postCardSwitchSelect(
    new URLSearchParams([
      ["smpFlg", "false"],
      ["listNum", String(matches[0]!.listNum)],
      ["ajaxResult", "OK"],
      ["isListEmpty", "false"],
      ["errorMessage", ""],
      ["sosalogId", ""],
    ]),
  );
  const transitionId = readCardSwitchRelay(
    decodeMyJcbHtml(relay.body, relay.contentType),
    relay.url,
  );
  secret(transitionId);
  await client.postCardSwitchLogin(transitionId);
  await client.getCardSwitchForward();
  const mypage = await client.get("mypage");
  const html = decodeMyJcbHtml(mypage.body, mypage.contentType);
  if (currentCardKey(html) !== key)
    throw new StopConditionError(
      "MyJCB mypage does not show the selected card",
      "card-switch-mismatch",
    );
  return html;
}

function visit(
  node: Node | DefaultTreeAdapterMap["documentFragment"],
  action: (element: Element) => void,
): void {
  if ("tagName" in node) action(node);
  const children =
    "content" in node && node.nodeName === "template"
      ? node.content.childNodes
      : "childNodes" in node
        ? node.childNodes
        : [];
  for (const child of children) visit(child, action);
}

function attr(node: Element, name: string): string | undefined {
  return node.attrs.find((entry) => entry.name === name)?.value;
}

function hasClass(node: Element, name: string): boolean {
  return (attr(node, "class") ?? "").split(/\s+/u).includes(name);
}

function text(node: Node): string {
  if (node.nodeName === "#text" && "value" in node) return node.value;
  return "childNodes" in node ? node.childNodes.map(text).join("") : "";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
