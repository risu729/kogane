// These functions are serialized and run in the provider's page. They may
// reference nothing outside their own body, even after bundling, and never
// return an input value, HTML or a link.

/** The one public sign-in form. The provider's own script adds the submit
 * marker and posts the form when its button is clicked. */
export function loginForm(
  phase: "empty" | "identified" | "filled" | "submit",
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
    Boolean(id.value) !== (phase !== "empty") ||
    Boolean(password.value) !== (phase === "filled" || phase === "submit")
  )
    return "unsupported";
  if (phase === "submit") button.click();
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
  if (
    labels.length !== 1 ||
    !(header instanceof HTMLElement) ||
    !header.closest(".pointInfoWidget .gpDetailBox > .gpUnit > table") ||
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
  // Text beside the known spans would change what the total means.
  if (
    (cell as HTMLElement).innerText.replace(/\s+/gu, "") !==
    [amount, unit, through, until].join("").replace(/\s+/gu, "")
  )
    return null;
  return { label, amount, unit, through, validity: until };
}

/** Whether the point history still shows no activity. Rows are never read. */
export function historyState(): "empty" | "activity" | "unknown" {
  if (location.href !== "https://order.yodobashi.com/yc/mypage/pointhistory/index.html")
    return "unknown";
  const text = document.body.innerText;
  if (!text.includes("ゴールドポイントご利用履歴一覧")) return "unknown";
  const notices = Array.from(
    document.querySelectorAll<HTMLElement>("form#js_i_form div.nb"),
  ).filter((element) => element.getClientRects().length);
  return notices.some(
    (element) => element.innerText.trim() === "ゴールドポイントご利用履歴はございません。",
  )
    ? "empty"
    : "activity";
}
