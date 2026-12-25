// How one WESTER subtotal becomes one claim per dated row. Every value is
// synthetic; no parser is invoked.
import { afterAll, expect, test } from "bun:test";
import { coreDatabase, sqliteD1 } from "../../../packages/storage-d1/test/sqlite.ts";
import { promoteRewardClaims } from "../src/reward-claims-job.ts";
import { publishParse, seedArtifact } from "./harness.ts";
import { FakeR2Bucket } from "../../../packages/collection/test/fake-bucket.ts";

const core = coreDatabase();
const bucket = new FakeR2Bucket();
const env = { DB: sqliteD1(core), EVIDENCE: bucket, DATA: bucket } as unknown as Env;
afterAll(() => core.close());

async function seedParse(id: number, source: string, parser: string, dataset: string) {
  await seedArtifact(env, id, source, dataset, `${dataset}.json`, { synthetic: true });
  const run = core
    .query(
      `INSERT INTO parse_runs(fetch_artifact_id,parser_name,parser_version,parsed_at,status,warnings_json)
       VALUES(?,?,'1.0.0','2026-09-08T00:00:00.000Z','ok','[]') RETURNING id`,
    )
    .get(id, parser) as { id: number };
  return run.id;
}

function seedBalance(
  parse: number,
  account: string,
  metric: string,
  points: string,
  instrument: string,
  extra: unknown,
) {
  core
    .query(
      `INSERT INTO balance_observations
       (parse_run_id,source_account,metric,amount_text,amount_scale,instrument,as_of,observed_at,raw_locator,extra_json)
       VALUES(?,?,?,?,0,?,'2026-09-08','2026-09-08T00:00:00.000Z','$',?)`,
    )
    .run(parse, account, metric, points, instrument, JSON.stringify(extra));
}

test("a WESTER subtotal is claimed row by row, or not at all", async () => {
  // Read before the split below, which would straddle a cut after 50 claims.
  const others = await seedParse(990, "v-point", "v-point-smfg-point", "smfg-point");
  for (let index = 0; index < 49; index++)
    seedBalance(
      others,
      `v-point:smfg:synthetic-${index}`,
      "displayed_point_balance",
      "1",
      "V_POINT",
      {},
    );
  await publishParse(env.DB, others);
  const wester = async (id: number, validThroughRows: unknown) => {
    const parse = await seedParse(id, "wester", "wester-points-balance", "points-balance");
    seedBalance(
      parse,
      "wester:member:points:basic",
      "displayed_wester_basic",
      "1200",
      "WESTER_POINT",
      { _kogane: { validThroughRows } },
    );
    await publishParse(env.DB, parse);
  };
  const first = { quantity: "480", validThrough: "2096-03-31" };
  await wester(991, [first, { quantity: "720", validThrough: "2097-03-31" }]);
  const batches: number[] = [];
  const db = new Proxy(env.DB, {
    get(target, key) {
      if (key === "batch")
        return (statements: D1PreparedStatement[]) => {
          batches.push(statements.length);
          return target.batch(statements);
        };
      const value = Reflect.get(target, key) as unknown;
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  expect(await promoteRewardClaims(db)).toMatchObject({ promoted: 51, quantity_incomplete: 0 });
  expect(batches).toEqual([49, 2]);
  // Half a split, a zero, a grouped amount and an unreadable day promote nothing.
  await wester(992, [first]);
  await wester(993, [first, { quantity: "0", validThrough: "2097-03-31" }]);
  await wester(994, [first, { quantity: "1,200", validThrough: "2097-03-31" }]);
  await wester(995, [first, { quantity: "720", validThrough: "2097-02-30" }]);
  await wester(996, [first, null]);
  await wester(997, undefined);
  expect(await promoteRewardClaims(env.DB)).toMatchObject({ promoted: 0, quantity_incomplete: 6 });
  expect(
    core
      .query("SELECT count(*) AS n FROM reward_bucket_claims_v2 WHERE program_id='program:wester'")
      .get(),
  ).toEqual({ n: 2 });
});
