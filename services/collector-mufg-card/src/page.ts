// Functions executed in the provider's pages. Each is self contained: no
// import or Worker closure may be referenced, even after bundling. The two
// readers return the labelled cells of the projection, and `outline` returns
// known words and addresses. Nothing else returns page text, and no function
// returns a card name, a card number, the cardholder's name or the bank.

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
      table.querySelector("th")?.innerText.trim() === "ご利用日" &&
      Array.from(table.querySelectorAll("td")).some((value) =>
        /^\d{4}\/\d{1,2}\/\d{1,2}$/u.test(value.innerText.trim()),
      ),
  )
    ? "in_use"
    : "unreadable";
}

/** One confirmed month: the usage table without its cardholder line, the
 * billed total, and whether another payment method than `通常払い` is billed. */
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
    first(label: string): HTMLTableElement {
      const found = Array.from(document.querySelectorAll("table")).filter(
        (table) => table.rows[0] && text(table.rows[0].cells[0]) === label,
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

  const usage = first("ご利用日");
  const sections = Array.from(document.querySelectorAll("h2")).filter(
    (title) =>
      title.getClientRects().length &&
      title.compareDocumentPosition(usage) & Node.DOCUMENT_POSITION_FOLLOWING,
  );
  const heads = Array.from(usage.tHead?.rows ?? []);
  const lines = Array.from(usage.tBodies).flatMap((body) => Array.from(body.rows));
  const rows = lines.flatMap((line, index) => {
    const cells = Array.from(line.cells);
    const values = cells.map((value) => cell(value));
    // The first line names the cardholder and says nothing else. A second one
    // would split the bill by person, which no projection expresses yet.
    if (
      index === 0 &&
      cells.length === 6 &&
      values[1] &&
      values.every((value, column) => column === 1 || !value)
    )
      return [];
    // Six cells when the notes span the overseas columns, nine when not: only
    // the first was seen.
    if (
      !values[0] ||
      cells.length !== 6 ||
      cells[5]!.colSpan !== 3 ||
      cells.slice(0, 5).some((value) => value.colSpan !== 1) ||
      cells.some((value) => value.rowSpan !== 1)
    )
      return unsupported("line");
    return [[...values, "", "", "", ""]];
  });
  if (rows.length !== lines.length - 1) unsupported("holder");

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
      headers: heads.map((row) => Array.from(row.cells).map((label) => text(label))),
      rows,
    },
  };
}

/** What a page that was not understood is made of (ADR 0148, amendment
 * 2026-12-26). Text leaves the page only as words of the fixed list below, which
 * are words of the provider's own pages. Everything else becomes `x`, and a
 * number `#` (`＃` in full-width digits), however long it is. Attribute names and
 * addresses are left to the Worker's redaction. */
export function outline(): unknown {
  const words = `
    My Digital Connect|ログインID|ログイン|ログアウト|パスワード|パスキー|暗証番号|認証番号|認証コード
    |ワンタイム|セキュリティ|本人確認|本人認証|認証|会員番号|会員情報|会員規約|会員|客さま情報|客さま
    |客|メールアドレス|メール|電話番号|携帯電話|携帯|自宅|勤務先|住所|氏名|名前|生年月日|職業|年収|国籍|在留期間
    |在留カード|在留|取引目的|取引|利用目的|目的|法令|法律|犯罪収益|マイナンバー|本人|家族|届出|届け出|申告|回答
    |知らせ|重要|案内|願い|注意|規約|特約|改定|改訂|同意|承諾|確認事項|確認|登録情報|登録型リボ|楽Ｐａｙ
    |未登録|登録済み|登録済|登録|変更|更新|設定|選択|入力|送信|申込|手続き|手続|サービス|利用|停止|制限|再開|終了
    |開始|予定|期間|期限|期日|有効期限|締切日|切替|切り替え|統合|移行|カード名称|カード番号|カード発行会社|カード
    |ブランド|名称|番号|一覧|請求額|請求明細|請求月|請求|利用明細|明細|照会|支払日|支払方法|支払回数|支払合計額|支払額
    |支払い|支払|口座振替|口座|銀行|金融機関|振替|合計額|合計|金額|残高|元金|前月|当月|翌月|今月|事前|総額
    |ポイント|グローバル|交換可能|交換|獲得|有効|未確定分|未確定|確定分|確定|過去|通常払い|回払い|分割払い|分割|リボ払い|リボ
    |ボーナス|一括|ショッピング|キャッシング|限度額|可能額|可能|利用日|利用店名|利用区分|利用金額|区分|摘要|何回目|回目
    |海外|現地通貨額|現地|通貨名称|通貨|換算レート|換算|都市名|年会費|手数料|返品|返金|取消|訂正|調整|月分|ダウンロード
    |エラー|通信|発生|システム|メンテナンス|時間|混雑|しばらく|もう一度|やり直し|最初|不正|異常|無効|該当|存在|見つかりません
    |ございません|ありません|できません|してください|ください|いたします|しました|しております|されています|について|および|または
    |次へ進む|次へ|進む|戻る|後で|あとで|今すぐ|スキップ|閉じる|詳細|こちら|トップページ|トップ|ページ|画面|メニュー|はい|いいえ
    |表示しない|表示|もっと見る|続きを見る|パソコン|スマートフォン|アプリ|よくあるご質問|問い合わせ|キャンペーン|未読|既読`
    .split("|")
    .map((word) => word.trim());
  // What an error page may say. They are used for the title of any page and for
  // the lines of a page without table cells, because a shop can have such a name.
  const faults =
    `アクセス|操作|処理|リクエスト|検知|検出|遮断|切断|中断|拒否|失敗|疑い|可能性|判断|恐れ|再度|改めて
    |お手数|申し訳|環境|ブラウザ|セッション|タイムアウト|二重|ボタン|リンク|クリック|管理者|連絡`
      .split("|")
      .map((word) => word.trim());
  // In a cell that is no label, only what tells one kind of line from another.
  const kinds =
    "年会費|手数料|返品|返金|取消|訂正|調整|海外|現地|換算|キャッシング|回払い|分割|リボ|ボーナス|一括|月分|ポイント";
  const [wide, labels, narrow] = [[...words, ...faults], words, kinds.split("|")].map(
    (known) =>
      new RegExp(
        `([おご]?(?:${[...known].sort((a, b) => b.length - a.length).join("|")}))|([0-9][0-9,.]*)|([０-９][０-９，．]*)|((?<=[0-9０-９（(])[年月日時分円回件枚桁])|([ /／・,，.．:：()（）「」【】+＋\\-−－▲△※*＊?？!！、。])|([\\x00-\\x1f\\x7f])|[^]`,
        "gu",
      ),
  ) as [RegExp, RegExp, RegExp];
  // What a payment count other than a number may be. The one seen so far held
  // none of `kinds`.
  const counts = new Set("ﾘﾎﾞ|ﾎﾞｰﾅｽ|ﾌﾞﾝｶﾂ|リ|ﾘ|Ｒ|R|分|ボ|ﾎﾞ|Ｂ|B|残|定|他|ー".split("|"));
  // Method syntax for the reason given in `readOverview`.
  const { say, value, level, shown, every, spoken, address } = {
    say(text: string, known: RegExp): string {
      return text
        .replace(/\s+/gu, " ")
        .trim()
        .replace(
          known,
          (_part, word, half, full, unit, mark, control) =>
            word ?? (half ? "#" : full ? "＃" : (unit ?? mark ?? (control ? "^" : "x"))),
        )
        .replace(/x(?: ?x)*/gu, "x")
        .slice(0, 120);
    },
    /** A cell that is no label can hold a place, a name or a card. */
    value(text: string): string {
      const all = say(text, labels);
      return all.includes("x") ? say(text, narrow) : all;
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
      return say(element.innerText || element.querySelector("img")?.alt || "", labels);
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
  };
  const forms = Array.from(document.querySelectorAll("form"));
  const inCells = new Set(every("td").flatMap((cell) => cell.innerText.split(/[\n\t]/u)));
  return {
    title: say(document.querySelector("title")?.textContent ?? "", wide),
    headings: every("h1, h2, h3, h4, legend, caption")
      .slice(0, 40)
      .map((element) => [...level(element), spoken(element)]),
    // Lines outside table cells. One without a known word says nothing.
    text: [
      ...new Set(
        (document.querySelector("body")?.innerText ?? "")
          .split(/[\n\t]/u)
          .filter((line) => !inCells.has(line))
          .map((line) => say(line, document.querySelector("td") ? labels : wide)),
      ),
    ]
      .filter((line) => /[^x#＃ ]/u.test(line))
      .slice(0, 100),
    links: [
      ...new Set(
        every("a[href]").map((link) =>
          JSON.stringify([spoken(link), address(link.getAttribute("href"))]),
        ),
      ),
    ]
      .slice(0, 80)
      .map((link) => JSON.parse(link) as unknown),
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
        shown(control as Element) ? "shown" : "hidden",
        control.tagName === "BUTTON"
          ? spoken(control)
          : ["submit", "button", "image"].includes(control.type)
            ? say(control.getAttribute("value") ?? control.getAttribute("alt") ?? "", labels)
            : "",
      ]),
    tables: Array.from(document.querySelectorAll("table"))
      .slice(0, 30)
      .map((table) => {
        const rows = new Map<string, number>();
        const heads = Array.from(table.rows[0]?.cells ?? [], (cell) => cell.innerText.trim());
        const usage = heads[0] === "ご利用日" && heads[2] === "支払回数";
        for (const row of table.rows) {
          const cells = Array.from(row.cells, (cell) => {
            const values = Array.from(cell.querySelectorAll("dd"));
            const text =
              cell.tagName === "TH"
                ? "th:" + spoken(cell)
                : "td:" +
                  (values.length ? values : [cell])
                    .map(({ innerText: said }) =>
                      usage && cell.cellIndex === 2 && counts.has(said.trim())
                        ? said.trim()
                        : value(said),
                    )
                    .join("|");
            const controls = Array.from(
              cell.querySelectorAll("a, input, select, button, img"),
              (element) => element.tagName.toLowerCase(),
            );
            return cell.colSpan > 1 || cell.rowSpan > 1 || controls.length
              ? [text, cell.colSpan, cell.rowSpan, ...new Set(controls)]
              : text;
          });
          const key = JSON.stringify([shown(row) ? "shown" : "hidden", ...cells]);
          rows.set(key, (rows.get(key) ?? 0) + 1);
        }
        return {
          head: table.tHead?.rows.length ?? 0,
          bodies: table.tBodies.length,
          rows: Array.from(rows)
            .slice(0, 25)
            .map(([key, count]) => [count, ...(JSON.parse(key) as unknown[])]),
          moreRows: Math.max(0, rows.size - 25),
        };
      }),
  };
}
