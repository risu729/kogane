// One login click sends the credentials once. A page that answers the login
// POST with `location.reload()`, or a 307/308 redirect back to the same
// address, makes Chromium send the POST again with the same body, without any
// call from this collector. Each repeat is stopped here before it leaves the
// browser.
//
// The two containers hold the same file, because an image is built from its
// service folder alone; `tests/container-single-submit.test.ts` compares them.

const address = (url) => url.split(/[?#]/u, 1)[0];

/**
 * Lets the first POST navigation to an address that starts with
 * `loginPostPrefix` through and aborts every later one. Install it before the
 * login click. It stays until the browser closes and cannot be released: the
 * page may reload at any later moment, also after the run gave up on it.
 * `repeats()` is how many were stopped; `onRepeat` runs for the first.
 *
 * A 307 or 308 answer moves the same POST to another address. That hop passes
 * once, and its address is then guarded as well. CDP Fetch pauses such hops,
 * which a Playwright route does not. A service worker would send the POST
 * where the page cannot stop it, so the page's requests bypass one. Requests
 * of page scripts (XHR, fetch) are not navigations and pass.
 */
export async function guardSingleSubmit(page, loginPostPrefix, onRepeat = () => {}) {
  const session = await page.context().newCDPSession(page);
  const sent = new Set();
  const sentIds = new Set();
  let repeats = 0;
  session.on("Fetch.requestPaused", ({ requestId, redirectedRequestId, request }) => {
    const url = address(request.url);
    const toLogin = url.startsWith(loginPostPrefix);
    const submits =
      request.method === "POST" && (toLogin || sent.has(url) || sentIds.has(redirectedRequestId));
    const repeated = submits && (sent.has(url) || (toLogin && sent.size > 0));
    if (repeated) repeats += 1;
    else if (submits) {
      sent.add(url);
      sentIds.add(requestId);
    }
    session
      .send(
        repeated ? "Fetch.failRequest" : "Fetch.continueRequest",
        repeated ? { requestId, errorReason: "Aborted" } : { requestId },
      )
      // The page or browser closed with the request; nothing more is sent.
      .catch(() => {});
    if (repeated && repeats === 1) onRepeat();
  });
  await session.send("Network.enable");
  await session.send("Network.setBypassServiceWorker", { bypass: true });
  await session.send("Fetch.enable", {
    patterns: [{ urlPattern: "*", resourceType: "Document", requestStage: "Request" }],
  });
  return { repeats: () => repeats };
}
