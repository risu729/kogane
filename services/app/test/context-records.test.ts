// An agent opens a query context on every call. The context needs the sources
// and the newest parse runs, so no call that opens one counts the store's rows
// (docs/read-model.md, "The records a context is opened from"): nine counts over
// the whole store cost millions of D1 rows a call and grow with the history.
import { env } from "cloudflare:test";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { evidenceReader } from "../src/observations";
import { publishParse, seedRegistry, seedRun } from "./fixtures";
import { pageReadHarness } from "./page-read-harness";

const statements: string[] = [];

/** The test store, writing down the text of every statement prepared on it. */
function recorded(db: D1Database): D1Database {
  return new Proxy(db, {
    get(target, property) {
      if (property === "prepare")
        return (sql: string) => {
          statements.push(sql);
          return target.prepare(sql);
        };
      const value = Reflect.get(target, property);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

const page = pageReadHarness("context-records", { DB: recorded(env.DB) });

/** The overview's row counts, as `countSql` writes them. */
const wholeCounts = () => statements.filter((sql) => sql.startsWith("SELECT COUNT(*) AS n FROM"));

let transaction: string;
beforeAll(async () => {
  await seedRegistry();
  const run = await seedRun({ count: 1, source: "sony-bank" });
  const parse = await env.DB.prepare(`INSERT INTO parse_runs
    (fetch_artifact_id,parser_name,parser_version,parsed_at,status,warnings_json)
    VALUES (?,'context-fixture','1','2026-09-07','ok','[]') RETURNING id`)
    .bind(run.artifacts[0].id)
    .first<{ id: number }>();
  await publishParse(parse!.id);
  const row = await env.DB.prepare(`INSERT INTO transaction_observations
    (parse_run_id,source_account,external_id,as_of,amount_minor,currency,raw_locator,extra_json,description)
    VALUES (?,'context-account','1','2026-09-07',1,'JPY','$','{}','synthetic line') RETURNING id`)
    .bind(parse!.id)
    .first<{ id: number }>();
  transaction = `observation:transaction:${String(row!.id)}`;
});
beforeEach(() => {
  statements.length = 0;
});

describe("the records a context is opened from", () => {
  it("are the overview's sources and parse runs", async () => {
    const reader = evidenceReader(env.DB);
    const { sources, parseRuns } = await reader.overview();
    expect(sources.length).toBeGreaterThan(0);
    expect(parseRuns.length).toBeGreaterThan(0);
    expect(await reader.contextRecords()).toEqual({ sources, parseRuns });
  });

  it("the overview still counts every relation it reports", async () => {
    const { counts } = await evidenceReader(recorded(env.DB)).overview();
    expect(wholeCounts()).toHaveLength(counts.length);
  });

  for (const { call, tool, args } of [
    { call: "a context", tool: "kogane.context.open", args: () => ({}) },
    {
      call: "a list query",
      tool: "kogane.financial.query",
      args: () => ({ intent: "activity" }),
    },
    {
      call: "a coverage query",
      tool: "kogane.financial.query",
      args: () => ({ intent: "coverage" }),
    },
    { call: "an explanation", tool: "kogane.explain", args: () => ({ ref: transaction }) },
  ])
    it(`${tool} answers ${call} without counting the store`, async () => {
      const answer = await page.http(tool, args());
      expect(answer.status, JSON.stringify(answer.body)).toBe(200);
      expect(statements.length).toBeGreaterThan(0);
      expect(wholeCounts()).toEqual([]);
    });

  it("kogane.reconcile.propose opens its context without counting the store", async () => {
    // Its targets name no stored account, so the proposal is refused after the
    // context is open.
    const answer = await page.http("kogane.reconcile.propose", {
      kind: "same_account",
      from: "source_account:1",
      to: "source_account:2",
      evidenceRefs: [transaction],
      reason: "synthetic proposal",
      method: "ai",
    });
    expect(answer.status).toBeLessThan(500);
    expect(statements.some((sql) => sql.includes("observation_sources"))).toBe(true);
    expect(wholeCounts()).toEqual([]);
  });
});
