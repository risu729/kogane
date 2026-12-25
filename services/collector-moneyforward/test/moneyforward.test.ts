import { FakeR2Bucket } from "../../../packages/collection/test/fake-bucket";
import { readTerminal } from "../../../packages/collection/src/index";
import { afterEach, describe, expect, mock, setSystemTime, spyOn, test } from "bun:test";
import { CookieJar } from "../src/cookies";
import {
  collectMoneyForward,
  extractAccountContext,
  extractAccountDetailPaths,
  recentMonths,
} from "../src/moneyforward";
import type { MoneyForwardCredential } from "../src/types";
import { parseCredentialId } from "../src/webauthn";
import { alarmCollection, runSharedCollection } from "../src/worker";

const accountHosts = new Set(["account.moneyforward.com", "api.account.moneyforward.com"]);

describe("extractAccountDetailPaths", () => {
  test("deduplicates and sorts opaque account detail paths", () => {
    const html = `
      <a href="/accounts/show/z_2?x=1">two</a>
      <a href='/accounts/show/a-1#detail'>one</a>
      <a href="/accounts/show/z_2">duplicate</a>
      <a href="https://example.com/accounts/show/no">outside</a>
    `;
    expect(extractAccountDetailPaths(html)).toEqual(["/accounts/show/a-1", "/accounts/show/z_2"]);
  });
});

describe("extractAccountContext", () => {
  test("extracts the hidden identifiers and page CSRF token", () => {
    const html = `
      <meta name="csrf-token" content="csrf&amp;value">
      <input name="account[id_hash]" value="account_hash">
      <input value="42" name="service[id]">
    `;
    expect(extractAccountContext(html)).toEqual({
      accountIdHash: "account_hash",
      serviceId: "42",
      csrf: "csrf&value",
    });
  });

  test("decodes HTML entities exactly once", () => {
    const html = `
      <meta name="csrf-token" content="csrf&amp;quot;value">
      <input name="account[id_hash]" value="account_hash">
      <input value="42" name="service[id]">
    `;
    expect(extractAccountContext(html).csrf).toBe("csrf&quot;value");
  });
});

describe("recentMonths", () => {
  test("uses the Japan calendar month at the scheduled run time", () => {
    expect(recentMonths(new Date("2026-08-31T21:15:00Z"), 2)).toEqual([
      { year: 2026, month: 9, label: "2026-09" },
      { year: 2026, month: 8, label: "2026-08" },
    ]);
  });
});

// One run asks every account for the same twelve months: the window is
// computed once, from the run's start instant, so a run that crosses a JST
// month boundary between two accounts does not shift the later account's
// window. The provider is a synthetic fetcher; the system clock is mocked.
describe("the month window is one per run", () => {
  afterEach(() => {
    setSystemTime();
    mock.restore();
  });
  // 2026-08-31 23:59:59 JST and, a minute later, 2026-09-01 00:00:59 JST.
  const BEFORE_BOUNDARY = new Date("2026-08-31T14:59:59Z");
  const AFTER_BOUNDARY = new Date("2026-08-31T15:00:59Z");
  const AUGUST_WINDOW = recentMonths(BEFORE_BOUNDARY, 12).map(
    (month) => `${month.year}/${month.month}/1`,
  );

  test("an account fetched after the boundary keeps the window read at the start", async () => {
    setSystemTime(BEFORE_BOUNDARY);
    const flow = await syntheticProvider({
      onAccountDetail: (index) => {
        if (index === 1) setSystemTime(AFTER_BOUNDARY);
      },
    });
    const result = await collectMoneyForward({
      credential: flow.credential,
      fetcher: flow.fetcher,
    });
    expect(result.accountDetailCount).toBe(2);
    expect(result.monthlyFragmentCount).toBe(24);
    expect(flow.monthsByAccount.get("hash-a")).toEqual(AUGUST_WINDOW);
    expect(flow.monthsByAccount.get("hash-b")).toEqual(AUGUST_WINDOW);
  });

  test("a given run start instant decides the window, not the clock at fetch time", async () => {
    setSystemTime(AFTER_BOUNDARY);
    const flow = await syntheticProvider();
    await collectMoneyForward({
      credential: flow.credential,
      fetcher: flow.fetcher,
      startedAt: BEFORE_BOUNDARY,
    });
    expect(flow.monthsByAccount.get("hash-a")).toEqual(AUGUST_WINDOW);
    expect(flow.monthsByAccount.get("hash-b")).toEqual(AUGUST_WINDOW);
  });

  async function sharedRun(startedAt: Date, requested = false, due = startedAt) {
    const log = spyOn(console, "log").mockImplementation(() => {});
    spyOn(console, "error").mockImplementation(() => {});
    setSystemTime(startedAt);
    // The clock crosses the boundary after the run started, before any account.
    const flow = await syntheticProvider({
      onSignIn: () => setSystemTime(Math.max(Date.now(), AFTER_BOUNDARY.getTime())),
    });
    spyOn(globalThis, "fetch").mockImplementation(flow.fetcher as typeof fetch);
    const data = new FakeR2Bucket();
    const result = await alarmCollection(
      Object.assign({} as Env, {
        MONEYFORWARD_CREDENTIAL_JSON: JSON.stringify(flow.credential),
        COLLECTOR_SCHEMA_VERSION: "test",
        DATA: data,
      }),
      "cron",
      due.getTime(),
      requested,
    );
    expect(result.status).toBe("completed");
    const read = await readTerminal(data, "moneyforward-me", result.runIds[0]!);
    if (read.outcome !== "found") throw new Error("terminal missing");
    const terminal = read.manifest;
    expect(terminal.startedAt).toBe(startedAt.toISOString());
    const logged = log.mock.calls
      .map(([line]) => JSON.parse(String(line)) as { event?: string; range?: string })
      .find((line) => line.event === "moneyforward-shared-collection");
    return {
      months: [flow.monthsByAccount.get("hash-a"), flow.monthsByAccount.get("hash-b")],
      scopeKind: terminal.requestedScope.scopeKind,
      range: logged?.range,
    };
  }

  test("the scheduled run asks for the three recent months of its own startedAt", async () => {
    const recent = ["2026/6/1", "2026/7/1", "2026/8/1"];
    expect([...AUGUST_WINDOW].sort().slice(-3)).toEqual(recent);
    const run = await sharedRun(BEFORE_BOUNDARY);
    expect(run.months.map((months) => [...months!].sort())).toEqual([recent, recent]);
    expect(run).toMatchObject({ scopeKind: "unspecified", range: "recent" });
  });

  test("a requested run and one on the 1st in Tokyo ask for all twelve", async () => {
    expect(await sharedRun(BEFORE_BOUNDARY, true)).toEqual({
      months: [AUGUST_WINDOW, AUGUST_WINDOW],
      scopeKind: "full_snapshot",
      range: "all",
    });
    mock.restore();
    const september = recentMonths(AFTER_BOUNDARY, 12).map(
      (month) => `${month.year}/${month.month}/1`,
    );
    expect(await sharedRun(AFTER_BOUNDARY)).toEqual({
      months: [september, september],
      scopeKind: "full_snapshot",
      range: "all",
    });
    // Due on the 1st, started on the 2nd: it still reads everything.
    mock.restore();
    const late = new Date(AFTER_BOUNDARY.getTime() + 86_400_000);
    expect(await sharedRun(late, false, AFTER_BOUNDARY)).toMatchObject({ range: "all" });
  });
});

// A securities account's page has no transaction ledger (observed 2026-12-24):
// it stopped the whole run, so every other account went uncollected too.
describe("an account without a transaction ledger", () => {
  test("its page is stored, no month is asked for it, and the next account is read", async () => {
    const flow = await syntheticProvider({
      detailBody: (hash) =>
        hash === "hash-a"
          ? `<section class="accounts-form">synthetic</section></body></html>`
          : undefined,
    });
    const result = await collectMoneyForward({
      credential: flow.credential,
      fetcher: flow.fetcher,
    });
    expect(result.accountDetailCount).toBe(2);
    expect(result.monthlyFragmentCount).toBe(12);
    expect([...flow.monthsByAccount.keys()]).toEqual(["hash-b"]);
    expect(
      result.artifacts.filter((a) => a.dataset === "account-detail").map((a) => a.filename),
    ).toEqual(["account-detail-01.html", "account-detail-02.html"]);
  });

  for (const [name, body] of [
    ["a page that is not an account's", "<p>synthetic error</p></body></html>"],
    ["an account's page cut short", `<section class="accounts-form">synthetic</section>`],
  ] as const) {
    test(`${name} still stops the run`, async () => {
      const flow = await syntheticProvider({ detailBody: () => body });
      await expect(
        collectMoneyForward({ credential: flow.credential, fetcher: flow.fetcher }),
      ).rejects.toMatchObject({ reasonCode: "missing-account-context" });
    });
  }
});

// Money Forward keeps one total per day for each linked account and erases it
// with the link, so the run stores the chart script beside the account's page.
describe("the asset history of an account", () => {
  afterEach(() => mock.restore());

  test("is stored for every account, one without a ledger included", async () => {
    const flow = await syntheticProvider({
      detailBody: (hash) =>
        hash === "hash-a"
          ? `<section class="accounts-form">synthetic</section></body></html>`
          : undefined,
    });
    const stages: string[] = [];
    const result = await collectMoneyForward({ ...flow, onStage: (stage) => stages.push(stage) });
    expect(result.assetHistoryCount).toBe(2);
    expect(stages.filter((stage) => stage === "asset-history")).toHaveLength(2);
    expect(result.artifacts.filter((a) => a.dataset === "asset-history")).toEqual([
      {
        dataset: "asset-history",
        filename: "account-01-asset-history.js",
        mediaType: "text/javascript; charset=utf-8",
        body: chart("hash-a"),
      },
      {
        dataset: "asset-history",
        filename: "account-02-asset-history.js",
        mediaType: "text/javascript; charset=utf-8",
        body: chart("hash-b"),
      },
    ]);
  });

  for (const [reasonCode, answer] of [
    ["http-status", () => new Response("synthetic", { status: 500 })],
    ["http-status", () => new Response(null, { status: 302, headers: { location: "/sign_in" } })],
    ["unexpected-body", () => new Response("<html>synthetic</html>")],
    ["unexpected-body", () => new Response("var categoriesData = [\n  ]")],
    ["request-failed", () => Promise.reject(new Error("synthetic"))],
    ["request-failed", (signal: AbortSignal) => stalled(signal)],
    ["request-failed", (signal: AbortSignal) => new Response(stalledBody(signal))],
  ] as const) {
    test(`an unusable answer (${reasonCode}) is logged and the run goes on`, async () => {
      const lines: string[] = [];
      spyOn(console, "log").mockImplementation((line) => void lines.push(String(line)));
      const flow = await syntheticProvider({
        assetHistory: (hash, init) =>
          hash === "hash-a" ? answer(init!.signal!) : new Response(chart(hash)),
      });
      const result = await collectMoneyForward({ ...flow, assetHistoryTimeoutMs: 20 });
      expect(result.monthlyFragmentCount).toBe(24);
      expect(result.assetHistoryCount).toBe(1);
      expect(
        result.artifacts.filter((a) => a.dataset === "asset-history").map((a) => a.filename),
      ).toEqual(["account-02-asset-history.js"]);
      expect(lines).toHaveLength(1);
      expect(JSON.parse(lines[0]!)).toMatchObject({
        event: "moneyforward-asset-history-unavailable",
        account: "01",
        reasonCode,
      });
      expect(lines[0]).not.toMatch(/hash-a|synthetic/u);
    });
  }

  test("a refused answer that clears the session leaves it for the other requests", async () => {
    spyOn(console, "log").mockImplementation(() => {});
    const flow = await syntheticProvider({
      session: "session=synthetic",
      assetHistory: () =>
        new Response(null, {
          status: 302,
          headers: { location: "/sign_in", "set-cookie": "session=; Path=/; Max-Age=0" },
        }),
    });
    const result = await collectMoneyForward(flow);
    expect(result.monthlyFragmentCount).toBe(24);
    expect(result.assetHistoryCount).toBe(0);
  });
});

// The collector records its login before the assertion is posted (ADR 0140),
// so the Processor finds the row when Money Forward's notice arrives.
describe("login record", () => {
  test("is written after the challenge and before the assertion is submitted", async () => {
    const flow = await syntheticProvider();
    const steps: string[] = [];
    await collectMoneyForward({
      credential: flow.credential,
      fetcher: async (input, init) => {
        const url = new URL(input instanceof Request ? input.url : String(input));
        if (url.pathname.startsWith("/webauthn/")) steps.push(url.pathname);
        return flow.fetcher(input, init);
      },
      beforeLogin: async () => {
        steps.push("record");
      },
    });
    expect(steps).toEqual(["/webauthn/assertion/options", "record", "/webauthn/assertion"]);
  });
});

// The links are refreshed after the sign-in is proven and before any page that
// is stored (ADR 0132, amendment 2026-12-24).
describe("link refresh", () => {
  const list = (fetchedAt: string) =>
    `event: account-list-update\ndata: ${JSON.stringify({
      account_list: [
        {
          id: "link-1",
          service_name: "エポス合成",
          last_aggregated_at: fetchedAt,
          next_aggregated_at: "2040-01-01T00:00:00+09:00",
          is_suspended: false,
          status_code: 0,
        },
      ],
    })}\n\n`;
  /**
   * The account site's sign-in (observed 2026-12-24), or undefined for any other
   * request. Each step answers only what the step before it handed out.
   */
  function siteSignIn(url: URL, init?: RequestInit): Response | undefined {
    const headers = new Headers(init?.headers);
    const redirect = (location: string, cookie: string) =>
      new Response(null, { status: 302, headers: { location, "set-cookie": cookie } });
    const site = "https://account.moneyforward.com/yushan";
    switch (`${url.hostname}${url.pathname}`) {
      case "moneyforward.com/vault":
        return redirect(
          `${site}/auth/me?token=synthetic-token&return_url=vpass%3A%2F%2F`,
          "renewed=by-vault; Domain=moneyforward.com; Path=/; Secure",
        );
      case "account.moneyforward.com/yushan/auth/me":
      case "account.moneyforward.com/yushan/mfid/callback":
        return new Response("<html></html>");
      case "api.account.moneyforward.com/mfid/login":
        expect(headers.get("authorization")).toBe("Bearer synthetic-token");
        return Response.json({ redirect_url: "https://id.moneyforward.com/oauth/authorize" });
      // The ID may ask which account to use, as it does before `/accounts`.
      case "id.moneyforward.com/oauth/authorize":
        return redirect("https://id.moneyforward.com/account_selector", "chosen=0; Path=/");
      case "id.moneyforward.com/account_selector":
        return new Response(
          `<script>gon.accounts=[{"active":false,"formAction":"/other"},{"active":true,"formAction":"/synthetic-select"}];gon.x=1</script>`,
        );
      case "id.moneyforward.com/synthetic-select":
        return redirect(`${site}/mfid/callback?code=synthetic-code&state=s`, "id=1; Path=/");
      case "api.account.moneyforward.com/mfid/callback":
        expect(url.searchParams.get("code")).toBe("synthetic-code");
        return Response.json(
          { redirect_url: "vpass://" },
          { headers: { "set-cookie": "site=signed-in; Path=/; Secure; HttpOnly" } },
        );
    }
    return undefined;
  }
  async function run(
    answer: (route: string, pressed: boolean) => Response | Promise<Response>,
    options: { secondIndex?: () => Response; stored?: string[] } = {},
  ) {
    const flow = await syntheticProvider();
    const steps: string[] = [];
    let pressed = false;
    let indexes = 0;
    const collection = await collectMoneyForward({
      credential: flow.credential,
      fetcher: async (input, init) => {
        const url = new URL(input instanceof Request ? input.url : String(input));
        const route = `${url.hostname}${url.pathname}`;
        const cookie = new Headers(init?.headers).get("cookie") ?? "";
        const signIn = siteSignIn(url, init);
        if (signIn) {
          expect(init?.signal).toBeInstanceOf(AbortSignal);
          return signIn;
        }
        if (accountHosts.has(url.hostname)) {
          expect(init?.signal).toBeInstanceOf(AbortSignal);
          expect(cookie).toContain("site=signed-in");
          const response = answer(route, pressed);
          if (init?.method === "POST") {
            pressed = true;
            steps.push("press");
          }
          return response;
        }
        if (route === "moneyforward.com/accounts") {
          indexes += 1;
          steps.push("index");
          if (indexes === 2 && options.secondIndex) return options.secondIndex();
        }
        if (url.pathname.startsWith("/accounts/show/"))
          steps.push(cookie.includes("renewed") ? "detail renewed" : "detail");
        return flow.fetcher(input, init);
      },
      linkRefresh: {
        beforePress: async (institution) => {
          steps.push(`record ${institution}`);
        },
        onResult: (result) => steps.push(`result ${result.pressed}/${result.finished}`),
        onFailure: () => steps.push("failure"),
        sleep: async () => {},
      },
    });
    expect(collection.accountDetailCount).toBe(2);
    expect(collection.monthlyFragmentCount).toBe(24);
    const lists = collection.artifacts.filter((artifact) => artifact.dataset === "link-list");
    expect(collection.linkListCount).toBe(lists.length);
    options.stored?.push(
      ...lists.map(({ filename, body }) => {
        const [link] = (JSON.parse(body) as { account_list: { last_aggregated_at: string }[] })
          .account_list;
        return `${filename} ${link!.last_aggregated_at.slice(0, 4)}`;
      }),
    );
    return steps;
  }
  const healthy = (route: string, pressed: boolean) =>
    route === "api.account.moneyforward.com/accounts"
      ? new Response(list(pressed ? "2039-01-01T00:00:00+09:00" : "2020-01-01T00:00:00+09:00"))
      : new Response(null, { status: 200 });

  test("presses before the stored index is read, and goes on with the session it left", async () => {
    const stored: string[] = [];
    expect(await run(healthy, { stored })).toEqual([
      "index",
      "record エポス合成",
      "press",
      "result 1/1",
      "index",
      "detail renewed",
      "detail renewed",
    ]);
    expect(stored).toEqual(["link-list-before.json 2020", "link-list-after.json 2039"]);
  });

  test("stores the last list read while waiting, not the first after the press", async () => {
    const stored: string[] = [];
    let polls = 0;
    await run(
      (route, pressed) => healthy(route, pressed && route.endsWith("/accounts") && ++polls > 1),
      { stored },
    );
    expect(polls).toBe(2);
    expect(stored).toEqual(["link-list-before.json 2020", "link-list-after.json 2039"]);
  });

  test("a refresh that fails or gets no answer leaves the collection as it was", async () => {
    for (const answer of [
      () => new Response("denied", { status: 403 }),
      () => Promise.reject(new DOMException("timed out", "TimeoutError")),
    ]) {
      const asked: string[] = [];
      const stored: string[] = [];
      const steps = await run(
        (route) => {
          asked.push(route);
          return answer();
        },
        { stored },
      );
      expect(stored).toEqual([]);
      expect(steps).toEqual(["index", "failure", "detail", "detail"]);
      expect(asked).toEqual(["api.account.moneyforward.com/accounts"]);
    }
  });

  test("an index that cannot be read again leaves the one already read", async () => {
    for (const secondIndex of [
      () => new Response("unavailable", { status: 503 }),
      () => new Response(null, { status: 302, headers: { location: "https://evil.example/" } }),
    ]) {
      const stored: string[] = [];
      expect((await run(healthy, { secondIndex, stored })).slice(-5)).toEqual([
        "result 1/1",
        "index",
        "failure",
        "detail",
        "detail",
      ]);
      expect(stored).toHaveLength(2);
    }
  });

  test("the Worker presses only when enabled, records an EPOS press and logs no link", async () => {
    for (const enabled of ["1", "0"]) {
      const lines: string[] = [];
      for (const level of ["log", "warn", "error"] as const)
        spyOn(console, level).mockImplementation((line: string) => {
          lines.push(line);
        });
      const flow = await syntheticProvider();
      const presses: string[] = [];
      spyOn(globalThis, "fetch").mockImplementation((async (
        input: string | URL | Request,
        init?: RequestInit,
      ) => {
        const url = new URL(input instanceof Request ? input.url : String(input));
        const signIn = siteSignIn(url, init);
        if (signIn) return signIn;
        if (init?.method === "POST" && url.hostname === "api.account.moneyforward.com") {
          presses.push(url.pathname);
          return new Response(null, { status: 403 });
        }
        return accountHosts.has(url.hostname)
          ? new Response(list("2020-01-01T00:00:00+09:00"))
          : flow.fetcher(input, init);
      }) as typeof fetch);
      const result = await runSharedCollection(
        Object.assign({} as Env, {
          MONEYFORWARD_CREDENTIAL_JSON: JSON.stringify(flow.credential),
          COLLECTOR_SCHEMA_VERSION: "test",
          LINK_REFRESH_ENABLED: enabled,
          DATA: new FakeR2Bucket(),
        }),
      );
      mock.restore();
      expect(result.status).toBe("success");
      expect(presses).toEqual(enabled === "1" ? ["/accounts/aggregate/link-1"] : []);
      const records = lines.map((line) => JSON.parse(line) as Record<string, unknown>);
      // This Env has no database, so the record that would be written is logged.
      expect(
        records.filter((record) => record["channel"] === "moneyforward-refresh"),
      ).toMatchObject(
        enabled === "1" ? [{ event: "provider-login-unrecorded", source: "epos" }] : [],
      );
      expect(
        records.filter((record) => record["event"] === "moneyforward-link-refresh"),
      ).toMatchObject(
        enabled === "1"
          ? [{ status: "completed", listed: 1, due: 1, pressed: 0, refused: 1, finished: 0 }]
          : [],
      );
      expect(lines.join("\n")).not.toMatch(/link-1|エポス|synthetic-(?:token|code)/u);
    }
  });
});

/**
 * A synthetic Money Forward that signs in with a generated passkey and lists
 * two accounts; it records the `from` month of every monthly request by
 * account. No value here is from a provider.
 */
/** The chart script's shape (observed 2026-12-24), with a synthetic day and value. */
function chart(name: string): string {
  return `var categoriesData = [\n    \n    '2026-01-01'\n  ]\n var series = [{ name: '${name}', data: [1] }]`;
}

/** An answer that never comes; like `fetch`, it ends only when the request is aborted. */
function stalled(signal: AbortSignal): Promise<Response> {
  return new Promise((_, reject) =>
    signal.addEventListener("abort", () => reject(signal.reason as Error)),
  );
}

/** A body that starts and never ends, until the request is aborted. */
function stalledBody(signal: AbortSignal): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode("var categoriesData"));
      signal.addEventListener("abort", () => controller.error(signal.reason));
    },
  });
}

async function syntheticProvider(
  hooks: {
    onSignIn?: () => void;
    onAccountDetail?: (index: number) => void;
    /** Replaces the two identity inputs of an account's page. */
    detailBody?: (hash: string) => string | undefined;
    /** Answers the asset history request; a chart with one day by default. */
    assetHistory?: (hash: string, init?: RequestInit) => Response | Promise<Response>;
    /** Answers `/cf/fetch` only while the request still carries this cookie. */
    session?: string;
  } = {},
) {
  const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
    "sign",
    "verify",
  ]);
  const credential: MoneyForwardCredential = {
    rpId: "id.moneyforward.com",
    origin: "https://id.moneyforward.com",
    credentialId: "00112233-4455-6677-8899-aabbccddeeff",
    counter: 0,
    keyValue: Buffer.from(await crypto.subtle.exportKey("pkcs8", pair.privateKey)).toString(
      "base64url",
    ),
  };
  const accounts = ["hash-a", "hash-b"];
  const monthsByAccount = new Map<string, string[]>();
  const csrf = '<meta name="csrf-token" content="synthetic-csrf">';
  const fetcher = async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const route = `${url.hostname}${url.pathname}`;
    if (route === "id.moneyforward.com/sign_in") {
      hooks.onSignIn?.();
      return new Response(csrf);
    }
    if (route === "id.moneyforward.com/webauthn/assertion/options")
      return Response.json({ challenge: "synthetic-challenge" });
    if (route === "id.moneyforward.com/webauthn/assertion")
      return Response.json({ redirectPath: "/me" });
    if (route === "id.moneyforward.com/me") return new Response("<html></html>");
    if (route === "moneyforward.com/accounts")
      return new Response(
        `<a href="/sign_out">out</a>${accounts.map((hash) => `<a href="/accounts/show/${hash}">x</a>`).join("")}`,
        hooks.session ? { headers: { "set-cookie": `${hooks.session}; Path=/; Secure` } } : {},
      );
    if (url.hostname === "moneyforward.com" && url.pathname.startsWith("/accounts/show/")) {
      const hash = url.pathname.slice("/accounts/show/".length);
      hooks.onAccountDetail?.(accounts.indexOf(hash));
      return new Response(
        `<html>${csrf}<body>${
          hooks.detailBody?.(hash) ??
          `<input name="account[id_hash]" value="${hash}"><input name="service[id]" value="1">`
        }`,
      );
    }
    if (route === "moneyforward.com/cf/fetch") {
      if (hooks.session && new Headers(init?.headers).get("cookie") !== hooks.session)
        return new Response("signed out", { status: 401 });
      const form = new URLSearchParams(String(init?.body));
      const hash = form.get("account_id_hash") ?? "";
      monthsByAccount.set(hash, [...(monthsByAccount.get(hash) ?? []), form.get("from") ?? ""]);
      return new Response("<table></table>");
    }
    if (route === "moneyforward.com/update_chart/all") {
      const hash = url.searchParams.get("account_id_hash") ?? "";
      const asked =
        url.search === `?account_id_hash=${hash}&include_lia=true&type=account` &&
        new Headers(init?.headers).get("x-requested-with") === "XMLHttpRequest";
      if (!asked) return new Response("unexpected", { status: 404 });
      return hooks.assetHistory?.(hash, init) ?? new Response(chart(hash));
    }
    return new Response("unexpected", { status: 404 });
  };
  return { credential, fetcher, monthsByAccount };
}

describe("CookieJar", () => {
  test("a clone's later cookies do not reach the original", () => {
    const page = new URL("https://moneyforward.com/accounts");
    const set = (value: string) =>
      new Response("", { headers: { "set-cookie": `session=${value}; Path=/; Secure` } });
    const jar = new CookieJar();
    jar.absorb(page, set("first"));
    const copy = jar.clone();
    copy.absorb(page, set("second"));
    expect(copy.header(page)).toBe("session=second");
    expect(jar.header(page)).toBe("session=first");
  });

  test("keeps same-name cookies isolated by host and path", () => {
    const jar = new CookieJar();
    jar.absorb(
      new URL("https://id.moneyforward.com/sign_in"),
      new Response("", { headers: { "set-cookie": "session=id; Path=/; Secure" } }),
    );
    jar.absorb(
      new URL("https://moneyforward.com/auth/mfid"),
      new Response("", { headers: { "set-cookie": "session=me; Path=/; Secure" } }),
    );
    expect(jar.header(new URL("https://id.moneyforward.com/me"))).toBe("session=id");
    expect(jar.header(new URL("https://moneyforward.com/accounts"))).toBe("session=me");
  });
});

describe("parseCredentialId", () => {
  test("converts Bitwarden UUID credential IDs to the raw 16 bytes", () => {
    expect(
      Buffer.from(parseCredentialId("00112233-4455-6677-8899-aabbccddeeff")).toString("hex"),
    ).toBe("00112233445566778899aabbccddeeff");
  });
});
