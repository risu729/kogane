// Pressing MoneyForward's 更新 before a collection (ADR 0132, amendment
// 2026-12-24) against a synthetic account site. Shapes follow the event stream
// seen on 2026-12-24; no id, name or time is from a provider.
import { describe, expect, test } from "bun:test";
import { parseLinkList, refreshLinks, type LinkRefreshPorts } from "../src/link-refresh";

const NOW = Date.parse("2040-01-10T21:15:00.000Z");
const jst = (ms: number) =>
  new Date(ms + 9 * 3_600_000).toISOString().replace(/\.\d{3}Z$/u, "+09:00");
const HOUR = 3_600_000;

interface Row {
  id: string;
  service_name: string;
  last_aggregated_at: string;
  next_aggregated_at: string | null;
  is_suspended: boolean;
  status_code: number;
}
const row = (id: string, hoursAgo: number, over: Partial<Row> = {}): Row => ({
  id,
  service_name: `合成${id}`,
  last_aggregated_at: jst(NOW - hoursAgo * HOUR),
  next_aggregated_at: jst(NOW + 48 * HOUR),
  is_suspended: false,
  status_code: 0,
  ...over,
});
const event = (rows: readonly Row[]) =>
  `event: account-list-update\ndata: ${JSON.stringify({ account_list: rows })}\n\n`;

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
  rows: Row[],
  options: {
    landing?: string;
    press?: (id: string) => Response;
    /** Minutes until a pressed link's update ends; Infinity never ends. */
    ends?: (id: string) => number;
    /** What an ended update leaves besides its time. */
    ended?: Partial<Row>;
    /** How long each press takes to be answered. */
    pressMs?: number;
  } = {},
) {
  let clock = NOW;
  const steps: string[] = [];
  const secrets: string[] = [];
  const pressedAt = new Map<string, number>();
  const ports: LinkRefreshPorts = {
    open: async (url) => {
      steps.push(`open ${url}`);
      return {
        url: new URL(options.landing ?? "https://account.moneyforward.com/yushan/accounts"),
        response: new Response("<html></html>"),
      };
    },
    send: async (url, init) => {
      if (init.method !== "POST") {
        expect(url.toString()).toBe("https://api.account.moneyforward.com/accounts");
        return stream(
          event(
            rows.map((value) => {
              const at = pressedAt.get(value.id);
              const ended =
                at === undefined ? Infinity : at + (options.ends?.(value.id) ?? 0) * 60_000;
              return ended <= clock
                ? { ...value, last_aggregated_at: jst(ended), ...options.ended }
                : value;
            }),
          ),
        );
      }
      const id = decodeURIComponent(url.pathname.split("/").at(-1)!);
      expect(url.pathname).toStartWith("/accounts/aggregate/");
      expect(init.body).toBeUndefined();
      steps.push(`press ${id}`);
      clock += options.pressMs ?? 0;
      const answer = options.press?.(id) ?? new Response(null, { status: 200 });
      if (answer.ok) pressedAt.set(id, clock);
      return answer;
    },
    beforePress: async (name) => {
      steps.push(`record ${name}`);
    },
    secret: (id) => {
      secrets.push(id);
    },
    sleep: async (ms) => {
      clock += ms;
    },
    now: () => clock,
  };
  return { ports, steps, secrets, elapsed: () => clock - NOW };
}

describe("refreshLinks", () => {
  test("records and presses each due link once, then waits for the updates to end", async () => {
    const { ports, steps, secrets, elapsed } = provider(
      [row("a", 30), row("b", 300), row("c", 2)],
      {
        ends: (id) => (id === "b" ? 1 : 0),
      },
    );
    expect(await refreshLinks(ports)).toEqual({
      listed: 3,
      due: 2,
      pressed: 2,
      refused: 0,
      finished: 2,
    });
    expect(steps).toEqual([
      "open https://moneyforward.com/vault?return_url=vpass://",
      "record 合成a",
      "press a",
      "record 合成b",
      "press b",
    ]);
    expect(elapsed()).toBeLessThan(2 * 60_000);
    expect(secrets).toEqual(["a", "b", "c"]);
  });

  test("leaves alone what needs the owner, is suspended or is never updated by itself", async () => {
    const { ports, steps } = provider([
      row("auth", 300, { status_code: 2, next_aggregated_at: null }),
      row("manual", 3000, { next_aggregated_at: null }),
      row("suspended", 300, { is_suspended: true }),
      row("fresh", 19.9),
    ]);
    expect(await refreshLinks(ports)).toEqual({
      listed: 4,
      due: 0,
      pressed: 0,
      refused: 0,
      finished: 0,
    });
    expect(steps).toHaveLength(1);
  });

  test("a refused press is not repeated and does not stop the others", async () => {
    const { ports, steps } = provider([row("a", 30), row("b", 30), row("c", 30)], {
      press: (id) => {
        if (id === "a") return new Response(null, { status: 429 });
        if (id === "b") throw new TypeError("network");
        return new Response(null, { status: 200 });
      },
    });
    expect(await refreshLinks(ports)).toMatchObject({
      due: 3,
      pressed: 1,
      refused: 2,
      finished: 1,
    });
    expect(steps.filter((step) => step.startsWith("press"))).toEqual([
      "press a",
      "press b",
      "press c",
    ]);
  });

  test("an update that ends in a state that needs the owner has ended", async () => {
    const { ports, elapsed } = provider([row("a", 30)], {
      ended: { status_code: 2, next_aggregated_at: null },
    });
    expect(await refreshLinks(ports)).toMatchObject({ pressed: 1, finished: 1 });
    expect(elapsed()).toBeLessThan(60_000);
  });

  test("slow answers stop the presses after three minutes and the refresh after five", async () => {
    const { ports, elapsed } = provider(
      Array.from({ length: 30 }, (_, index) => row(`link-${index}`, 30)),
      { pressMs: 20_000, ends: () => Infinity },
    );
    const result = await refreshLinks(ports);
    expect(result).toMatchObject({ due: 30, finished: 0 });
    expect(result.pressed).toBeLessThan(10);
    expect(elapsed()).toBeLessThanOrEqual(5 * 60_000 + 10_000);
  });

  test("an update that does not end stops the wait after five minutes", async () => {
    const { ports, elapsed } = provider([row("a", 30)], { ends: () => Infinity });
    expect(await refreshLinks(ports)).toMatchObject({ pressed: 1, finished: 0 });
    expect(elapsed()).toBeLessThanOrEqual(5 * 60_000 + 10_000);
  });

  test("another landing page, such as a sign-in, presses nothing", async () => {
    const { ports, steps } = provider([row("a", 30)], {
      landing: "https://id.moneyforward.com/sign_in",
    });
    await expect(refreshLinks(ports)).rejects.toMatchObject({ reasonCode: "unexpected-redirect" });
    expect(steps).toHaveLength(1);
  });

  test("a stream that ends without the list, or is refused, fails", async () => {
    for (const answer of [
      () => new Response("event: ping\ndata: {}\n\n"),
      () => new Response("denied", { status: 403 }),
    ]) {
      const { ports } = provider([]);
      await expect(refreshLinks({ ...ports, send: async () => answer() })).rejects.toThrow();
    }
  });
});

describe("parseLinkList", () => {
  test("refuses another shape instead of pressing by guess", () => {
    for (const bad of [
      "not json",
      "null",
      "{}",
      JSON.stringify({ account_list: [null] }),
      JSON.stringify({ account_list: [{ ...row("a", 1), id: 1 }] }),
      JSON.stringify({ account_list: [{ ...row("a", 1), service_name: null }] }),
      // Without its offset the Worker would read a Tokyo time as UTC.
      JSON.stringify({
        account_list: [{ ...row("a", 1), last_aggregated_at: "2040-01-10T21:15:00" }],
      }),
      JSON.stringify({ account_list: [{ ...row("a", 1), next_aggregated_at: "tomorrow" }] }),
      JSON.stringify({ account_list: Array.from({ length: 101 }, () => row("a", 1)) }),
    ])
      expect(() => parseLinkList(bad)).toThrow("Money Forward provider response was unexpected");
  });
});
