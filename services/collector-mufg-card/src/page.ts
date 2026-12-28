// Functions executed in the provider's pages. Each is self contained: no
// import or Worker closure may be referenced, even after bundling. The two
// readers return the labelled cells of the projection, and nothing else but
// `outline` returns page text or a card name, a card number, the cardholder's
// name or the bank. What `outline` returns is never stored, and reaches a log
// only through `describeOutline`.
import type { Outline } from "./structure";

type Phase = "ready" | "challenge" | "unsupported";

/** The sign-in form of one phase; `submit` then presses its button. */
export function loginForm(phase: "empty" | "identified" | "filled" | "submit"): Phase {
  if (location.href !== "https://www2.cr.mufg.jp/newsplus/?cardBrand=0011") return "unsupported";
  // A challenge can load after the form did, so every phase looks again.
  if (
    Array.from(
      document.querySelectorAll(
        'iframe[title*="captcha" i], iframe[src*="captcha" i], iframe[src*="challenges.cloudflare.com"], input[autocomplete="one-time-code"]',
      ),
    ).some((element) => element.getClientRects().length)
  )
    return "challenge";
  const forms = document.querySelectorAll("form#loginFormNavi");
  const form = forms[0];
  if (forms.length !== 1 || !(form instanceof HTMLFormElement)) return "unsupported";
  const id = form.elements.namedItem("webId");
  const password = form.elements.namedItem("webPassword");
  const brand = form.elements.namedItem("cardBrand");
  const button = document.querySelector("#submit1");
  const dialog = document.querySelector("#addAuthPU");
  if (
    !(id instanceof HTMLInputElement) ||
    !(password instanceof HTMLInputElement) ||
    !(brand instanceof HTMLInputElement) ||
    !(button instanceof HTMLInputElement) ||
    id.type !== "text" ||
    password.type !== "password" ||
    brand.value !== "0011" ||
    [id, password, button].some(
      (element) =>
        element.disabled ||
        element.readOnly ||
        element.form !== form ||
        !element.getClientRects().length,
    ) ||
    form.method !== "post" ||
    form.target ||
    form.action !== "https://www2.cr.mufg.jp/newsplus/loginaction.html" ||
    button.type !== "submit" ||
    button.value !== "ログイン" ||
    document.querySelector("base") ||
    ["formaction", "formmethod", "formtarget"].some((name) => button.hasAttribute(name)) ||
    // Its handler asks for the further fact. Without it the button would post
    // the form directly, a sign-in that was never observed.
    !button.classList.contains("addAuthPU") ||
    !dialog ||
    dialog.getClientRects().length ||
    Boolean(id.value) !== (phase !== "empty") ||
    Boolean(password.value) !== (phase === "filled" || phase === "submit")
  )
    return "unsupported";
  if (phase === "submit") button.click();
  return "ready";
}

/** The dialog that asks for one more fact. `choose` selects the phone digits
 * instead of the birth month, `submit` presses its button. */
export function factForm(phase: "choose" | "chosen" | "filled" | "submit"): Phase {
  if (location.href !== "https://www2.cr.mufg.jp/newsplus/?cardBrand=0011") return "unsupported";
  if (
    Array.from(
      document.querySelectorAll(
        'iframe[title*="captcha" i], iframe[src*="captcha" i], iframe[src*="challenges.cloudflare.com"], input[autocomplete="one-time-code"]',
      ),
    ).some((element) => element.getClientRects().length)
  )
    return "challenge";
  const dialog = document.querySelector<HTMLElement>("#addAuthPU");
  const form = document.querySelector("#addAuthPU form#loginFormNaviPU");
  const radio = document.querySelector("#addAuthSelect1");
  const phone = document.querySelector("#webPhoneNum");
  const birth = document.querySelector("#webBirthDay");
  const button = document.querySelector("#addAuthPU #submit");
  if (
    !dialog ||
    !(form instanceof HTMLFormElement) ||
    !(radio instanceof HTMLInputElement) ||
    !(phone instanceof HTMLInputElement) ||
    !(birth instanceof HTMLInputElement) ||
    !(button instanceof HTMLInputElement) ||
    dialog.querySelector("h2")?.innerText.trim() !== "追加確認項目の入力" ||
    form.method !== "post" ||
    form.target ||
    form.action !== "https://www2.cr.mufg.jp/newsplus/loginaction.html" ||
    [radio, phone, birth, button].some((element) => element.form !== form) ||
    [radio, phone, button].some((element) => !element.getClientRects().length) ||
    radio.type !== "radio" ||
    radio.value !== "3" ||
    radio.disabled ||
    radio.parentElement?.innerText.replace(/\s+/gu, "") !== "電話番号下4桁" ||
    phone.maxLength !== 4 ||
    phone.readOnly ||
    birth.value ||
    button.type !== "submit" ||
    button.value !== "ログイン" ||
    button.disabled ||
    !button.classList.contains("addAuthLogin") ||
    document.querySelector("base") ||
    ["formaction", "formmethod", "formtarget"].some((name) => button.hasAttribute(name)) ||
    phone.value.length !== (phase === "filled" || phase === "submit" ? 4 : 0) ||
    (phase !== "choose" && (!radio.checked || phone.disabled))
  )
    return "unsupported";
  if (phase === "choose") radio.click();
  if (phase === "submit") button.click();
  return "ready";
}

/** What the page shows after a press of either button, or `false` while it
 * shows nothing new. `fact` is the dialog, `member` the signed-in page. */
export function signInState(
  waitingFor: "fact" | "member",
): "fact" | "member" | "rejected" | "challenge" | false {
  if (document.readyState === "loading" || !document.body) return false;
  if (
    Array.from(
      document.querySelectorAll(
        'iframe[title*="captcha" i], iframe[src*="captcha" i], iframe[src*="challenges.cloudflare.com"], input[autocomplete="one-time-code"]',
      ),
    ).some((element) => element.getClientRects().length)
  )
    return "challenge";
  // The page writes the provider's reason into one of these and shows it.
  const reason = Array.from(
    document.querySelectorAll<HTMLElement>("#errMsgText, #errorText1, #errorText2"),
  )
    .filter((element) => element.getClientRects().length)
    .map((element) => element.innerText.trim())
    .join("");
  const asked = /認証コード|認証番号|ワンタイムパスワード|セキュリティコード|本人確認/u.test(
    reason + (document.querySelector("#loginFormNavi") ? "" : document.body.innerText),
  );
  if (reason) return asked ? "challenge" : "rejected";
  if (waitingFor === "fact")
    return document.querySelector("#addAuthPU")?.getClientRects().length ? "fact" : false;
  if (location.origin !== "https://www2.cr.mufg.jp") return false;
  if (
    !document.querySelector("#loginFormNavi") &&
    Array.from(document.querySelectorAll("a")).some(
      (link) =>
        link.innerText.trim() === "ログアウト" &&
        link.pathname === "/newsplus/logout.html" &&
        link.getClientRects().length,
    )
  )
    return "member";
  return asked ? "challenge" : false;
}

/** Whether a page that was not the expected one asks for a verification. */
export function asksForCode(): boolean {
  return (
    Array.from(
      document.querySelectorAll(
        'iframe[title*="captcha" i], iframe[src*="captcha" i], iframe[src*="challenges.cloudflare.com"], input[autocomplete="one-time-code"]',
      ),
    ).some((element) => element.getClientRects().length) ||
    /認証コード|認証番号|ワンタイムパスワード|セキュリティコード|本人確認/u.test(
      document.body.innerText,
    )
  );
}

/** Whether the page is the provider's own notice that its protection cut the
 * connection. Seen after a correct answer to the dialog, in place of the member
 * page. The words between the known ones were not logged. */
export function cutsConnection(): boolean {
  return /不正[^。\n]*検知[^。\n]*通信[^。\n]*遮断しました/u.test(document.body.innerText);
}

/** The inquiry's address, from the member page's own link, or null. */
export function inquiryLink(): string | null {
  const links = Array.from(document.querySelectorAll("a")).filter(
    (link) =>
      link.innerText.trim() === "ご請求額・利用明細照会" &&
      link.origin === "https://www2.cr.mufg.jp" &&
      link.pathname === "/newsplus/seamless_login.html",
  );
  const address = "https://www2.cr.mufg.jp/newsplus/seamless_login.html?siteCd=0002";
  return links.length > 0 && links.every((link) => link.href === address) ? address : null;
}

/** Which inquiry page has loaded, or `false` while none has. */
export function inquiryState(): "overview" | "detail" | "empty" | "challenge" | "error" | false {
  if (document.readyState === "loading" || !document.body) return false;
  if (
    Array.from(
      document.querySelectorAll(
        'iframe[title*="captcha" i], iframe[src*="captcha" i], iframe[src*="challenges.cloudflare.com"], input[autocomplete="one-time-code"]',
      ),
    ).some((element) => element.getClientRects().length)
  )
    return "challenge";
  const inquiry = location.origin === "https://www2.mufgcard.com";
  const overview = inquiry && location.pathname === "/inet/dy/meisaisyokai/index.html";
  const detail = inquiry && location.pathname === "/inet/dy/meisaisyokai/detail.html";
  const heading = document.querySelector<HTMLElement>("h1.h1")?.innerText.replace(/\s+/gu, "");
  if (overview && heading === "請求額・利用明細照会") return "overview";
  if (detail && heading?.startsWith("ご利用明細の照会(")) return "detail";
  if (
    detail &&
    heading === "請求額・利用明細照会" &&
    Array.from(document.querySelectorAll<HTMLElement>(".box-red")).some((box) =>
      /^\d{4}年\d{1,2}月のご請求はございません。$/u.test(box.innerText.replace(/\s+/gu, "")),
    )
  )
    return "empty";
  // No page of the inquiry: it may ask for a code in words only, on either host.
  if (
    /認証コード|認証番号|ワンタイムパスワード|セキュリティコード|本人確認/u.test(
      document.body.innerText,
    )
  )
    return "challenge";
  return overview || detail ? "error" : false;
}

/** The overview without its card table, and whether `楽Ｐａｙ` is registered. */
export function readOverview(): unknown {
  // Method syntax keeps the serialized function independent of the bundler's
  // Worker-only helper for retaining local function names.
  const { unsupported, text, cell, tablesWith, points } = {
    unsupported(part: string): never {
      throw new Error("mufg-card-unsupported-" + part);
    },
    text(element: Element | null | undefined): string {
      if (!(element instanceof HTMLElement)) return unsupported("text");
      return element.innerText.replace(/\s+/gu, " ").trim();
    },
    /** A cell repeats its column's label for phones; the value is its one `dd`. */
    cell(element: Element | undefined): string {
      if (!element) return unsupported("cell");
      const values = element.querySelectorAll("dd");
      if (values.length > 1) unsupported("cell");
      return text(values[0] ?? element);
    },
    tablesWith(...labels: string[]): HTMLTableElement[] {
      return Array.from(document.querySelectorAll("table")).filter((table) => {
        const heads = Array.from(table.querySelectorAll("th")).map((head) => text(head));
        return labels.every((label) => heads.includes(label));
      });
    },
    /** The page of a card without this provider's points names neither the
     * balance nor the point pages. One that names either has them elsewhere. */
    points(): string[] | null {
      const tables = tablesWith("交換可能ポイント");
      const shown = [
        text(document.querySelector("body")),
        ...Array.from(document.querySelectorAll("img"))
          .filter((image) => image.getClientRects().length)
          .map((image) => image.alt),
      ].map((said) => said.replace(/\s+/gu, ""));
      if (
        !tables.length &&
        !shown.some((said) => said.includes("交換可能ポイント") || said.includes("ポイント照会"))
      )
        return null;
      const rows = tables.flatMap((table) =>
        Array.from(table.rows).filter((row) => row.getClientRects().length),
      );
      if (tables.length !== 1 || rows.length !== 1) return unsupported("points");
      return [text(rows[0]!.cells[0]), cell(rows[0]!.cells[1])];
    },
  };
  // One login has one card. A selector or a second card would need a binding.
  const cards = Array.from(document.querySelectorAll("table")).filter((table) =>
    Array.from(table.rows).some((row) => text(row.cells[0]) === "カード番号"),
  );
  if (
    cards.length !== 1 ||
    cards[0]!.rows.length !== 2 ||
    text(cards[0]!.rows[0]!.cells[0]) !== "カード名称" ||
    cards[0]!.querySelector("select, input, button")
  )
    unsupported("card");
  const [bills, another] = tablesWith("お支払日", "お支払合計額", "お支払方法");
  if (!bills || another) return unsupported("bills");
  const [head, ...rows] = Array.from(bills.rows);
  if (!head || rows.length !== 2 || rows.some((row) => row.cells.length !== 5))
    unsupported("bills");
  const sections = Array.from(document.querySelectorAll("h2")).filter(
    (title) => title.compareDocumentPosition(bills) & Node.DOCUMENT_POSITION_FOLLOWING,
  );
  const plans = Array.from(document.querySelectorAll("th")).filter(
    (label) => text(label) === "登録型リボ「楽Ｐａｙ」",
  );
  const value = plans.length === 1 ? plans[0]!.nextElementSibling : null;
  // Only a check depends on it, so a moved cell must not fail the overview.
  const plan = value ? text(value) : "";
  return {
    view: {
      heading: text(document.querySelector("h1.h1")),
      section: text(sections.at(-1)),
      headers: Array.from(head!.cells).map((label) => text(label)),
      bills: rows.map((row) => [text(row.cells[0]), cell(row.cells[1]), cell(row.cells[2])]),
      points: points(),
    },
    revolving:
      plan === "未登録"
        ? "unused"
        : /^登録(?:済|済み|中|あり)$/u.test(plan)
          ? "in_use"
          : "unreadable",
  };
}

/** Presses the usage link of the `確定分` bill. */
export function openConfirmedBill(): boolean {
  const rows = Array.from(document.querySelectorAll("tr")).filter(
    (row) => row.cells.length === 5 && row.cells[0]?.innerText.trim() === "確定分",
  );
  const links = rows.length === 1 ? rows[0]!.querySelectorAll("a") : [];
  const link = links[0];
  if (
    links.length !== 1 ||
    !link ||
    link.textContent?.trim() !== "ご利用明細" ||
    link.origin !== "https://www2.mufgcard.com" ||
    link.pathname !== "/inet/dy/meisaisyokai/detail.html" ||
    link.target
  )
    return false;
  link.click();
  return true;
}

/** The month selector of a detail page: its months, and which is selected.
 * With `month` it selects that month and presses `照会`. */
export function monthForm(month: string | null): { months: string[]; selected: string } | null {
  const forms = Array.from(document.forms).filter(
    (form) => form.elements.namedItem("selectdt") instanceof HTMLSelectElement,
  );
  const form = forms[0];
  const select = form?.elements.namedItem("selectdt");
  if (
    forms.length !== 1 ||
    !form ||
    !(select instanceof HTMLSelectElement) ||
    form.method !== "post" ||
    form.target ||
    form.action !== "https://www2.mufgcard.com/inet/dy/meisaisyokai/detail.html" ||
    select.multiple ||
    select.disabled ||
    !select.options.length
  )
    return null;
  const months = Array.from(select.options).map((option) => {
    const value = /^(\d{4})(0[1-9]|1[0-2])$/u.exec(option.value);
    return value && option.text.trim() === `${value[1]}年${Number(value[2])}月`
      ? `${value[1]}-${value[2]}`
      : "";
  });
  // Newest first, without a gap a caller would take for a month without a bill.
  if (
    months.some((value, index) => {
      if (!value) return true;
      const next = months[index + 1];
      const at = Number(value.slice(0, 4)) * 12 + Number(value.slice(5));
      return next ? at - Number(next.slice(0, 4)) * 12 - Number(next.slice(5)) !== 1 : false;
    })
  )
    return null;
  if (month !== null) {
    const buttons = Array.from(form.querySelectorAll("input")).filter(
      (input) => input.type === "submit",
    );
    if (buttons.length !== 1 || buttons[0]!.value !== "照会" || !months.includes(month))
      return null;
    select.selectedIndex = months.indexOf(month);
    buttons[0]!.click();
  }
  const selected = months[select.selectedIndex];
  return selected ? { months, selected } : null;
}

/** Whether the unconfirmed month shows use: the page says there is no bill,
 * or it has a usage table with a dated line. */
export function unconfirmedUse(month: string): "unused" | "in_use" | "unreadable" {
  const [year, number] = month.split("-");
  if (
    Array.from(document.querySelectorAll<HTMLElement>(".box-red")).some((box) => {
      const said = /^(\d{4})年(\d{1,2})月のご請求はございません。$/u.exec(
        box.innerText.replace(/\s+/gu, ""),
      );
      return said?.[1] === year && Number(said?.[2]) === Number(number);
    })
  )
    return "unused";
  return Array.from(document.querySelectorAll("table")).some(
    (table) =>
      Array.from(table.rows[0]?.cells ?? [])
        .slice(0, 2)
        .some((label) => label.tagName === "TH" && label.innerText.trim() === "ご利用日") &&
      Array.from(table.querySelectorAll("td")).some((value) =>
        /^\d{4}\/\d{1,2}\/\d{1,2}$/u.test(value.innerText.trim()),
      ),
  )
    ? "in_use"
    : "unreadable";
}

/** One confirmed month: the usage table without its cardholder line, the card
 * of each line and the line that adds them up, the billed total, and whether
 * another payment method than `通常払い` is billed. */
export function readMonth(month: string): unknown {
  const { unsupported, text, cell, first } = {
    unsupported(part: string): never {
      throw new Error("mufg-card-unsupported-" + part);
    },
    text(element: Element | null | undefined): string {
      if (!(element instanceof HTMLElement)) return unsupported("text");
      return element.innerText.replace(/\s+/gu, " ").trim();
    },
    /** The shown `dd` of a cell with phone labels, or the cell itself. */
    cell(element: Element | undefined): string {
      if (!element) return unsupported("cell");
      const values = Array.from(element.querySelectorAll("dd"));
      if (!values.length) return text(element);
      const shown = values.filter((value) => !value.classList.contains("sp"));
      // Text only a phone would show is not dropped without a word.
      if (
        shown.length !== 1 ||
        values.some((value) => value !== shown[0] && value.textContent?.trim())
      )
        unsupported("cell");
      return text(shown[0]);
    },
    first(...labels: string[]): HTMLTableElement {
      const found = Array.from(document.querySelectorAll("table")).filter(
        (table) => table.rows[0] && labels.includes(text(table.rows[0].cells[0])),
      );
      return found.length === 1 ? found[0]! : unsupported("table");
    },
  };
  const [year, number] = month.split("-");
  if (
    Array.from(document.querySelectorAll<HTMLElement>(".box-red")).some((box) => {
      const said = /^(\d{4})年(\d{1,2})月のご請求はございません。$/u.exec(
        box.innerText.replace(/\s+/gu, ""),
      );
      return said?.[1] === year && Number(said?.[2]) === Number(number);
    })
  )
    return { state: "empty" };
  if (
    Array.from(document.querySelectorAll<HTMLElement>("a, button")).some(
      (link) =>
        link.getClientRects().length &&
        /^(?:次へ|次の\d+件|次のページ|もっと見る|続きを見る|さらに表示)$/u.test(
          link.innerText.trim(),
        ),
    )
  )
    unsupported("paging");
  const payment = first("お支払日");
  if (payment.rows.length !== 1 || payment.rows[0]!.cells.length !== 2) unsupported("payment");
  const totals = Array.from(first("当月お支払合計額").rows).filter(
    (row) => text(row.cells[0]) === "当月ご請求額",
  );
  const total =
    totals.length === 1
      ? /^(-?(?:\d{1,3}(?:,\d{3})*|\d+))円$/u.exec(text(totals[0]!.cells[1]))
      : null;
  if (!total) return unsupported("total");

  const usage = first("ご利用日", "ご利用者");
  // One card's table starts with the card of each line, has no payment count and
  // ends with a line that adds the others up.
  const summed = text(usage.rows[0]!.cells[0]) === "ご利用者";
  const width = summed ? 5 : 6;
  const place = summed ? 2 : 1;
  const sections = Array.from(document.querySelectorAll("h2")).filter(
    (title) =>
      title.getClientRects().length &&
      title.compareDocumentPosition(usage) & Node.DOCUMENT_POSITION_FOLLOWING,
  );
  const heads = Array.from(usage.tHead?.rows ?? []);
  const lines = Array.from(usage.tBodies).flatMap((body) => Array.from(body.rows));
  let [user, sum] = ["", 0n];
  const rows = lines.flatMap((line, index) => {
    const cells = Array.from(line.cells);
    const values = cells.map((value) => cell(value));
    // The first line names the cardholder and says nothing else. A second one
    // would split the bill by person, which no projection expresses yet.
    if (
      index === 0 &&
      cells.length === width &&
      values[place] &&
      values.every((value, column) => column === place || !value)
    )
      return [];
    // The notes span the overseas columns. Lines with these on their own were
    // not seen.
    if (
      cells.length !== width ||
      cells[width - 1]!.colSpan !== 3 ||
      cells.slice(0, -1).some((value) => value.colSpan !== 1) ||
      cells.some((value) => value.rowSpan !== 1)
    )
      return unsupported("line");
    if (!summed) return values[0] ? [[...values, "", "", "", ""]] : unsupported("line");
    const amount = /^-?(?:\d{1,3}(?:,\d{3})*|\d+)$/u.test(values[3]!)
      ? BigInt(values[3]!.replaceAll(",", ""))
      : unsupported("amount");
    if (index === lines.length - 1 && !values[0] && !values[1]) {
      if (!/^[^\p{L}\p{N}]*通常払い ?ご利用 ?合計[^\p{L}\p{N}]*$/u.test(values[2]!))
        unsupported("sum");
      // Its note is not read. A number there could be a part of the bill.
      if (/\p{N}/u.test(values[4]!)) unsupported("remark");
      if (amount !== sum) unsupported("difference");
      return [];
    }
    // The end of the card's number. Another one would split the bill by person.
    user ||= values[0]!;
    if (!values[0] || !values[1] || values[0] !== user) unsupported("line");
    sum += amount;
    return [[...values.slice(1), "", "", "", ""]];
  });
  if (rows.length !== lines.length - (summed ? 2 : 1)) unsupported("holder");

  const { methods } = {
    /** Every other method's row has neither a name nor an amount when unused. */
    methods(): "unused" | "in_use" | "unreadable" {
      try {
        const tables = Array.from(document.querySelectorAll("table")).filter(
          (table) => table.rows[0] && text(table.rows[0].cells[0]) === "ご利用区分",
        );
        const [ordinary, ...others] =
          tables.length === 1 ? Array.from(tables[0]!.tBodies[0]!.rows) : [];
        if (!ordinary || text(ordinary.cells[0]) !== "通常払い" || !others.length)
          return "unreadable";
        const filled = others.some((row) =>
          Array.from(row.cells).some(
            (value, column) =>
              !value.classList.contains("sp-inline-table-wrapper") &&
              Boolean(column === 0 ? text(value) : cell(value)),
          ),
        );
        return filled ? "in_use" : "unused";
      } catch {
        return "unreadable";
      }
    },
  };
  return {
    state: "bill",
    total: total[1]!.replaceAll(",", ""),
    otherMethods: methods(),
    view: {
      heading: text(document.querySelector("h1.h1")),
      payment: Array.from(payment.rows[0]!.cells).map((value) => text(value)),
      section: text(sections.at(-1)),
      headers: heads.map((row, index) =>
        Array.from(row.cells)
          .slice(summed && index === 0 ? 1 : 0)
          .map((label) => text(label)),
      ),
      rows,
    },
  };
}

/** What a page that was not understood is made of (ADR 0148). The texts are the
 * page's own: only `describeOutline` may turn them into a log line. */
export function outline(): Outline {
  /** What makes a cell a part of the page and not only a value. */
  const parts = "table, form, h1, h2, h3, h4";
  // Method syntax for the reason given in `readOverview`.
  const { text, said, level, shown, every, spoken, address, values } = {
    text(from: string | null | undefined): string {
      return (from ?? "").replace(/\s+/gu, " ").trim().slice(0, 300);
    },
    /** An element that is not shown would give its scripts as its text. */
    said(element: HTMLElement): string {
      if (element.getClientRects().length || !element.querySelector("script, style"))
        return element.innerText;
      const copy = element.cloneNode(true) as HTMLElement;
      for (const code of Array.from(copy.querySelectorAll("script, style"))) code.remove();
      return copy.textContent ?? "";
    },
    /** The level of a heading, or its kind, and its first class. */
    level(element: Element): [number | string, string] {
      const name = element.tagName.toLowerCase();
      const [first = ""] = element.classList;
      return [
        /^h[1-4]$/u.test(name) ? Number(name[1]) : name,
        /^[a-z][\w-]*$/iu.test(first) ? first : "",
      ];
    },
    shown(element: Element): boolean {
      return element.getClientRects().length > 0;
    },
    every(selector: string): HTMLElement[] {
      return Array.from(document.querySelectorAll<HTMLElement>(selector)).filter((element) =>
        shown(element),
      );
    },
    spoken(element: HTMLElement): string {
      return text(said(element) || element.querySelector("img")?.alt);
    },
    address(from: string | null): string {
      try {
        if (!from) return "";
        const url = new URL(from, document.baseURI);
        // Another scheme, such as `javascript:`, can carry what the page shows.
        return /^https?:$/u.test(url.protocol) ? url.href : url.protocol;
      } catch {
        return "";
      }
    },
    /** Each `dd` with the `dt` before it. */
    values(elements: HTMLElement[]): [string | null, string][] {
      return elements.map((element) => {
        let term = element.previousElementSibling;
        while (term?.tagName === "DD") term = term.previousElementSibling;
        return [term?.tagName === "DT" ? text(term.textContent) : null, text(said(element))];
      });
    },
  };
  const forms = Array.from(document.querySelectorAll("form"));
  // The tables below tell what a cell holds.
  const cells = every("td, th").filter((cell) => !cell.querySelector(parts));
  const outside = (element: Element) => !cells.some((cell) => cell.contains(element));
  // A page's text also has the options of its lists, which can be the cards.
  const elsewhere = new Set([
    ...cells.flatMap((cell) => cell.innerText.split(/[\n\t]/u)),
    ...Array.from(document.querySelectorAll("option"), (option) => option.text),
  ]);
  // What the Worker does with the rows takes the square of their number.
  let left = 500;
  return {
    title: text(document.querySelector("title")?.textContent),
    headings: every("h1, h2, h3, h4, legend, caption")
      .slice(0, 40)
      .map((element) => [...level(element), spoken(element)]),
    lines: (document.querySelector("body")?.innerText ?? "")
      .split(/[\n\t]/u)
      .filter((line) => line.trim() && !elsewhere.has(line))
      .slice(0, 300)
      .map((line) => text(line)),
    listed: values(
      every("dd")
        .filter((element) => outside(element))
        .slice(0, 300),
    ),
    links: every("a[href]")
      .slice(0, 300)
      .map((link) => [outside(link) ? spoken(link) : "", address(link.getAttribute("href"))]),
    frames: every("iframe").map((frame) => address(frame.getAttribute("src"))),
    // Read through attributes: a control's name can hide a property of its form.
    forms: forms.map((form) => [
      form.getAttribute("id") ?? form.getAttribute("name") ?? "",
      /^(?:get|post)$/iu.exec(form.getAttribute("method") ?? "")?.[0] ?? "",
      address(form.getAttribute("action")),
    ]),
    controls: Array.from(
      document.querySelectorAll<HTMLInputElement | HTMLButtonElement>(
        "input, select, textarea, button",
      ),
    )
      .slice(0, 80)
      .map((control) => [
        control.form ? forms.indexOf(control.form) : -1,
        control.getAttribute("name") ?? control.getAttribute("id") ?? "",
        control.type,
        shown(control) ? "shown" : "hidden",
        !outside(control)
          ? ""
          : control.tagName === "BUTTON"
            ? spoken(control)
            : ["submit", "button", "image"].includes(control.type)
              ? text(control.getAttribute("value") ?? control.getAttribute("alt"))
              : "",
      ]),
    tables: Array.from(document.querySelectorAll("table"))
      .slice(0, 30)
      .map((table) => {
        const taken = Array.from(table.rows).slice(0, left);
        left -= taken.length;
        return {
          head: table.tHead?.rows.length ?? 0,
          bodies: table.tBodies.length,
          more: table.rows.length - taken.length,
          rows: taken.map((row) => ({
            shown: shown(row),
            cells: Array.from(row.cells, (cell) => {
              const described = Array.from(cell.querySelectorAll<HTMLElement>("dd"));
              const controls = Array.from(
                cell.querySelectorAll("a, input, select, button, img"),
                (element) => element.tagName.toLowerCase(),
              );
              return {
                head: cell.tagName === "TH",
                values: described.length
                  ? values(described)
                  : [[null, spoken(cell)] as [string | null, string]],
                parts: cell.querySelector(parts) !== null,
                colSpan: cell.colSpan,
                rowSpan: cell.rowSpan,
                controls: [...new Set(controls)],
              };
            }),
          })),
        };
      }),
  };
}
