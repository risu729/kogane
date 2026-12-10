// The bank page's `collector-trace` lines (ADR 0135).

/** Resource types whose responses are lines: the page's own requests, not its assets. */
const TRACED_RESOURCES = new Set(["document", "xhr", "fetch"]);

/**
 * Writes a line for each document, XHR and fetch response, each failed
 * request (except a load the next navigation cancelled) and each main-frame
 * navigation. A listener never throws into the page.
 */
export function observePage(page, trace) {
  page.on("response", (response) => {
    try {
      const request = response.request();
      if (!TRACED_RESOURCES.has(request.resourceType())) return;
      trace.response({
        url: response.url(),
        method: request.method(),
        status: response.status(),
        headers: response.headers(),
      });
    } catch {
      /* Observability must not change the login. */
    }
  });
  page.on("requestfailed", (request) => {
    try {
      const errorText = request.failure()?.errorText;
      if (errorText !== "net::ERR_ABORTED") trace.requestFailed(request.url(), errorText);
    } catch {
      /* Observability must not change the login. */
    }
  });
  page.on("framenavigated", (frame) => {
    try {
      if (frame === page.mainFrame()) trace.page({ url: frame.url() });
    } catch {
      /* Observability must not change the login. */
    }
  });
}
