// One click is not one submission. When the answer to a login POST is a page
// that calls `location.reload()`, Chromium sends the POST again, password
// included, as often as the page asks: 176 times in 20 seconds against a local
// server. A provider can lock an account after a few.
//
// The guard stops the repeat in the browser, before it leaves. It answers no
// challenge: the page stays where it is, and the sign-in ends unconfirmed.

/** The part of a Puppeteer request this reads. */
interface PausedRequest {
  url(): string;
  method(): string;
  redirectChain(): { url(): string; method(): string }[];
  continue(): Promise<void>;
  abort(reason: "aborted"): Promise<void>;
}

/** The structural slice of a Puppeteer page this needs. `on` has a generic
 * event map there, so the listener's argument is checked inside it. */
interface InterceptedPage {
  setBypassServiceWorker(bypass: boolean): Promise<void>;
  setRequestInterception(on: boolean): Promise<void>;
  on(event: "request", listener: (request: any) => void): unknown;
}

export interface SingleSubmitOptions {
  /** Whether a login POST may leave now. Without it, the first one always may.
   * One that is stopped here can still be followed by the one let through. */
  allowed?: () => boolean;
  /** Called with the number of login POSTs let through, 1 on the first. */
  onSubmit?: (sent: number) => void;
  /** Called with the number of login POSTs stopped so far. */
  onRepeat?: (blocked: number) => void;
}

const address = (url: string) => url.split(/[?#]/u, 1)[0]!;

/**
 * Lets one POST to `loginPostUrl` leave the page and aborts every later one.
 * Await it before the login page is opened, and require that page's response:
 * Puppeteer hides a browser that can't intercept, and then has no response to
 * return. A rejection here means that nothing may be submitted.
 *
 * A 307 or 308 answer moves the same POST to another address. That hop is let
 * through once, and its address is then guarded as well. One that points back to
 * the same address is stopped like any other repeat.
 *
 * The page's other requests go on unchanged, but no longer through a service
 * worker, which would send the POST where the page can't stop it. Nothing else
 * may intercept requests on this page. It covers this page only: the login form
 * must be in its main frame and submit in the same tab.
 *
 * The guard ends with the connection to the browser. Close the browser, and do
 * not only disconnect from it, when a sign-in fails.
 */
export async function guardSingleSubmit(
  page: InterceptedPage,
  loginPostUrl: string,
  options: SingleSubmitOptions = {},
): Promise<void> {
  const login = address(loginPostUrl);
  const sent = new Set<string>();
  let blocked = 0;
  page.on("request", (request: PausedRequest) => {
    // A page that closes meanwhile refuses both answers.
    const ignore = () => {};
    const url = address(request.url());
    const submits =
      request.method() === "POST" &&
      (url === login ||
        sent.has(url) ||
        request
          .redirectChain()
          .some((hop) => hop.method() === "POST" && address(hop.url()) === login));
    if (submits && (sent.has(url) || options.allowed?.() === false)) {
      request.abort("aborted").catch(ignore);
      options.onRepeat?.(++blocked);
      return;
    }
    if (submits) sent.add(url);
    request.continue().catch(ignore);
    if (submits) options.onSubmit?.(sent.size);
  });
  await page.setBypassServiceWorker(true);
  await page.setRequestInterception(true);
}
