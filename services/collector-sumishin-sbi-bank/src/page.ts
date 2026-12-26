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
