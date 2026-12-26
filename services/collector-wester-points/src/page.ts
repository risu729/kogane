// Functions executed in the provider's pages. Each is self contained: no
// import or Worker closure may be referenced, even after bundling, and none
// returns page text other than the inquiry's known labels and numbers and the
// cells of the history.

/** Checks that the page is the observed sign-in form and that nothing is typed.
 * The form itself is never submitted. */
export function loginForm(): "ready" | "challenge" | "unsupported" {
  if (location.href !== "https://auth.westjr.co.jp/web/v1/login") return "unsupported";
  if (
    Array.from(
      document.querySelectorAll(
        'iframe[title*="captcha" i], iframe[src*="captcha" i], iframe[src*="challenges.cloudflare.com"], input[autocomplete="one-time-code"]',
      ),
    ).some((element) => element.getClientRects().length)
  )
    return "challenge";
  const ids = document.querySelectorAll("#label-westerid");
  const passwords = document.querySelectorAll("#textPassword");
  const id = ids[0],
    password = passwords[0];
  if (
    ids.length !== 1 ||
    passwords.length !== 1 ||
    !(id instanceof HTMLInputElement) ||
    !(password instanceof HTMLInputElement) ||
    id.type !== "text" ||
    password.type !== "password" ||
    id.name !== "westerId" ||
    password.name !== "password" ||
    !id.getClientRects().length ||
    !password.getClientRects().length ||
    !id.form ||
    password.form !== id.form ||
    id.form.id !== "loginForm" ||
    id.value ||
    password.value
  )
    return "unsupported";
  return "ready";
}

/** Where the redirects between the three JR West hosts have settled, or
 * `false` while they have not. Only a loaded document answers. */
export function arrival(): "login" | "challenge" | "inquiry" | "error" | false {
  if (document.readyState === "loading") return false;
  if (
    Array.from(
      document.querySelectorAll(
        'iframe[title*="captcha" i], iframe[src*="captcha" i], iframe[src*="challenges.cloudflare.com"], input[autocomplete="one-time-code"]',
      ),
    ).some((element) => element.getClientRects().length) ||
    (location.origin === "https://auth.westjr.co.jp" &&
      document.querySelector("#loginForm #label-westerid") === null &&
      /認証コード|認証番号|ワンタイムパスワード|セキュリティコード|本人確認/u.test(
        document.body.innerText,
      ))
  )
    return "challenge";
  if (location.origin === "https://auth.westjr.co.jp")
    return document.querySelector("#loginForm #label-westerid") ? "login" : false;
  const headings = Array.from(document.querySelectorAll("h2")).map((element) =>
    element.innerText.replace(/\s+/gu, ""),
  );
  if (headings.length === 1 && headings[0] === "エラー") return "error";
  return location.href === "https://icoca.jr-odekake.net/pc/pointref.do" &&
    headings.length === 1 &&
    headings[0] === "WESTERポイント照会"
    ? "inquiry"
    : false;
}

/** The three balance tables, or why the page is not the observed one. Every
 * heading, table and text in the main content has to be known:
 * what is only skipped here would be missing from a run that succeeds. The
 * total's heading starts with the member's name, which never leaves the page. */
export function readInquiry(): unknown {
  const TOTAL = "様の現在のWESTERポイント";
  const LIMITED = "期間・用途限定ポイント";
  const HISTORY = "WESTERポイント履歴";
  const KNOWN = ["WESTERポイント照会", HISTORY, TOTAL, "基本ポイント", LIMITED];
  // All text outside the headings and the balance tables, without spaces.
  const TEXT =
    /^履歴を確認したい年月を選択して【検索】ボタンをクリックしてください。年\/月※\d+ページにつき最大\d+件まで表示できます。↑表の一番上へ$/u;
  const mains = document.querySelectorAll("main#contents");
  const main = mains[0];
  if (
    location.href !== "https://icoca.jr-odekake.net/pc/pointref.do" ||
    mains.length !== 1 ||
    !main
  )
    return "inquiry-unsupported";
  const titles = Array.from(main.querySelectorAll<HTMLElement>("h1, h2, h3, h4, h5, h6"));
  const headings = titles.map((title) => {
    const text = title.innerText.replace(/\s+/gu, " ").trim();
    if (text.endsWith(TOTAL) && !/\p{N}|ポイント/u.test(text.slice(0, -TOTAL.length))) return TOTAL;
    return /^WESTERポイント履歴（当月を含め過去\d+ヶ月）$/u.test(text) ? HISTORY : text;
  });
  // The month search has a table of its own, without an amount.
  const tables = Array.from(main.querySelectorAll("table")).filter(
    (table) => !table.matches(".typeB") || !table.querySelector("select#ymref"),
  );
  // A table belongs to the last heading before it.
  const owners = tables.map(
    (table) =>
      headings[
        titles.findLastIndex(
          (title) => title.compareDocumentPosition(table) & Node.DOCUMENT_POSITION_FOLLOWING,
        )
      ],
  );
  let rest = "";
  const texts = document.createTreeWalker(main, NodeFilter.SHOW_TEXT);
  while (texts.nextNode()) {
    const parent = texts.currentNode.parentElement!;
    const row = parent.closest("tr");
    if (
      !titles.some((title) => title.contains(parent)) &&
      !(row && tables.includes(row.closest("table")!)) &&
      !parent.closest("script, style, select#ymref")
    )
      rest += texts.currentNode.nodeValue!.replace(/\s+/gu, "");
  }
  // Another point type is new use of the service, not a broken page.
  if (
    headings.some((heading) => !KNOWN.includes(heading)) ||
    owners.some((owner) => !owner || !KNOWN.slice(2).includes(owner)) ||
    !TEXT.test(rest)
  )
    return "unknown-section";
  if (headings.join() !== KNOWN.join()) return "inquiry-unsupported";
  const sections = KNOWN.slice(2).map((heading) => {
    const own = tables.filter((_, index) => owners[index] === heading);
    const rows = own.flatMap((table) =>
      Array.from(table.querySelectorAll("tr")).map((row) =>
        Array.from(row.children).map((cell) =>
          (cell as HTMLElement).innerText
            .replace(/\s+/gu, " ")
            .trim()
            .replace(/^(\d+) ポイント$/u, "$1ポイント"),
        ),
      ),
    );
    return { heading, rows, observed: own.length === 1 && own[0]!.getClientRects().length > 0 };
  });
  const limited = sections[2]!.rows;
  // An amount above zero is use of the service. Another shape without one says
  // nothing about use.
  if (
    limited.flat().some((cell) => /(?:^|[^\d,.])[\d,]*[1-9][\d,]* ?(?:ポイント|P|pt)/iu.test(cell))
  )
    return "limited-points";
  if (
    limited.join("|") !== "現在のポイント合計,0ポイント" ||
    sections.some((section) => !section.observed)
  )
    return "inquiry-unsupported";
  return {
    heading: KNOWN[0],
    sections: sections.map(({ heading, rows }) => ({ heading, rows })),
  };
}

/** Asks the page for one month (`YYYYMM`) with its own search button, which opens
 * the result as a new page. The search reads only. */
export function searchMonth(month: string): "searched" | "not-offered" | "unsupported" {
  const selects = document.querySelectorAll("main#contents table.typeB select#ymref");
  const select = selects[0];
  const buttons = select?.closest("table")?.querySelectorAll('input[type="image"]');
  const button = buttons?.[0];
  if (
    !/^https:\/\/icoca\.jr-odekake\.net\/pc\/pointref(?:_search)?\.do$/u.test(location.href) ||
    selects.length !== 1 ||
    !(select instanceof HTMLSelectElement) ||
    buttons?.length !== 1 ||
    !(button instanceof HTMLInputElement) ||
    button.name !== "Select" ||
    !button.matches(".btn_submit01")
  )
    return "unsupported";
  const label = month.slice(0, 4) + "/" + month.slice(4);
  const offered = Array.from(select.options).filter(
    (option) => option.value === month && option.text.trim() === label,
  );
  if (offered.length !== 1) return "not-offered";
  select.value = month;
  // Every result has the same address, so the page left behind is marked.
  document.documentElement.dataset["searched"] = "true";
  button.click();
  return "searched";
}

/** The rows of the month the page has just searched for, or why it is not the
 * observed result. Every row is a table of its own. */
export function readHistory(month: string): string[][] | "history-unsupported" | "history-paged" {
  const HEADERS = "日付,サービス箇所,内容,ポイント数,備考,内訳";
  const text = (element: Element) => element.textContent!.replace(/\s+/gu, " ").trim();
  const mains = document.querySelectorAll("main#contents");
  const main = mains[0];
  const select = main?.querySelector("select#ymref");
  if (
    location.href !== "https://icoca.jr-odekake.net/pc/pointref_search.do" ||
    mains.length !== 1 ||
    !main ||
    // `searchMonth` was here, so this is still the page before the result.
    document.documentElement.dataset["searched"] ||
    !(select instanceof HTMLSelectElement) ||
    select.value !== month ||
    main.querySelector("table:not(.typeP, .typeB, .typeE, .typeDetail)")
  )
    return "history-unsupported";
  const tables = Array.from(main.querySelectorAll<HTMLTableElement>("table.typeE"));
  const blocks = main.querySelectorAll(".detailTableWrap");
  const empty = Array.from(main.querySelectorAll(".noData"));
  const pagers = Array.from(main.querySelectorAll("ul.prevNext"));
  if (empty.length)
    // A missing table alone does not say that the month is empty.
    return empty.length === 1 &&
      /^データが1件も検索されませんでした。(?:\(errors\.\d+\))?$/u.test(text(empty[0]!)) &&
      !tables.length &&
      !blocks.length &&
      !pagers.length
      ? []
      : "history-unsupported";
  if (!tables.length || tables.length !== blocks.length || !pagers.length)
    return "history-unsupported";
  // A second page was never seen. On the only page neither word is a control. A
  // page shows 100 rows at most, so a full one may not be the only one.
  if (
    tables.length >= 100 ||
    pagers.some(
      (pager) =>
        text(pager).replaceAll(" ", "") !== "<前へ次へ>" ||
        pager.querySelector("a, button, input, [onclick]"),
    )
  )
    return "history-paged";
  const rows: string[][] = [];
  for (const table of tables) {
    const [header, row, ...others] = Array.from(table.rows);
    const cells = Array.from(row?.cells ?? [], text);
    if (
      !header ||
      others.length ||
      Array.from(header.cells, text).join() !== HEADERS ||
      cells.length !== 6 ||
      // The last cell only opens the breakdown, which is not read.
      !/^(?:開く ?閉じる)?$/u.test(cells.pop()!)
    )
      return "history-unsupported";
    rows.push(cells);
  }
  return rows;
}
