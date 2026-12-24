// The four scheduled reads of ADR 0129's amendment of 2026-12-24 start from the
// few rows that can match: the ready jobs, the pending parse runs, the rule
// parsers' publications, one copy of the parser registry. Each is compared
// with the text it replaced, frozen under fixtures/scheduled-read-starts, on
// random CORE stores (every migration, no table statistics), together with
// deliberately wrong variants that the same stores must tell apart. Miniflare
// D1 then measures `rows_read` on two stores whose history differs and whose
// answers do not. Every value is synthetic.
import type { Database, SQLQueryBindings } from "bun:sqlite";
import { afterAll, beforeAll, expect } from "bun:test";
import { readFileSync } from "node:fs";
import { PARSERS } from "../../../packages/parsers/src/parsers/registry.ts";
import { QualityStore } from "../../../packages/read-model/test/collection-quality-fixture.ts";
import { fullCoreDatabase } from "../../../packages/storage-d1/test/sqlite.ts";
import { retireReplacedJobsSql } from "../src/job-retirement-sql.ts";
import { PARSE_MAX_ATTEMPTS } from "../src/lane-budgets.ts";
import { READY_JOBS_SQL } from "../src/parse-jobs-sql.ts";
import { upperBoundSql } from "../src/price-promotion-job.ts";
import {
  PROMOTION_RULES,
  REWARD_PROMOTION_RELEASE,
  rewardCandidateQuery,
} from "../src/reward-claims-job.ts";
import { copyIntoD1 } from "./support/d1-copy.ts";
import { coreScripts, startMigratedMiniflare } from "./migrated-miniflare.ts";
import { settledTest } from "./support/settle.ts";

const frozen = (name: string) =>
  readFileSync(new URL(`./fixtures/scheduled-read-starts/${name}.sql`, import.meta.url), "utf8");
const FROZEN = {
  ready: frozen("ready-jobs"),
  valuationBound: frozen("valuation-bound"),
  positionBound: frozen("position-bound"),
  reward: frozen("reward-candidates"),
  retire: frozen("retire-replaced-jobs"),
} as const;

/** What the frozen candidate read binds after the release and the limit: the
 * mapping rules of its own day. A rule added since names a source that no store
 * here holds. */
const FROZEN_REWARD_VALUES: readonly string[] = JSON.parse(
  readFileSync(
    new URL("./fixtures/scheduled-read-starts/reward-candidates.bindings.json", import.meta.url),
    "utf8",
  ),
);

const NOW = 4_070_908_800_000;
const LANES = ["incremental", "repair", "replay"] as const;
const REGISTRY = JSON.stringify(
  PARSERS.map(({ name, version }) => ({ name, version, parts: version.split(".").map(Number) })),
);
/** Balance rows by parser: three of the rule parsers, and parsers no rule names under the same sources. */
const FAMILIES = [
  ["mobile-suica", "mobile-suica-sf-history", "history", "sf_balance_after_transaction", "JPY"],
  ["v-point", "v-point-balance-info", "balance-info", "available_point_bucket", "V_POINT"],
  ["v-point", "v-point-smfg-point", "smfg-point", "displayed_point_balance", "V_POINT"],
  ["v-point", "v-point-history-page", "history-page-1", "available_point_bucket", "V_POINT"],
  ["mobile-suica", "sony-bank-history-json", "history", "sf_balance_after_transaction", "JPY"],
  ["sony-bank", "sony-bank-history-json", "history", "balance_after_transaction", "JPY"],
] as const;
const ACCOUNTS: Record<string, readonly string[]> = {
  "mobile-suica": ["mobile-suica:sf", "mobile-suica:other"],
  "v-point": ["v-point:regular:0", "v-point:store-limited:0", "v-point:smfg"],
  "sony-bank": ["sony-bank:synthetic"],
};

function generator(seed: number): (n: number) => number {
  let state = seed >>> 0;
  return (n) => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return Math.floor((state / 2 ** 32) * n);
  };
}

const insertBalance = (db: Database, parse: number, values: readonly string[]) =>
  (
    db
      .query(
        `INSERT INTO balance_observations(parse_run_id,source_account,metric,amount_text,amount_scale,instrument,observed_at,raw_locator,extra_json)
         VALUES(?,?,?,?,0,?,'2099-01-01T00:00:00.000Z','json:synthetic','{}') RETURNING id`,
      )
      .get(parse, ...values) as { id: number }
  ).id;
const insertPriced = (db: Database, parse: number, table: "valuation" | "position") =>
  table === "valuation"
    ? db
        .query(
          "INSERT INTO valuation_observations(parse_run_id,source_account,subject,metric,amount_text,amount_scale,currency,observed_at,raw_locator,extra_json) VALUES(?,'synthetic','SYN','market_value','1',0,'JPY','2099-01-01','json:synthetic','{}')",
        )
        .run(parse)
    : db
        .query(
          "INSERT INTO position_observations(parse_run_id,source_account,security_code,security_name,market,quantity_text,quantity_scale,currency,observed_at,raw_locator,extra_json) VALUES(?,'synthetic','SYN','Synthetic','TSE','1',0,'JPY','2099-01-01','json:synthetic','{}')",
        )
        .run(parse);

function claimed(db: Database, fact: number, parse: number, release: string): void {
  db.query(
    `INSERT INTO reward_bucket_claims_v2(claim_digest,parse_run_id,source_fact_kind,source_fact_id,program_id,holding_ref,bucket_ref,bucket_kind,restriction_refs_json,unit_ref,quantity_coefficient,quantity_scale,quantity_status,observed_expiry_json,observed_at,promotion_release,recorded_at)
     VALUES(?,?,'balance',?,'program:v-point',?,?,'unclassified','[]','synthetic-unit','1',0,'exact',NULL,'2099-01-01',?,'2099-01-01')`,
  ).run(`synthetic:${fact}:${release}`, parse, fact, `holding:${fact}`, `bucket:${fact}`, release);
}

/** What the random stores drew, so a state that stops being drawn fails the file. */
const drawn = new Set<string>();

/**
 * One random store: captures of every family in every parse state, runs hidden
 * after publication, publications moved to a re-parse, rows of parses still
 * pending, claims of this release and an older one, and jobs of every lane,
 * status, clock, attempt count and plan state.
 */
function randomStore(seed: number, captures = 60): Database {
  const next = generator(seed);
  const pick = <T>(values: readonly T[]): T => values[next(values.length)]!;
  const store = new QualityStore();
  const { db } = store;
  db.transaction(() => {
    for (const [index, status] of (["running", "paused", "cancelled"] as const).entries())
      db.query(
        "INSERT INTO observation_replay_plans(id,created_at_ms,updated_at_ms,source_id,parser_name,parser_version,artifact_id_high_water,status,reason) VALUES(?,0,0,'v-point','v-point-balance-info','1.0.0',0,?,'synthetic')",
      ).run(index + 1, status);
    for (let index = 0; index < captures; index += 1) {
      const [source, parser, dataset, metric, instrument] = pick(FAMILIES);
      const capture = store.run({
        source,
        at: new Date(NOW - index * 60_000).toISOString(),
        outcome: next(8) === 0 ? "partial" : "success",
        artifacts: [{ key: `${dataset}-${index}.json`, dataset }],
      });
      const artifact = capture.artifacts[0]!;
      const kind = pick(["published", "published", "published", "superseded", "failed"] as const);
      const parse = store.parse(
        artifact,
        parser,
        kind === "failed" ? { kind, code: "synthetic", withRun: true } : { kind },
      )!;
      const parses = [parse];
      if (kind === "published" && next(4) === 0) {
        // A later parse of the same artifact takes the publication over.
        const later = store.id();
        db.query(
          "INSERT INTO parse_runs(id,fetch_artifact_id,parser_name,parser_version,parsed_at,status,warnings_json) VALUES(?,?,?,'1.1.0','2099-01-02','pending','[]')",
        ).run(later, artifact, parser);
        db.query("UPDATE parse_runs SET status='ok' WHERE id=?").run(later);
        db.query(
          "INSERT INTO publication_events(fetch_artifact_id,parser_name,previous_parse_run_id,new_parse_run_id,kind,actor,reason,occurred_at) VALUES(?,?,?,?,'normal','pipeline','parse_ok','2099-01-02')",
        ).run(artifact, parser, parse, later);
        db.query(
          "UPDATE published_parse_runs SET parse_run_id=?,parser_version='1.1.0' WHERE parse_run_id=?",
        ).run(later, parse);
        parses.push(later);
        drawn.add("publication moved");
      }
      if (next(5) === 0) {
        const pending = store.id();
        db.query(
          "INSERT INTO parse_runs(id,fetch_artifact_id,parser_name,parser_version,parsed_at,status,warnings_json) VALUES(?,?,?,'9.0.0','2099-01-03','pending','[]')",
        ).run(pending, artifact, parser);
        parses.push(pending);
        drawn.add("pending parse");
      }
      for (const run of parses) {
        for (let row = next(3); row >= 0; row -= 1) {
          const fact = insertBalance(db, run, [
            pick(ACCOUNTS[source]!),
            next(10) === 0 ? "other_metric" : metric,
            next(10) === 0 ? "not-a-number" : String(1 + next(5000)),
            next(10) === 0 ? "OTHER" : instrument,
          ]);
          // The claim table takes a published parse's rows only.
          const published = db
            .query("SELECT 1 FROM published_parse_runs WHERE parse_run_id=?")
            .get(run);
          const release = published === null ? null : next(4);
          if (release === 0) claimed(db, fact, run, REWARD_PROMOTION_RELEASE);
          if (release === 1) claimed(db, fact, run, "reward-promotion-previous");
        }
        // Few enough that a store may have no pending run with such a row.
        if (next(6) === 0) insertPriced(db, run, "valuation");
        if (next(6) === 0) insertPriced(db, run, "position");
      }
      if (next(6) === 0) {
        db.query(
          "INSERT INTO fetch_run_annotations(fetch_run_id,annotation_kind,reason_code,recorded_at_ms) VALUES(?,'exclude_from_financial_views','synthetic',?)",
        ).run(capture.run, NOW);
        drawn.add("hidden run");
      }
      // Several versions of one artifact's job, so some are replaced ones.
      const deployed = PARSERS.find(({ name }) => name === parser)!.version;
      for (const version of new Set([deployed, "0.0.1", "0.0.2", "99.0.0"])) {
        if (version !== deployed && next(3) !== 0) continue;
        const status = pick(["pending", "running", "done", "failed"] as const);
        const lane = pick(LANES);
        db.query(
          `INSERT INTO observation_parse_jobs(fetch_artifact_id,parser_name,parser_version,status,last_error_code,lane,priority,attempts,available_at_ms,lease_token,lease_until_ms,replay_plan_id)
           VALUES(?,?,?,?,?,?,?,?,?,?,?,?)
           ON CONFLICT(fetch_artifact_id,parser_name,parser_version) DO UPDATE SET status=excluded.status,
            last_error_code=excluded.last_error_code,lane=excluded.lane,priority=excluded.priority,attempts=excluded.attempts,
            available_at_ms=excluded.available_at_ms,lease_token=excluded.lease_token,lease_until_ms=excluded.lease_until_ms,
            replay_plan_id=excluded.replay_plan_id`,
        ).run(
          artifact,
          parser,
          version,
          status,
          status === "failed" ? pick([null, "parser_rejected", "parser_version_retired"]) : null,
          lane,
          next(3),
          next(PARSE_MAX_ATTEMPTS + 1),
          NOW + pick([-1000, 0, 1000]),
          status === "running" ? "synthetic-lease" : null,
          NOW + pick([-1000, 0, 1000]),
          lane === "replay" ? pick([null, 1, 2, 3]) : null,
        );
        drawn.add(`job ${status}`);
        if (version === deployed && next(3) !== 0)
          db.query(
            "INSERT INTO parse_runs(id,fetch_artifact_id,parser_name,parser_version,parsed_at,status,error,warnings_json) VALUES(?,?,?,?,'2099-01-04','error','synthetic','[]')",
          ).run(store.id(), artifact, parser, version);
      }
    }
  })();
  return db;
}

const rows = (db: Database, sql: string, args: readonly SQLQueryBindings[] = []) =>
  db.query<unknown, SQLQueryBindings[]>(sql).all(...args);
/** The job table after `sql` retires what it retires, then rolled back. */
function afterRetirement(db: Database, sql: string): unknown[] {
  db.exec("SAVEPOINT retirement");
  try {
    db.query<unknown, SQLQueryBindings[]>(sql).run(REGISTRY, null, NOW);
    return rows(
      db,
      "SELECT * FROM observation_parse_jobs ORDER BY fetch_artifact_id,parser_name,parser_version",
    );
  } finally {
    db.exec("ROLLBACK TO retirement; RELEASE retirement");
  }
}

type Reads = Record<"ready" | "valuationBound" | "positionBound" | "reward" | "retire", string>;
/** Every answer of one set of texts, the pages cut at several limits. */
function answers(db: Database, reads: Reads): Record<keyof Reads, unknown[]> {
  const values =
    reads.reward === FROZEN.reward
      ? FROZEN_REWARD_VALUES
      : rewardCandidateQuery(REWARD_PROMOTION_RELEASE, 1).bindings.slice(2);
  return {
    ready: LANES.flatMap((lane) =>
      [1, 5, 1000].map((limit) =>
        rows(db, reads.ready, [lane, PARSE_MAX_ATTEMPTS, NOW, REGISTRY, limit]),
      ),
    ),
    valuationBound: rows(db, reads.valuationBound),
    positionBound: rows(db, reads.positionBound),
    reward: [1, 7, 5000].map((limit) =>
      rows(db, reads.reward, [REWARD_PROMOTION_RELEASE, limit, ...values]),
    ),
    retire: afterRetirement(db, reads.retire),
  };
}

const CURRENT: Reads = {
  ready: READY_JOBS_SQL,
  valuationBound: upperBoundSql("valuation_observations"),
  positionBound: upperBoundSql("position_observations"),
  reward: rewardCandidateQuery(REWARD_PROMOTION_RELEASE, 1).sql,
  retire: retireReplacedJobsSql(false),
};
/** `text` with one exact change; refuses a change that no longer applies. */
function changed(text: string, from: string | RegExp, to: string): string {
  const result = text.replace(from, () => to);
  if (result === text) throw new Error(`the wrong variant no longer applies: ${String(from)}`);
  return result;
}
/** The candidate walk's parser placeholders, less the one bound to `parser`. */
function candidateParsersWithout(parser: string): string {
  const { sql, bindings } = rewardCandidateQuery(REWARD_PROMOTION_RELEASE, 1);
  const listed = /pub\.parser_name IN \(([^)]*)\)/u.exec(sql)![1]!.split(",");
  const kept = listed.filter(
    (placeholder) => bindings[Number(placeholder.slice(1)) - 1] !== parser,
  );
  expect(kept).toHaveLength(listed.length - 1);
  return kept.join(",");
}
/** One mistake each in the part the amendment added or moved. */
const WRONG: readonly [string, Partial<Reads>][] = [
  [
    "ready: expired leases left out",
    { ready: changed(CURRENT.ready, "j.status IN ('pending','running')", "j.status='pending'") },
  ],
  [
    "bound: failed runs instead of pending ones",
    {
      valuationBound: changed(CURRENT.valuationBound, "p.status='pending'", "p.status='error'"),
      positionBound: changed(CURRENT.positionBound, "p.status='pending'", "p.status='error'"),
    },
  ],
  [
    "reward: a rule parser missing from the walk",
    {
      reward: changed(
        CURRENT.reward,
        /(?<=pub\.parser_name IN \()[^)]*/u,
        candidateParsersWithout("mobile-suica-sf-history"),
      ),
    },
  ],
  [
    "reward: every parse instead of the published one",
    {
      reward: changed(
        changed(
          CURRENT.reward,
          "FROM published_parse_runs pub\n CROSS JOIN",
          "FROM parse_runs pub\n CROSS JOIN",
        ),
        /b\.parse_run_id=pub\.parse_run_id\n JOIN parse_runs p ON p\.id=b\.parse_run_id\n JOIN observation_fetch_artifacts a/u,
        "b.parse_run_id=pub.id\n JOIN parse_runs p ON p.id=b.parse_run_id\n JOIN observation_fetch_artifacts a",
      ).replace("coalesce(pub.parser_name,pub.parse_run_id) IS NOT NULL", "pub.id IS NOT NULL"),
    },
  ],
  [
    "retire: one registry entry only",
    { retire: changed(CURRENT.retire, "json_each(?1)\n", "json_each(?1) LIMIT 1\n") },
  ],
];

const mf = await startMigratedMiniflare(
  {
    modules: true,
    script: "export default {fetch(){return new Response('local')}}",
    compatibilityDate: "2026-09-07",
    d1Databases: ["SMALL", "LARGE", "CANDIDATES"],
  },
  { SMALL: coreScripts(), LARGE: coreScripts(), CANDIDATES: coreScripts() },
);
await mf.ready;
const test = settledTest();
afterAll(async () => {
  await mf.dispose();
});

const caught = new Map<string, number>(WRONG.map(([name]) => [name, 0]));
let returned = 0;
const SEEDS = 24;
beforeAll(() => {
  fullCoreDatabase().close();
}, 60_000);

for (let seed = 1; seed <= SEEDS; seed += 1)
  test(`random store ${seed}: every read answers as the text it replaced`, () => {
    const db = randomStore(seed);
    try {
      expect(rows(db, "SELECT name FROM sqlite_master WHERE name='sqlite_stat1'")).toEqual([]);
      const expected = answers(db, FROZEN);
      expect(answers(db, CURRENT)).toEqual(expected);
      returned +=
        (expected.reward[2] as unknown[]).length + (expected.ready[2] as unknown[]).length;
      for (const [name, texts] of WRONG)
        if (!Bun.deepEquals(answers(db, { ...CURRENT, ...texts }), expected))
          caught.set(name, caught.get(name)! + 1);
    } finally {
      db.close();
    }
  }, 30_000);

test("the random stores drew every state, returned rows and told every wrong variant apart", () => {
  expect([...drawn].sort()).toEqual([
    "hidden run",
    "job done",
    "job failed",
    "job pending",
    "job running",
    "pending parse",
    "publication moved",
  ]);
  expect(returned).toBeGreaterThan(SEEDS * 10);
  for (const [name, stores] of caught)
    expect({ name, told: stores >= SEEDS / 4 }).toEqual({ name, told: true });
});

test("each read starts from the rows that can match, without table statistics", () => {
  const db = fullCoreDatabase();
  try {
    const plan = (sql: string, args: readonly SQLQueryBindings[] = []) =>
      (rows(db, `EXPLAIN QUERY PLAN ${sql}`, args) as { detail: string }[]).map((r) => r.detail);
    expect(plan(CURRENT.ready, ["replay", 5, NOW, REGISTRY, 5])).toContain(
      "SEARCH j USING INDEX observation_jobs_lane_ready (lane=? AND status=?)",
    );
    for (const sql of [CURRENT.valuationBound, CURRENT.positionBound]) {
      const steps = plan(sql);
      expect(steps).toContain("SEARCH p USING COVERING INDEX parse_runs_pending");
      expect(steps.filter((step) => /^SCAN (?!CONSTANT ROW)/u.test(step))).toEqual([]);
    }
    expect(plan(CURRENT.retire, [REGISTRY, null, NOW])).toContain("MATERIALIZE registry");
    const { bindings } = rewardCandidateQuery(REWARD_PROMOTION_RELEASE, 500);
    const reward = plan(CURRENT.reward, [...bindings]);
    expect(reward).toContain(
      "SEARCH pub USING COVERING INDEX idx_published_parse_runs_parser (parser_name=?)",
    );
    expect(reward).not.toContain("SCAN b");
  } finally {
    db.close();
  }
});

/**
 * The same pending run, ready job and failed jobs over `days` of history no
 * read can match, with `candidates` captures of a rule parser.
 */
function historyStore(days: number, candidates: number): Database {
  const store = new QualityStore();
  const { db } = store;
  db.transaction(() => {
    const capture = (source: string, dataset: string, at: number) =>
      store.run({
        source,
        at: new Date(at).toISOString(),
        artifacts: [{ key: `${dataset}.json`, dataset }],
      }).artifacts[0]!;
    for (let day = 1; day <= days; day += 1) {
      const parse = store.parse(
        capture("sony-bank", "history", NOW - day * 86_400_000),
        "sony-bank-history-json",
        { kind: "published" },
      )!;
      for (let row = 0; row < 10; row += 1) {
        insertBalance(db, parse, ["sony-bank:synthetic", "balance_after_transaction", "1", "JPY"]);
        insertPriced(db, parse, "valuation");
        insertPriced(db, parse, "position");
      }
    }
    for (let index = 0; index < candidates; index += 1) {
      const artifact = capture("mobile-suica", "history", NOW + index);
      const parse = store.parse(artifact, "mobile-suica-sf-history", { kind: "published" })!;
      insertBalance(db, parse, ["mobile-suica:sf", "sf_balance_after_transaction", "1", "JPY"]);
    }
    const waiting = capture("sony-bank", "history", NOW + 10);
    const pending = store.id();
    db.query(
      "INSERT INTO parse_runs(id,fetch_artifact_id,parser_name,parser_version,parsed_at,status,warnings_json) VALUES(?,?,'sony-bank-history-json','1.0.0','2099-01-01','pending','[]')",
    ).run(pending, waiting);
    insertPriced(db, pending, "valuation");
    insertPriced(db, pending, "position");
    const { name, version } = PARSERS.find((parser) => parser.name === "sony-bank-history-json")!;
    const job = db.query(
      "INSERT INTO observation_parse_jobs(fetch_artifact_id,parser_name,parser_version,status,last_error_code) VALUES(?,?,?,?,?)",
    );
    job.run(waiting, name, version, "pending", null);
    for (let index = 0; index < 40; index += 1)
      job.run(
        capture("sony-bank", "history", NOW + 20 + index),
        name,
        version,
        "failed",
        "synthetic",
      );
  })();
  return db;
}

/** Captures of a rule parser in the stores the reads are measured on, and how many one store adds. */
const CANDIDATES = 5;
const MORE_CANDIDATES = 100;
/** The most rows one more published capture of a rule parser may cost the candidate page. */
const ROWS_PER_CANDIDATE = 20;

test("rows read do not grow with history that cannot match, and fall below the text replaced", async () => {
  const args: Record<keyof Reads, readonly (string | number | null)[]> = {
    ready: ["incremental", PARSE_MAX_ATTEMPTS, NOW, REGISTRY, 25],
    valuationBound: [],
    positionBound: [],
    reward: rewardCandidateQuery(REWARD_PROMOTION_RELEASE, 500).bindings,
    retire: [REGISTRY, null, NOW],
  };
  const frozenArgs = {
    ...args,
    reward: [REWARD_PROMOTION_RELEASE, 500, ...FROZEN_REWARD_VALUES],
  };
  const measured: Record<string, Record<keyof Reads, { before: number; after: number }>> = {};
  await Promise.all(
    (
      [
        ["SMALL", 30, CANDIDATES],
        ["LARGE", 60, CANDIDATES],
        ["CANDIDATES", 30, CANDIDATES + MORE_CANDIDATES],
      ] as const
    ).map(async ([name, days, candidates]) => {
      const db = await mf.getD1Database(name);
      const source = historyStore(days, candidates);
      await copyIntoD1(source, db);
      source.close();
      const read = async (sql: string, values: readonly (string | number | null)[]) =>
        await db
          .prepare(sql)
          .bind(...values)
          .all();
      const result = {} as Record<keyof Reads, { before: number; after: number }>;
      for (const key of Object.keys(args) as (keyof Reads)[]) {
        // Nothing here is replaced, so the retirement writes no row either way.
        const before = await read(FROZEN[key], frozenArgs[key]);
        const after = await read(CURRENT[key], args[key]);
        expect(after.results).toEqual(before.results);
        expect(after.meta.changes).toBe(0);
        result[key] = { before: before.meta.rows_read, after: after.meta.rows_read };
      }
      measured[name] = result;
    }),
  );
  const { SMALL: small, LARGE: large, CANDIDATES: more } = measured;
  console.table(
    (Object.keys(args) as (keyof Reads)[]).map((read) => ({
      read,
      "30 days, before": small![read].before,
      "30 days, after": small![read].after,
      "60 days, before": large![read].before,
      "60 days, after": large![read].after,
      [`30 days, ${MORE_CANDIDATES} more candidates, after`]: more![read].after,
    })),
  );
  for (const read of Object.keys(args) as (keyof Reads)[]) {
    expect({ read, growth: large![read].after - small![read].after <= 5 }).toEqual({
      read,
      growth: true,
    });
    expect({ read, cheaper: large![read].after * 2 < large![read].before }).toEqual({
      read,
      cheaper: true,
    });
  }
  const perCandidate = (more!.reward.after - small!.reward.after) / MORE_CANDIDATES;
  expect({ perCandidate, bounded: perCandidate <= ROWS_PER_CANDIDATE }).toMatchObject({
    bounded: true,
  });
}, 120_000);

test.todo(
  "reward candidates: rows read at 2N of the rule parsers' own history within a small constant of N (issue #1491)",
);
// The candidate page is an exception of ADR 0129's decision 8 that the plan
// lint no longer sees, because it searches instead of scanning
// (docs/observation-lanes.md, Lanes). It expires with the lint's own entries.
test("the reward candidate page's growth with the rule parsers' history is an exception that has not expired (issue #1491)", () => {
  expect(Date.now()).toBeLessThan(Date.parse("2027-03-31T23:59:59Z"));
});

test("the candidate walk starts from every rule's parser, each once", () => {
  const { sql, bindings } = rewardCandidateQuery(REWARD_PROMOTION_RELEASE, 1);
  const walked = /pub\.parser_name IN \(([^)]*)\)/u
    .exec(sql)![1]!
    .split(",")
    .map((placeholder) => String(bindings[Number(placeholder.slice(1)) - 1]));
  expect(walked.sort()).toEqual(
    [...new Set(PROMOTION_RULES.map((rule) => rule.parserName))].sort(),
  );
});
