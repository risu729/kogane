import { expect, test } from "bun:test";
import { readFileSync, mkdirSync, writeFileSync } from "node:fs";
import workerThreads from "node:worker_threads";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import {
  CORE_MIGRATIONS_URL,
  migrationFiles,
  migrationSql,
  splitSqlStatements,
} from "../../../packages/storage-d1/src/migrations.ts";
import corpus, { corpusDigest } from "../src/corpus.generated.ts";
import { runConformance } from "../src/runner.ts";
import worker from "../src/worker.ts";

async function fixture() {
  // Existing locked Miniflare supports dates only through 2026-09-07.
  const mf = new Miniflare(
    convertV4MiniflareOptions({
      modules: true,
      script: "export default { fetch() { return new Response(null, {status:404}); } };",
      compatibilityDate: "2026-09-07",
      d1Databases: ["DB"],
    }),
  );
  try {
    const db = await mf.getD1Database("DB");
    // One batch per migration file, as Wrangler applies one; a failure names
    // the file. A statement at a time cost a round trip to workerd each.
    for (const file of migrationFiles(CORE_MIGRATIONS_URL))
      try {
        await db.batch(
          splitSqlStatements(migrationSql(CORE_MIGRATIONS_URL, file)).map((sql) => db.prepare(sql)),
        );
      } catch (cause) {
        throw new Error(file, { cause });
      }
    await db.prepare(readFileSync(new URL("../setup.sql", import.meta.url), "utf8")).run();
    return { mf, db };
  } catch (error) {
    await mf.dispose();
    throw error;
  }
}
// A scheduled failure still leaves a closed report. Show its invariant
// before checking the envelope, without printing SQL, binds or the full
// row. A case can stop the corpus early, or final integrity alone can fail.
type Outcome = Pick<
  Awaited<ReturnType<typeof runConformance>>,
  "foreignKeyViolations" | "unloggedCount"
> & {
  cases: { name: string; passed: boolean; errorCode: string | null }[];
};

function outcome(report: Outcome) {
  return {
    completed: report.cases.length,
    failed: report.cases
      .filter((item) => !item.passed)
      .map(({ name, errorCode }) => ({ name, errorCode })),
    foreignKeyViolations: report.foreignKeyViolations,
    unloggedCount: report.unloggedCount,
  };
}

test("the scheduled verdict distinguishes a failed case from failed final integrity", () => {
  const early = {
    cases: [{ name: "race-idempotent", passed: false, errorCode: "race_replay_changed" }],
    foreignKeyViolations: 0,
    unloggedCount: 0,
  };
  expect(outcome(early)).toEqual({
    completed: 1,
    failed: [{ name: "race-idempotent", errorCode: "race_replay_changed" }],
    foreignKeyViolations: 0,
    unloggedCount: 0,
  });
  expect(
    outcome({
      cases: [{ name: "A3-alias", passed: true, errorCode: "alias_conflict" }],
      foreignKeyViolations: 1,
      unloggedCount: 2,
    }),
  ).toEqual({ completed: 1, failed: [], foreignKeyViolations: 1, unloggedCount: 2 });
});

// Bun does not print a `cause` that is an array, so name it. The corpus is
// synthetic, so a local run may print its errors whole.
const failureText = (name: string, error: unknown) =>
  Bun.inspect({ name, error, causes: error instanceof Error ? error.cause : undefined });

test("the preload installs the Processor suite's Miniflare guards", () => {
  // Importing a guard installs it, so look for its mark instead. Without the
  // D1 one, a statement can be freed before its in-flight batch is read.
  const mark = (name: string) => Symbol.for(`kogane.processor.miniflare-${name}`);
  expect(mark("d1-lifetime") in Miniflare.prototype.getD1Database).toBe(true);
  expect(mark("sync-proxy") in workerThreads.receiveMessageOnPort).toBe(true);
});

test("a race that loses a batch gives its caller the reason and reports only the code", async () => {
  const { mf, db } = await fixture();
  try {
    // Reject the first of the two identical batches before it reaches D1.
    const reason = new Error("synthetic transport reset");
    let rejected = false;
    const losing = {
      prepare: (sql: string) => db.prepare(sql),
      batch(statements: (D1PreparedStatement & { params?: unknown[] })[]) {
        const race = statements.some((item) =>
          item.params?.includes("event:synthetic-race-idempotent"),
        );
        if (rejected || !race) return db.batch(statements);
        rejected = true;
        return Promise.reject(reason);
      },
    } as unknown as D1Database;
    const failures: { name: string; error: unknown }[] = [];
    const report = await runConformance(losing, "local-miniflare", (name, error) => {
      failures.push({ name, error });
    });
    expect(failures.map((item) => item.name)).toEqual(["race-idempotent"]);
    expect((failures[0]!.error as Error).cause).toEqual([reason]);
    expect(failureText(failures[0]!.name, failures[0]!.error)).toContain(reason.message);
    expect(report.passed).toBe(false);
    expect(outcome(report).failed).toEqual([
      { name: "race-idempotent", errorCode: "race_success_count" },
    ]);
    expect(JSON.stringify(report)).not.toContain(reason.message);
  } finally {
    await mf.dispose();
  }
}, 120_000);

const controller = { scheduledTime: 0, cron: "0 0 9 10 *", noRetry() {} };

test("synthetic binding batches pass A1-A8, races, every-position faults and final integrity", async () => {
  const { mf, db } = await fixture();
  try {
    const report = await runConformance(db, "local-miniflare", (name, error) => {
      console.error(failureText(name, error));
    });
    expect(report.cases.filter((item) => !item.passed)).toEqual([]);
    expect(report.cases.length).toBe(corpus.cases.length);
    expect(report.passed).toBe(true);
    expect(report.foreignKeyViolations).toBe(0);
    expect(report.unloggedCount).toBe(0);
    expect(report.remoteGateSatisfied).toBe(false);
    expect(report.cpuMs).toBeNull();
    expect(report.queryBudgetUpperBound).toBeLessThanOrEqual(950);
    const metrics = report.cases.find((item) => item.name === "A8-1000-ids-one-bind")!.metrics[0]!;
    expect(metrics.statementsSubmitted).toBe(1);
    expect(metrics.statementsReturned).toBe(1);
    // A used/nonempty store is refused before reseeding or row snapshots.
    await expect(runConformance(db, "local-miniflare")).rejects.toThrow("baseline stage");
    mkdirSync(new URL("../dist/", import.meta.url), { recursive: true });
    writeFileSync(
      new URL("../dist/local-report.json", import.meta.url),
      JSON.stringify(
        {
          ...report,
          localCompatibilityDate: "2026-09-07",
          proposedRemoteCompatibilityDate: "2026-10-09",
        },
        null,
        2,
      ) + "\n",
    );
    console.log(
      JSON.stringify({
        code: "local_conformance_passed",
        cases: report.cases.length,
        queryBudgetUpperBound: report.queryBudgetUpperBound,
      }),
    );
  } finally {
    await mf.dispose();
  }
}, 120_000);

test("local scheduled handler has closed HTTP, disabled activation and once-only execution", async () => {
  const { mf, db } = await fixture();
  try {
    expect(worker.fetch().status).toBe(404);
    await worker.scheduled(controller, { DB: db, RUN_AUTHORIZATION: "disabled" });
    expect(
      await db.prepare("SELECT count(*) AS n FROM conformance_run").first<{ n: number }>(),
    ).toEqual({ n: 0 });
    await worker.scheduled(controller, { DB: db, RUN_AUTHORIZATION: corpusDigest });
    const before = await db.prepare("SELECT * FROM conformance_run").all();
    expect(before.results).toHaveLength(1);
    const report = JSON.parse(String(before.results[0]!.report_json));
    // A setup failure writes only {code, corpusDigest}. Preserve this
    // distinction from a completed run with a negative verdict.
    expect(report.code).toBeUndefined();
    expect(outcome(report)).toEqual({
      completed: corpus.cases.length,
      failed: [],
      foreignKeyViolations: 0,
      unloggedCount: 0,
    });
    expect(report.cases.map((item: Outcome["cases"][number]) => item.name)).toEqual(
      corpus.cases.map((item) => item.name),
    );
    expect(report.corpusDigest).toBe(corpusDigest);
    expect(before.results[0]!.state).toBe("passed");
    // This is a local call of the remote handler: no hosted proof is claimed.
    expect(report.passed).toBe(true);
    expect(report.remoteGateSatisfied).toBe(false);
    await worker.scheduled(controller, { DB: db, RUN_AUTHORIZATION: corpusDigest });
    expect((await db.prepare("SELECT * FROM conformance_run").all()).results).toEqual(
      before.results,
    );
  } finally {
    await mf.dispose();
  }
}, 120_000);
