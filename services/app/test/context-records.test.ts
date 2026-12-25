// An agent opens a query context on every call. A context needs the source ids
// and the newest parse runs, so opening one counts neither the store's rows nor
// its artifacts (docs/read-model.md, "The records a context is opened from"):
// the overview's counts read millions of D1 rows a call and grow with the
// history. Only `coverage` reports artifact counts, and only it reads them.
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

/** The overview's counts: one a relation, and each source's artifacts. */
const wholeCounts = () => statements.filter((sql) => /^SELECT COUNT\(\*\) AS n FROM/iu.test(sql));
const artifactCounts = () => statements.filter((sql) => /COUNT\(a\.id\)/iu.test(sql));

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
  it("are the overview's source ids and parse runs", async () => {
    const reader = evidenceReader(env.DB);
    const { sources, parseRuns } = await reader.overview();
    expect(sources.length).toBeGreaterThan(0);
    expect(parseRuns.length).toBeGreaterThan(0);
    expect(await reader.countedSources()).toEqual(sources);
    expect(await reader.contextRecords()).toEqual({
      sources: sources.map(({ id }) => ({ id })),
      parseRuns,
    });
  });

  it("the overview still counts every relation it reports", async () => {
    const { counts } = await evidenceReader(recorded(env.DB)).overview();
    expect(wholeCounts()).toHaveLength(counts.length);
    expect(artifactCounts()).toHaveLength(1);
  });

  for (const { call, tool, args, artifacts = 0 } of [
    { call: "a context", tool: "kogane.context.open", args: () => ({}) },
    {
      call: "a list query",
      tool: "kogane.financial.query",
      args: () => ({ intent: "activity" }),
    },
    {
      call: "a holdings query",
      tool: "kogane.financial.query",
      args: () => ({ intent: "holdings" }),
    },
    {
      call: "a reported-state query",
      tool: "kogane.financial.query",
      args: () => ({ intent: "reported-state" }),
    },
    {
      call: "a coverage query",
      tool: "kogane.financial.query",
      args: () => ({ intent: "coverage" }),
      artifacts: 1,
    },
    { call: "an explanation", tool: "kogane.explain", args: () => ({ ref: transaction }) },
  ])
    it(`${tool} answers ${call} without a count it does not report`, async () => {
      const answer = await page.http(tool, args());
      expect(answer.status, JSON.stringify(answer.body)).toBe(200);
      expect(statements.length).toBeGreaterThan(0);
      expect(wholeCounts()).toEqual([]);
      expect(artifactCounts()).toHaveLength(artifacts);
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
    expect(answer.status).toBe(422);
    expect(statements.some((sql) => sql.includes("observation_sources"))).toBe(true);
    expect(wholeCounts()).toEqual([]);
    expect(artifactCounts()).toEqual([]);
  });
});
