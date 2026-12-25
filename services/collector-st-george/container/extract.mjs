// These functions are serialized by Playwright into the page. Keep them
// self-contained: no module closures, network calls, eval or bank JS invocation.
export async function extractPortfolio() {
  const fail = () => {
    throw new Error("st-george-portfolio-unrecognized");
  };
  if (
    location.origin !== "https://ibanking.stgeorge.com.au" ||
    location.pathname !== "/ibank/viewAccountPortfolio.html"
  )
    fail();
  const clean = (element) => element?.textContent?.replace(/\s+/g, " ").trim() ?? "";
  const visible = (element) => element.getClientRects().length > 0;
  if (
    Array.from(document.querySelectorAll("h1"))
      .filter(visible)
      .some((h) => /^request error$/i.test(clean(h)))
  )
    fail();
  const cards = Array.from(document.querySelectorAll("#acctSummaryList > li"));
  // A hidden/collapsed card cannot silently disappear from a complete balance
  // snapshot. Require the whole source list to be present and inspectable.
  if (cards.some((card) => !visible(card))) fail();
  if (cards.length < 1 || cards.length > 20) fail();
  // The labels of a transaction or savings account's card.
  const labels = ["bsb-number", "account-number", "account-balance", "available-balance"];
  const term = /term deposit|matur/i;
  // The term deposit usage check (#1244): does the owner hold an account of
  // another kind? How the bank shows one was never seen.
  let termDeposit = "unused";
  const accounts = [];
  for (const card of cards) {
    const terms = Array.from(card.querySelectorAll("dt"));
    const has = (label) => terms.some((item) => item.classList.contains(label));
    const named = [card.querySelector("h2"), ...terms].some((item) => term.test(clean(item)));
    if (named || terms.length !== labels.length || !labels.every(has)) termDeposit = "in_use";
    if (!labels.every(has)) {
      // Left out, so that it costs the other accounts nothing. A card that may
      // be one of those, half loaded or changed, fails the run: a snapshot
      // without it would end that account's balance.
      if (terms.length === 0 || terms.some((item) => !clean(item.nextElementSibling))) fail();
      if (!named && labels.some(has)) fail();
      continue;
    }
    const bsbText = clean(card.querySelector("dt.bsb-number + dd"));
    const numberText = clean(card.querySelector("dt.account-number + dd"));
    if (!/^[\d\s-]+$/.test(bsbText) || !/^[\d\s-]+$/.test(numberText)) fail();
    const bsb = bsbText.replace(/\D/g, "");
    const number = numberText.replace(/\D/g, "");
    if (bsb.length !== 6 || number.length < 4 || number.length > 16) fail();
    const digest = await crypto.subtle.digest(
      "SHA-256",
      new TextEncoder().encode("st-george\0" + bsb + "\0" + number),
    );
    const accountKey = Array.from(new Uint8Array(digest), (byte) =>
      byte.toString(16).padStart(2, "0"),
    ).join("");
    const anchor = card.querySelector("h2 a");
    const raw = anchor?.getAttribute("href") ?? "";
    const match =
      /^javascript:viewAccountDetails\('(accountDetails\.action\?index=[0-9]+)'\)$/.exec(raw);
    const url = new URL(
      match?.[1] ?? raw,
      "https://ibanking.stgeorge.com.au/ibank/viewAccountPortfolio.html",
    );
    if (
      url.origin !== location.origin ||
      url.pathname !== "/ibank/accountDetails.action" ||
      url.username ||
      url.password ||
      url.hash ||
      Array.from(url.searchParams.keys()).join() !== "index" ||
      !/^\d+$/.test(url.searchParams.get("index") ?? "")
    )
      fail();
    const currentBalanceText = clean(card.querySelector("dt.account-balance + dd"));
    const availableBalanceText = clean(card.querySelector("dt.available-balance + dd"));
    if (!currentBalanceText || !availableBalanceText) fail();
    accounts.push({
      accountKey,
      label: clean(anchor),
      currentBalanceText,
      availableBalanceText,
      detailsUrl: url.href,
    });
  }
  if (accounts.length < 1) fail();
  // An account shown elsewhere on the page. The page observed on 2026-12-25 had
  // no table outside the cards; its links offered to open a term deposit. Its
  // own labels there were the header's, which every page has, and one beside an
  // icon (`dt.ico`), about the last transaction.
  const outside = (selector) =>
    Array.from(document.querySelectorAll(selector)).filter(
      (item) => visible(item) && !cards.some((card) => card.contains(item)),
    );
  const prose = () => {
    const texts = [];
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const parent = node.parentElement;
      if (
        parent &&
        visible(parent) &&
        !parent.closest("a,button,nav,script,style,option") &&
        !cards.some((card) => card.contains(parent))
      )
        texts.push(node.data);
    }
    return texts.join(" ").replace(/\s+/g, " ");
  };
  // Of an account the page would give an amount or a day; an offer names a rate.
  const mention = /term[\s-]*deposit(?=(.{0,200}))/gi;
  const amount = /\d\.\d{2}(?!\d|\s*%)|\d{2}\/\d{2}\/\d{4}/;
  const mentions = Array.from(prose().matchAll(mention), ([, after]) => after);
  // What the check saw, in this file's own words, for the run's log.
  const seen = Object.entries({
    card: termDeposit === "in_use",
    label: outside(labels.map((label) => "dt." + label).join()).length > 0,
    table: outside("table").length > 0,
    value: outside("dt").some(
      (item) =>
        term.test(clean(item)) ||
        (/\$|\d\.\d{2}(?!\d|\s*%)/.test(clean(item.nextElementSibling)) &&
          !(item.matches(".ico") && /transaction/i.test(clean(item)))),
    ),
    amount: mentions.some((text) => amount.test(text)),
    mention: mentions.length > 0,
  }).flatMap(([name, found]) => (found ? [name] : []));
  if (seen.includes("label")) termDeposit = "in_use";
  else if (
    termDeposit === "unused" &&
    ["table", "value", "amount"].some((name) => seen.includes(name))
  )
    termDeposit = "unreadable";
  if (new Set(accounts.map((account) => account.accountKey)).size !== accounts.length) fail();
  return { accounts, termDeposit, seen };
}

// `panel` names the history tab to read: the default one, or a search's answer.
export async function extractAccountDetails(panel = "transaction-all") {
  const fail = () => {
    throw new Error("st-george-details-unrecognized");
  };
  if (
    location.origin !== "https://ibanking.stgeorge.com.au" ||
    location.pathname !== "/ibank/accountDetails.action"
  )
    fail();
  const clean = (element) => element?.textContent?.replace(/\s+/g, " ").trim() ?? "";
  // The first view separates the parts of a description by white space, the
  // answer of a search only by their elements.
  const parted = (element) => {
    const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
    const texts = [];
    while (walker.nextNode()) texts.push(walker.currentNode.data);
    return texts.join(" ").replace(/\s+/g, " ").trim();
  };
  const root = document.querySelector("#accountDetailWrap");
  if (!root) fail();
  const bsbText = clean(root.querySelector("dt.bsb-number + dd"));
  const numberText = clean(root.querySelector("dt.account-number + dd"));
  if (!/^[\d\s-]+$/.test(bsbText) || !/^[\d\s-]+$/.test(numberText)) fail();
  const bsb = bsbText.replace(/\D/g, "");
  const number = numberText.replace(/\D/g, "");
  if (bsb.length !== 6 || number.length < 4 || number.length > 16) fail();
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode("st-george\0" + bsb + "\0" + number),
  );
  const accountKey = Array.from(new Uint8Array(digest), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
  // A hidden placeholder or a second pending row cannot prove an empty
  // table. Treat the pending view independently of the history below.
  const sections = root.querySelectorAll(".transaction-pending");
  const pending = sections.length === 1 ? sections[0] : null;
  const pendingRows = pending?.querySelectorAll("tbody > tr, tfoot > tr");
  const pendingRow = pendingRows?.length === 1 ? pendingRows[0] : null;
  const pendingCell = pendingRow?.childElementCount === 1 ? pendingRow.firstElementChild : null;
  const pendingState =
    pending?.querySelectorAll("tbody").length === 1 &&
    pendingCell?.matches("tbody > tr > td[colspan='3']") &&
    !pendingCell.closest('[hidden], [aria-hidden="true" i]') &&
    pendingCell.childElementCount === 0 &&
    pendingCell.checkVisibility({ opacityProperty: true, visibilityProperty: true }) &&
    pendingCell.getBoundingClientRect().width > 0 &&
    pendingCell.getBoundingClientRect().height > 0 &&
    clean(pendingCell) === "No Pending transactions found"
      ? "empty"
      : "unknown";
  const tables = root.querySelectorAll(`#${panel} table[id='txnHistoryTable']`);
  let historyState = "unknown";
  let openingBalanceText = null;
  let closingBalanceText = null;
  let transactions = [];
  if (tables.length === 1) {
    const table = tables[0];
    const headers = Array.from(table.querySelectorAll("thead th"), clean);
    const rows = table.querySelectorAll("tbody > tr");
    // The snapshot accepts 500 transactions. Only the two optional summary
    // rows may extend the rendered table past that count.
    const transactionLimit = 500;
    let valid =
      headers.join("|") === "Date|Description|Category|Debit|Credit|Balance" &&
      rows.length <= transactionLimit + 2;
    for (const row of rows) {
      if (!valid) break;
      const nodes = Array.from(row.children).filter((cell) => cell.tagName === "TD");
      const cells = nodes.map(clean);
      if (cells.length !== 6) {
        valid = false;
        break;
      }
      const [dateText, , category, debitText, creditText, balanceText] = cells;
      const description = parted(nodes[1]);
      if (
        !dateText &&
        !debitText &&
        !creditText &&
        !category &&
        (description === "Opening Balance" || description === "Closing Balance")
      ) {
        if (!balanceText) {
          valid = false;
          break;
        }
        if (description === "Opening Balance") {
          if (openingBalanceText !== null) {
            valid = false;
            break;
          }
          openingBalanceText = balanceText;
        } else {
          if (closingBalanceText !== null) {
            valid = false;
            break;
          }
          closingBalanceText = balanceText;
        }
        continue;
      }
      if (
        transactions.length >= transactionLimit ||
        !/^\d{2}\/\d{2}\/\d{4}$/.test(dateText) ||
        !description ||
        Boolean(debitText) === Boolean(creditText) ||
        !balanceText
      ) {
        valid = false;
        break;
      }
      transactions.push({ dateText, description, category, debitText, creditText, balanceText });
    }
    if (valid && transactions.length > 0) historyState = "observed";
    else {
      transactions = [];
      openingBalanceText = null;
      closingBalanceText = null;
    }
  }
  return {
    accountKey,
    // Both observed accounts had the history tabs; a term deposit may not.
    historyTabs: document.querySelector("#transhisttabs") !== null,
    historyState,
    pendingState,
    openingBalanceText,
    closingBalanceText,
    transactions,
  };
}
