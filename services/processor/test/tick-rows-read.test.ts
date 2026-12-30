// What the Processor tick's heaviest reads cost on D1, measured with workerd's
// own `meta.rows_read` (issue #1491). Two synthetic CORE stores hold the same
// current balances, positions, reward buckets and stale card purchase keys over
// a history of N and 2N capture days (the current card usage page also returns
// the older statement months the longer history still holds as current): the
// card store of `card-usage-scale-fixture.ts` (Vpass cards with their trusted
// binding runs, a MyJCB connection, SMBC, St.George and SBI Shinsei, statement
// history and settlement reviews) plus, on each capture day, a V Point run of
// its three page datasets (the history page empty, as a page with no entries
// parses) and an SBI Securities domestic cash positions run, with the reward
// claims the promotion lane writes for them. Each store is copied into its own
// Miniflare D1 (support/d1-copy.ts) and each statement is run through its real
// caller, on a binding that records `rows_read` per statement text:
//
//   latest balances      captureFixedInput (one flagged latest-balance read, on the memo)
//   positions            runReportJob (listPositions on the memo), twice: build, then reuse
//   reward buckets       captureRewardInput (currentRewardBucketsSql on the memo)
//   snapshot memo        ensureSnapshotMemo (the walk, once per snapshot-input revision)
//   stale keys, usage    cardPurchaseSweep (STALE_CARD_PURCHASE_KEYS_SQL, currentCardUsageSql)
//   Vpass binding insert identitySweep (the empty-parse batch)
//   balance coverage     captureFixedInput (two claims per day added after other measurements)
//   reward claims        captureRewardInput and the filtered read (claims added last)
//   identity wait        captureFixedInput (unorganized candidates' publication times)
//
// What it asserts is a ceiling on today's growth: the ratio of rows read at 2N
// to rows read at N stays at or under what the current plans do (linear in the
// history for the memo walk and the card reads, constant for the others), so a
// change that makes one of these reads grow faster with history fails here. A
// change that makes a read cheaper passes; it restates the cost in
// docs/read-model.md and lowers the ceiling to its new measurement in the same
// PR. The issue's acceptance, a cost that does not grow with history, is a test
// for the constant ones and a `test.todo` for the others. The
// last cases record facts of the shipped statements that the documents quote:
// the report job's gated reuse of an unchanged report, the Vpass insert's plan, and
// the snapshot selections' share of a latest-balances read. Every value is
// synthetic.
import type { Database } from "bun:sqlite";
import { afterAll, beforeAll, expect } from "bun:test";
import { beforePublishedCaptureIndex } from "../../../packages/read-model/test/captures-before-index.ts";
import { resolveIdentity } from "../../../packages/identity/src/index.ts";
import {
  scaledStore,
  STATEMENT_CI_SCALE,
} from "../../../packages/read-model/test/card-usage-scale-fixture.ts";
import { QualityStore } from "../../../packages/read-model/test/collection-quality-fixture.ts";
import { STALE_CARD_PURCHASE_KEYS_SQL } from "../../../packages/read-model/src/card-purchase-keys.ts";
import { CURRENT_CARD_USAGE_SQL } from "../../../packages/read-model/src/card-usage.ts";
import { completeSnapshotCandidates } from "../../../packages/read-model/src/concepts.ts";
import {
  CANDIDATE_LIMIT,
  createD1ObservationReader,
  d1Executor,
  type LatestBalanceCandidateSets,
  readLatestBalanceCandidates,
} from "../../../packages/read-model/src/index.ts";
import {
  ELIGIBLE_VPOINT_RUNS,
  myjcbPastMonthsSnapshotCtes,
} from "../../../packages/read-model/src/current-captures.ts";
import {
  CURRENT_REWARD_BUCKETS_SQL,
  currentRewardBucketsSql,
  REWARD_READ_RELEASE,
} from "../../../packages/read-model/src/rewards.ts";
import {
  LATEST_BALANCE_CANDIDATES_SQL,
  latestBalanceCandidatesSql,
} from "../../../packages/read-model/src/sql.ts";
import {
  identitySweep,
  VPASS_BINDING_INSERT_SQL,
} from "../../../packages/storage-d1/src/core/identity-store.ts";
import { planOf } from "../../../packages/storage-d1/test/plan-check.ts";
import { fullCoreDatabase, sqliteD1 } from "../../../packages/storage-d1/test/sqlite.ts";
import { BALANCE_COVERAGE_SQL, captureFixedInput } from "../src/balance-projection-job.ts";
import { cardPurchaseSweep } from "../src/card-purchase-job.ts";
import { promoteRewardClaims } from "../src/reward-claims-job.ts";
import { captureRewardInput } from "../src/reward-read-projection.ts";
import { runReportJob } from "../src/report-job.ts";
import { ensureSnapshotMemo } from "../src/snapshot-memo-step.ts";
import { copyIntoD1 } from "./support/d1-copy.ts";
import { coreScripts, startMigratedMiniflare } from "./migrated-miniflare.ts";
import { settledTest } from "./support/settle.ts";
import { VPASS_BINDING_INSERT_LEGACY_SQL } from "./vpass-binding-insert-legacy-sql.ts";

/** Capture days of the smaller store; the larger one has twice as many, ending the same day. */
const DAYS = 30;
const TODAY = STATEMENT_CI_SCALE.today;
const DAY_MS = 86_400_000;

/** A statement's text on one line, as the matchers below read it. */
const collapsed = (sql: string) => sql.replace(/\s+/gu, " ").trim();

/**
 * The statements issue #1491 names, recognised by their collapsed text. The
 * latest-state reads are the memo-backed texts the lanes run since ADR 0129's
 * slice 2 (`memo_members`), and `snapshotMemo` is the walk that stores the
 * memo, run once per snapshot-input revision.
 */
const NAMED = {
  latestBalances: (sql: string) =>
    sql.includes("memo_members AS MATERIALIZED") && sql.includes("rank_in_group"),
  // The report job's one-cut check (positionCutSql) wraps the same text and
  // returns one row, so it is not a page of positions.
  positions: (sql: string) =>
    sql.includes("memo_members AS MATERIALIZED") &&
    sql.includes(
      "CROSS JOIN position_observations po ON po.parse_run_id = candidate.parse_run_id",
    ) &&
    !sql.startsWith("SELECT count(*) AS current_rows"),
  positionValuations: (sql: string) =>
    sql.includes("memo_members AS MATERIALIZED") &&
    sql.includes("JOIN valuation_observations v ON v.parse_run_id = po.parse_run_id"),
  rewardBuckets: (sql: string) =>
    sql.includes("memo_members AS MATERIALIZED") && sql.includes("FROM reward_bucket_claims_v2 c"),
  snapshotMemo: (sql: string) => sql.startsWith("INSERT INTO snapshot_selection_members"),
  staleKeys: (sql: string) => sql.startsWith("WITH current_keys AS MATERIALIZED"),
  cardUsage: (sql: string) =>
    sql.startsWith("WITH ranked_myjcb_snapshots") && sql.includes("current_rows AS MATERIALIZED"),
  vpassBindingInsert: (sql: string) =>
    sql.startsWith("INSERT INTO identity_vpass_bindings SELECT r.id,b.financial_unit_id"),
  // The balance capture's identity wait (ADR 0093's amendment of 2026-12-04,
  // part B): the publication times of the unorganized candidates' parses.
  identityWait: (sql: string) => sql.startsWith("SELECT published_at FROM published_parse_runs"),
} as const;
type Named = keyof typeof NAMED;

/**
 * The most each statement's rows read per call may grow from N to 2N capture
 * days (docs/read-model.md, Rows read by the latest-state reads). The
 * card sweeps still visit the MyJCB ledger captures (1.46 and 1.50; their Vpass
 * pages start from CORE 0160's card-months). The balances and positions, which
 * start from CORE 0161's slots and the parsers that write positions, the valuations
 * of the current positions, the current reward buckets (found by slot and by
 * the selected V Point run) and the Vpass binding insert, which starts from its
 * candidates (ADR 0129, decision 4; it walked every Vpass artifact once per
 * binding artifact and nearly quadrupled, 3.74), do not grow.
 */
const GROWTH_CEILING: Record<Named, number> = {
  latestBalances: 1.1,
  positions: 1.1,
  positionValuations: 1.1,
  rewardBuckets: 1.1,
  snapshotMemo: 1.8,
  staleKeys: 1.7,
  cardUsage: 1.7,
  vpassBindingInsert: 1.1,
  identityWait: 1.1,
};

/**
 * The most rows a memo-backed read or card query may read per call on
 * the 60-day store: its measurement plus about a tenth. The inline selection
 * they replaced read 74,953, 39,791, 24,401 and 17,101 rows there, so a read
 * that falls back to it, or a memo that stops being used, fails here.
 * `rewardBuckets` leaves out the one row it reads per registered programme.
 */
const ROWS_CEILING_LARGE: Partial<Record<Named, number>> = {
  latestBalances: 950,
  positions: 425,
  positionValuations: 90,
  rewardBuckets: 59,
  snapshotMemo: 1_750,
  // The Vpass ranking starts from each card-month's newest capture; reading
  // every published statement page again costs 24,089 and 23,137.
  staleKeys: 10_200,
  cardUsage: 9_500,
};

interface Tally {
  executions: number;
  rowsRead: number;
  rowsReturned: number;
}
/** Per statement text, exactly as the caller prepared it. */
type Tallies = Map<string, Tally>;

function count(tallies: Tallies, sql: string, rowsRead: number, rowsReturned: number): void {
  const tally = tallies.get(sql) ?? { executions: 0, rowsRead: 0, rowsReturned: 0 };
  tally.executions += 1;
  tally.rowsRead += rowsRead;
  tally.rowsReturned += rowsReturned;
  tallies.set(sql, tally);
}

/**
 * The binding, recording `rows_read` per statement text. `first()` is served
 * by `all()`: D1 runs the whole statement for both, and only `all()` returns
 * the meta.
 */
function recording(db: D1Database, tallies: Tallies): D1Database {
  const statements = new WeakMap<object, { target: D1PreparedStatement; sql: string }>();
  const wrap = (target: D1PreparedStatement, sql: string): D1PreparedStatement => {
    const proxy = new Proxy(target, {
      get(statement, property) {
        if (property === "bind")
          return (...values: unknown[]) => wrap(statement.bind(...values), sql);
        if (property === "all" || property === "run")
          return async () => {
            const result = await statement.all();
            count(tallies, sql, result.meta.rows_read, result.results.length);
            return result;
          };
        if (property === "first")
          return async (column?: string) => {
            const result = await statement.all<Record<string, unknown>>();
            count(tallies, sql, result.meta.rows_read, result.results.length);
            const row = result.results[0] ?? null;
            return column === undefined || row === null ? row : (row[column] ?? null);
          };
        const value = Reflect.get(statement, property) as unknown;
        return typeof value === "function" ? value.bind(statement) : value;
      },
    });
    statements.set(proxy, { target, sql });
    return proxy;
  };
  return new Proxy(db, {
    get(database, property) {
      if (property === "prepare") return (sql: string) => wrap(database.prepare(sql), sql);
      if (property === "batch")
        return async (batch: D1PreparedStatement[]) => {
          const results = await database.batch(
            batch.map((statement) => statements.get(statement)?.target ?? statement),
          );
          results.forEach((result, index) =>
            count(
              tallies,
              statements.get(batch[index]!)?.sql ?? "",
              result.meta.rows_read,
              result.results?.length ?? 0,
            ),
          );
          return results;
        };
      const value = Reflect.get(database, property) as unknown;
      return typeof value === "function" ? value.bind(database) : value;
    },
  });
}

const iso = (ms: number) => new Date(ms).toISOString();

/**
 * Per capture day, a V Point run (balance info and SMFG point with one
 * balance each, an empty history page) and an SBI Securities domestic cash
 * positions run with three positions, then the reward claims the promotion
 * lane writes for the V Point balances.
 */
async function seedOtherSources(db: Database, days: number): Promise<void> {
  const top = db.query("SELECT max(id) AS id FROM fetch_artifacts").get() as { id: number };
  const store = new QualityStore({ db, firstId: top.id + 1_000_000 });
  const balance = db.query(
    "INSERT INTO balance_observations(parse_run_id,source_account,metric,amount_text,amount_scale,instrument,observed_at,raw_locator,extra_json) VALUES(?,?,?,?,0,'V_POINT',?,'json:synthetic','{}')",
  );
  const position = db.query(
    "INSERT INTO position_observations(parse_run_id,source_account,security_code,security_name,market,quantity_text,quantity_scale,currency,as_of,observed_at,raw_locator,extra_json) VALUES(?,'sbi-securities:synthetic',?,?,'TSE',?,0,'JPY',?,?,?,'{}')",
  );
  // SBI's domestic locator rule pairs a valuation with the position whose row
  // number it follows (POSITION_VALUATION_LOCATOR): 27 characters, then the row.
  const valuation = db.query(
    "INSERT INTO valuation_observations(parse_run_id,source_account,subject,metric,amount_text,amount_scale,currency,as_of,observed_at,raw_locator,extra_json) VALUES(?,'sbi-securities:synthetic',?,'market_value',?,0,'JPY',?,?,?,'{}')",
  );
  const end = Date.parse(`${TODAY}T03:00:00.000Z`);
  for (let day = days - 1; day >= 0; day -= 1) {
    const at = iso(end - day * DAY_MS);
    const vpoint = store.run({
      source: "v-point",
      at,
      artifacts: [
        { key: "balance-info.json", dataset: "balance-info" },
        { key: "smfg-point.json", dataset: "smfg-point" },
        { key: "history-page-1.json", dataset: "history-page-1" },
      ],
    });
    const [info, smfg, history] = vpoint.artifacts;
    const infoParse = store.parse(info!, "v-point-balance-info", { kind: "published" })!;
    balance.run(infoParse, "v-point:regular:0", "available_point_bucket", String(1000 + day), at);
    const smfgParse = store.parse(smfg!, "v-point-smfg-point", { kind: "published" })!;
    balance.run(smfgParse, "v-point:smfg", "displayed_point_balance", String(200 + day), at);
    store.parse(history!, "v-point-history-page", { kind: "published" });
    const sbi = store.run({
      source: "sbi-securities",
      at,
      units: { "cash-positions": { outcome: "success" } },
      artifacts: [
        {
          key: "domestic-cash-positions.csv",
          dataset: "domestic-cash-positions",
          unit: "cash-positions",
        },
      ],
    });
    const sbiParse = store.parse(sbi.artifacts[0]!, "sbi-domestic-cash-positions", {
      kind: "published",
    })!;
    for (const [row, code] of ["1001", "1002", "1003"].entries()) {
      const locator = (offset: number) => `csv:synthetic-domestic-row:${10 * row + offset}`;
      position.run(
        sbiParse,
        `SYN${code}`,
        `Synthetic ${code}`,
        String(100 + day),
        at.slice(0, 10),
        at,
        locator(0),
      );
      valuation.run(sbiParse, `SYN${code}`, String(5000 + day), at.slice(0, 10), at, locator(1));
    }
  }
  const d1 = sqliteD1(db) as unknown as Parameters<typeof promoteRewardClaims>[0];
  for (let sweep = 0; sweep < 100; sweep += 1) {
    const promoted = await promoteRewardClaims(d1, { now: `${TODAY}T04:00:00.000Z` });
    if (promoted.scanned === 0) break;
  }
}

interface Measured {
  /** Per caller: every statement it ran. */
  callers: Record<string, Tallies>;
  /** Per named statement: the sum over every caller that ran it. */
  named: Record<Named, Tally>;
  balanceCoverage: Tally;
  rewardClaims: RewardClaimReads;
  /** Registered reward programmes: the reward reads scan them all, one row each. */
  programmes: number;
  currentBalances: number;
  currentPositions: number;
  currentRewardBuckets: number;
  artifacts: number;
  /** Rows read by the report job's first run, which stores the report, and by its second, which reuses it. */
  reportBuild: number;
  reportReuse: number;
  /** Each snapshot selection the latest-balances read composes, computed alone once. */
  selections: Record<string, number>;
  /** One latest-balance candidate read with the shipped inline selection, as the app composes it. */
  inlineLatestBalances: number;
  /** The same inline read and component selections before parser-first lookup. */
  beforeIndex: { selections: number; inline: number; same: boolean };
  /** The capture's one flagged read against the reader's three latest-balance lists. */
  candidates: CandidateComparison;
  /** The Vpass binding insert's select over every policy-2 run, by the frozen and the current text. */
  vpassBindings: { candidates: number; legacy: VpassBindingRead; current: VpassBindingRead };
}

interface CandidateComparison {
  /** Ids per set: the reader's list, then the one read's split. */
  reader: Record<keyof LatestBalanceCandidateSets, number[]>;
  split: Record<keyof LatestBalanceCandidateSets, number[]>;
}

/**
 * The reader's three lists the capture used to read (unfiltered, and each
 * measure view), and the sets `readLatestBalanceCandidates` splits from its
 * one read, as sorted ids.
 */
async function candidateDifference(db: D1Database): Promise<CandidateComparison> {
  const reader = createD1ObservationReader(db);
  const ids = (rows: readonly { id: number }[]) => rows.map((row) => row.id).sort((a, b) => a - b);
  const [latest, balances, summaries] = await Promise.all([
    reader.listLatestBalances({ offset: 0, limit: CANDIDATE_LIMIT }),
    reader.listLatestBalances({ offset: 0, limit: CANDIDATE_LIMIT, measureView: "balances" }),
    reader.listLatestBalances({ offset: 0, limit: CANDIDATE_LIMIT, measureView: "summaries" }),
  ]);
  const split = await readLatestBalanceCandidates(d1Executor(db));
  return {
    reader: { latest: ids(latest), balances: ids(balances), summaries: ids(summaries) },
    split: {
      latest: ids(split.latest),
      balances: ids(split.balances),
      summaries: ids(split.summaries),
    },
  };
}

/**
 * The current-snapshot selections the latest-balances read composes, each
 * evaluated alone: their share of what one read costs.
 */
const SELECTIONS = {
  "container snapshots (snapshotCtes)": `WITH ${completeSnapshotCandidates.ctes}
    SELECT (SELECT count(*) FROM current_snapshots) + (SELECT count(*) FROM current_artifact_containers) AS n`,
  "MyJCB past months": `WITH ${myjcbPastMonthsSnapshotCtes()} SELECT count(*) AS n FROM current_myjcb_snapshots`,
  "V Point runs": `WITH ${ELIGIBLE_VPOINT_RUNS} SELECT count(*) AS n FROM current_vpoint_runs`,
} as const;

const rowsReadBy = (tallies: Tallies) =>
  [...tallies.values()].reduce((sum, tally) => sum + tally.rowsRead, 0);

interface VpassBindingRead {
  rows: unknown[];
  rowsRead: number;
}

/**
 * What a Vpass binding insert's select returns, and reads, for every policy-2
 * identity run of the store as one batch, whether or not its parse is empty
 * or already pinned: the join is what the rewrite changed, so the comparison
 * keeps every run that reaches it.
 */
async function vpassBindingRead(
  db: D1Database,
  insert: string,
  candidates: string,
): Promise<VpassBindingRead> {
  const select = insert
    .slice(insert.indexOf("SELECT"))
    .replace(/ AND NOT EXISTS\(SELECT 1 FROM transaction_observations[\s\S]*$/u, "");
  const result = await db.prepare(`${select} ORDER BY 1,2,3,4`).bind(candidates).all();
  return { rows: result.results, rowsRead: result.meta.rows_read };
}

/**
 * Give each V Point balance a complete container claim, after the other
 * measurements so that reward promotion, which also reads these claims,
 * keeps its original fixture. Measure a fresh capture with 60 or 120
 * published claims and the same two current parses.
 */
async function measureBalanceCoverage(db: D1Database, now: string): Promise<Tally> {
  await db
    .prepare(`INSERT INTO parse_coverage_claims(
    parse_run_id,claim_id,scope_key,mode,completeness,membership_complete,observed_count,
    evidence_refs_json,policy_version,failure_cause,absence_meaning,parent_run_status,parent_run_failure_count)
    SELECT pub.parse_run_id,'claim-'||pub.parse_run_id,fa.source_id||'/'||fa.dataset,
      'complete-container','complete',1,1,'[]','coverage-v1',NULL,'not-applicable','success',0
    FROM published_parse_runs pub JOIN observation_fetch_artifacts fa ON fa.id=pub.fetch_artifact_id
    WHERE fa.source_id='v-point' AND fa.dataset IN ('balance-info','smfg-point')`)
    .run();
  const tallies: Tallies = new Map();
  const result = await captureFixedInput(recording(db, tallies) as never, { now: () => now });
  if (!result.ok) throw new Error(`capture_${result.code}`);
  const coverage = tallies.get(BALANCE_COVERAGE_SQL);
  if (!coverage) throw new Error("balance_coverage_missing");
  return coverage;
}

interface RewardClaimReads {
  /** The scheduled read once Mobile Suica has a claim for every capture day. */
  scheduled: number;
  /** An on-demand read filtered to that programme, on the same store. */
  filtered: number;
  /** The scheduled read once J-POINT has as many claims too. */
  withJpoint: number;
}

/**
 * Add claims of two more programmes, last because they change the other reads:
 * first one Mobile Suica claim per capture day for a single bucket, the shape
 * of most stored claims, then the same for J-POINT, whose claims are all read.
 */
async function measureRewardClaims(db: D1Database, now: string): Promise<RewardClaimReads> {
  const addClaims = (program: string) =>
    db
      .prepare(`INSERT INTO reward_bucket_claims_v2(claim_digest,parse_run_id,source_fact_kind,
      source_fact_id,program_id,holding_ref,bucket_ref,bucket_kind,restriction_refs_json,unit_ref,
      quantity_coefficient,quantity_scale,quantity_status,observed_at,promotion_release,recorded_at)
      SELECT ?1||':'||c.claim_digest,c.parse_run_id,c.source_fact_kind,c.source_fact_id,?1,
        ?1||':member',?1||':balance',c.bucket_kind,c.restriction_refs_json,c.unit_ref,
        c.quantity_coefficient,c.quantity_scale,c.quantity_status,c.observed_at,
        c.promotion_release,c.recorded_at
      FROM reward_bucket_claims_v2 c JOIN published_parse_runs pub ON pub.parse_run_id=c.parse_run_id
      JOIN observation_fetch_artifacts fa ON fa.id=pub.fetch_artifact_id
      WHERE c.program_id='program:v-point' AND fa.dataset='balance-info'`)
      .bind(program)
      .run();
  const scheduled = async () => {
    const tallies: Tallies = new Map();
    const result = await captureRewardInput(recording(db, tallies) as never, { now: () => now });
    if (!result.ok) throw new Error(`reward_capture_${result.code}`);
    const reads = [...tallies].filter(([sql]) => NAMED.rewardBuckets(collapsed(sql)));
    expect(reads).toHaveLength(1);
    expect(reads[0]![1].executions).toBe(1);
    return reads[0]![1].rowsRead;
  };
  await addClaims("program:mobile-suica-sf");
  const suica = await scheduled();
  const filtered = await db
    .prepare(CURRENT_REWARD_BUCKETS_SQL)
    .bind(REWARD_READ_RELEASE, "program:mobile-suica-sf", 0)
    .all<{ program_id: string }>();
  expect(filtered.results.map((row) => row.program_id)).toEqual(["program:mobile-suica-sf"]);
  await addClaims("program:j-point");
  return { scheduled: suica, filtered: filtered.meta.rows_read, withJpoint: await scheduled() };
}

async function measure(db: D1Database, evidence: R2Bucket): Promise<Measured> {
  const callers: Record<string, Tallies> = {};
  const run = async <T>(caller: string, body: (db: D1Database) => Promise<T>): Promise<T> => {
    const tallies: Tallies = new Map();
    callers[caller] = tallies;
    return await body(recording(db, tallies));
  };
  const now = `${TODAY}T05:00:00.000Z`;
  const candidates = await candidateDifference(db);
  const balances = await run("balance projection capture", (d) =>
    captureFixedInput(d as never, { now: () => now }),
  );
  if (!balances.ok) throw new Error(`capture_${balances.code}`);
  const rewards = await run("reward read projection capture", (d) =>
    captureRewardInput(d as never, { now: () => now }),
  );
  if (!rewards.ok) throw new Error(`reward_capture_${rewards.code}`);
  const options = {
    actor: "report-job",
    now,
    unitRef: "JPY",
    perimeterRef: "perimeter:all-visible-evidence",
    knowledgeCutoff: now,
    decimalPolicyRelease: "decimal-v1",
  };
  const built = await run("report job (build)", (d) =>
    runReportJob({ DB: d, EVIDENCE: evidence, REPORTS_ENABLED: "true" }, options),
  );
  const reused = await run("report job (reuse)", (d) =>
    runReportJob({ DB: d, EVIDENCE: evidence, REPORTS_ENABLED: "true" }, options),
  );
  expect(built.generated).toBe(1);
  expect(reused).toMatchObject({ reused: 1, gated: true, reportId: built.reportId });
  await run("card purchase sweep", (d) => cardPurchaseSweep(d, { now }));
  // The lane's sweep takes the oldest unidentified parses, here card store
  // rows with observations; the V Point sweep reaches the batch that
  // identifies empty parses, whose third statement is the Vpass binding
  // insert (it runs for any empty candidate, whatever its source).
  await run("identity sweep", (d) => identitySweep(d as never, resolveIdentity, 8));
  const vpoint = await run("identity sweep (v-point, empty parses)", (d) =>
    identitySweep(d as never, resolveIdentity, 8, "v-point"),
  );
  expect(vpoint.processedRuns).toBeGreaterThan(0);

  const named = Object.fromEntries(
    (Object.keys(NAMED) as Named[]).map((name) => {
      const total: Tally = { executions: 0, rowsRead: 0, rowsReturned: 0 };
      for (const tallies of Object.values(callers))
        for (const [sql, tally] of tallies)
          if (NAMED[name](collapsed(sql))) {
            total.executions += tally.executions;
            total.rowsRead += tally.rowsRead;
            total.rowsReturned += tally.rowsReturned;
          }
      return [name, total];
    }),
  ) as Record<Named, Tally>;
  const selections: Record<string, number> = {};
  const beforeIndex = { selections: 0, inline: 0, same: true };
  for (const [name, sql] of Object.entries(SELECTIONS)) {
    const read = await db.prepare(sql).all();
    const prior =
      name === "container snapshots (snapshotCtes)"
        ? read
        : await db.prepare(beforePublishedCaptureIndex(sql, 1)).all();
    selections[name] = read.meta.rows_read;
    beforeIndex.selections += prior.meta.rows_read;
    beforeIndex.same &&= Bun.deepEquals(read.results, prior.results);
  }
  const inline = await db.prepare(LATEST_BALANCE_CANDIDATES_SQL).all();
  const prior = await db
    .prepare(beforePublishedCaptureIndex(LATEST_BALANCE_CANDIDATES_SQL, 2))
    .all();
  beforeIndex.inline = prior.meta.rows_read;
  beforeIndex.same &&= Bun.deepEquals(inline.results, prior.results);
  const inlineLatestBalances = inline.meta.rows_read;
  const scalar = async (sql: string) => (await db.prepare(sql).first<{ n: number }>())!.n;
  const policyTwo = await db
    .prepare("SELECT id, parse_run_id FROM identity_runs WHERE policy_version=2")
    .all<{ id: string; parse_run_id: number }>();
  const batch = JSON.stringify(policyTwo.results.map((run) => [run.id, run.parse_run_id, 2]));
  const vpassBindings = {
    candidates: policyTwo.results.length,
    legacy: await vpassBindingRead(db, VPASS_BINDING_INSERT_LEGACY_SQL, batch),
    current: await vpassBindingRead(db, VPASS_BINDING_INSERT_SQL, batch),
  };
  return {
    vpassBindings,
    callers,
    named,
    candidates,
    balanceCoverage: await measureBalanceCoverage(db, now),
    rewardClaims: await measureRewardClaims(db, now),
    programmes: await scalar("SELECT count(*) AS n FROM reward_programs"),
    currentBalances: balances.captured.input.content.candidates.length,
    currentPositions: named.positions.rowsReturned / Math.max(named.positions.executions, 1),
    currentRewardBuckets: rewards.captured.input.content.buckets.length,
    artifacts: await scalar("SELECT count(*) AS n FROM fetch_artifacts"),
    reportBuild: rowsReadBy(callers["report job (build)"]!),
    reportReuse: rowsReadBy(callers["report job (reuse)"]!),
    selections,
    inlineLatestBalances,
    beforeIndex,
  };
}

interface QuietRead {
  newest: number;
  ids: unknown[];
  rowsRead: number;
}

/**
 * The memo-backed latest balances of one account without a new transaction.
 * The scaled stores' history parsers add a newer balance every day; such an
 * account instead repeats its newest date in every capture, and all of those
 * rows are current (CORE 0161, ADR 0129 amendment 2026-12-24).
 */
async function quietAccountRead(name: string, days: number): Promise<QuietRead> {
  const store = new QualityStore();
  const balance = store.db.query(
    "INSERT INTO balance_observations(parse_run_id,source_account,metric,amount_minor,amount_scale,instrument,as_of,raw_locator,extra_json) VALUES(?,'mobile-suica:synthetic','balance',1,0,'JPY','2098-12-01','$.balance','{}')",
  );
  let newest = 0;
  for (let day = 0; day < days; day += 1) {
    const { artifacts } = store.run({
      source: "mobile-suica",
      at: new Date(Date.UTC(2099, 0, 1 + day)).toISOString(),
      units: { "unit-1": { outcome: "success" } },
      artifacts: [{ key: "history.html", dataset: "sf-history", unit: "unit-1" }],
    });
    const parse = store.parse(artifacts[0]!, "mobile-suica-sf-history", { kind: "published" })!;
    newest = Number(balance.run(parse).lastInsertRowid);
  }
  const db = await mf.getD1Database(name);
  await copyIntoD1(store.db, db);
  store.db.close();
  await ensureSnapshotMemo(db, 1);
  const { results, meta } = await db.prepare(latestBalanceCandidatesSql("memo")).all();
  return { newest, ids: results.map((row) => row["id"]), rowsRead: meta.rows_read };
}

/** One posted day in every capture. The oldest capture is parsed last,
 * giving it the highest observation id and the earliest capture time. */
async function replayedSuica(name: string, days: number) {
  const store = new QualityStore();
  const balance = store.db.query(
    `INSERT INTO balance_observations(parse_run_id,source_account,metric,amount_minor,amount_scale,instrument,as_of,raw_locator,extra_json)
     VALUES(?,'mobile-suica:sf','sf_balance_after_transaction',1,0,'JPY','2098-12-01','$.balance','{}')`,
  );
  let newest = 0;
  for (let index = 1; index <= days; index += 1) {
    const day = index % days;
    const { artifacts } = store.run({
      source: "mobile-suica",
      at: new Date(Date.UTC(2099, 0, 1 + day)).toISOString(),
      artifacts: [{ key: "sf-history.json", dataset: "sf-history" }],
    });
    const parse = store.parse(artifacts[0]!, "mobile-suica-sf-history", { kind: "published" })!;
    const id = Number(balance.run(parse).lastInsertRowid);
    if (day === days - 1) newest = id;
  }
  const d1 = sqliteD1(store.db) as unknown as Parameters<typeof promoteRewardClaims>[0];
  const promoted = await promoteRewardClaims(d1, { limit: days, now: "2099-05-01T00:00:00Z" });
  expect(promoted.promoted).toBe(days);
  const db = await mf.getD1Database(name);
  await copyIntoD1(store.db, db);
  store.db.close();
  await ensureSnapshotMemo(db, 1);
  const balances = await db.prepare(latestBalanceCandidatesSql("memo")).all();
  const rewards = await db
    .prepare(currentRewardBucketsSql("memo"))
    .bind(REWARD_READ_RELEASE, "program:mobile-suica-sf", 0)
    .all();
  return {
    newest,
    balanceIds: balances.results.map((row) => row["id"]),
    rewardSources: rewards.results.map((row) => row["source_fact_id"]),
    balanceReads: balances.meta.rows_read,
    rewardReads: rewards.meta.rows_read,
  };
}

/**
 * `STALE_CARD_PURCHASE_KEYS_SQL` until 2026-12-25, frozen, over today's current
 * usage text: only the check against `held_current` differs.
 */
const NOT_IN_STALE_KEYS_SQL = `WITH current_keys AS MATERIALIZED (
         SELECT recognition_key FROM (${CURRENT_CARD_USAGE_SQL})
         WHERE recognition_key IS NOT NULL
       ), held_current AS MATERIALIZED (
         SELECT held.event_id, held.revision
         FROM current_keys
         CROSS JOIN card_purchase_recognition_keys held
           ON held.recognition_key = current_keys.recognition_key
         WHERE held.role = 'posted'
            OR NOT EXISTS (SELECT 1 FROM card_purchase_recognition_keys posted
                            WHERE posted.event_id = held.event_id
                              AND posted.revision = held.revision
                              AND posted.role = 'posted')
       )
       SELECT k.event_id, k.revision, k.recognition_key, k.role, k.observation_id,
              k.parse_run_id, c.kind, c.state,
              (SELECT count(*) FROM card_purchase_recognition_keys all_keys
                WHERE all_keys.event_id = k.event_id AND all_keys.revision = k.revision) AS key_count
       FROM current_card_purchase_keys k
       JOIN current_card_purchase_recognitions c
         ON c.event_id = k.event_id AND c.revision = k.revision
       WHERE c.state IN ('authorized', 'captured')
         AND (k.event_id, k.revision) NOT IN (SELECT event_id, revision FROM held_current)
       ORDER BY k.event_id, k.recognition_key
       LIMIT ?3`;

interface SupersededKeysRead {
  /** Keys in the store, and keys added under superseded copies of their revisions. */
  held: number;
  added: number;
  before: number;
  after: number;
  /** The text before 2026-12-25, whose check was a row-value `NOT IN`. */
  notIn: number;
}

/**
 * The stale-key read before and after every revision with keys gets `REVISIONS`
 * superseded copies, as a purchase that was revised often would have. The rows
 * are copied past the writer's triggers, which guard writes, not reads. The
 * random stores of card-usage-differential.test.ts compare the rows it returns.
 */
async function supersededKeysRead(db: D1Database): Promise<SupersededKeysRead> {
  const REVISIONS = 10;
  const tables = {
    economic_event_revisions: { superseded_by: "'synthetic-later'" },
    card_purchase_recognitions: {},
    card_purchase_recognition_keys: {},
  };
  const all = async <T>(sql: string, ...args: unknown[]) => {
    const { results, meta } = await db
      .prepare(sql)
      .bind(...args)
      .all<T>();
    return { results, rowsRead: meta.rows_read };
  };
  const keys = async () =>
    (await all<{ n: number }>("SELECT count(*) AS n FROM card_purchase_recognition_keys"))
      .results[0]!.n;
  const stale = (sql: string) => all(sql, 0, -1, 1000);
  const held = await keys();
  const before = await stale(STALE_CARD_PURCHASE_KEYS_SQL);
  const statements: string[] = [];
  for (const table of Object.keys(tables))
    for (const { name } of (
      await all<{ name: string }>(
        "SELECT name FROM sqlite_master WHERE type='trigger' AND tbl_name=?",
        table,
      )
    ).results)
      statements.push(`DROP TRIGGER ${name}`);
  for (const [table, replaced] of Object.entries(tables)) {
    const columns = (
      await all<{ name: string }>("SELECT name FROM pragma_table_info(?)", table)
    ).results.map(({ name }) => name);
    const values: Record<string, string> = { ...replaced, revision: "revision + 1000 * copy.n" };
    statements.push(`INSERT INTO ${table}(${columns.join(",")})
      WITH RECURSIVE copy(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM copy WHERE n < ${REVISIONS})
      SELECT ${columns.map((name) => values[name] ?? name).join(",")} FROM ${table}, copy
      WHERE EXISTS (SELECT 1 FROM card_purchase_recognition_keys held
                     WHERE held.event_id = ${table}.event_id AND held.revision = ${table}.revision)`);
  }
  await db.batch(statements.map((sql) => db.prepare(sql)));
  const after = await stale(STALE_CARD_PURCHASE_KEYS_SQL);
  const notIn = await stale(NOT_IN_STALE_KEYS_SQL);
  return {
    held,
    added: (await keys()) - held,
    before: before.rowsRead,
    after: after.rowsRead,
    notIn: notIn.rowsRead,
  };
}

// Started while the module loads, never in a hook (test/support/settle.ts).
const mf = await startMigratedMiniflare(
  {
    modules: true,
    script: "export default {fetch(){return new Response('local')}}",
    compatibilityDate: "2026-09-07",
    d1Databases: ["SMALL", "LARGE", "QUIET_SMALL", "QUIET_LARGE", "SF_SMALL", "SF_LARGE"],
    r2Buckets: ["EVIDENCE"],
  },
  {
    SMALL: coreScripts(),
    LARGE: coreScripts(),
    QUIET_SMALL: coreScripts(),
    QUIET_LARGE: coreScripts(),
    SF_SMALL: coreScripts(),
    SF_LARGE: coreScripts(),
  },
);
const test = settledTest();
afterAll(async () => {
  await mf.dispose();
});

let small: Measured;
let large: Measured;
let quiet: readonly QuietRead[];
let suica: readonly Awaited<ReturnType<typeof replayedSuica>>[];
let superseded: SupersededKeysRead;

beforeAll(async () => {
  // The plan check's migrated image is built once, here, not inside its case.
  fullCoreDatabase().close();
  const evidence = (await mf.getR2Bucket("EVIDENCE")) as unknown as R2Bucket;
  const sizes: [string, number][] = [
    ["SMALL", DAYS],
    ["LARGE", 2 * DAYS],
  ];
  const results: Measured[] = [];
  for (const [name, days] of sizes) {
    const built = await scaledStore({ ...STATEMENT_CI_SCALE, dailyDays: days });
    await seedOtherSources(built.store.db, days);
    const db = await mf.getD1Database(name);
    await copyIntoD1(built.store.db, db);
    built.store.db.close();
    results.push(await measure(db, evidence));
  }
  [small, large] = results as [Measured, Measured];
  quiet = [
    await quietAccountRead("QUIET_SMALL", DAYS),
    await quietAccountRead("QUIET_LARGE", 2 * DAYS),
  ];
  suica = [await replayedSuica("SF_SMALL", DAYS), await replayedSuica("SF_LARGE", 2 * DAYS)];
  // Last: it adds rows to a store the other reads were measured on.
  superseded = await supersededKeysRead(await mf.getD1Database("SMALL"));
}, 600_000);

test("the stores hold the same current balances, positions, reward buckets and stale keys over twice the history", () => {
  expect(large.artifacts).toBeGreaterThan(1.9 * small.artifacts);
  const staleKeys = (measured: Measured) =>
    measured.named.staleKeys.rowsReturned / measured.named.staleKeys.executions;
  expect(small.named.staleKeys.rowsReturned).toBeGreaterThan(0);
  expect(staleKeys(large)).toBe(staleKeys(small));
  expect(small.currentBalances).toBeGreaterThan(0);
  expect(large.currentBalances).toBe(small.currentBalances);
  expect(small.currentPositions).toBe(3);
  expect(large.currentPositions).toBe(small.currentPositions);
  expect(small.currentRewardBuckets).toBeGreaterThan(0);
  expect(large.currentRewardBuckets).toBe(small.currentRewardBuckets);
});

test("balance coverage reads only the current claims at either history size", () => {
  console.info("balance coverage", small.balanceCoverage, large.balanceCoverage);
  for (const measured of [small, large]) {
    expect(measured.balanceCoverage.executions).toBe(1);
    expect(measured.balanceCoverage.rowsReturned).toBe(2);
    expect(measured.balanceCoverage.rowsRead).toBeGreaterThan(0);
    expect(measured.balanceCoverage.rowsRead).toBeLessThanOrEqual(250);
  }
  expect(large.balanceCoverage.rowsRead).toBeLessThanOrEqual(small.balanceCoverage.rowsRead + 5);
});

test("the current buckets do not cost more as the claims of one bucket grow", () => {
  console.info("reward claims", small.rewardClaims, large.rewardClaims);
  for (const read of ["scheduled", "filtered"] as const) {
    expect(small.rewardClaims[read]).toBeGreaterThan(0);
    expect(large.rewardClaims[read]).toBeLessThanOrEqual(small.rewardClaims[read] + 5);
  }
  // Registering a programme adds one row; the ceilings hold for the rest.
  expect(large.rewardClaims.scheduled - large.programmes).toBeLessThanOrEqual(76);
  // A part of the read that ignored the filter would walk V Point's runs or
  // the MyJCB captures behind the J-POINT columns.
  expect(large.rewardClaims.filtered - large.programmes).toBeLessThanOrEqual(21);
});

// The known exception: the read takes every J-POINT claim (ADR 0129, amendment
// 2026-12-23), so its cost may double with them but not grow faster.
test("J-POINT claims cost the current buckets no more than in proportion", () => {
  const added = (measured: Measured) =>
    measured.rewardClaims.withJpoint - measured.rewardClaims.scheduled;
  expect(added(small)).toBeGreaterThan(0);
  expect(added(large)).toBeLessThanOrEqual(2.1 * added(small));
});
test.todo("J-POINT claims: rows read at 2N within a small constant of N (issue #1491)");

test("every named statement runs through its caller on both stores", () => {
  for (const measured of [small, large])
    for (const name of Object.keys(NAMED) as Named[]) {
      expect({ name, ran: measured.named[name].executions > 0 }).toEqual({ name, ran: true });
      expect(measured.named[name].rowsRead).toBeGreaterThan(0);
    }
  // captureFixedInput reads the latest balances once (ADR 0129, slice 1).
  expect(small.named.latestBalances.executions).toBe(1);
});

test("the capture's one read splits into exactly the reader's three latest-balance lists", () => {
  for (const measured of [small, large]) {
    const { reader, split } = measured.candidates;
    expect(split).toEqual(reader);
    // The stores reach every branch of the split: a period total that is not
    // its group's ranked latest (an older MyJCB statement month), a ranked
    // period total (the V Point SMFG balance) and plain balances.
    const latest = new Set(reader.latest);
    expect(reader.summaries.some((id) => !latest.has(id))).toBe(true);
    expect(reader.summaries.some((id) => latest.has(id))).toBe(true);
    expect(reader.balances.length).toBeGreaterThan(0);
  }
});

test("rows read per call grow with the history no faster than today", () => {
  const table = (Object.keys(NAMED) as Named[]).map((name) => {
    const perCall = (measured: Measured) =>
      Math.round(measured.named[name].rowsRead / measured.named[name].executions);
    return {
      statement: name,
      [`rows read per call, ${DAYS} days`]: perCall(small),
      [`rows read per call, ${2 * DAYS} days`]: perCall(large),
      growth: Number((perCall(large) / perCall(small)).toFixed(2)),
      [`rows returned per call, ${DAYS} / ${2 * DAYS} days`]: `${Math.round(small.named[name].rowsReturned / small.named[name].executions)} / ${Math.round(large.named[name].rowsReturned / large.named[name].executions)}`,
    };
  });
  const lanes = Object.keys(small.callers).map((caller) => ({
    caller,
    [`rows read, ${DAYS} days`]: rowsReadBy(small.callers[caller]!),
    [`rows read, ${2 * DAYS} days`]: rowsReadBy(large.callers[caller]!),
  }));
  console.info(`artifacts: ${small.artifacts} / ${large.artifacts}`);
  console.table(table);
  console.table(lanes);
  for (const [name, ceiling] of Object.entries(ROWS_CEILING_LARGE)) {
    const programmes = name === "rewardBuckets" ? large.programmes : 0;
    const perCall =
      Math.round(large.named[name as Named].rowsRead / large.named[name as Named].executions) -
      programmes;
    expect({ statement: name, perCall, ceiling, withinCeiling: perCall <= ceiling }).toMatchObject({
      statement: name,
      withinCeiling: true,
    });
  }
  for (const row of table) {
    const ceiling = GROWTH_CEILING[row.statement as Named];
    // The received object names the measured growth and its ceiling.
    expect({
      statement: row.statement,
      growth: row.growth,
      ceiling,
      withinCeiling: row.growth <= ceiling,
    }).toMatchObject({ statement: row.statement, withinCeiling: true });
  }
});

// Issue #1491's acceptance: doubling the historical artifacts at the same
// current state adds at most a small constant. A statement that reaches it
// is a test; the others stay a `test.todo` until their slice.
const CONSTANT_IN_HISTORY: readonly Named[] = [
  "latestBalances",
  "positions",
  "positionValuations",
  "rewardBuckets",
  "vpassBindingInsert",
  "identityWait",
];
for (const name of Object.keys(NAMED) as Named[])
  if (CONSTANT_IN_HISTORY.includes(name))
    test(`${name}: rows read per call at 2N within a small constant of N (issue #1491)`, () => {
      const perCall = (measured: Measured) =>
        measured.named[name].rowsRead / measured.named[name].executions;
      expect(Math.abs(perCall(large) - perCall(small))).toBeLessThanOrEqual(10);
    });
  else test.todo(`${name}: rows read per call at 2N within a small constant of N (issue #1491)`);

test("the balances of an account without new transactions cost the same after twice the captures", () => {
  console.info("latest balances of a quiet account", quiet);
  for (const read of quiet) {
    expect(read.ids).toEqual([read.newest]);
    expect(read.rowsRead).toBeGreaterThan(0);
  }
  expect(quiet[1]!.rowsRead).toBeLessThanOrEqual(quiet[0]!.rowsRead + 5);
});

test("a late Suica replay keeps both reads on the newest capture at constant cost", () => {
  console.info("Suica after a late replay", suica);
  for (const read of suica) {
    expect(read.balanceIds).toEqual([read.newest]);
    expect(read.rewardSources).toEqual([read.newest]);
    expect(read.balanceReads).toBeGreaterThan(0);
    expect(read.rewardReads).toBeGreaterThan(0);
  }
  expect(suica[1]!.balanceReads).toBeLessThanOrEqual(suica[0]!.balanceReads + 5);
  expect(suica[1]!.rewardReads).toBeLessThanOrEqual(suica[0]!.rewardReads + 5);
});

test("the stale-key read costs a constant per superseded key, not one pass over the held keys", () => {
  console.info("stale keys after superseded revisions", superseded);
  expect(superseded.added).toBe(10 * superseded.held);
  const added = superseded.after - superseded.before;
  expect(added).toBeGreaterThan(0);
  expect(added).toBeLessThanOrEqual(6 * superseded.added);
  // The text before 2026-12-25 fails this check.
  expect(superseded.notIn - superseded.before).toBeGreaterThan(20 * superseded.added);
});

test("the report job's second run over unchanged inputs reads only its gate", () => {
  console.info("report job: build vs reuse of the stored report", {
    [`build, ${DAYS} days`]: small.reportBuild,
    [`reuse, ${DAYS} days`]: small.reportReuse,
    [`build, ${2 * DAYS} days`]: large.reportBuild,
    [`reuse, ${2 * DAYS} days`]: large.reportReuse,
  });
  // The skip gate (ADR 0129): the CORE revision row, the newest price claim
  // and the stored gate, whatever the history holds.
  for (const measured of [small, large]) expect(measured.reportReuse).toBeLessThan(10);
  expect(large.reportReuse).toBe(small.reportReuse);
});

test("the Vpass binding insert starts from its candidates and reads nothing else whole (ADR 0129, decision 4)", () => {
  const shipped = [...small.callers["identity sweep (v-point, empty parses)"]!.keys()].find((sql) =>
    NAMED.vpassBindingInsert(collapsed(sql)),
  )!;
  expect(shipped).toBe(VPASS_BINDING_INSERT_SQL);
  const db = fullCoreDatabase();
  try {
    const plan = planOf(db, shipped, ["[]"]);
    // The batch's candidates are the outer loop and the only scan; before,
    // the binding artifacts came first and every Vpass artifact was searched
    // for each.
    expect(plan[0]).toStartWith("SCAN candidate VIRTUAL TABLE");
    expect(plan.filter((step) => step.startsWith("SCAN"))).toHaveLength(1);
    // No index built over a whole table per call either.
    expect(plan.filter((step) => /AUTOMATIC|BLOOM/u.test(step))).toEqual([]);
  } finally {
    db.close();
  }
});

test("the Vpass binding insert selects the rows its frozen text did, reading a constant per Vpass candidate", () => {
  const perCandidate = (read: VpassBindingRead, measured: Measured) =>
    read.rowsRead / measured.vpassBindings.candidates;
  console.info("Vpass binding insert over every policy-2 run: rows read per candidate", {
    [`frozen, ${DAYS} days`]: Math.round(perCandidate(small.vpassBindings.legacy, small)),
    [`current, ${DAYS} days`]: Math.round(perCandidate(small.vpassBindings.current, small)),
    [`frozen, ${2 * DAYS} days`]: Math.round(perCandidate(large.vpassBindings.legacy, large)),
    [`current, ${2 * DAYS} days`]: Math.round(perCandidate(large.vpassBindings.current, large)),
    [`candidates, ${DAYS} / ${2 * DAYS} days`]: `${small.vpassBindings.candidates} / ${large.vpassBindings.candidates}`,
  });
  for (const measured of [small, large]) {
    expect(measured.vpassBindings.legacy.rows.length).toBeGreaterThan(0);
    expect(measured.vpassBindings.current.rows).toEqual(measured.vpassBindings.legacy.rows);
  }
  // Rows read per candidate do not grow with the history.
  expect(
    Math.abs(
      perCandidate(large.vpassBindings.current, large) -
        perCandidate(small.vpassBindings.current, small),
    ),
  ).toBeLessThanOrEqual(10);
});

test("the indexed captures reduce inline reads and keep the previous answers", () => {
  const rows = Object.keys(SELECTIONS).map((name) => ({
    selection: name,
    [`rows read once, ${DAYS} days`]: small.selections[name],
    [`rows read once, ${2 * DAYS} days`]: large.selections[name],
  }));
  console.table(rows);
  const once = (measured: Measured) =>
    Object.values(measured.selections).reduce((sum, value) => sum + value, 0);
  // The shipped inline read, as the app still composes it; the Processor's
  // lanes read the memo instead (ADR 0129, slice 2).
  const perCall = (measured: Measured) => measured.inlineLatestBalances;
  const memo = (measured: Measured) =>
    measured.named.latestBalances.rowsRead / measured.named.latestBalances.executions;
  console.info("latest balances: selections alone vs the whole read", {
    beforeIndex: large.beforeIndex,
    [`selections, ${2 * DAYS} days`]: once(large),
    [`whole inline read, ${2 * DAYS} days`]: Math.round(perCall(large)),
    [`memo-backed read, ${2 * DAYS} days`]: Math.round(memo(large)),
  });
  for (const measured of [small, large]) {
    for (const value of Object.values(measured.selections)) expect(value).toBeGreaterThan(0);
    // The former selections alone were most of a read. Keep that baseline
    // on the frozen chain. Require the indexed version to improve both.
    const baseline = measured.beforeIndex;
    expect(baseline.same).toBe(true);
    expect(baseline.selections).toBeGreaterThan(0.5 * baseline.inline);
    expect(once(measured)).toBeLessThan(baseline.selections);
    expect(perCall(measured)).toBeLessThan(baseline.inline);
    expect(once(measured)).toBeLessThan(perCall(measured));
    // The memo-backed read reads less than the selections alone.
    expect(memo(measured)).toBeLessThan(once(measured));
  }
  expect(once(large)).toBeGreaterThan(1.6 * once(small));
});
