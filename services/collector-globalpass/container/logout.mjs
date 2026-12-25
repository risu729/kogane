/** How long a whole sign-off may take. Nothing after a collection may hold it up. */
const SIGN_OFF_TIMEOUT_MS = 15_000;

const isLoginAddress = (url) => url.pathname.startsWith("/p/login/");

async function signOffOnPage(page) {
  const control = page.locator("#logoutArea a:visible");
  if ((await control.count()) !== 1) throw new Error("logout_control_missing");
  const [response] = await Promise.all([
    page.waitForResponse(
      (answer) =>
        answer.request().isNavigationRequest() &&
        isLoginAddress(new URL(answer.url())) &&
        (answer.status() < 300 || answer.status() >= 400),
    ),
    page.waitForURL(isLoginAddress, { waitUntil: "domcontentloaded" }),
    control.click(),
  ]);
  if (!response.ok()) throw new Error("logout_refused");
  if ((await page.locator("#logoutArea").count()) > 0) throw new Error("logout_unconfirmed");
}

/**
 * Sign-off after collection is cleanup; only a closed flag crosses the stream.
 *
 * The control is found by its place in the header, not by its text: the page
 * the Container gets says "Sign Off", another language version something else.
 * It submits a form to a `/p/login/` address, so a sign-off counts as done only
 * when such a page has answered without an error and without that header.
 */
export async function signOut(page, diagnostics, timeoutMs = SIGN_OFF_TIMEOUT_MS) {
  let timer;
  try {
    await diagnostics.step(
      "logout",
      () =>
        // One limit over all of it: `count` has none of its own, and a page
        // whose script never ends would keep it waiting.
        Promise.race([
          signOffOnPage(page),
          new Promise((_, reject) => {
            timer = setTimeout(() => reject(new Error("logout_timeout")), timeoutMs);
          }),
        ]),
      { blame: false },
    );
    return { type: "logout", failed: false };
  } catch {
    return { type: "logout", failed: true };
  } finally {
    clearTimeout(timer);
  }
}
