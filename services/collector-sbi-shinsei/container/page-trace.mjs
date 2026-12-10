// The bank page's `collector-trace` lines (ADR 0135).

/** Resource types whose responses are lines: the page's own requests, not its assets. */
const TRACED_RESOURCES = new Set(["document", "xhr", "fetch"]);

/**
 * Writes a line for each document, XHR and fetch response, each of those
 * requests that failed (except a document load the next navigation
 * cancelled) and each main-frame navigation. A listener never throws into
 * the page.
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
      // Assets (and hosts the relay refuses for them) are left out. A
      // cancelled document load is no failure; a cancelled XHR or fetch is
      // an in-page read that timed out.
      const type = request.resourceType();
      if (!TRACED_RESOURCES.has(type)) return;
      const errorText = request.failure()?.errorText;
      if (type === "document" && errorText === "net::ERR_ABORTED") return;
      trace.requestFailed(request.url(), errorText);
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
