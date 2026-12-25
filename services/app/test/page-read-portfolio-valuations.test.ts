// `kogane.portfolio-valuations.read` and its route (ADR 0098, amendment of
// 2026-12-09): the summary counts the weekly points per metric with the weeks
// missing between the first and the last, `full` lists every point once
// across its 500-point pages by following only `next.arguments` (ADR 0128),
// and the route and the tool refuse with the same closed codes. Every week
// and amount is invented.
import { env } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import { validPortfolioValuationsPage } from "../../../packages/observation-shared/src/portfolio-valuations-contract";
import { walkPages } from "../../../packages/observation-shared/test-support/paging-walk";
import { publishParse, seedRegistry, seedRun } from "./fixtures";
import { pageReadHarness } from "./page-read-harness";

const TOOL = "kogane.portfolio-valuations.read";
const PATH = "/api/v2/portfolio-valuations";
const page = pageReadHarness("portfolio-valuations-read");

/** 171 Saturdays from 2099-01-03; the 11th has no point, so 170 weeks are held. */
const FIRST = Date.parse("2099-01-03T00:00:00Z");
const WEEKS = Array.from({ length: 171 }, (_, index) =>
  new Date(FIRST + index * 7 * 86_400_000).toISOString().slice(0, 10),
);
const GAP = WEEKS[10]!;
const HELD = WEEKS.filter((week) => week !== GAP);
const METRICS = ["valuation", "acquisition_cost", "profit_loss"] as const;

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
  const run = await seedRun({
    source: "sbi-securities",
    count: 1,
    dataset: "account-assets-history",
  });
  const parse = await env.DB.prepare(
    `INSERT INTO parse_runs(fetch_artifact_id,parser_name,parser_version,parsed_at,status,warnings_json)
     VALUES(?,'sbi-account-assets-history','0.1.3','2099-06-01T00:00:00Z','ok','[]') RETURNING id`,
  )
    .bind(run.artifacts[0]!.id)
    .first<{ id: number }>();
  await publishParse(parse!.id);
  const statements: D1PreparedStatement[] = [];
  for (const [index, week] of HELD.entries())
    for (const metric of METRICS)
      statements.push(
        env.DB.prepare(
          `INSERT INTO valuation_observations(parse_run_id,source_account,subject,metric,amount_minor,amount_text,amount_scale,currency,as_of,observed_at,raw_locator,extra_json)
           VALUES(?,'sbi-securities:account','portfolio:weekly:full:ALL',?,?,?,0,'JPY',?,NULL,?,'{}')`,
        ).bind(parse!.id, metric, 1000 + index, String(1000 + index), week, `$.${week}.${metric}`),
      );
  // A category the default does not read, which must not leak into it.
  statements.push(
    env.DB.prepare(
      `INSERT INTO valuation_observations(parse_run_id,source_account,subject,metric,amount_minor,amount_text,amount_scale,currency,as_of,observed_at,raw_locator,extra_json)
       VALUES(?,'sbi-securities:account','portfolio:weekly:full:DOMESTIC_DEPOSIT','valuation',7,'7',0,'JPY',?,NULL,'$.other','{}')`,
    ).bind(parse!.id, WEEKS[0]),
  );
  await env.DB.batch(statements);
});

describe(TOOL, () => {
  it("summarizes the points per metric with the missing week, as the route does", async () => {
    const answer = await page.expectSameAnswer(PATH, TOOL, {});
    expect(answer.status).toBe(200);
    expect(answer.body).toEqual({
      apiVersion: 2,
      source: "sbi-securities",
      profile: "full",
      category: "ALL",
      detail: "summary",
      metrics: METRICS.map((metric) => ({
        metric,
        points: HELD.length,
        first: WEEKS[0],
        last: WEEKS.at(-1),
        missingWeeks: 1,
        missing: [GAP],
      })),
    });
  });

  it("narrows the summary to one metric, one category and a week range", async () => {
    const narrowed = await page.expectSameAnswer(
      `${PATH}?metric=profit_loss&from=${WEEKS[5]}&to=${WEEKS[20]}`,
      TOOL,
      { metric: "profit_loss", from: WEEKS[5], to: WEEKS[20] },
    );
    expect((narrowed.body as { metrics: unknown }).metrics).toEqual([
      {
        metric: "profit_loss",
        points: 15,
        first: WEEKS[5],
        last: WEEKS[20],
        missingWeeks: 1,
        missing: [GAP],
      },
    ]);
    const category = await page.expectSameAnswer(
      `${PATH}?category=DOMESTIC_DEPOSIT&metric=valuation`,
      TOOL,
      { category: "DOMESTIC_DEPOSIT", metric: "valuation" },
    );
    expect((category.body as { metrics: unknown }).metrics).toEqual([
      {
        metric: "valuation",
        points: 1,
        first: WEEKS[0],
        last: WEEKS[0],
        missingWeeks: 0,
        missing: [],
      },
    ]);
  });

  it("lists every point once across its pages by following only next.arguments", async () => {
    const walk = await walkPages({
      first: { detail: "full" },
      call: async (args) => {
        const answer = await page.mcp(TOOL, args);
        expect(answer.isError).toBe(false);
        // The web client refuses a page this validator refuses.
        expect(validPortfolioValuationsPage(answer.body.data)).toBe(true);
        return answer.body.data as Record<string, unknown>;
      },
      items: (answer) => answer["items"] as { observationId: string; asOf: string }[],
      id: (item) => item.observationId,
    });
    expect(walk.calls).toEqual([{ detail: "full" }, { detail: "full", offset: 500 }]);
    expect(walk.items).toHaveLength(HELD.length * METRICS.length);
    expect(new Set(walk.items.map((item) => item.asOf))).toEqual(new Set(HELD));
    await page.expectSameAnswer(`${PATH}?detail=full&offset=500`, TOOL, {
      detail: "full",
      offset: 500,
    });
  });

  it("refuses a malformed request with the route's closed codes", async () => {
    for (const [query, args, code] of [
      ["?from=2099-02-30", { from: "2099-02-30" }, "invalid_date"],
      [`?from=${WEEKS[9]}&to=${WEEKS[1]}`, { from: WEEKS[9], to: WEEKS[1] }, "invalid_date_range"],
      ["?offset=500", { offset: 500 }, "invalid_query"],
    ] as const) {
      const answer = await page.expectSameAnswer(`${PATH}${query}`, TOOL, args);
      expect(answer.status).toBe(400);
      expect((answer.body as { error: string }).error).toBe(code);
    }
    expect((await page.route(`${PATH}?source=sony-bank`)).status).toBe(400);
    expect((await page.route(`${PATH}?profile=without-ideco`)).status).toBe(400);
  });
});
