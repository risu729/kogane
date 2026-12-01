// `kogane.financial.query`'s paging refusals and budget stop (ADR 0128,
// amendment of 2026-11-22), on the three ways a caller reaches it: the route
// (`GET /api/v2/query`), the agent HTTP path and `/mcp`. `financial-error-v1`
// grew in place: a cursor this read did not issue is `400 invalid_cursor`,
// one issued for another query on the same inputs `400 cursor_mismatch` with
// the arguments to repeat as `argument:<name>` refs, and one whose pinned
// inputs moved `410 context_expired`. A page whose continued call would pass
// the grant's `maxRows` offers no cursor and says `stoppedBy: "budget"`.
// Every row is invented.
import { env } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import { validApiResponse } from "../../../packages/observation-shared/src/api-validation";
import { GRANT_LIMITS } from "../../../packages/application/src/index";
import { publishParse, seedRegistry, seedRun } from "./fixtures";
import { pageReadHarness } from "./page-read-harness";

const page = pageReadHarness("paging-conformance-query-refusals");

/** Half the row budget every caller holds, plus one: one page of half leaves rows behind it. */
const HALF = GRANT_LIMITS.maxRows / 2;
const TRANSACTIONS = HALF + 1;

async function parseOf(source: string): Promise<number> {
  const run = await seedRun({ source, count: 1 });
  const parse = await env.DB.prepare(
    `INSERT INTO parse_runs(fetch_artifact_id,parser_name,parser_version,parsed_at,status,warnings_json)
     VALUES(?,'query-refusals','1','2026-09-07','ok','[]') RETURNING id`,
  )
    .bind(run.artifacts[0]!.id)
    .first<{ id: number }>();
  await publishParse(parse!.id);
  return parse!.id;
}

beforeAll(async () => {
  await seedRegistry();
  const parse = await parseOf("sony-bank");
  const statements: D1PreparedStatement[] = [];
  for (let n = 0; n < TRANSACTIONS; n++)
    statements.push(
      env.DB.prepare(
        `INSERT INTO transaction_observations(parse_run_id,source_account,external_id,as_of,amount_minor,currency,raw_locator,extra_json,description)
         VALUES(?,'refusal-account',?,?,?,'JPY','synthetic','{}','synthetic line')`,
      ).bind(
        parse,
        `refusal-${String(n).padStart(4, "0")}`,
        `2026-08-${String(1 + (n % 28)).padStart(2, "0")}`,
        100 + n,
      ),
    );
  await env.DB.batch(statements);
}, 120_000);

/** Query parameters of the route from tool arguments; filters are the route's own parameters. */
function routePath(args: Record<string, unknown>): string {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(args)) {
    if (key === "filters")
      for (const [filter, item] of Object.entries(value as Record<string, string>))
        params.set(filter, item);
    else params.set(key, String(value));
  }
  return `/api/v2/query?${params}`;
}

/** One call on each transport: status and body, `/mcp`'s error flag mapped onto its status. */
async function everywhere(args: Record<string, unknown>) {
  const route = await page.route(routePath(args));
  const http = await page.http("kogane.financial.query", args);
  const mcp = await page.mcp("kogane.financial.query", args);
  return [
    { via: "route", status: route.status, body: route.body as Record<string, any> },
    { via: "http", status: http.status, body: http.body as Record<string, any> },
    { via: "mcp", isError: mcp.isError, body: mcp.body as Record<string, any> },
  ];
}

describe("kogane.financial.query refusals and budget stop, on every transport", () => {
  it("withholds a page whose continued call would pass maxRows: stoppedBy budget, next null", async () => {
    for (const answer of await everywhere({ intent: "activity", limit: HALF })) {
      const { via, body } = answer;
      expect({ via, status: answer.status ?? 200, isError: answer.isError ?? false }).toEqual({
        via,
        status: 200,
        isError: false,
      });
      expect({ via, valid: validApiResponse("/api/v2/query", body) }).toEqual({ via, valid: true });
      expect({ via, next: body["next"], paging: body["paging"] }).toEqual({
        via,
        next: null,
        paging: { limit: HALF, returned: HALF, hasMore: true, stoppedBy: "budget" },
      });
      expect(body["result"].nextCursor, via).toBeNull();
      expect(body["result"].completeness, via).toBe("partial");
    }
  });

  it("refuses a cursor this read did not issue with 400 invalid_cursor", async () => {
    for (const answer of await everywhere({ intent: "activity", cursor: "not-a-cursor" })) {
      expect(answer.status ?? 400, answer.via).toBe(400);
      expect(answer.isError ?? true, answer.via).toBe(true);
      expect(answer.body, answer.via).toMatchObject({
        schemaVersion: "financial-error-v1",
        code: "invalid_cursor",
        refs: [],
      });
    }
  });

  it("refuses another query's cursor with 400 cursor_mismatch naming the arguments to repeat", async () => {
    const first = await page.http("kogane.financial.query", { intent: "activity", limit: 1 });
    const cursor = first.body.next.arguments.cursor as string;
    for (const args of [
      { intent: "reported-state", limit: 1, cursor },
      { intent: "activity", limit: 1, filters: { source: "sony-bank" }, cursor },
    ])
      for (const answer of await everywhere(args)) {
        expect(answer.status ?? 400, answer.via).toBe(400);
        expect(answer.isError ?? true, answer.via).toBe(true);
        expect(answer.body, answer.via).toMatchObject({
          schemaVersion: "financial-error-v1",
          code: "cursor_mismatch",
          refs: ["argument:intent", "argument:filters"],
        });
      }
  });

  it("refuses a cursor whose pinned inputs moved with 410 context_expired", async () => {
    const first = await page.http("kogane.financial.query", { intent: "activity", limit: 1 });
    const cursor = first.body.next.arguments.cursor as string;
    // A newer publication moves the context's paging basis (ADR 0091).
    await parseOf("other-test");
    for (const answer of await everywhere({ intent: "activity", limit: 1, cursor })) {
      expect(answer.status ?? 410, answer.via).toBe(410);
      expect(answer.isError ?? true, answer.via).toBe(true);
      expect(answer.body, answer.via).toMatchObject({
        schemaVersion: "financial-error-v1",
        code: "context_expired",
      });
    }
  });

  it("kogane.capabilities publishes each new code's remedy", async () => {
    const answer = await page.http("kogane.capabilities", {});
    expect(answer.status).toBe(200);
    const codes = new Map(
      (answer.body.errorCodes as { code: string; remedy: string }[]).map((entry) => [
        entry.code,
        entry.remedy,
      ]),
    );
    for (const code of ["invalid_cursor", "cursor_mismatch", "context_expired"])
      expect(codes.get(code), code).toMatch(/^[a-z]/u);
  });
});
