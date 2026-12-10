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

/**
 * The structural slice of a Playwright or Puppeteer page this reads. Their
 * `on` signatures differ (overloads, a generic event map), so the listener's
 * argument is checked inside it, not here.
 */
export interface ObservedPage {
  // oxlint-disable-next-line typescript/no-explicit-any -- see above
  on(
    event: "response" | "requestfailed" | "framenavigated",
    listener: (value: any) => void,
  ): unknown;
  mainFrame(): unknown;
}

export interface ObserveOptions {
  /**
   * The hosts whose requests are lines. Others (third-party telemetry a
   * relay refuses) would write a failed line each, past the line cap; a
   * main-frame navigation is a line on any host.
   */
  hosts?: ReadonlySet<string>;
}

function hostOf(url: string): string | undefined {
  try {
    return new URL(url).hostname;
  } catch {
    return undefined;
  }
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
export function observePage(page: ObservedPage, trace: Trace, options: ObserveOptions = {}): void {
  const counted = (url: string) => {
    const host = hostOf(url);
    return options.hosts === undefined || (host !== undefined && options.hosts.has(host));
  };
  page.on("response", (response: ObservedResponse) => {
    try {
      const request = response.request();
      if (!TRACED_RESOURCES.has(request.resourceType()) || !counted(response.url())) return;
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
  page.on("requestfailed", (request: ObservedRequest) => {
    try {
      const type = request.resourceType();
      if (!TRACED_RESOURCES.has(type) || !counted(request.url())) return;
      const errorText = request.failure()?.errorText;
      if (type === "document" && errorText === "net::ERR_ABORTED") return;
      trace.requestFailed(request.url(), errorText);
    } catch {
      /* Observability must not change the page. */
    }
  });
  page.on("framenavigated", (frame: { url(): string }) => {
    try {
      if (frame === page.mainFrame()) trace.page({ url: frame.url() });
    } catch {
      /* Observability must not change the page. */
    }
  });
}
