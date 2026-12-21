import { resolveIdentity } from "../../identity/src/index.ts";
import { identifyParse } from "../../storage-d1/src/core/identity-store.ts";
import { sqliteD1 } from "../../storage-d1/test/sqlite.ts";
import { readIdentityPage } from "../src/query/identity-pages.ts";
import { observationOrganizations } from "../src/query/observation-organization.ts";
import { beforeAll, describe, expect, test } from "bun:test";
import type { SqlExecutor } from "../../read-model/src/reader.ts";
import {
  readAccountConnections,
  listAccountConnections,
  type ConnectionReference,
} from "../src/query/account-connections.ts";
import {
  BANK,
  DIRECT_PRODUCER,
  KEY_A,
  KEY_B,
  MF,
  MF_PRODUCER,
  MF_PRODUCER_2,
  Store,
} from "./account-candidates-world.ts";

beforeAll(() => new Store().db.close(), 60_000);

const target = "synthetic-mirror";
const reference = (producer = MF_PRODUCER_2, key = KEY_A): ConnectionReference => ({
  referenceId: "ref-" + producer,
  currentTargetId: target,
  source: MF,
  producer,
  sourceAccount: MF + ":" + key,
});

function bind(
  s: Store,
  ref: ConnectionReference,
  revision: number,
  account = target,
  method = "rule",
) {
  s.db.run(
    `INSERT INTO account_mappings VALUES(?,?,?,?,?,'synthetic',1,'2099','Synthetic','provider-local')`,
    [ref.referenceId + "-r" + String(revision), ref.referenceId, revision, account, method],
  );
}

function fixture(key = KEY_A, tuple?: string[]) {
  const s = new Store();
  s.db.run("INSERT INTO accounts VALUES(?,'Synthetic','aggregator-mirror','provider-local')", [
    target,
  ]);
  s.sourceAccount("bank", BANK, DIRECT_PRODUCER, ["synthetic-leaf"], "Synthetic");
  for (const producer of [MF_PRODUCER, MF_PRODUCER_2]) {
    const ref = reference(producer, key);
    s.sourceAccount(ref.referenceId, MF, producer, tuple ?? [ref.sourceAccount], "Synthetic");
    bind(s, ref, 2);
  }
  return s;
}

describe("current MoneyForward mirror connection display", () => {
  test("shares one eligible claim across exact v2 references even when only the collector is requested", async () => {
    const s = fixture();
    const run = s.review(KEY_A, ["bank"])!;
    const before = s.snapshot();
    const [proof] = await listAccountConnections(s.sql);
    const shown = await readAccountConnections(s.sql, [reference()]);
    expect(shown.get(reference().referenceId)).toEqual(proof);
    expect(proof).toMatchObject({ status: "confirmed", leafBinding: "unresolved", revision: 1 });
    expect(s.snapshot()).toEqual(before);
    // An exclusion invalidates sharing on the next read. The original
    // producer can still show the historical review and its ineligibility.
    s.exclude(run);
    const original = reference(MF_PRODUCER);
    const changed = await readAccountConnections(s.sql, [reference(), original]);
    expect(changed.has(reference().referenceId)).toBe(false);
    expect(changed.get(original.referenceId)?.status).toBe("evidence-ineligible");
  });

  test("a producer's own unresolved claim wins and a third producer cannot pick a chain", async () => {
    const s = fixture();
    s.review(KEY_A, []);
    expect(
      (await readAccountConnections(s.sql, [reference()])).get(reference().referenceId)?.status,
    ).toBe("unresolved");
    s.review(KEY_A, ["bank"], "Synthetic", MF_PRODUCER_2);
    const third = reference("synthetic-third");
    s.sourceAccount(third.referenceId, MF, third.producer, [third.sourceAccount], "Synthetic");
    bind(s, third, 2);
    const original = reference(MF_PRODUCER);
    const claims = await readAccountConnections(s.sql, [original, reference(), third]);
    expect(claims.get(original.referenceId)?.status).toBe("unresolved");
    expect(claims.get(reference().referenceId)?.status).toBe("confirmed");
    expect(claims.has(third.referenceId)).toBe(false);
    expect(await listAccountConnections(s.sql)).toHaveLength(2);
  });

  test("a changed mapping or a manual decision on either side prevents sharing", async () => {
    for (const producer of [MF_PRODUCER, MF_PRODUCER_2]) {
      const s = fixture();
      s.review(KEY_A, ["bank"]);
      const ref = reference(producer);
      bind(s, ref, 3, "account-" + ref.referenceId);
      expect((await readAccountConnections(s.sql, [reference()])).size).toBe(0);
      bind(s, ref, 4, target, "manual");
      expect((await readAccountConnections(s.sql, [reference()])).size).toBe(0);
    }
  });

  test("requires the exact current target, producer, tuple, key version and source", async () => {
    const s = fixture();
    s.review(KEY_A, ["bank"]);
    s.review(KEY_B, []);
    for (const override of [
      { currentTargetId: undefined },
      { currentTargetId: "prior-target" },
      { referenceId: "missing" },
      { producer: "unknown" },
      { sourceAccount: MF + ":" + KEY_B },
      { source: BANK },
    ])
      expect((await readAccountConnections(s.sql, [{ ...reference(), ...override }])).size).toBe(0);
    const v1 = KEY_A.replace("-v2-", "-v1-");
    for (const [key, tuple] of [
      [v1, undefined],
      ["synthetic-connection", undefined],
      [KEY_A, [MF + ":" + KEY_A, "other"]],
    ] as const) {
      const legacy = fixture(key, tuple ? [...tuple] : undefined);
      legacy.review(key, []);
      expect((await readAccountConnections(legacy.sql, [reference(MF_PRODUCER_2, key)])).size).toBe(
        0,
      );
    }
    const direct = {
      referenceId: "bank",
      source: BANK,
      producer: DIRECT_PRODUCER,
      sourceAccount: "synthetic-leaf",
    };
    expect((await readAccountConnections(s.sql, [direct])).get("bank")?.status).toBe("confirmed");
    expect(
      (await readAccountConnections(s.sql, [{ ...direct, producer: MF_PRODUCER_2 }])).size,
    ).toBe(0);
  });

  test("one batch uses indexed reference and mapping lookups without scanning stored accounts", async () => {
    const s = fixture();
    s.review(KEY_A, []);
    const plans: string[][] = [];
    const db: SqlExecutor = {
      ...s.sql,
      async all<T>(statement: string, args: readonly unknown[]) {
        if (statement.includes("json_each(?1)")) {
          const plan = await s.sql.all<{ detail: string }>("EXPLAIN QUERY PLAN " + statement, args);
          plans.push(plan.map((row) => row.detail));
        }
        return s.sql.all<T>(statement, args);
      },
    };
    const refs = Array.from({ length: 32 }, () => reference());
    expect((await readAccountConnections(db, refs)).size).toBe(1);
    expect(plans).toHaveLength(1);
    expect(plans[0]!.filter((line) => line.startsWith("SCAN "))).toEqual([
      expect.stringContaining("SCAN i VIRTUAL TABLE"),
    ]);
    expect(plans[0]!.some((line) => line.includes("SEARCH reviewed USING INDEX"))).toBe(true);
  });
});

async function observe(s: Store, producer: string) {
  const { run, unit } = s.run(MF, producer, KEY_A);
  const artifact = s.artifact(run, unit, MF, "account-detail");
  s.db.run(
    "INSERT INTO parse_runs(id,fetch_artifact_id,parser_name,parser_version,parsed_at,status,warnings_json) VALUES(?,?,'synthetic','1','2099','ok','[]')",
    [artifact, artifact],
  );
  s.db.run(
    "INSERT INTO published_parse_runs(fetch_artifact_id,parser_name,parse_run_id,parser_version,published_at,publication_kind) VALUES(?,'synthetic',?,'1','2099','normal')",
    [artifact, artifact],
  );
  s.db.run(
    "INSERT INTO transaction_observations(id,parse_run_id,source_account,currency,raw_locator,extra_json) VALUES(?,?,?,'JPY','synthetic','{}')",
    [artifact, artifact, MF + ":" + KEY_A],
  );
  const meta = {
    id: artifact,
    artifact_id: artifact,
    source_id: MF,
    producer_id: producer,
    fetch_run_id: run,
  };
  while (await identifyParse(sqliteD1(s.db), meta, resolveIdentity)) {
    // Resume bounded writer pages until publication is visible.
  }
  return { run, id: artifact };
}

test("the collector-only current pages and observation share one review without adopting it", async () => {
  const s = new Store();
  const importer = await observe(s, MF_PRODUCER);
  const collector = await observe(s, MF_PRODUCER_2);
  s.sourceAccount("bank", BANK, DIRECT_PRODUCER, ["synthetic-leaf"], "Synthetic");
  const directRun = s.review(KEY_A, ["bank"])!;
  // Keep the importer mapping and its distinct review evidence while only
  // the native observation is currently visible.
  s.exclude(importer.run);
  const before = s.snapshot();
  const query = { mode: "latest" as const, source: MF, offset: 0 };
  const page = await readIdentityPage(s.sql, "accounts", query);
  expect(page.rows).toMatchObject([
    { connection: { status: "confirmed", leafBinding: "unresolved" } },
  ]);
  const list = await readIdentityPage(s.sql, "account-list", query);
  expect(list.rows).toMatchObject([
    {
      references: 1,
      observedCount: 1,
      connection: "confirmed",
      lastFetchedAt: "1970-01-01T00:00:00.000Z",
    },
  ]);
  const organization = await observationOrganizations(s.sql, [
    { kind: "transaction", id: collector.id },
  ]);
  expect(organization.get("transaction:" + String(collector.id))?.account?.connection?.status).toBe(
    "confirmed",
  );
  const recorded = await readIdentityPage(s.sql, "accounts", { ...query, mode: "as-recorded" });
  expect((recorded.rows as unknown[])[0]).not.toHaveProperty("connection");
  expect(s.snapshot()).toEqual(before);
  s.exclude(directRun);
  const expired = await readIdentityPage(s.sql, "account-list", query);
  expect(expired.rows).toMatchObject([{ connection: null, observedCount: 1 }]);
});
