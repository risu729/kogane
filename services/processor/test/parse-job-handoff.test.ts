import { expect, test } from "bun:test";
import { FakeR2Bucket } from "../../../packages/collection/test/fake-bucket.ts";
import { smbcDirectBalance } from "../../../packages/parsers/src/parsers/smbc-direct.ts";
import { coreDatabase, sqliteD1 } from "../../../packages/storage-d1/test/sqlite.ts";
import type { D1Like } from "../../../packages/storage-d1/src/d1.ts";
import { parseJob } from "../src/worker.ts";
import { seedArtifact } from "./harness.ts";
import { sweepDb } from "./sweep-cost-d1.ts";

function signal() {
  let send!: () => void;
  const received = new Promise<void>((resolve) => {
    send = resolve;
  });
  return { send, received };
}

test("a delayed claim reply cannot interrupt the next holder's staged parse", async () => {
  const store = coreDatabase();
  const db = sqliteD1(store);
  const objects = new FakeR2Bucket();
  const env = (database: D1Like) =>
    ({ DB: database, EVIDENCE: objects, DATA: objects }) as unknown as Env;
  const parser = smbcDirectBalance;
  const job = {
    fetch_artifact_id: 1,
    parser_name: parser.name,
    parser_version: parser.version,
    attempts: 0,
  };
  await seedArtifact(env(db), 1, "smbc-bank", "balance-normalized", "balance.normalized.json", {
    amount: 123,
    currency: "JPY",
    observedAt: "2099-01-01T00:00:00.000Z",
  });
  store.run(
    "INSERT INTO observation_parse_jobs(fetch_artifact_id,parser_name,parser_version,status) VALUES(1,?,?,'pending')",
    [parser.name, parser.version],
  );
  const claimed = signal();
  const staged = signal();
  // Delay delivery after SQLite has committed the first claim. Releasing
  // this gate lets every subsequent write by that attempt return normally.
  const delayed = sweepDb(store, undefined, undefined, async () => {
    claimed.send();
    await staged.received;
  });
  const slow = parseJob(env(delayed), job, parser);
  try {
    await Promise.race([claimed.received, slow]);
    // Expire the first lease without sleeping or changing the worker's clock.
    store.run("UPDATE observation_parse_jobs SET lease_until_ms=0 WHERE status='running'");
    let overlap = false;
    const current = await parseJob(
      env({
        ...db,
        async batch(statements) {
          if (store.query("SELECT 1 FROM parse_runs WHERE status='pending'").get()) {
            overlap = true;
            staged.send();
            await slow;
          }
          return db.batch(statements);
        },
      }),
      { ...job, attempts: 1 },
      parser,
    );
    expect(overlap).toBe(true);
    expect(current).toBe("parsed");
    expect(await parseJob(env(db), job, parser)).toBe("skipped");
    expect(store.query("SELECT status, attempts FROM observation_parse_jobs").all()).toEqual([
      { status: "done", attempts: 2 },
    ]);
    expect(
      store
        .query("SELECT error FROM parse_runs WHERE error='parse_interrupted' OR status='pending'")
        .all(),
    ).toEqual([]);
    expect(
      store
        .query(
          "SELECT amount_minor FROM balance_observations b JOIN published_parse_runs p ON p.parse_run_id=b.parse_run_id",
        )
        .all(),
    ).toEqual([{ amount_minor: 123 }]);
    expect(store.query("SELECT count(*) AS n FROM publication_events").get()).toEqual({ n: 1 });
  } finally {
    staged.send();
    await slow;
    store.close();
  }
});
