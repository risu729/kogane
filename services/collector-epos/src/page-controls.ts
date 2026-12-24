/** Executed in the page. No runtime imports or Worker closures may be
 * referenced here, even after bundling. Never return input contents. */
export function loginForm(
  phase: "empty" | "identified" | "filled" | "submit",
): "ready" | "challenge" | "unsupported" {
  const base = "https://www.eposcard.co.jp/memberservice/pc/login/";
  if (location.href !== base + "login_certify_advertised.do") return "unsupported";
  if (
    Array.from(
      document.querySelectorAll('iframe[title*="captcha" i], input[autocomplete="one-time-code"]'),
    ).some((el) => el.getClientRects().length) ||
    /セキュリティコードを入力|認証コードを入力|本人確認が必要/u.test(document.body.innerText)
  )
    return "challenge";
  const ids = document.querySelectorAll("#loginId");
  const passwords = document.querySelectorAll("#passWord");
  const id = ids[0],
    password = passwords[0];
  if (
    ids.length !== 1 ||
    passwords.length !== 1 ||
    !(id instanceof HTMLInputElement) ||
    !(password instanceof HTMLInputElement) ||
    id.type !== "text" ||
    password.type !== "password" ||
    id.name !== "loginId" ||
    password.name !== "passWord" ||
    id.readOnly ||
    password.readOnly ||
    !id.getClientRects().length ||
    !password.getClientRects().length ||
    id.disabled ||
    password.disabled ||
    !id.form ||
    password.form !== id.form ||
    id.form.name !== "loginForm" ||
    id.form.method.toLowerCase() !== "post" ||
    id.form.target ||
    id.form.action !== base + "login_dispatch.do" ||
    Boolean(id.value) !== (phase !== "empty") ||
    Boolean(password.value) !== (phase === "filled" || phase === "submit")
  )
    return "unsupported";
  const buttons = Array.from(id.form.querySelectorAll('input[type="submit"]'));
  const button = buttons[0];
  if (
    buttons.length !== 1 ||
    !(button instanceof HTMLInputElement) ||
    button.form !== id.form ||
    !button.getClientRects().length ||
    button.disabled ||
    button.value !== "ログイン" ||
    ["formaction", "formtarget", "formmethod"].some((attr) => button.hasAttribute(attr))
  )
    return "unsupported";
  if (phase === "submit") button.click();
  return "ready";
}

/** What an unconfirmed sign-in page says, for the trace, which redacts it: the
 * title and the first visible line that reads as a refusal. Only the login form
 * itself is read that far. Any other page can name the member or a purchase, so
 * of it only the matching word is returned. Never input contents. */
export function loginNotice(): { title?: string; notice?: string } {
  const refusal =
    /誤り|正しく|一致し|ロックされ|制限され|できません(?!か)|エラー|メンテナンス|Access Denied/u;
  const notice = document.body.innerText
    .split("\n")
    .map((line) => line.trim())
    .find((line) => line.length <= 200 && refusal.test(line));
  if (!document.querySelector('form[name="loginForm"] #passWord')) {
    const word = notice && refusal.exec(notice)?.[0];
    return word ? { notice: word } : {};
  }
  return { title: document.title, ...(notice ? { notice } : {}) };
}

export function memberState(): "member" | "challenge" | "absent" {
  if (
    Array.from(
      document.querySelectorAll('iframe[title*="captcha" i], input[autocomplete="one-time-code"]'),
    ).some((el) => el.getClientRects().length) ||
    /セキュリティコードを入力|認証コードを入力|本人確認が必要/u.test(document.body.innerText)
  )
    return "challenge";
  if (
    Array.from(document.querySelectorAll<HTMLElement>("a,button")).some(
      (el) => el.getClientRects().length && el.innerText.trim() === "ログアウト",
    )
  )
    return "member";
  return "absent";
}

/** A previous selection does not prove navigation. Only this form and its
 * one inquiry link are allowed. The result page is verified separately. */
export function usageForm(request: string | null): string | null {
  const base = "https://www.eposcard.co.jp/memberservice/pc/usehistoryreference/";
  if (location.href !== base + "use_history_preload.do") return null;
  const years = document.querySelectorAll('select[name="monthSelectTagsDateYear"]');
  const months = document.querySelectorAll('select[name="monthSelectTagsDateMonth"]');
  const year = years[0],
    month = months[0];
  if (
    years.length !== 1 ||
    months.length !== 1 ||
    !(year instanceof HTMLSelectElement) ||
    !(month instanceof HTMLSelectElement) ||
    !year.getClientRects().length ||
    !month.getClientRects().length ||
    year.disabled ||
    month.disabled ||
    year.multiple ||
    month.multiple ||
    !year.form ||
    year.form !== month.form ||
    year.form.name !== "useHistoryPForm" ||
    year.form.method !== "post" ||
    year.form.target ||
    year.form.action !== base + "use_history_dispatch.do" ||
    !/^\d{4}$/u.test(year.value) ||
    !/^(?:0[1-9]|1[0-2])$/u.test(month.value) ||
    year.selectedOptions[0]?.disabled ||
    month.selectedOptions[0]?.disabled ||
    year.selectedOptions[0]?.text.trim() !== year.value + "年" ||
    month.selectedOptions[0]?.text.trim() !== Number(month.value) + "月"
  )
    return null;
  const selected = year.value + "-" + month.value;
  if (request === null) return selected;
  if (request !== selected) return null;
  const links = Array.from(year.form.querySelectorAll("a")).filter(
    (link) => link.innerText.trim() === "履歴照会" && link.getClientRects().length,
  );
  if (
    links.length !== 1 ||
    links[0]!.target ||
    !/^javascript:/u.test(links[0]!.getAttribute("href") ?? "")
  )
    return null;
  links[0]!.click();
  return selected;
}
