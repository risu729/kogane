// The list of every link (ADR 0132, amendment 2026-12-25) from a synthetic
// account site. Shapes follow the event stream seen on 2026-12-24; no id, name
// or time is from a provider.
import { describe, expect, test } from "bun:test";
import { readLinkList, type LinkListPorts } from "../src/link-list";

const SITE = "https://account.moneyforward.com/yushan";
const LIST = JSON.stringify({
  account_list: [
    {
      id: "a",
      service_name: "合成a",
      last_aggregated_at: "2040-01-10T06:00:00+09:00",
      next_aggregated_at: "2040-01-12T06:00:00+09:00",
      is_suspended: false,
      status_code: 0,
    },
    { id: "b", service_name: "合成b" },
  ],
});
/** The site's own sign-in, as its page's script runs it, then the list. */
const STEPS = [
  "open https://moneyforward.com/vault?return_url=vpass://",
  "GET /mfid/login?return_url=vpass%3A%2F%2F Bearer t.1",
  "open https://id.moneyforward.com/oauth/authorize?x=1",
  "GET /mfid/callback?code=c%2B1&state=s1",
  "GET /accounts",
];

/** An open stream, like the provider's: the list in two pieces, then silence. */
function stream(text: string): Response {
  const bytes = new TextEncoder().encode(text);
  return new Response(
    new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(": connected\n\n"));
        controller.enqueue(bytes.slice(0, 41));
        controller.enqueue(bytes.slice(41));
      },
    }),
    { headers: { "content-type": "text/event-stream;charset=UTF-8" } },
  );
}

function provider(
  options: {
    /** Where opening the list's page ends, and where the ID sign-in ends. */
    landing?: string;
    returned?: string;
    pageStatus?: number;
    /** What the site's API answers to the token, to the code and to the list. */
    login?: () => Response;
    callback?: () => Response;
    list?: () => Response;
  } = {},
) {
  const steps: string[] = [];
  const ports: LinkListPorts = {
    open: async (url) => {
      steps.push(`open ${url}`);
      return {
        url: new URL(
          url.hostname === "id.moneyforward.com"
            ? (options.returned ?? `${SITE}/mfid/callback?code=c%2B1&state=s1`)
            : (options.landing ?? `${SITE}/auth/me?token=t.1&return_url=vpass%3A%2F%2F`),
        ),
        response: new Response("<html></html>", { status: options.pageStatus ?? 200 }),
      };
    },
    send: async (url, init) => {
      expect(url.origin).toBe("https://api.account.moneyforward.com");
      const bearer = new Headers(init.headers).get("authorization");
      steps.push(
        `${init.method ?? "GET"} ${url.pathname}${url.search}${bearer ? ` ${bearer}` : ""}`,
      );
      if (url.pathname === "/mfid/login")
        return (
          options.login?.() ??
          Response.json({ redirect_url: "https://id.moneyforward.com/oauth/authorize?x=1" })
        );
      if (url.pathname === "/mfid/callback")
        return options.callback?.() ?? Response.json({ redirect_url: "vpass://" });
      return options.list?.() ?? stream(`event: account-list-update\ndata: ${LIST}\n\n`);
    },
  };
  return { ports, steps };
}

describe("readLinkList", () => {
  test("signs in as the site's page does and keeps the list as sent", async () => {
    const { ports, steps } = provider();
    expect(await readLinkList(ports)).toEqual({ json: LIST, listed: 2 });
    // Nothing but reads: MoneyForward refuses a press from here.
    expect(steps).toEqual(STEPS);
  });

  test("the site may name its next page relative to itself", async () => {
    const { ports } = provider({
      callback: () => Response.json({ redirect_url: "/yushan/accounts" }),
    });
    expect(await readLinkList(ports)).toMatchObject({ listed: 2 });
  });

  for (const [name, options, reasonCode, steps] of [
    [
      "a sign-in page",
      { landing: "https://id.moneyforward.com/sign_in" },
      "unexpected-redirect",
      1,
    ],
    ["no token", { landing: `${SITE}/auth/me?return_url=vpass%3A%2F%2F` }, "invalid-response", 1],
    [
      "another host",
      { landing: "https://moneyforward.com/yushan/auth/me?token=t.1&return_url=vpass%3A%2F%2F" },
      "unexpected-redirect",
      1,
    ],
    ["an unavailable page", { pageStatus: 503 }, undefined, 1],
    ["a refused token", { login: () => new Response("{}", { status: 401 }) }, undefined, 2],
    ["no address for the token", { login: () => Response.json({}) }, "invalid-response", 2],
    [
      "an ID page that asks",
      { returned: "https://id.moneyforward.com/x" },
      "unexpected-redirect",
      3,
    ],
    [
      "another account's sign-in",
      { callback: () => Response.json({ email: "synthetic@example.invalid" }) },
      "session-not-authenticated",
      4,
    ],
    ["a refused list", { list: () => new Response("denied", { status: 403 }) }, undefined, 5],
    [
      "a stream that ends without the list",
      { list: () => new Response("event: ping\ndata: {}\n\n") },
      "invalid-response",
      5,
    ],
    ...["not json", "null", "{}", '{"account_list":{}}'].map(
      (data) =>
        [
          `a list that reads ${data}`,
          { list: () => stream(`event: account-list-update\ndata: ${data}\n\n`) },
          "invalid-response",
          5,
        ] as const,
    ),
  ] as const)
    test(`${name} stops the read there`, async () => {
      const site = provider(options);
      const error = await readLinkList(site.ports).catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(Error);
      expect((error as { reasonCode?: string }).reasonCode).toBe(reasonCode as string);
      expect(site.steps).toEqual(STEPS.slice(0, steps));
    });
});
