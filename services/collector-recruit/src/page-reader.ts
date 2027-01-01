/** Executed in the page. No runtime imports or Worker closures may be
 * referenced here, even after bundling. Method syntax keeps the serialized
 * functions independent of the bundler's Worker-only helper for retaining
 * local function names. An unknown label, link or amount never
 * leaves the page: each reader returns the recognized cells, a closed word or
 * null. */
export type ReadCells = Record<string, unknown> | "unlisted" | null;

/** The Recruit balance page. `unlisted` says that the page shows a balance
 * outside the kinds and sites the parser knows (ADR 0142). An unknown site with
 * an explicit zero holds nothing and is left out. */
export function readRecruitPoints(known: { url: string; sites: string[] }): ReadCells {
  if (location.href !== known.url || window !== window.top) return null;
  // A thrown error never leaves the page with provider text.
  const { shown, one, text, siteOf } = {
    shown(element: Element | undefined): HTMLElement {
      if (
        !(element instanceof HTMLElement) ||
        !element.checkVisibility({ opacityProperty: true, visibilityProperty: true }) ||
        !element.getBoundingClientRect().width ||
        !element.getBoundingClientRect().height
      )
        throw new Error("unavailable");
      return element;
    },
    one(root: Document | Element, selector: string): HTMLElement {
      const nodes = root.querySelectorAll(selector);
      if (nodes.length !== 1) throw new Error("unavailable");
      return shown(nodes[0]);
    },
    text(node: HTMLElement, expected: string | RegExp): string {
      const value = node.innerText.trim();
      if (
        value.length > 64 ||
        (typeof expected === "string" ? value !== expected : !expected.test(value))
      )
        throw new Error("unavailable");
      return value;
    },
    siteOf(row: Element): string {
      const site = one(row, ".site .logo img").getAttribute("alt");
      if (!site) throw new Error("unavailable");
      return site;
    },
  };
  try {
    const summary = one(document, ".pc-left > .total-point > .block-shadow");
    const list = one(summary, ":scope > ul.list");
    const siteList = one(document, ".site-list");
    const head = one(siteList, ".list-head > .list-item");
    const headers = ["サイト名", "期間限定ポイント", "最短の有効期限", "合計ポイント", ""];
    if (head.children.length !== headers.length) return null;
    for (const [i, name] of headers.entries()) {
      const cell = shown(head.children[i]);
      if (cell.tagName !== "DIV") return null;
      text(cell, name);
    }
    const body = one(siteList, "ul.list-body");
    const rows: HTMLElement[] = [];
    for (const child of body.children) {
      const row = shown(child);
      if (known.sites.includes(siteOf(row))) rows.push(row);
      else if (
        !row.classList.contains("no-point") ||
        one(row, ".limited-point .pt-val-s").innerText.trim() !== "0"
      )
        return "unlisted";
    }
    if (list.children.length > 2) return "unlisted";
    if (list.children.length !== 2 || rows.length !== known.sites.length) return null;
    const common = one(list, ":scope > li.ins-recruit-point");
    const limited = one(list, ":scope > li:not(.ins-recruit-point)");
    const numbers = /^[0-9][0-9,]*$/u;
    return {
      total: {
        label: text(one(summary, ".point-total .text"), "ポイント合計"),
        points: text(one(summary, ".point-total .pt-val-l"), numbers),
      },
      common: {
        label: text(one(common, ".list-left .list-point-type"), "リクルートポイント"),
        points: text(one(common, ".list-right .pt-val-s"), numbers),
        expiry: text(one(common, ".list-limit"), /^（\d{4}\/\d{1,2}\/\d{1,2}まで）$/u),
      },
      limited: {
        label: text(one(limited, ".list-left .list-point-type"), "期間限定ポイント合計"),
        points: text(one(limited, ".list-right .pt-val-s"), numbers),
      },
      headers,
      sites: rows.map((row) => {
        if (!row.matches("li.list-item") || row.children.length !== headers.length)
          throw new Error("unavailable");
        return {
          site: siteOf(row),
          points: text(one(row, ".limited-point .pt-val-s"), numbers),
          earliestExpiry: text(one(row, ".date-shortest"), /^(?:\d{4}\/\d{1,2}\/\d{1,2})?$/u),
          noPoint: row.classList.contains("no-point"),
        };
      }),
    };
  } catch {
    return null;
  }
}

/** The PontaWeb passbook. Its two Ponta blocks are read as text, because the
 * observation records which element holds each part but not how the count, its
 * unit and the date are nested inside it. */
export function readPontaPoints(known: { url: string }): ReadCells {
  if (location.href !== known.url || window !== window.top) return null;
  const { visible, compact } = {
    visible(selector: string): HTMLElement[] {
      return Array.from(document.querySelectorAll<HTMLElement>(selector)).filter(
        (el) =>
          el.checkVisibility({ opacityProperty: true, visibilityProperty: true }) &&
          el.getBoundingClientRect().width > 0 &&
          el.getBoundingClientRect().height > 0,
      );
    },
    compact(el: HTMLElement): string {
      return el.innerText.replace(/\s+/gu, "");
    },
  };
  const heading = "ポイント通帳";
  if (!visible("h1,h2,h3,h4").some((el) => compact(el) === heading)) return null;
  const summaries = visible("li.messageBalanceref01").filter((row) => {
    const label = row.querySelector<HTMLElement>("strong.pontaPoint01");
    return label !== null && compact(label) === "Pontaポイント";
  });
  const details = visible("div.pointDetailPonta");
  if (summaries.length !== 1 || details.length !== 1) return null;
  const summary = /^(Pontaポイント)([0-9,]+ポイント)(（\d{4}\/\d{1,2}\/\d{1,2}まで）)$/u.exec(
    compact(summaries[0]!),
  );
  const [label, amount, through] = ["p.pointType", "p.usablePoint", "p.limitday"].map((name) => {
    const nodes = details[0]!.querySelectorAll<HTMLElement>(name);
    return nodes.length === 1 && nodes[0]!.checkVisibility() ? compact(nodes[0]!) : "";
  });
  if (
    !summary ||
    label !== "Pontaポイント" ||
    !/^[0-9,]+ポイント$/u.test(amount ?? "") ||
    !/^\d{4}\/\d{1,2}\/\d{1,2}まで$/u.test(through ?? "")
  )
    return null;
  return {
    page: known.url,
    heading,
    summary: { label: summary[1], amount: summary[2], through: summary[3] },
    detail: { label, amount, through },
  };
}

/** How many elements each selector finds: the shape of a page that could not
 * be read, without anything the page says. */
export function pageShape(selectors: string[]): number[] {
  return selectors.map((selector) => document.querySelectorAll(selector).length);
}
