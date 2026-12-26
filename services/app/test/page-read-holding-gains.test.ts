// `kogane.holding-gains.read` and its route (docs/calculation-and-reports.md,
// "Gains over time"): the newest complete capture of each list, one stock at
// the last capture of each Tokyo day, amounts paired with their own holding,
// an amount that is not stated kept null, the pages walked by `next.arguments`
// only (ADR 0128), and the route's closed refusals. Every stock is invented.
import { env } from "cloudflare:test";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { validHoldingGainsPage } from "../../../packages/observation-shared/src/holding-gains-contract.ts";
import { validApiResponse } from "../../../packages/observation-shared/src/api-validation.ts";
import { walkPages } from "../../../packages/observation-shared/test-support/paging-walk";
import { publishParse, seedRegistry, seedRun } from "./fixtures";
import { pageReadHarness } from "./page-read-harness";

const TOOL = "kogane.holding-gains.read";
const PATH = "/api/v2/holding-gains";
const page = pageReadHarness("holding-gains-read");

interface Holding {
  code: string;
  account: string | number;
  /** The deposit type of a Japanese stock, when two share an account class. */
  deposit?: string;
  market?: string;
  quantity: string;
  /** Yen, then dollars for a US stock. */
  unitCost: [string, string?];
  metrics: Record<string, string>;
}
const domestic = (code: string, account: string, value: string, gain: string): Holding => ({
  code,
  account,
  quantity: "10",
  unitCost: ["100.5"],
  metrics: {
    acquisition_unit_price: "100.5",
    kaitsuke_price: "1005",
    market_value: value,
    profit_loss: gain,
  },
});
const foreign = (code: string, account: string, value: string, own: string): Holding => ({
  code,
  account,
  quantity: "3",
  unitCost: ["15,000", "100.10"],
  metrics: {
    evaluation_amount: value,
    evaluation_profit_loss: "-500",
    frn_evaluation_amount: own,
    frn_evaluation_profit_loss: "9.70",
  },
});

/** Worth 15 yen and one dollar, with the two stated gains. */
const split = (code: string, gain: string, ownGain: string): Holding => {
  const holding = foreign(code, "NORMAL", "15", "1");
  return {
    ...holding,
    metrics: {
      ...holding.metrics,
      evaluation_profit_loss: gain,
      frn_evaluation_profit_loss: ownGain,
    },
  };
};

async function capture(
  at: string,
  list: "domestic" | "foreign",
  holdings: Holding[],
  complete = true,
) {
  let parseId: number;
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    vi.setSystemTime(new Date(at));
    const run = await seedRun({
      source: "sbi-securities",
      count: 1,
      dataset: `${list}-cash-positions`,
    });
    const parse = await env.DB.prepare(
      `INSERT INTO parse_runs(fetch_artifact_id,parser_name,parser_version,parsed_at,status,warnings_json)
       VALUES(?,?,'1.0.2',?,'ok','[]') RETURNING id`,
    )
      .bind(run.artifacts[0]!.id, `sbi-${list}-cash-positions`, at)
      .first<{ id: number }>();
    parseId = parse!.id;
  } finally {
    vi.useRealTimers();
  }
  const rows = holdings.flatMap((holding, index) => {
    const isForeign = list === "foreign";
    const locator = isForeign
      ? `json:$.list[${index}]`
      : `mts-shift-jis:payload-byte=${index * 423},width=423`;
    const account = isForeign ? "sbi:foreign" : `sbi:${holding.deposit ?? holding.account}`;
    const extra = JSON.stringify(
      isForeign
        ? {
            specificAccountCode: holding.account,
            acquisitionPrice: holding.unitCost[0],
            frnAcquisitionPrice: holding.unitCost[1],
          }
        : { _kogane: { accountType: holding.account } },
    );
    return [
      env.DB.prepare(
        `INSERT INTO position_observations(parse_run_id,source_account,market,security_code,security_name,quantity_text,quantity_scale,currency,raw_locator,extra_json)
         VALUES(?,?,?,?,?,?,0,?,?,?)`,
      ).bind(
        parseId,
        account,
        holding.market ?? null,
        holding.code,
        `合成 ${holding.code}`,
        holding.quantity,
        isForeign ? "USD" : "JPY",
        locator,
        extra,
      ),
      ...Object.entries(holding.metrics).map(([metric, amount], place) =>
        env.DB.prepare(
          `INSERT INTO valuation_observations(parse_run_id,source_account,subject,metric,amount_text,amount_scale,currency,raw_locator,extra_json)
           VALUES(?,?,?,?,?,?,?,?,'{}')`,
        ).bind(
          parseId,
          account,
          holding.code,
          metric,
          amount,
          amount.split(".")[1]?.length ?? 0,
          metric.startsWith("frn_") ? "USD" : "JPY",
          isForeign
            ? `${locator}.evaluationProfitLoss`
            : `mts-shift-jis:payload-byte=${index * 423 + 91 + place},width=1`,
        ),
      ),
    ];
  });
  if (rows.length > 0) await env.DB.batch(rows);
  await env.DB.prepare(
    `INSERT INTO parse_coverage_claims(parse_run_id,claim_id,scope_key,mode,completeness,membership_complete,observed_count,expected_count,evidence_refs_json,policy_version,absence_meaning,parent_run_status,parent_run_failure_count)
     VALUES(?,'synthetic',?,'complete-container',?,?,?,?,'[]','coverage-v1','not-applicable','success',0)`,
  )
    .bind(
      parseId,
      `sbi-securities/${list}`,
      complete ? "complete" : "partial",
      complete ? 1 : 0,
      holdings.length,
      holdings.length,
    )
    .run();
  await publishParse(parseId);
}

/** 120 holdings, so the newest capture takes two pages. */
const MANY = Array.from({ length: 120 }, (_, index) =>
  domestic(String(2000 + index), "growth-investment", "2000", "995"),
);

beforeAll(async () => {
  await seedRegistry();
  await env.DB.batch([
    env.DB.prepare(
      "INSERT INTO producer_sources (producer_id,source_id) VALUES ('evidence-test','sbi-securities')",
    ),
    env.DB.prepare(
      "INSERT INTO ingest_client_routes (ingest_client_id,producer_id,source_id) VALUES ('evidence-test','evidence-test','sbi-securities')",
    ),
  ]);
  await capture("2026-10-01T00:00:00Z", "domestic", [
    domestic("9001", "growth-investment", "1105", "100"),
    domestic("9001", "specific", "905", "-100"),
    // One account class under two deposit types, and a class that is no text.
    { ...domestic("9100", "general", "1105", "100"), deposit: "type-1" },
    { ...domestic("9100", "general", "1305", "300"), deposit: "type-2" },
    // One deposit type on two markets: each keeps its own amounts.
    { ...domestic("9102", "general", "1105", "100"), market: "XTKS" },
    { ...domestic("9102", "general", "1405", "400"), market: "XNGO" },
    { ...domestic("9101", "", "1105", "100"), account: 7, deposit: "type-3" },
  ]);
  // Two captures on one Tokyo day: the later one stands for it.
  await capture("2026-10-02T01:00:00Z", "domestic", [
    domestic("9001", "growth-investment", "1", "1"),
  ]);
  await capture("2026-10-02T14:59:00Z", "domestic", [
    domestic("9001", "growth-investment", "1205", "200"),
  ]);
  await capture("2026-10-02T15:00:00Z", "domestic", MANY);
  // A capture that does not claim every holding never stands for the list.
  await capture(
    "2026-10-04T00:00:00Z",
    "domestic",
    [domestic("9001", "growth-investment", "1", "1")],
    false,
  );
  const { frn_evaluation_amount: _, ...unstated } = foreign("ZZY", "NORMAL", "44500", "0").metrics;
  await capture("2026-10-03T00:00:00Z", "foreign", [
    foreign("ZZZ", "NORMAL", "44500", "310.00"),
    foreign("ZZZ", "NISA", "44600", "311.00"),
    { ...foreign("ZZY", "NORMAL", "44500", "0"), metrics: unstated },
  ]);
  // An older day, so that the newest list stays as it is.
  await capture("2026-09-20T00:00:00Z", "foreign", [
    foreign("ZZ B", "NORMAL", "44500", "310.00"),
    foreign("ZZ0", "NORMAL", "0", "0.00"),
    // No yen value, but a dollar one.
    foreign("ZZ1", "NORMAL", "0", "0.01"),
    // Price parts of exactly -1.5 and 1.5 yen.
    split("ZZ2", "-3", "-0.10"),
    split("ZZ3", "3", "0.10"),
  ]);
}, 60_000);

const body = async (args: { view: string; code?: string; offset?: number }) => {
  const query = new URLSearchParams(
    Object.entries(args).map(([name, value]) => [name, String(value)]),
  );
  const answer = await page.expectSameAnswer(`${PATH}?${query}`, TOOL, args);
  expect(answer.status).toBe(200);
  expect(validApiResponse(PATH, answer.body)).toBe(true);
  return answer.body as Record<string, any>;
};

describe(TOOL, () => {
  it("lists every holding of the newest complete captures by following next.arguments", async () => {
    const walk = await walkPages({
      first: { view: "latest" },
      call: async (args) => {
        const answer = await page.mcp(TOOL, args);
        expect(answer.isError).toBe(false);
        expect(validHoldingGainsPage(answer.body.data)).toBe(true);
        return answer.body.data as Record<string, unknown>;
      },
      items: (answer) => answer["items"] as { ref: string; code: string }[],
      id: (item) => item.ref,
    });
    expect(walk.calls).toEqual([{ view: "latest" }, { view: "latest", offset: 100 }]);
    // 9001 was sold: the newest complete capture does not list it.
    expect(new Set(walk.items.map((item) => item.code))).toEqual(
      new Set([...MANY.map((holding) => holding.code), "ZZZ", "ZZY"]),
    );
    expect(walk.items).toHaveLength(123);
  });

  it("lists the Japanese stocks before the US stocks, whichever was captured later", async () => {
    const { items } = await body({ view: "latest", offset: 100 });
    expect(items.map((item: any) => item.list)).toEqual([
      ...Array(20).fill("domestic"),
      ...Array(3).fill("foreign"),
    ]);
  });

  it("pairs each US holding with its own amounts, in yen and in dollars", async () => {
    const { items, captures } = await body({ view: "latest", offset: 100 });
    expect(captures).toEqual({
      domestic: "2026-10-02T15:00:00.000Z",
      foreign: "2026-10-03T00:00:00.000Z",
    });
    const us = items.filter((item: any) => item.list === "foreign");
    expect(us).toMatchObject([
      {
        code: "ZZY",
        cost: "45000",
        own: { value: null, gain: "9.7", cost: null },
        gainParts: null,
      },
      {
        code: "ZZZ",
        account: "NORMAL",
        quantity: "3",
        unitCost: "15000",
        cost: "45000",
        value: "44500",
        gain: "-500",
        own: { currency: "USD", unitCost: "100.1", cost: "300.3", value: "310", gain: "9.7" },
        // 9.7 * 44500 / 310 = 1392.4…: the price rose, and the weaker dollar took more.
        gainParts: { price: "1392", exchange: "-1892" },
      },
      { code: "ZZZ", account: "NISA", value: "44600", own: { value: "311" } },
    ]);
  });

  it("tells two deposit types of one account class apart by sourceAccount", async () => {
    const { items } = await body({ view: "history", code: "9100" });
    expect(items.map((item: any) => [item.account, item.sourceAccount, item.gain])).toEqual([
      ["general", "sbi:type-1", "100"],
      ["general", "sbi:type-2", "300"],
    ]);
  });

  it("tells one stock on two markets apart by market", async () => {
    const { items } = await body({ view: "history", code: "9102" });
    expect(items.map((item: any) => [item.sourceAccount, item.market, item.gain])).toEqual([
      ["sbi:general", "XTKS", "100"],
      ["sbi:general", "XNGO", "400"],
    ]);
  });

  it("lists a ticker with a space, and reads it by that code", async () => {
    const { items } = await body({ view: "history", code: "ZZ B" });
    expect(items).toMatchObject([{ code: "ZZ B", list: "foreign" }]);
  });

  it("splits no gain of a stock whose value is zero", async () => {
    const { items } = await body({ view: "history", code: "ZZ0" });
    expect(items).toMatchObject([
      { gain: "-500", own: { value: "0", gain: "9.7" }, gainParts: null },
    ]);
    expect((await body({ view: "history", code: "ZZ1" }))["items"]).toMatchObject([
      { value: "0", own: { value: "0.01" }, gainParts: null },
    ]);
  });

  it("rounds half a yen away from zero, and leaves the rest to the exchange rate", async () => {
    for (const [code, gain, price, exchange] of [
      ["ZZ2", "-3", "-2", "-1"],
      ["ZZ3", "3", "2", "1"],
    ]) {
      const { items } = await body({ view: "history", code: code! });
      expect(items).toMatchObject([{ gain, gainParts: { price, exchange } }]);
    }
  });

  it("answers an account class it cannot read as null", async () => {
    const { items } = await body({ view: "history", code: "9101" });
    expect(items).toMatchObject([{ account: null, sourceAccount: "sbi:type-3", gain: "100" }]);
  });

  it("lists one stock at the last capture of each day, an account at a time", async () => {
    const { items } = await body({ view: "history", code: "9001" });
    expect(
      items.map((item: any) => [item.date, item.account, item.cost, item.value, item.gain]),
    ).toEqual([
      ["2026-10-02", "growth-investment", "1005", "1205", "200"],
      ["2026-10-01", "growth-investment", "1005", "1105", "100"],
      ["2026-10-01", "specific", "1005", "905", "-100"],
    ]);
    expect(items[0]).toMatchObject({
      list: "domestic",
      unitCost: "100.5",
      own: null,
      gainParts: null,
    });
    expect((await body({ view: "history", code: "9999" }))["items"]).toEqual([]);
  });

  it("refuses a malformed request with the route's closed codes", async () => {
    for (const [query, args] of [
      ["view=latest&code=9001", { view: "latest", code: "9001" }],
      ["view=history", { view: "history" }],
      ["view=history&code=%20", { view: "history", code: " " }],
    ] as const) {
      expect(await page.route(`${PATH}?${query}`)).toMatchObject({
        status: 400,
        body: { error: "invalid_query" },
      });
      expect((await page.http(TOOL, args)).status).toBe(400);
    }
    expect((await page.route(PATH)).status).toBe(400);
  });
});
