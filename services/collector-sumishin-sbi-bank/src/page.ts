// Functions executed in the bank's pages. Each is self contained: no import or
// Worker closure may be referenced, even after bundling. None returns page text.

/** Where the sign-in has led, or `false` while it is still going on. The bank's
 * script gives the dialog of a further check the class `password-pane-class`. */
export function arrival(): "home" | "challenge" | false {
  const visible = (selector: string) =>
    Array.from(document.querySelectorAll(selector)).some(
      (element) => element.getClientRects().length,
    );
  if (
    visible(
      'iframe[title*="captcha" i], iframe[src*="captcha" i], iframe[src*="challenges.cloudflare.com"], input[autocomplete="one-time-code"], .password-pane-class',
    )
  )
    return "challenge";
  return location.origin === "https://www.netbk.co.jp" &&
    location.pathname === "/contents/pages/wpl010002/i010002CT/DI01000200"
    ? "home"
    : false;
}

/**
 * Which further check the page shows, by the titles and texts of the dialogs in
 * the bank's script:
 * - `sms-code`: the dialog that takes a code, and it says that an SMS was sent.
 * - `code`: the same dialog without that text.
 * - `call`: the dialog whose button makes the bank call a registered number.
 * - `password`: another dialog with a password field.
 * - `no-number`: no dialog; the page says that no number for SMS is registered.
 * - `other`: a dialog or a field for a code that is not known here.
 * - `none`: nothing of these, as for a CAPTCHA or a page that stays as it was.
 */
export function furtherCheck() {
  const text = (element: Element | null | undefined) =>
    (element?.textContent ?? "").replace(/\s+/gu, "");
  const visible = (selector: string) =>
    Array.from(document.querySelectorAll(selector)).findLast(
      (element) => element.getClientRects().length,
    );
  const dialog = visible(".password-pane-class");
  if (!dialog) {
    if (text(document.body).includes("SMS認証が可能な携帯電話番号")) return "no-number";
    return visible('input[autocomplete="one-time-code"]') ? "other" : "none";
  }
  const title = text(dialog.querySelector(".onetime_title"));
  if (title === "認証コードの入力")
    return text(dialog).includes("にメッセージを送信しました") ? "sms-code" : "code";
  if (title === "電話着信認証") return "call";
  return dialog.querySelector('input[type="password"]') ? "password" : "other";
}

/** Whether a visible link or button with this text is there, and pressed if asked. */
export function control(text: string, press: boolean): boolean {
  const label = (element: HTMLElement) => (element.textContent ?? "").replace(/\s+/gu, "");
  const usable = Array.from(document.querySelectorAll<HTMLElement>("a, button")).filter(
    (element) =>
      element.getClientRects().length > 0 &&
      label(element).includes(text) &&
      !(element instanceof HTMLButtonElement && element.disabled),
  );
  const found = usable.find((element) => label(element) === text) ?? usable[0];
  if (!found) return false;
  if (press) found.click();
  return true;
}
