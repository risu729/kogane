// Functions executed in the provider's pages. Each is self contained: no
// import or Worker closure may be referenced, even after bundling, and none
// returns page text other than the inquiry's known labels and numbers.

/** Checks the sign-in form of one phase; `submit` then presses its button. */
export function loginForm(
  phase: "empty" | "identified" | "filled" | "submit",
): "ready" | "unsupported" {
  if (location.href !== "https://auth.westjr.co.jp/web/v1/login") return "unsupported";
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
      document.querySelectorAll('iframe[title*="captcha" i], input[autocomplete="one-time-code"]'),
    ).some((element) => element.getClientRects().length) ||
    (location.origin === "https://auth.westjr.co.jp" &&
      document.querySelector("#loginForm") === null &&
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

/** The three balance tables, or why they are not the observed ones. The first
 * heading starts with the member's name, which never leaves the page. */
export function readInquiry(): unknown {
  const TOTAL = "様の現在のWESTERポイント";
  const LIMITED = "期間・用途限定ポイント";
  const main = document.querySelectorAll("main#contents");
  const boxes = Array.from(document.querySelectorAll("main#contents div.content")).filter(
    (element) => element.querySelector("table.typeP"),
  );
  const box = boxes[0];
  if (
    location.href !== "https://icoca.jr-odekake.net/pc/pointref.do" ||
    main.length !== 1 ||
    boxes.length !== 1 ||
    !box
  )
    return "inquiry-unsupported";
  const titles = Array.from(box.querySelectorAll("h3"));
  const sections = titles.map((title) => {
    const text = title.innerText.replace(/\s+/gu, " ").trim();
    // A table belongs to the last heading before it.
    const tables = Array.from(box.querySelectorAll("table.typeP")).filter(
      (table) =>
        titles.findLast(
          (other) => other.compareDocumentPosition(table) & Node.DOCUMENT_POSITION_FOLLOWING,
        ) === title,
    );
    return { heading: text.endsWith(TOTAL) ? TOTAL : text, tables };
  });
  const headings = sections.map((section) => section.heading);
  // Another point type is new use of the service, not a broken page. The
  // word also covers a notice outside the known headings.
  if (
    headings.some((heading) => ![TOTAL, "基本ポイント", LIMITED].includes(heading)) ||
    (box as HTMLElement).innerText.includes("チャージ専用")
  )
    return "unknown-section";
  if (headings.join() !== [TOTAL, "基本ポイント", LIMITED].join()) return "inquiry-unsupported";
  const read = sections.map((section) => {
    const table = section.tables[0];
    if (section.tables.length !== 1 || !table?.getClientRects().length) return null;
    const rows = Array.from(table.querySelectorAll("tr")).map((row) =>
      Array.from(row.children).map((cell) =>
        (cell as HTMLElement).innerText
          .replace(/\s+/gu, " ")
          .trim()
          .replace(/^(\d+) ポイント$/u, "$1ポイント"),
      ),
    );
    return { heading: section.heading, rows };
  });
  if (read.some((section) => section === null)) return "inquiry-unsupported";
  const limited = read[2]!.rows;
  if (limited.length !== 1 || (limited[0]?.[1] && limited[0][1] !== "0ポイント"))
    return "limited-points";
  return { heading: "WESTERポイント照会", sections: read };
}
