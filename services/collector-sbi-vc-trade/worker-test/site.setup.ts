// The site is reached through the TAMIA binding. The suites mock the global
// `fetch`, so the binding stands in for the tunnel by calling it.
import { env } from "cloudflare:test";
import { beforeEach } from "vitest";

beforeEach(() => {
  Object.assign(env, {
    TAMIA: {
      fetch: (input: RequestInfo, init?: RequestInit) => globalThis.fetch(input, init),
    },
  });
});
