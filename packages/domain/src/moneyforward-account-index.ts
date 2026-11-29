// The account ids a MoneyForward ME accounts index (`GET /accounts`) links to,
// in the order that numbers a run's accounts (ADR 0027, ADR 0132).
//
// The collector numbers a run's account-detail pages `account-detail-NN.html`
// and requires the `NN`th id of this list to be that page's
// `account[id_hash]`, or the run keeps positional units
// (`identity_index_mismatch`). `moneyforward-link-status` reads the same
// stored page and names each of its rows by the same ordinal, so both must
// read the list identically: this is the one implementation.
//
// The list is every distinct `/accounts/show/<id>` href of an `<a>` anywhere
// in the parsed document (template contents are not visited), sorted by
// UTF-16 code units, which is the order JavaScript's default sort gives.
// The caller parses the page (parse5) and passes the tree; this module
// depends on nothing.

/** The parse5 node fields this module reads. */
export interface MoneyForwardIndexNode {
  readonly tagName?: string;
  readonly attrs?: readonly { readonly name: string; readonly value: string }[];
  readonly childNodes?: readonly MoneyForwardIndexNode[];
}

/** A detail link: the id, then optionally a query or a fragment. */
const MONEYFORWARD_SHOW_PATH = /^\/accounts\/show\/([A-Za-z0-9_-]+)(?:[?#].*)?$/u;

/** The id a `/accounts/show/` href names, or undefined. */
export function moneyForwardShowId(href: string | undefined): string | undefined {
  return MONEYFORWARD_SHOW_PATH.exec(href ?? "")?.[1];
}

/** The sorted distinct account ids the index links to. Ordinal `n` is element `n - 1`. */
export function moneyForwardIndexAccountIds(root: object): string[] {
  const ids = new Set<string>();
  const visit = (node: MoneyForwardIndexNode): void => {
    if (node.tagName === "a") {
      const id = moneyForwardShowId(node.attrs?.find((attr) => attr.name === "href")?.value);
      if (id !== undefined) ids.add(id);
    }
    for (const child of node.childNodes ?? []) visit(child);
  };
  // A parse5 tree; its comment and text nodes share none of these fields.
  visit(root as MoneyForwardIndexNode);
  return [...ids].sort();
}
