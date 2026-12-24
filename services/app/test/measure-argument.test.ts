// `measure` on the tools that take it (ADR 0128, amendment 2026-11-22): it is
// the route's `view` parameter under another name, so each tool must answer
// what that route answers and the two measures must differ. The store holds one
// ordinary balance and one monthly statement total. Every value is invented.
import { env } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import { runBalanceProjection } from "../../processor/src/balance-projection-job";
import { publishParse, seedRegistry, seedRun } from "./fixtures";
import { pageReadHarness } from "./page-read-harness";

const page = pageReadHarness("measure-argument", { READ_PROJECTION_ENABLED: "true" });
const MEASURES = ["balances", "summaries"] as const;
const metricOf = { balances: "available", summaries: "credit_statement_payment_amount" } as const;

beforeAll(async () => {
  await seedRegistry();
  await env.DB.batch([
    env.DB.prepare(
      "INSERT INTO producer_sources (producer_id,source_id) VALUES ('evidence-test','myjcb')",
    ),
    env.DB.prepare(
      "INSERT INTO ingest_client_routes (ingest_client_id,producer_id,source_id) VALUES ('evidence-test','evidence-test','myjcb')",
    ),
  ]);
  for (const [source, parser, metric, asOf] of [
    ["other-test", "measure-fixture", metricOf.balances, "2026-09-07"],
    ["myjcb", "myjcb-credit-past-month-balances", metricOf.summaries, "2026-09-10"],
  ] as const) {
    const run = await seedRun({
      count: 1,
      source,
      ...(source === "myjcb" ? { dataset: "credit-past-months" } : {}),
    });
    const parse = await env.DB.prepare(
      `INSERT INTO parse_runs (fetch_artifact_id,parser_name,parser_version,parsed_at,status,warnings_json)
       VALUES (?,?,'1','2026-09-11T00:00:00Z','ok','[]') RETURNING id`,
    )
      .bind(run.artifacts[0]!.id, parser)
      .first<{ id: number }>();
    await publishParse(parse!.id);
    await env.DB.prepare(
      `INSERT INTO balance_observations (parse_run_id,source_account,metric,instrument,amount_minor,as_of,raw_locator,extra_json)
       VALUES (?,'synthetic-account',?,'JPY',5000,?,'row-1','{"_kogane":{"detailMonth":"1"}}')`,
    )
      .bind(parse!.id, metric, asOf)
      .run();
  }
  const built = await runBalanceProjection(
    { ...env, BALANCE_PROJECTION_ENABLED: "1", READ_PROJECTION_ENABLED: "true" } as never,
    { writeBudget: 20_000 },
  );
  expect(built.status).toBe("complete");
});

/** The provider metrics an answer names, wherever it carries them. */
function metricsIn(value: unknown): string[] {
  const text = JSON.stringify(value);
  return Object.values(metricOf).filter((metric) => text.includes(`"${metric}"`));
}

describe("the measure argument", () => {
  it.each([
    [
      "/api/filter-options?kind=balances",
      "kogane.store.read",
      { view: "filter-options", kind: "balances" },
    ],
    ["/api/balances?detail=full", "kogane.observations.list", { kind: "balances", detail: "full" }],
    [
      "/api/v2/balances/latest?detail=full",
      "kogane.balances.read",
      { view: "latest", detail: "full" },
    ],
    [
      "/api/v2/balances/history?detail=full",
      "kogane.balances.read",
      { view: "history", detail: "full" },
    ],
  ])("filters %s and its tool alike", async (route, tool, args) => {
    for (const measure of MEASURES) {
      const answer = await page.expectSameAnswer(`${route}&view=${measure}`, tool, {
        ...args,
        measure,
      });
      expect(answer.status).toBe(200);
      expect(metricsIn(answer.body), measure).toEqual([metricOf[measure]]);
    }
  });

  it("filters the query on the tool, and on its route as `view`", async () => {
    for (const measure of MEASURES) {
      const overMcp = await page.mcp("kogane.financial.query", {
        intent: "reported-state",
        filters: { measure },
      });
      expect(overMcp.isError).toBe(false);
      const overRoute = await page.route(`/api/v2/query?intent=reported-state&view=${measure}`);
      expect(overRoute.status).toBe(200);
      for (const body of [overMcp.body, overRoute.body])
        expect(metricsIn((body as any).result.data), measure).toEqual([metricOf[measure]]);
    }
    const old = await page.mcp("kogane.financial.query", {
      intent: "reported-state",
      filters: { view: "balances" },
    });
    expect(old.body).toMatchObject({ code: "unsupported_semantics", refs: ["filter:view"] });
    const renamed = await page.route("/api/v2/query?intent=reported-state&measure=balances");
    expect(renamed.status).toBe(400);
    expect(renamed.body).toMatchObject({ error: "unsupported_semantics" });
  });

  it("opens a context on `measure`, and names the old filter it refuses", async () => {
    const open = (filters: Record<string, string>) =>
      page.mcp("kogane.context.open", { query: { intent: "reported-state", filters } });
    expect((await open({ measure: "balances" })).isError).toBe(false);
    const old = await open({ view: "balances" });
    expect(old.body).toMatchObject({ code: "unsupported_semantics", refs: ["filter:view"] });
  });
});
