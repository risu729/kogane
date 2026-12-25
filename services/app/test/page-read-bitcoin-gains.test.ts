// `kogane.bitcoin-gains.read` and its route (ADR 0051, amendment of
// 2026-12-25): an execution repeated by later captures counted once, the last
// balance of each Tokyo day, a balance the trades do not explain kept without
// a gain, the pages walked by `next.arguments` only (ADR 0128), and the route's
// closed refusals. The arithmetic is tested in
// packages/domain/test/bitcoin-gains.test.ts. Every trade and amount is invented.
// Captures are dated after the fixture runs' fixed start (2026-09-02).
import { env } from "cloudflare:test";
import { beforeAll, describe, expect, it, vi } from "vitest";
import {
  validBitcoinDaysPage,
  validBitcoinGainsSummary,
  validBitcoinTradesPage,
} from "../../../packages/observation-shared/src/bitcoin-gains-contract.ts";
import { validApiResponse } from "../../../packages/observation-shared/src/api-validation.ts";
import { walkPages } from "../../../packages/observation-shared/test-support/paging-walk";
import { publishParse, seedRegistry, seedRun } from "./fixtures";
import { pageReadHarness } from "./page-read-harness";

const TOOL = "kogane.bitcoin-gains.read";
const PATH = "/api/v2/bitcoin-gains";
const page = pageReadHarness("bitcoin-gains-read");

type Trade = [
  id: string,
  at: string,
  direction: "buy" | "sell",
  quantity: string,
  price: string,
  commission: string | null,
];
/** 120 purchases of 0.01 BTC, one an hour, so the trades take two pages. */
const MANY = Array.from({ length: 120 }, (_, index): Trade => [
  `m${index}`,
  new Date(Date.UTC(2026, 0, 1, index)).toISOString(),
  "buy",
  "0.01",
  "1000000",
  "0",
]);
const LATER: Trade[] = [
  ["s1", "2026-11-02T10:00:00+09:00", "sell", "0.1", "1500005", "10"],
  ["s2", "2026-11-02T10:00:00+09:00", "sell", "0.1", "1500005", "11"],
];

async function parseOf(at: string, dataset: string, parser: string): Promise<number> {
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    vi.setSystemTime(new Date(at));
    const run = await seedRun({ source: "sbi-vc-trade", count: 1, dataset });
    const parse = await env.DB.prepare(
      `INSERT INTO parse_runs(fetch_artifact_id,parser_name,parser_version,parsed_at,status,warnings_json)
       VALUES(?,?,'0.3.0',?,'ok','[]') RETURNING id`,
    )
      .bind(run.artifacts[0]!.id, parser, at)
      .first<{ id: number }>();
    await publishParse(parse!.id);
    return parse!.id;
  } finally {
    vi.useRealTimers();
  }
}

async function executions(
  at: string,
  view: string,
  trades: Trade[],
  { pair = "BTC/JPY", corrected = false, account = "1" } = {},
) {
  const parse = await parseOf(at, `executions-${view}-page-0001`, "sbi-vc-executions");
  const [base, quote] = pair.split("/");
  await env.DB.batch(
    trades.map(([id, asOf, direction, quantity, price, commission], index) =>
      env.DB.prepare(
        `INSERT INTO transaction_observations(parse_run_id,source_account,external_id,description,as_of,raw_locator,extra_json)
         VALUES(?,'sbi-vc-trade:main',?,'spot',?,?,?)`,
      ).bind(
        parse,
        id,
        asOf,
        `json:$.body.list[${index}]`,
        JSON.stringify({
          fxAccountId: account,
          isCorrectedOrderExec: corrected,
          _kogane: {
            sourceView: view,
            direction,
            quantity: { text: quantity },
            price: { text: price },
            ...(commission === null ? {} : { commission: { text: commission } }),
            currencyPair: { base, quote },
          },
        }),
      ),
    ),
  );
}

async function balance(at: string, quantity: string, yen: string | null) {
  const parse = await parseOf(at, "cash-balances", "sbi-vc-cash-balances");
  await env.DB.batch(
    [
      ["BTC", quantity, yen],
      ["JPY", "777", "777"],
    ].map(([coin, amount, value]) =>
      env.DB.prepare(
        `INSERT INTO balance_observations(parse_run_id,source_account,metric,instrument,amount_text,amount_scale,raw_locator,extra_json)
         VALUES(?,'sbi-vc-trade:main','cash_balance',?,?,?,?,?)`,
      ).bind(
        parse,
        coin!,
        amount!,
        amount!.split(".")[1]?.length ?? 0,
        `json:$.${coin}`,
        JSON.stringify({
          fxAccountId: "1",
          ...(value === null ? {} : { baseCurrencyAmount: value }),
        }),
      ),
    ),
  );
}

beforeAll(async () => {
  await seedRegistry();
  await env.DB.batch([
    env.DB.prepare(
      "INSERT INTO producer_sources (producer_id,source_id) VALUES ('evidence-test','sbi-vc-trade')",
    ),
    env.DB.prepare(
      "INSERT INTO ingest_client_routes (ingest_client_id,producer_id,source_id) VALUES ('evidence-test','evidence-test','sbi-vc-trade')",
    ),
  ]);
  // Every capture repeats the trades; the last one lists the newest only.
  await executions("2026-10-01T00:00:00Z", "historical", MANY);
  await executions("2026-10-02T00:00:00Z", "historical", MANY);
  await executions("2026-11-03T00:00:00Z", "recent", LATER);
  await executions(
    "2026-11-03T00:00:00Z",
    "historical",
    [["e1", "2026-11-01T10:00:00+09:00", "buy", "1", "500000", "0"]],
    { pair: "ETH/JPY" },
  );
  await balance("2026-10-01T00:00:00Z", "1.2", "1,300,000");
  // Two captures on one Tokyo day: 14:59 UTC is still the 1st, 15:00 is the 2nd.
  await balance("2026-10-01T14:59:00Z", "1.2", "1310000");
  await balance("2026-10-01T15:00:00Z", "1.2", null);
  await balance("2026-11-03T00:00:00Z", "1", "1600000.5");
  await balance("2026-11-04T00:00:00Z", "1.05", "1700000");
}, 60_000);

const body = async (args: { view: string; offset?: number }) => {
  const query = new URLSearchParams(
    Object.entries(args).map(([name, value]) => [name, String(value)]),
  );
  const answer = await page.expectSameAnswer(`${PATH}?${query}`, TOOL, args);
  expect(answer.status).toBe(200);
  expect(validApiResponse(PATH, answer.body)).toBe(true);
  return answer.body as Record<string, any>;
};

describe(TOOL, () => {
  it("adds up each trade once and says what is left of the cost", async () => {
    const summary = await body({ view: "summary" });
    expect(validBitcoinGainsSummary(summary)).toBe(true);
    // 1.2 BTC for 1,200,000 yen; 0.2 of it sold for 2 × 150,000 (cut from
    // 150,000.5) and the commissions the exchange paid.
    expect(summary).toMatchObject({
      trades: { count: 121, fills: 122, first: MANY[0]![1], last: LATER[0]![1] },
      tradesCapturedAt: "2026-11-03T00:00:00.000Z",
      realisedGain: "100021",
      days: { count: 4, withoutGain: 2 },
      latest: { date: "2026-11-04", reasonCode: "balance_not_explained_by_trades" },
    });
  });

  it("lists the last balance of each Tokyo day, and why a day has no gain", async () => {
    const days = await body({ view: "days" });
    expect(validBitcoinDaysPage(days)).toBe(true);
    expect(
      days["items"].map((day: any) => [day.date, day.value, day.cost, day.gain, day.reasonCode]),
    ).toEqual([
      ["2026-11-04", "1700000", null, null, "balance_not_explained_by_trades"],
      ["2026-11-03", "1600000.5", "1000000", "600000.5", null],
      ["2026-10-02", null, "1200000", null, "provider_value_missing"],
      ["2026-10-01", "1310000", "1200000", "110000", null],
    ]);
    expect(days["capturedAt"]).toBe(days["items"][0].capturedAt);
  });

  it("lists every trade once across its pages by following only next.arguments", async () => {
    const walk = await walkPages({
      first: { view: "trades" },
      call: async (args) => {
        const answer = await page.mcp(TOOL, args);
        expect(answer.isError).toBe(false);
        expect(validBitcoinTradesPage(answer.body.data)).toBe(true);
        return answer.body.data as Record<string, unknown>;
      },
      items: (answer) => answer["items"] as { executedAt: string; fills: { ref: string }[] }[],
      id: (item) => item.fills[0]!.ref,
    });
    expect(walk.calls).toEqual([{ view: "trades" }, { view: "trades", offset: 100 }]);
    expect(walk.items).toHaveLength(121);
    // The two sales of one second are one item, and the newest.
    expect(walk.items[0]).toMatchObject({
      direction: "sell",
      yen: "300021",
      soldCost: "200000",
      gain: "100021",
      heldQuantity: "1",
      heldCost: "1000000",
      reasonCode: null,
      fills: [{ commission: "10" }, { commission: "11" }],
    });
  });

  it("refuses a malformed request with the route's closed codes", async () => {
    for (const [query, args, code] of [
      ["view=years", { view: "years" }, "invalid_query"],
      ["view=summary&offset=0", { view: "summary", offset: 0 }, "invalid_query"],
    ] as const) {
      const route = await page.route(`${PATH}?${query}`);
      expect(route).toMatchObject({ status: 400, body: { error: code } });
      expect((await page.http(TOOL, args)).status).toBe(400);
    }
    expect((await page.route(PATH)).status).toBe(400);
    expect((await page.route(`${PATH}?view=days&from=2026-01-01`)).status).toBe(400);
  });

  // These add rows, so they stay last: each leaves its own on the store.
  it("takes the newest capture of an execution, whatever order it was parsed in", async () => {
    const [id, at, direction, quantity] = MANY[0]!;
    await executions("2026-11-06T00:00:00Z", "historical", [
      [id, at, direction, quantity, "2000000", "0"],
    ]);
    await executions("2026-10-03T00:00:00Z", "historical", [
      [id, at, direction, quantity, "3000000", "0"],
    ]);
    const trades = await body({ view: "trades", offset: 120 });
    expect(trades["items"]).toMatchObject([{ yen: "20000", fills: [{ price: "2000000" }] }]);
    expect(trades["tradesCapturedAt"]).toBe("2026-11-06T00:00:00.000Z");
  });

  it("leaves the yen of a row without a commission, or of a corrected one, unknown", async () => {
    await executions("2026-11-07T00:00:00Z", "recent", [
      ["u1", "2026-11-06T10:00:00+09:00", "buy", "0.01", "1000000", null],
    ]);
    await executions(
      "2026-11-07T00:00:00Z",
      "recent",
      [["u2", "2026-11-06T11:00:00+09:00", "buy", "0.01", "1000000", "0"]],
      { corrected: true },
    );
    const { items } = await body({ view: "trades" });
    expect(items.slice(0, 2)).toMatchObject([
      { yen: null, fills: [{ price: "1000000", commission: null }] },
      { yen: null, fills: [{ price: "1000000", commission: null }] },
    ]);
  });

  it("refuses two accounts, and a trade without a quantity, instead of mixing or skipping", async () => {
    const refused = async (code: string) => {
      const answer = await page.expectSameAnswer(`${PATH}?view=summary`, TOOL, { view: "summary" });
      expect(answer).toMatchObject({ status: 409, body: { error: code } });
    };
    await executions(
      "2026-11-08T00:00:00Z",
      "recent",
      [["a1", "2026-11-07T10:00:00+09:00", "buy", "0.01", "1000000", "0"]],
      { account: "synthetic-2" },
    );
    await refused("several_accounts");
    await executions("2026-11-09T00:00:00Z", "recent", [
      ["a1", "2026-11-07T10:00:00+09:00", "buy", "0.01", "1000000", "0"],
      ["z1", "2026-11-07T11:00:00+09:00", "buy", "0", "1000000", "0"],
    ]);
    await refused("bitcoin_record_unreadable");
  });
});
