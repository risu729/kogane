/** Executed in the page. No runtime imports or Worker closures may be
 * referenced here, even after bundling. Never return input contents. */
export function loginForm(
  phase: "empty" | "identified" | "filled" | "submit",
): "ready" | "challenge" | "unsupported" {
  const base = "https://point.recruit.co.jp/member/OIDCLogin/";
  if (location.origin + location.pathname !== base + "index/" || window !== window.top)
    return "unsupported";
  if (
    Array.from(
      document.querySelectorAll(
        'iframe[title*="captcha" i], iframe[src*="captcha" i], .g-recaptcha, .h-captcha, .cf-turnstile, input[autocomplete="one-time-code"]',
      ),
    ).some((el) => el.getClientRects().length) ||
    /画像認証|認証コード|確認コード|ワンタイムパスワード|本人確認/u.test(document.body.innerText)
  )
    return "challenge";
  const ids = document.querySelectorAll("#mainEmail");
  const passwords = document.querySelectorAll("#passwordText");
  const buttons = document.querySelectorAll("#sbmbtn");
  const id = ids[0],
    password = passwords[0],
    button = buttons[0];
  if (
    ids.length !== 1 ||
    passwords.length !== 1 ||
    buttons.length !== 1 ||
    document.querySelectorAll('input[type="password"]').length !== 1 ||
    !(id instanceof HTMLInputElement) ||
    !(password instanceof HTMLInputElement) ||
    !(button instanceof HTMLButtonElement) ||
    id.type !== "email" ||
    password.type !== "password" ||
    button.type !== "submit" ||
    id.name !== "mainEmail" ||
    password.name !== "passwd" ||
    button.innerText.trim() !== "ログイン" ||
    [id, password, button].some((el) => el.disabled || !el.getClientRects().length) ||
    id.readOnly ||
    password.readOnly ||
    ["formaction", "formtarget", "formmethod"].some((attr) => button.hasAttribute(attr))
  )
    return "unsupported";
  const form = id.form;
  if (
    !form ||
    password.form !== form ||
    button.form !== form ||
    form.name !== "member_OIDCLoginActionForm" ||
    form.method.toLowerCase() !== "post" ||
    form.target ||
    form.action !== base + "doAuth" ||
    form.querySelectorAll('button, input[type="submit"], input[type="image"]').length !== 1 ||
    // Where the provider sends the member after this sign-in.
    new FormData(form).getAll("redirect_uri").join() !== "/member/loginDelegate/done/" ||
    Boolean(id.value) !== (phase !== "empty") ||
    Boolean(password.value) !== (phase === "filled" || phase === "submit")
  )
    return "unsupported";
  if (phase === "submit") button.click();
  return "ready";
}

/** Where a submitted sign-in or an inquiry stands. `member` says only that
 * the requested page is shown without a sign-in or a check over it; the page
 * reader then has to recognize the balances. */
export function memberState(inquiry: string): "member" | "challenge" | "sign-in" | "elsewhere" {
  // Method syntax: the bundler adds a Worker-only helper to a named arrow function.
  const { visible } = {
    visible(selector: string): boolean {
      return Array.from(document.querySelectorAll(selector)).some(
        (el) => el.getClientRects().length > 0,
      );
    },
  };
  if (
    visible(
      'iframe[title*="captcha" i], iframe[src*="captcha" i], .g-recaptcha, .h-captcha, .cf-turnstile, input[autocomplete="one-time-code"]',
    )
  )
    return "challenge";
  const signIn = visible('input[type="password"]');
  if (!signIn && location.href === inquiry && window === window.top) return "member";
  // The balance pages may mention these words in a help link. Elsewhere
  // they name what the provider asks for.
  if (
    location.href !== inquiry &&
    /画像認証|認証コード|確認コード|ワンタイムパスワード|本人確認/u.test(document.body.innerText)
  )
    return "challenge";
  return signIn ? "sign-in" : "elsewhere";
}
