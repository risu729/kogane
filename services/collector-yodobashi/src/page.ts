// These functions are serialized and run in the provider's page. They may
// reference nothing outside their own body and never return an input value,
// HTML or a link. They name no inner function: the bundler would wrap it in
// its own helper, which the page does not have.

/** The one public sign-in form, holding exactly these values. The provider's
 * own script adds the submit marker and posts the form when its button is
 * clicked. */
export function loginForm(
  memberId: string,
  secret: string,
  submit: boolean,
): "ready" | "unsupported" {
  const origin = "https://order.yodobashi.com";
  if (location.href !== origin + "/yc/login/index.html") return "unsupported";
  const forms = document.querySelectorAll("#js_i_form");
  const ids = document.querySelectorAll("#memberId");
  const passwords = document.querySelectorAll("#password");
  const buttons = document.querySelectorAll("#js_i_login0");
  const [form, id, password, button] = [forms[0], ids[0], passwords[0], buttons[0]];
  if (
    [forms, ids, passwords, buttons].some((found) => found.length !== 1) ||
    !(form instanceof HTMLFormElement) ||
    !(id instanceof HTMLInputElement) ||
    !(password instanceof HTMLInputElement) ||
    !(button instanceof HTMLAnchorElement) ||
    form.method.toLowerCase() !== "post" ||
    form.target ||
    form.action !== origin + "/yc/login/action.html" ||
    [id, password].some(
      (input) =>
        input.form !== form ||
        input.disabled ||
        input.readOnly ||
        input.name !== input.id ||
        !input.getClientRects().length,
    ) ||
    id.type !== "text" ||
    password.type !== "password" ||
    // Existing members and new registration share the form. Only the former
    // choice may be selected.
    Array.from(form.querySelectorAll<HTMLInputElement>('input[name="loginType"]:checked'))
      .map((choice) => choice.value)
      .join() !== "002" ||
    !form.contains(button) ||
    button.target ||
    !button.getClientRects().length ||
    button.innerText.trim() !== "ログイン" ||
    // A length limit or a moved focus would spend an attempt on a wrong value.
    id.value !== memberId ||
    password.value !== secret
  )
    return "unsupported";
  if (submit) button.click();
  return "ready";
}

/** What a page that should belong to the member is instead. */
export function interruption(): "challenge" | "sign-in" | "none" {
  if (
    Array.from(
      document.querySelectorAll('iframe[title*="captcha" i], input[autocomplete="one-time-code"]'),
    ).some((element) => element.getClientRects().length) ||
    /(?:セキュリティコード|認証コード|確認コード|ワンタイムパスワード)を(?:ご)?入力|画像認証|本人確認が必要/u.test(
      document.body.innerText,
    )
  )
    return "challenge";
  if (
    location.pathname.startsWith("/yc/login/") ||
    Array.from(document.querySelectorAll('input[type="password"]')).some(
      (element) => element.getClientRects().length,
    )
  )
    return "sign-in";
  return "none";
}

/** The five labelled strings of the dated account widget, or null when any
 * part of the page differs from the observed layout. A second total, unit or
 * row is a holding this reader does not know, so it is a refusal too. */
export function readAccountWidget(): unknown {
  if (location.href !== "https://order.yodobashi.com/yc/mypage/index.html") return null;
  const labels = Array.from(document.querySelectorAll(".pointInfoWidget th")).filter(
    (element) => element.getClientRects().length,
  );
  const header = labels[0];
  const row = header?.parentElement;
  const cell = row?.children[1];
  const widget = header?.closest<HTMLElement>(".pointInfoWidget");
  const table = header?.closest("table");
  if (
    labels.length !== 1 ||
    !(header instanceof HTMLElement) ||
    !widget ||
    !table?.matches(".pointInfoWidget .gpDetailBox > .gpUnit > table") ||
    document.querySelectorAll(".pointInfoWidget .gpDetailBox .gpUnit").length !== 1 ||
    row?.children.length !== 2 ||
    !cell?.matches("td.txtArea") ||
    cell.children.length !== 2 ||
    !cell.children[0]!.matches(".gPoint") ||
    !cell.children[1]!.matches(".expiration")
  )
    return null;
  const amounts = cell.querySelectorAll<HTMLElement>(".gPoint span.num");
  const units = cell.querySelectorAll<HTMLElement>(".gPoint span.unit");
  const validity = cell.children[1]!.querySelectorAll<HTMLElement>("span");
  const parts = [header, amounts[0], units[0], validity[0], validity[1]];
  if (
    amounts.length !== 1 ||
    units.length !== 1 ||
    validity.length !== 2 ||
    parts.some((part) => !part?.getClientRects().length)
  )
    return null;
  const [label, amount, unit, through, until] = parts.map((part) => part!.innerText.trim());
  if (
    // Text beside the known spans would change what the total means.
    table.innerText.replace(/\s+/gu, "") !==
      [label, amount, unit, through, until].join("").replace(/\s+/gu, "") ||
    // Another amount of points in the widget is a holding of another kind, also
    // when its label and amount are on separate lines. Only a letter ends the
    // search, so one stands in for the table that was checked above.
    /(?:ポイント|pt)[^\p{L}\d]*\d|\d(?:ゴールド)?(?:ポイント|pt)/iu.test(
      widget.innerText.replace(table.innerText, "x").normalize("NFKC").replace(/\s+/gu, ""),
    )
  )
    return null;
  return { label, amount, unit, through, validity: until };
}

/** Whether the point history shows its empty notice or a dated row, or null
 * when it shows neither or both. The rows themselves are never returned. */
export function historyState(): "empty" | "activity" | null {
  if (location.href !== "https://order.yodobashi.com/yc/mypage/pointhistory/index.html")
    return null;
  if (!document.body.innerText.includes("ゴールドポイントご利用履歴一覧")) return null;
  const shown = Array.from(
    document.querySelectorAll<HTMLElement>("form#js_i_form :is(div.nb, tr, li)"),
  ).filter((element) => element.getClientRects().length && !element.closest(".pointInfoWidget"));
  const empty = shown.some(
    (element) =>
      element.matches("div.nb") &&
      element.innerText.trim() === "ゴールドポイントご利用履歴はございません。",
  );
  // No row was ever seen, so only its date is assumed. An error text has none.
  const dated = shown.some(
    (element) =>
      element.matches("tr, li") &&
      /\d{4}(?:年|[/.-])\d{1,2}(?:月|[/.-])\d{1,2}/u.test(element.innerText),
  );
  if (empty === dated) return null;
  return empty ? "empty" : "activity";
}
