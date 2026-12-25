// `kogane.investment-income.read` and its route (ADR 0106, amendment of
// 2026-12-25): one item per payment and per sale of the latest history, the
// yearly sums of one currency each, an amount the provider did not state kept
// null, the pages walked by `next.arguments` only (ADR 0128), and the route's
// closed refusals. Every company, date and amount is invented.
import { env } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import {
  validInvestmentIncomePage,
  validInvestmentIncomeSummary,
} from "../../../packages/observation-shared/src/investment-income-contract.ts";
import { validApiResponse } from "../../../packages/observation-shared/src/api-validation.ts";
import { walkPages } from "../../../packages/observation-shared/test-support/paging-walk";
import { publishParse, seedRegistry, seedRun } from "./fixtures";
import { pageReadHarness } from "./page-read-harness";

const TOOL = "kogane.investment-income.read";
const PATH = "/api/v2/investment-income";
const page = pageReadHarness("investment-income-read");

type Amounts = Record<string, string>;
interface Row {
  date: string;
  settled?: string;
  code: string;
  currency: "JPY" | "USD";
  amounts: Amounts;
}
const paid = (date: string, code: string, gross: string, tax: string, net: string): Row => ({
  date,
  code,
  currency: "JPY",
  amounts: {
    income_gross: gross,
    income_tax: tax,
    income_income_tax: tax,
    income_resident_tax: "0",
    income_net: net,
  },
});
/** 130 payments on one day, so a page ends inside a day. */
const MANY = Array.from({ length: 130 }, (_, index) =>
  paid("2098-03-02", String(1000 + index), "100", "20", "80"),
);
const DIVIDENDS: Row[] = [
  ...MANY,
  paid("2099-06-30", "9001", "1000", "203", "797"),
  {
    date: "2099-07-01",
    code: "ZZZ",
    currency: "USD",
    amounts: {
      income_gross: "10.10",
      income_tax: "1.01",
      income_income_tax: "1.01",
      income_resident_tax: "0.00",
      income_net: "9.09",
    },
  },
  {
    date: "2099-08-01",
    code: "ZZY",
    currency: "USD",
    amounts: {
      income_gross: "0.20",
      income_tax: "0.02",
      income_income_tax: "0.02",
      income_resident_tax: "0.00",
      income_net: "0.18",
    },
  },
  // The gross of this one is not stated.
  { date: "2099-09-01", code: "9002", currency: "JPY", amounts: { income_net: "500" } },
];
const SALES: Row[] = [
  {
    date: "2099-04-01",
    settled: "20990403",
    code: "9001",
    currency: "JPY",
    amounts: {
      sale_proceeds: "120000",
      realised_gain_before_tax: "-3000",
      sale_unit_price: "1200",
      average_acquisition_unit_cost: "1230",
    },
  },
];

async function seed(kind: "income" | "gains", rows: Row[], when: string): Promise<void> {
  const dataset = kind === "income" ? "income-payments" : "realised-gains";
  const parser = kind === "income" ? "sbi-income-payments" : "sbi-realised-gains";
  const run = await seedRun({
    source: "sbi-securities",
    count: 1,
    dataset,
    fetchUnitKey: "domestic",
  });
  const artifact = run.artifacts[0]!.id;
  const parse = await env.DB.prepare(
    `INSERT INTO parse_runs(fetch_artifact_id,parser_name,parser_version,parsed_at,status,warnings_json)
     VALUES(?,?,'0.1.4',?,'ok','[]') RETURNING id`,
  )
    .bind(artifact, parser, when)
    .first<{ id: number }>();
  await env.DB.batch(
    rows.flatMap((row, index) =>
      Object.entries(row.amounts).map(([metric, amount]) =>
        env.DB.prepare(
          `INSERT INTO valuation_observations(parse_run_id,source_account,subject,metric,amount_text,amount_scale,currency,as_of,raw_locator,extra_json)
           VALUES(?,?,?,?,?,?,?,?,?,?)`,
        ).bind(
          parse!.id,
          `sbi-securities:${kind}:NISA_GROWTH`,
          `sbi:${kind}:row-${index}`,
          metric,
          amount,
          amount.split(".")[1]?.length ?? 0,
          row.currency,
          row.date,
          `json:$.rows[${index}].${metric}`,
          JSON.stringify({
            productCode: row.code,
            productName: `合成 ${row.code}`,
            accountType: "NISA_GROWTH",
            dispositionDate: row.settled ?? row.date.replaceAll("-", ""),
            _kogane: { quantityText: "100" },
          }),
        ),
      ),
    ),
  );
  // The reader takes the latest history whose parse claims to hold all of it.
  await env.DB.prepare(
    `INSERT INTO parse_coverage_claims(parse_run_id,claim_id,scope_key,mode,completeness,membership_complete,observed_count,expected_count,evidence_refs_json,policy_version,absence_meaning,parent_run_status,parent_run_failure_count)
     VALUES(?,'synthetic',?,'complete-container','complete',1,?,?,'[]','coverage-v1','not-applicable','success',0)`,
  )
    .bind(parse!.id, `sbi-securities/${dataset}/unit=domestic`, rows.length, rows.length)
    .run();
  await publishParse(parse!.id);
}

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
  await seed("income", DIVIDENDS, "2099-10-01T00:00:00Z");
  await seed("gains", SALES, "2099-10-01T00:00:00Z");
});

const body = async (query: string, args: Record<string, unknown>) => {
  const answer = await page.expectSameAnswer(`${PATH}?${query}`, TOOL, args);
  expect(answer.status).toBe(200);
  expect(validApiResponse(PATH, answer.body, args["detail"] === "full" ? "full" : "summary")).toBe(
    true,
  );
  return answer.body as Record<string, any>;
};

describe(TOOL, () => {
  it("adds the dividends up by year and currency, as the route does", async () => {
    const summary = await body("view=dividends", { view: "dividends" });
    expect(validInvestmentIncomeSummary(summary)).toBe(true);
    expect(summary).toMatchObject({
      apiVersion: 2,
      source: "sbi-securities",
      view: "dividends",
      detail: "summary",
      since: "2021-08-01",
      count: DIVIDENDS.length,
      first: "2098-03-02",
      last: "2099-09-01",
      byYear: [
        { year: "2098", currency: "JPY", count: 130, gross: "13000", tax: "2600", net: "10400" },
        // One payment does not state its gross and tax: no sum is given for them.
        { year: "2099", currency: "JPY", count: 2, gross: null, tax: null, net: "1297" },
        { year: "2099", currency: "USD", count: 2, gross: "10.3", tax: "1.03", net: "9.27" },
      ],
    });
  });

  it("answers a sale with the provider's own gain, dates and unit costs", async () => {
    const full = await body("view=sales&detail=full", { view: "sales", detail: "full" });
    expect(validInvestmentIncomePage(full)).toBe(true);
    expect(full["items"]).toEqual([
      {
        ref: expect.stringMatching(/^valuation:\d+$/u),
        date: "2099-04-01",
        settledOn: "2099-04-03",
        code: "9001",
        name: "合成 9001",
        accountType: "NISA_GROWTH",
        quantity: "100",
        currency: "JPY",
        proceeds: "120000",
        gainBeforeTax: "-3000",
        unitPrice: "1200",
        averageAcquisitionUnitCost: "1230",
      },
    ]);
    expect((await body("view=sales", { view: "sales" }))["byYear"]).toEqual([
      { year: "2099", currency: "JPY", count: 1, proceeds: "120000", gainBeforeTax: "-3000" },
    ]);
  });

  it("keeps an amount the provider did not state null, and bounds the dates", async () => {
    const full = await body("view=dividends&detail=full&from=2099-08-01&to=2099-09-01", {
      view: "dividends",
      detail: "full",
      from: "2099-08-01",
      to: "2099-09-01",
    });
    expect(full["items"].map((item: any) => [item.date, item.gross, item.net])).toEqual([
      ["2099-09-01", null, "500"],
      ["2099-08-01", "0.20", "0.18"],
    ]);
    const none = await body("view=sales&from=2100-01-01", { view: "sales", from: "2100-01-01" });
    expect(none).toMatchObject({ count: 0, first: null, last: null, capturedAt: null, byYear: [] });
  });

  it("lists every payment once by following only next.arguments", async () => {
    const walk = await walkPages({
      first: { view: "dividends", detail: "full" },
      call: async (args) => {
        const answer = await page.mcp(TOOL, args);
        expect(answer.isError).toBe(false);
        return answer.body.data as Record<string, unknown>;
      },
      items: (answer) => answer["items"] as { ref: string; date: string }[],
      id: (item) => item.ref,
    });
    expect(walk.calls).toHaveLength(2);
    expect(walk.items).toHaveLength(DIVIDENDS.length);
    expect(walk.items[0]!.date).toBe("2099-09-01");
  });

  it("refuses a malformed request with the route's closed codes", async () => {
    for (const [query, args, code] of [
      ["from=2099-02-30", { from: "2099-02-30" }, "invalid_date"],
      [
        "from=2099-03-01&to=2099-02-01",
        { from: "2099-03-01", to: "2099-02-01" },
        "invalid_date_range",
      ],
      ["offset=100", { offset: 100 }, "invalid_query"],
    ] as const) {
      const answer = await page.expectSameAnswer(`${PATH}?view=sales&${query}`, TOOL, {
        view: "sales",
        ...args,
      });
      expect(answer.status).toBe(400);
      expect((answer.body as { error: string }).error).toBe(code);
    }
    expect((await page.route(PATH)).status).toBe(400);
    expect((await page.route(`${PATH}?view=interest`)).status).toBe(400);
    expect((await page.route(`${PATH}?view=sales&source=sony-bank`)).status).toBe(400);
  });
});
