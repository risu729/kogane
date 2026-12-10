// A browser page's `collector-trace` lines (ADR 0135), for Playwright and
// Puppeteer pages alike: both report responses, failed requests and frame
// navigations through the same methods.

import type { createTrace } from "./trace";

type Trace = Pick<ReturnType<typeof createTrace>, "response" | "requestFailed" | "page">;

interface ObservedRequest {
  resourceType(): string;
  method(): string;
  url(): string;
  failure(): { errorText: string } | null;
}

interface ObservedResponse {
  request(): ObservedRequest;
  url(): string;
  status(): number;
  headers(): Record<string, string>;
}

/** The structural slice of a Playwright or Puppeteer page this reads. */
export interface ObservedPage {
  on(event: "response", listener: (response: ObservedResponse) => void): unknown;
  on(event: "requestfailed", listener: (request: ObservedRequest) => void): unknown;
  on(event: "framenavigated", listener: (frame: { url(): string }) => void): unknown;
  mainFrame(): unknown;
}

/** Resource types whose responses are lines: the page's own requests, not its assets. */
const TRACED_RESOURCES = new Set(["document", "xhr", "fetch"]);

/**
 * Writes a line for each document, XHR and fetch response, each of those
 * requests that failed (except a document load the next navigation
 * cancelled; a cancelled XHR or fetch is a read that timed out) and each
 * main-frame navigation. Assets, and the hosts a relay refuses for them, are
 * left out. A listener never throws into the page.
 */
export function observePage(page: ObservedPage, trace: Trace): void {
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
      /* Observability must not change the page. */
    }
  });
  page.on("requestfailed", (request) => {
    try {
      const type = request.resourceType();
      if (!TRACED_RESOURCES.has(type)) return;
      const errorText = request.failure()?.errorText;
      if (type === "document" && errorText === "net::ERR_ABORTED") return;
      trace.requestFailed(request.url(), errorText);
    } catch {
      /* Observability must not change the page. */
    }
  });
  page.on("framenavigated", (frame) => {
    try {
      if (frame === page.mainFrame()) trace.page({ url: frame.url() });
    } catch {
      /* Observability must not change the page. */
    }
  });
}
