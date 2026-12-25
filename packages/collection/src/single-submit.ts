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
  postData(): string | undefined;
  hasPostData(): boolean;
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

const decoded = (base64: string) =>
  atob(base64.replace(/-/gu, "+").replace(/_/gu, "/").replace(/=+$/u, ""));

/** Finds a base64url signature in a text: as base64, hexadecimal, a list of
 * bytes or the object that JSON makes of a `Uint8Array`, also when the page
 * wrapped the whole answer in base64. */
export function signatureFinder(signature: string): (text: string) => boolean {
  const bytes = Array.from(decoded(signature), (character) => character.charCodeAt(0));
  const hex = bytes.map((byte) => byte.toString(16).padStart(2, "0")).join("");
  const list = bytes.join(",");
  const numbered = bytes.map((byte, index) => `${index}:${byte}`).join(",");
  // Forms and addresses escape a text with percent signs, and JSON can write a
  // slash with a backslash.
  const plain = (text: string) =>
    text
      .replace(/%([\da-f]{2})/giu, (_, code: string) => String.fromCharCode(parseInt(code, 16)))
      .replaceAll("\\/", "/");
  const base64url = (text: string) => text.replaceAll("+", "-").replaceAll("/", "_");
  const holds = (text: string) => {
    const bare = text.replace(/[\s"\\]/gu, "");
    return (
      base64url(text).includes(signature) ||
      text.toLowerCase().includes(hex) ||
      bare.includes(list) ||
      bare.includes(numbered)
    );
  };
  return (text) => {
    const written = plain(text);
    return (
      holds(written) ||
      (base64url(written).match(/[\w-]{64,}/gu) ?? []).some(
        // A run whose length no base64 text can have is not one.
        (run) => run.length % 4 !== 1 && holds(plain(decoded(run))),
      )
    );
  };
}

const address = (url: string) => url.split(/[?#]/u, 1)[0]!;

/**
 * The same limit for a passkey's signature, whatever address the page sends it
 * to: one request that carries it may leave, and every later one is stopped,
 * also a 307 or 308 hop. Await it before the login page is opened, and call the
 * returned function with the signature right before the page gets it.
 *
 * A request to `origin` whose body can't be read as text can hold the signature
 * as well, or only what the page reports about the browser. So one of them may
 * leave for each address, apart from the limit above.
 *
 * `allowed` is asked for each request of both kinds, and both are counted.
 *
 * What `guardSingleSubmit` says about interception, service workers and the one
 * tab applies here too. Use only one of the two on a page.
 */
export async function guardSingleSignature(
  page: InterceptedPage,
  origin: string,
  options: SingleSubmitOptions = {},
): Promise<(signature: string) => void> {
  let holds: ((text: string) => boolean) | undefined;
  /** The signature itself, or the address of a request that can't be read. */
  const sent = new Set<string>();
  let blocked = 0;
  const kind = (request: PausedRequest): string | undefined => {
    if (!holds) return undefined;
    const url = request.url();
    const body = request.postData();
    if (holds(url) || holds(body ?? "")) return "signature";
    // Puppeteer replaces bytes that are not text, and leaves out a file's.
    const unreadable = body === undefined ? request.hasPostData() : body.includes("\uFFFD");
    return unreadable && new URL(url).origin === origin ? address(url) : undefined;
  };
  page.on("request", (request: PausedRequest) => {
    // A page that closes meanwhile refuses both answers.
    const ignore = () => {};
    const carries = kind(request);
    if (carries && (sent.has(carries) || options.allowed?.() === false)) {
      request.abort("aborted").catch(ignore);
      options.onRepeat?.(++blocked);
      return;
    }
    request.continue().catch(ignore);
    if (!carries) return;
    sent.add(carries);
    options.onSubmit?.(sent.size);
  });
  await page.setBypassServiceWorker(true);
  await page.setRequestInterception(true);
  return (signature) => {
    holds = signatureFinder(signature);
  };
}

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
