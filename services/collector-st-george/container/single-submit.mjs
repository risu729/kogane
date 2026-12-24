// One login click sends the credentials once. A page that answers the login
// POST with `location.reload()`, or a 307/308 redirect back to the same
// address, makes Chromium send the POST again with the same body, without any
// call from this collector. Each repeat is stopped here before it leaves the
// browser.
//
// The two containers hold the same file, because an image is built from its
// service folder alone; `tests/container-single-submit.test.ts` compares them.

/** Without the query, fragment and path parameters such as `;jsessionid=`. */
const address = (url) => url.split(/[?#;]/u, 1)[0];

/**
 * Lets the page's first POST navigation to an address that starts with
 * `loginPostPrefix` through and aborts every later POST to that same address.
 * A POST to another address, such as a sign-out, passes. Install it before the
 * login click. It stays until the browser closes and cannot be released: the
 * page may reload at any later moment, also after the run gave up on it.
 * `repeats()` is how many were stopped; `onRepeat` runs for the first.
 *
 * A 307 or 308 answer moves the same POST to another address. That hop passes
 * once, and its address is then guarded as well. CDP Fetch pauses such hops,
 * which a Playwright route does not. A service worker would send the POST
 * where the page cannot stop it, so the page's requests bypass one. Requests
 * of page scripts (XHR, fetch) and of other tabs are not seen here.
 */
export async function guardSingleSubmit(page, loginPostPrefix, onRepeat = () => {}) {
  const session = await page.context().newCDPSession(page);
  const sent = new Set();
  const sentIds = new Set();
  let repeats = 0;
  session.on("Fetch.requestPaused", ({ requestId, redirectedRequestId, request }) => {
    const url = address(request.url);
    const posts = request.method === "POST";
    const repeated = posts && sent.has(url);
    const submits =
      (sent.size === 0 && url.startsWith(loginPostPrefix)) || sentIds.has(redirectedRequestId);
    if (repeated) repeats += 1;
    else if (posts && submits) {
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
