// Functions executed in the provider's pages. Each is self contained: no
// import or Worker closure may be referenced, even after bundling, and none
// returns page text other than the inquiry's known labels and numbers.

/** Checks the sign-in form of one phase; `submit` then presses its button. */
export function loginForm(
  phase: "empty" | "identified" | "filled" | "submit",
): "ready" | "challenge" | "unsupported" {
  if (location.href !== "https://auth.westjr.co.jp/web/v1/login") return "unsupported";
  // A challenge can load after the form did, so every phase looks again.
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
    id.readOnly ||
    password.readOnly ||
    id.disabled ||
    password.disabled ||
    !id.getClientRects().length ||
    !password.getClientRects().length ||
    !id.form ||
    password.form !== id.form ||
    id.form.id !== "loginForm" ||
    id.form.method.toLowerCase() !== "post" ||
    id.form.enctype !== "application/x-www-form-urlencoded" ||
    id.form.target ||
    // The page sets the action when the button is pressed. It never leaves
    // this origin.
    new URL(id.form.action).origin !== location.origin ||
    Boolean(id.value) !== (phase !== "empty") ||
    Boolean(password.value) !== (phase === "filled" || phase === "submit")
  )
    return "unsupported";
  // The EX and JR Kyushu buttons beside it take other member numbers.
  const buttons = Array.from(id.form.querySelectorAll("button")).filter(
    (element) =>
      element.getClientRects().length && element.innerText.replace(/\s+/gu, "") === "ログイン",
  );
  const button = buttons[0];
  if (
    buttons.length !== 1 ||
    !button ||
    button.type !== "button" ||
    button.disabled ||
    button.getAttribute("onclick") !== "loginAction()"
  )
    return "unsupported";
  if (phase === "submit") button.click();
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
