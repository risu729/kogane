// `kogane.asset-value.read` and its route (ADR 0056, amendment "Asset value on
// a date"): one reader behind both, the summary by default and the full answer
// on request, the route's closed refusals, the same presence as the reported
// state and one audit line a call. The rules themselves are tested over a
// migrated store in packages/application/test/portfolio-value-query.test.ts.
// Every account and amount is invented.
import { env } from "cloudflare:test";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { validApiResponse } from "../../../packages/observation-shared/src/api-validation";
import { publishParse, seedRegistry, seedRun } from "./fixtures";
import { pageReadHarness, RECORDS_GRANT, tableCounts } from "./page-read-harness";

const TOOL = "kogane.asset-value.read";
const PATH = "/api/v2/asset-value";
const ARGS = { date: "2026-09-10" } as const;
const page = pageReadHarness("asset-value-read");

beforeAll(async () => {
  await seedRegistry();
  await env.DB.batch([
    env.DB.prepare(
      "INSERT INTO producer_sources (producer_id,source_id) VALUES ('evidence-test','smbc-bank')",
    ),
    env.DB.prepare(
      "INSERT INTO ingest_client_routes (ingest_client_id,producer_id,source_id) VALUES ('evidence-test','evidence-test','smbc-bank')",
    ),
  ]);
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    vi.setSystemTime(new Date("2026-09-09T21:00:00.000Z"));
    const run = await seedRun({ source: "smbc-bank", count: 1, dataset: "balance-normalized" });
    const parse = await env.DB.prepare(
      `INSERT INTO parse_runs(fetch_artifact_id,parser_name,parser_version,parsed_at,status,warnings_json)
       VALUES(?,'smbc-direct-balance','1','2026-09-10T00:00:00Z','ok','[]') RETURNING id`,
    )
      .bind(run.artifacts[0]!.id)
      .first<{ id: number }>();
    await publishParse(parse!.id);
    await env.DB.batch(
      [
        ["synthetic-1", 1200],
        ["synthetic-2", -50],
      ].map(([account, minor], index) =>
        env.DB.prepare(
          `INSERT INTO balance_observations(parse_run_id,source_account,metric,instrument,amount_minor,amount_text,amount_scale,as_of,observed_at,raw_locator,extra_json)
           VALUES(?,?,'account_balance','JPY',?,?,0,NULL,NULL,?,'{}')`,
        ).bind(parse!.id, account!, minor!, String(minor), `$.accounts[${index}]`),
      ),
    );
  } finally {
    vi.useRealTimers();
  }
});

describe(TOOL, () => {
  it("answers the route's summary and full value, and writes nothing", async () => {
    const before = await tableCounts();
    const summary = await page.expectSameAnswer(`${PATH}?date=2026-09-10`, TOOL, ARGS);
    expect(summary.status).toBe(200);
    expect(validApiResponse(PATH, summary.body, "summary")).toBe(true);
    expect(summary.body).toMatchObject({
      apiVersion: 2,
      total: { status: "partial", value: "1200" },
      counts: { valued: 1, notValued: 1, zeroBalances: 0 },
      items: [
        { source: "smbc-bank", amount: "-50", value: null, reason: "balance_negative" },
        { source: "smbc-bank", amount: "1200", value: "1200", basis: "stated-balance" },
      ],
      itemsOmitted: 0,
    });
    const full = await page.expectSameAnswer(`${PATH}?date=2026-09-10&detail=full`, TOOL, {
      ...ARGS,
      detail: "full",
    });
    expect(full.status).toBe(200);
    expect(validApiResponse(PATH, full.body, "full")).toBe(true);
    expect(await tableCounts()).toEqual(before);
  });

  it("has no total, not a zero, for a date before every capture", async () => {
    const { body } = await page.expectSameAnswer(`${PATH}?date=2026-01-01`, TOOL, {
      date: "2026-01-01",
    });
    expect(body).toMatchObject({ total: { status: "partial", value: null }, items: [] });
  });

  it("refuses with the route's closed codes", async () => {
    for (const [query, args, code] of [
      ["date=2026-02-30", { date: "2026-02-30" }, "invalid_date"],
      ["date=2999-01-01", { date: "2999-01-01" }, "date_in_future"],
    ] as const) {
      const refused = await page.expectSameAnswer(`${PATH}?${query}`, TOOL, args);
      expect(refused).toMatchObject({ status: 400, body: { error: code } });
    }
    expect(await page.route(`${PATH}?date=2026-09-10&unit=USD`)).toMatchObject({
      status: 400,
      body: { error: "invalid_query" },
    });
  });

  it("is refused to a grant narrower than the whole store", async () => {
    const narrowed = await page.direct(TOOL, ARGS, {
      ...RECORDS_GRANT,
      scopes: { sources: ["smbc-bank"], accounts: "*" },
    });
    expect(narrowed.status).toBe(403);
  });

  it("records a call with its item count", async () => {
    const last = (await env.DB.prepare(
      "SELECT coalesce(max(rowid),0) AS n FROM audit_records",
    ).first<number>("n"))!;
    expect((await page.http(TOOL, ARGS)).status).toBe(200);
    const { results } = await env.DB.prepare(
      "SELECT operation,risk_class,result,diff_json FROM audit_records WHERE rowid>?",
    )
      .bind(last)
      .all();
    expect(results).toEqual([
      {
        operation: "asset-value.read",
        risk_class: "R0",
        result: "read",
        diff_json: JSON.stringify({ kind: "read", rows: 2, truncated: false }),
      },
    ]);
  });
});
