import { CARD_INFORMATION_READER_VERSION } from "../../../packages/domain/src/myjcb-card-information.ts";
import {
  SETTLEMENT_BANK_WINDOWS_SQL,
  readSettlementWindows,
} from "../src/card-settlement-bank-windows.ts";
import { CORE_REVISION_SQL } from "../../../packages/read-model/src/source-revision.ts";
// The settlement sweep's statement and bank reads (src/card-settlement-job.ts)
// on the scaled store with statement history of
// packages/read-model/test/card-usage-scale-fixture.ts (`statements`): the
// complete CORE schema on bun:sqlite, no table statistics (D1 is never
// analyzed). The reads return exactly what the shipped ones did, there and on
// small random stores, no plan reads the whole store's owners, and the sweep
// itself, run over the store, finds every review the fixture proposed already
// written. CI builds `STATEMENT_CI_SCALE`; KOGANE_CARD_STATEMENT_SCALE=full
// builds `STATEMENT_SCALE` and prints the timings docs/card-settlements.md
// quotes. Every value is synthetic.
import type { Database, SQLQueryBindings } from "bun:sqlite";
import { beforeAll, describe, expect, test } from "bun:test";
import { randomSettlementStore } from "../../../packages/read-model/test/card-settlement-random-store.ts";
import { statementPlanProblems } from "../../../packages/read-model/test/card-statement-plan.ts";
import { explain } from "../../../packages/read-model/test/card-usage-plan.ts";
import {
  STATEMENT_CI_SCALE,
  STATEMENT_SCALE,
  type ScaledStore,
  scaledStore,
} from "../../../packages/read-model/test/card-usage-scale-fixture.ts";
import { cardSettlementReadinessCtes } from "../../../packages/read-model/src/card-settlement-readiness.ts";
import { cardSettlementCommitGuardSql } from "../src/card-settlement-commands.ts";
import {
  CARD_SETTLEMENT_BANK_DEBITS_SQL,
  CARD_SETTLEMENT_EQUIVALENT_SQL,
  CARD_SETTLEMENT_STATEMENTS_SQL,
  cardSettlementSweep,
} from "../src/card-settlement-job.ts";
import {
  LEGACY_CARD_SETTLEMENT_BANK_DEBITS_SQL,
  LEGACY_CARD_SETTLEMENT_STATEMENTS_SQL,
  legacyCardSettlementCommitGuardSql,
} from "./card-settlement-legacy-sql.ts";
import { CARD_DEBIT_ACCOUNT_POLICY } from "../../../packages/domain/src/card-debit-account.ts";
import { CARD_SETTLEMENT_DEBIT_ACCOUNT_SQL } from "../../../packages/application/src/query/card-settlements.ts";
import { LEGACY_CARD_SETTLEMENT_DEBIT_ACCOUNT_SQL } from "../../../packages/application/test/card-settlement-debit-account-legacy-sql.ts";

const FULL = process.env["KOGANE_CARD_STATEMENT_SCALE"] === "full";
const TIMEOUT = FULL ? 1_800_000 : 60_000;
/** The sweep's page and bank limits (src/card-settlement-job.ts). */
const PAGE = 100;
const BANK_LIMIT = 1000;

let built: ScaledStore;
let db: Database;

beforeAll(async () => {
  built = await scaledStore(FULL ? STATEMENT_SCALE : STATEMENT_CI_SCALE);
  db = built.store.db;
}, TIMEOUT);

function rows(store: Database, sql: string, args: readonly unknown[]): unknown[] {
  return store.query(sql).all(...(args as SQLQueryBindings[]));
}

/** `D1Database` over bun:sqlite: the calls the sweep makes, nothing more. */
/**
 * Puts the sweep back at its first statement with no clean pass, so the next
 * call reads every statement again whatever ran before (src/sweep-pass.ts).
 */
function restartSweep(store: Database): void {
  store.exec(`UPDATE card_settlement_scan_cursor SET last_statement_id=0 WHERE singleton=1;
    UPDATE processor_sweep_passes SET pass_source_revision=NULL, pass_visibility_revision=NULL,
      pass_core_epoch=NULL, pass_policy=NULL, pass_token=NULL, clean_source_revision=NULL,
      clean_visibility_revision=NULL, clean_core_epoch=NULL, clean_policy=NULL
     WHERE sweep='card_settlement';`);
}

function d1(store: Database, probe?: { bankReads: number; disableCache?: boolean }): D1Database {
  const prepare = (sql: string) => {
    let binds: SQLQueryBindings[] = [];
    const statement = {
      bind: (...values: SQLQueryBindings[]) => {
        binds = values;
        return statement;
      },
      first: async () =>
        probe?.disableCache && sql === CORE_REVISION_SQL
          ? null
          : (store.query(sql).get(...binds) ?? null),
      all: async () => {
        if (
          probe &&
          (sql === CARD_SETTLEMENT_BANK_DEBITS_SQL || sql === SETTLEMENT_BANK_WINDOWS_SQL)
        )
          probe.bankReads++;
        return { results: store.query(sql).all(...binds) };
      },
      run: async () => ({ meta: { changes: store.query(sql).run(...binds).changes } }),
    };
    return statement;
  };
  return { prepare } as unknown as D1Database;
}

/** Cursors worth reading from: the start, inside, at and past the last statement. */
function cursors(store: Database): number[] {
  const ids = (
    store.query("SELECT id FROM card_statement_facts ORDER BY id").values() as number[][]
  ).map(([id]) => id!);
  const last = ids.at(-1) ?? 0;
  return [0, ids[Math.floor(ids.length / 2)] ?? 0, last - 1, last, last + 1];
}

/** Every due date the statements carry, and a date no debit is near. */
function dueDates(store: Database): string[] {
  const dates = (
    store
      .query(
        "SELECT DISTINCT payment_date FROM card_statement_facts WHERE payment_date IS NOT NULL ORDER BY 1",
      )
      .values() as string[][]
  ).map(([date]) => date!);
  return [...dates, "2000-01-01"];
}

/**
 * Whether the sweep can date a bank row: before migration 0052 it skipped an
 * SMBC row whose `as_of` failed this regex after reading it; the bank read now
 * leaves such rows out by `debit_date`, and an SBI Shinsei row needs its
 * posting date as `YYYY-MM-DD`.
 */
const SWEEP_DATE = {
  "smbc-bank": /^([0-9]{4}-[0-9]{2}-[0-9]{2})T00:00:00[+]09:00$/u,
  "sbi-shinsei-bank": /^([0-9]{4}-[0-9]{2}-[0-9]{2})$/u,
} as Record<string, RegExp>;
const datable = (row: { adapter: string; as_of: string | null }): boolean =>
  SWEEP_DATE[row.adapter]?.test(row.as_of ?? "") ?? false;

/**
 * Both texts' reads from every cursor, with each page size, and around every
 * due date, with the sweep's bank limit (and, around the first, a limit of
 * one); returns the rows seen. The bank read returns the shipped read's rows
 * the sweep can date, in its order, up to the limit: the shipped read also
 * returned rows the sweep then skipped, and counted them against the limit.
 */
function sameReads(
  store: Database,
  pages: readonly number[],
): { statements: number; banks: number } {
  let statements = 0;
  let banks = 0;
  for (const cursor of cursors(store))
    for (const limit of pages) {
      const found = rows(store, CARD_SETTLEMENT_STATEMENTS_SQL, [cursor, limit]);
      expect(found).toEqual(rows(store, LEGACY_CARD_SETTLEMENT_STATEMENTS_SQL, [cursor, limit]));
      statements += found.length;
    }
  const dates = dueDates(store);
  const single: unknown[][] = [];
  for (const [index, date] of dates.entries())
    for (const limit of index === 0 ? [1, BANK_LIMIT] : [BANK_LIMIT]) {
      const found = rows(store, CARD_SETTLEMENT_BANK_DEBITS_SQL, [date, date, limit]);
      const shipped = rows(store, LEGACY_CARD_SETTLEMENT_BANK_DEBITS_SQL, [date, date, -1]) as {
        adapter: string;
        as_of: string | null;
      }[];
      expect(found).toEqual(shipped.filter(datable).slice(0, limit));
      for (const row of found as { adapter: string; as_of: string; debit_date: string }[])
        expect(row.debit_date).toBe(SWEEP_DATE[row.adapter]!.exec(row.as_of)![1]!);
      if (limit === BANK_LIMIT) single.push(found);
      banks += found.length;
    }
  // Compare every field, including ownership and the order within each
  // window, with the frozen single-date read checked above. Exercise a
  // deliberately small per-date limit as well as the shipped one.
  for (let start = 0; start < dates.length; start += 32) {
    const group = dates.slice(start, start + 32);
    for (const limit of [1, BANK_LIMIT]) {
      const expected = single
        .slice(start, start + 32)
        .flatMap((list, slot) =>
          list
            .slice(0, limit)
            .map((row, index) => ({ ...(row as object), slot, slot_row: index + 1 })),
        );
      expect(
        rows(store, SETTLEMENT_BANK_WINDOWS_SQL, [JSON.stringify(group), limit, 2001]),
      ).toEqual(expected.slice(0, 2001));
    }
  }
  return { statements, banks };
}

/** A commit guard as a query: 1 when the reservation may write. */
const guardQuery = (sql: string): string => `SELECT ${sql} AS ok`;

/**
 * A review's `claim_available` (ADR 0054 G1b), from the keyed readiness CTEs
 * whose column packages/read-model/test/card-settlement-readiness.test.ts
 * compares with its definition; 1 for an id no candidate has.
 */
function claimAvailable(store: Database, id: string): number {
  const found = store
    .query(
      `WITH chosen AS (SELECT ?1 AS id), ${cardSettlementReadinessCtes()} SELECT claim_available FROM readiness`,
    )
    .get(id) as { claim_available: number } | null;
  return found?.claim_available ?? 1;
}

/**
 * Both texts of the commit guard for each review in `ids`, at its own revision
 * and the next, under its own status and another, for an acceptance and not;
 * returns the guards that held and failed. Since ADR 0054 G1b the acceptance
 * guard is the shipped one and `claim_available`; every other guard is the
 * shipped one.
 */
function sameGuards(store: Database, ids: readonly string[]): Set<string> {
  const seen = new Set<string>();
  for (const id of ids) {
    const review = store
      .query("SELECT revision,status FROM card_settlement_reviews WHERE id=?")
      .get(id) as { revision: number; status: string } | null;
    const revision = review?.revision ?? 0;
    for (const accept of [true, false])
      for (const expected of [revision, revision + 1])
        for (const status of [review?.status ?? "proposed", "accepted"]) {
          const args = [id, expected, status];
          const [found] = rows(store, guardQuery(cardSettlementCommitGuardSql(accept)), args) as {
            ok: number;
          }[];
          const [shipped] = rows(
            store,
            guardQuery(legacyCardSettlementCommitGuardSql(accept)),
            args,
          ) as { ok: number }[];
          const claim = accept ? claimAvailable(store, id) : 1;
          expect(found as unknown).toEqual({ ok: shipped!.ok === 1 && claim === 1 ? 1 : 0 });
          seen.add(`${accept ? "accept" : "other"} guard ${found!.ok}`);
          if (accept && shipped!.ok === 1 && claim === 0) seen.add("accept guard 0: claim held");
        }
  }
  return seen;
}

/** Median wall time of `runs` executions, in milliseconds. */
function timed(run: () => unknown, runs = 3): number {
  const times: number[] = [];
  for (let index = 0; index < runs; index += 1) {
    const start = performance.now();
    run();
    times.push(performance.now() - start);
  }
  return Math.round(times.sort((left, right) => left - right)[Math.floor(runs / 2)]! * 10) / 10;
}

describe("the settlement sweep's reads on a scaled store without statistics", () => {
  test(
    "the statement and bank reads return the shipped rows",
    () => {
      const seen = sameReads(db, [1, 7, PAGE]);
      expect(seen.statements).toBeGreaterThan(0);
      expect(seen.banks).toBeGreaterThan(0);
      // The rows carry owners: the comparison is not of empty ownership.
      const page = rows(db, CARD_SETTLEMENT_STATEMENTS_SQL, [0, PAGE]) as {
        owner_ref: string | null;
      }[];
      expect(page.every((row) => row.owner_ref !== null)).toBe(true);
    },
    TIMEOUT,
  );

  test("overlapping windows are independent and a partial last window is not cached", async () => {
    const [sample] = db
      .query(`SELECT debit_date AS due,date(debit_date,'+1 day') AS adjacent
      FROM card_bank_debit_facts WHERE debit_date IS NOT NULL ORDER BY id LIMIT 1`)
      .all() as { due: string; adjacent: string }[];
    const { due, adjacent } = sample!;
    const empty = "2000-01-01";
    const dates = [empty, due, adjacent, "2000-01-02"];
    const ids = (date: string) =>
      (rows(db, CARD_SETTLEMENT_BANK_DEBITS_SQL, [date, date, BANK_LIMIT]) as { id: number }[]).map(
        (r) => r.id,
      );
    const first = ids(due),
      second = ids(adjacent);
    expect(second.some((id) => first.includes(id))).toBe(true);
    expect(second.length).toBeGreaterThan(1);
    const clipped = await readSettlementWindows(d1(db), dates, first.length + 1);
    expect([...clipped.keys()]).toEqual([empty, due]);
    expect(clipped.get(empty)).toEqual([]);
    expect(clipped.get(due)?.map((row) => row.id)).toEqual(first);
    const whole = await readSettlementWindows(d1(db), dates, first.length + second.length);
    expect([...whole.keys()]).toEqual(dates);
    expect(whole.get(adjacent)?.map((row) => row.id)).toEqual(second);
  });

  test("no read walks the owners of the whole store", () => {
    const [date] = dueDates(db);
    const grouped = explain(db, SETTLEMENT_BANK_WINDOWS_SQL, [
      JSON.stringify(dueDates(db).slice(0, 32)),
      BANK_LIMIT,
      2001,
    ]);
    // Only the caller's dates, their matching windows and the distinct
    // observations on the bounded page are new scan targets.
    expect(statementPlanProblems(grouped, ["requested", "windowed", "observed"])).toEqual([]);
    for (const adapter of ["ranked", "sbi_shinsei_ranked"])
      expect(grouped.filter((step) => step.detail === "SCAN " + adapter)).toHaveLength(1);
    const reads: [string, string, unknown[]][] = [
      [CARD_SETTLEMENT_STATEMENTS_SQL, LEGACY_CARD_SETTLEMENT_STATEMENTS_SQL, [0, PAGE]],
      [
        CARD_SETTLEMENT_BANK_DEBITS_SQL,
        LEGACY_CARD_SETTLEMENT_BANK_DEBITS_SQL,
        [date, date, BANK_LIMIT],
      ],
    ];
    for (const [sql, legacy, args] of reads) {
      expect(statementPlanProblems(explain(db, sql, args))).toEqual([]);
      // The checks see what the shipped reads did: the ownership view, which
      // starts from every published parse and groups every identity of a kind.
      expect(statementPlanProblems(explain(db, legacy, args))).not.toEqual([]);
    }
  });

  test("the equivalence read finds every stored row by its key (ADR 0138)", () => {
    const candidate = db
      .query(
        "SELECT statement_key,bank_key,policy_release,facts_json,statement_observation_id,bank_observation_id FROM card_settlement_candidates ORDER BY id LIMIT 1",
      )
      .get() as Record<string, unknown> | null;
    expect(candidate).not.toBeNull();
    const plan = explain(db, CARD_SETTLEMENT_EQUIVALENT_SQL, Object.values(candidate!));
    // Only the CTEs' own few rows are scanned: no table and no ranking.
    const scans = plan
      .map((step) => step.detail)
      .filter(
        (detail) =>
          detail.startsWith("SCAN ") && !/^SCAN (chosen|named|CONSTANT ROW)$/u.test(detail),
      );
    expect(scans).toEqual([]);
  });

  test(
    "the commit guard holds and fails exactly where the shipped one did",
    () => {
      // Every accepted and rejected review, the newest proposed ones, and an id no review has.
      const ids = (
        db
          .query(
            `SELECT id FROM (SELECT id,status,row_number() OVER (PARTITION BY status ORDER BY created_at DESC,id DESC) AS n
              FROM card_settlement_reviews) WHERE n<=? ORDER BY id`,
          )
          .values(FULL ? 2 : 12) as string[][]
      ).map(([id]) => id!);
      // And reviews the keyed readiness finds ready, so the guard also holds.
      const ready = (
        db
          .query(
            `WITH chosen AS (SELECT id FROM card_settlement_candidates), ${cardSettlementReadinessCtes()}
             SELECT id FROM readiness WHERE statement_current=1 AND bank_current=1
              AND ownership_current=1 AND allocation_available=1 ORDER BY id LIMIT 3`,
          )
          .values() as string[][]
      ).map(([id]) => id!);
      expect(ready.length).toBeGreaterThan(0);
      const seen = sameGuards(db, [...ids, ...ready, "cs_missing"]);
      expect(seen).toContain("accept guard 1");
      expect(seen).toContain("accept guard 0");
    },
    TIMEOUT,
  );

  test("the commit guard judges its own review only", () => {
    const id = (
      db.query("SELECT id FROM card_settlement_reviews WHERE status='proposed' LIMIT 1").get() as {
        id: string;
      }
    ).id;
    for (const accept of [true, false]) {
      const args = [id, 0, "proposed"];
      expect(
        statementPlanProblems(explain(db, guardQuery(cardSettlementCommitGuardSql(accept)), args)),
      ).toEqual([]);
    }
    // The shipped guard read the readiness view, which owns every identity of the store.
    expect(
      statementPlanProblems(
        explain(db, guardQuery(legacyCardSettlementCommitGuardSql(true)), [id, 0, "proposed"]),
      ),
    ).not.toEqual([]);
  });

  test(
    "the sweep over the store proposes nothing the fixture has not written",
    async () => {
      const before = (
        db.query("SELECT count(*) AS n FROM card_settlement_candidates").get() as { n: number }
      ).n;
      const statements = (
        db.query("SELECT count(*) AS n FROM card_statement_facts").get() as { n: number }
      ).n;
      let proposed = 0;
      let written = 0;
      // One full cycle of the cursor over every current statement.
      for (let tick = 0; tick <= Math.ceil(statements / PAGE); tick += 1) {
        const result = await cardSettlementSweep(d1(db));
        proposed += result.proposed;
        written += result.written;
      }
      expect(proposed).toBeGreaterThan(0);
      expect(written).toBe(0);
      expect(
        (db.query("SELECT count(*) AS n FROM card_settlement_candidates").get() as { n: number }).n,
      ).toBe(before);
    },
    TIMEOUT,
  );

  test.if(FULL)(
    "timings at full scale",
    () => {
      const [date] = dueDates(db);
      const id = (
        db
          .query("SELECT id FROM card_settlement_reviews WHERE status='proposed' LIMIT 1")
          .get() as {
          id: string;
        }
      ).id;
      const guardArgs = [id, 0, "proposed"];
      console.log(
        JSON.stringify(
          {
            ms: {
              acceptGuard: timed(() =>
                rows(db, guardQuery(cardSettlementCommitGuardSql(true)), guardArgs),
              ),
              rejectGuard: timed(() =>
                rows(db, guardQuery(cardSettlementCommitGuardSql(false)), guardArgs),
              ),
              legacyAcceptGuard: timed(
                () => rows(db, guardQuery(legacyCardSettlementCommitGuardSql(true)), guardArgs),
                1,
              ),
              cursorCheck: timed(() =>
                rows(db, "SELECT 1 FROM card_statement_facts WHERE id>? LIMIT 1", [0]),
              ),
              statementPage: timed(() => rows(db, CARD_SETTLEMENT_STATEMENTS_SQL, [0, PAGE])),
              bankDebits: timed(() =>
                rows(db, CARD_SETTLEMENT_BANK_DEBITS_SQL, [date, date, BANK_LIMIT]),
              ),
              bankDebitView: timed(() => rows(db, "SELECT * FROM card_bank_debit_facts", [])),
              legacyStatementPage: timed(
                () => rows(db, LEGACY_CARD_SETTLEMENT_STATEMENTS_SQL, [0, PAGE]),
                1,
              ),
              legacyBankDebits: timed(
                () => rows(db, LEGACY_CARD_SETTLEMENT_BANK_DEBITS_SQL, [date, date, BANK_LIMIT]),
                1,
              ),
            },
          },
          null,
          2,
        ),
      );
    },
    TIMEOUT,
  );
});

/**
 * CI draws seeds 1–4 (the ownership CTEs themselves are compared on more in
 * packages/read-model); KOGANE_CARD_SETTLEMENT_SEEDS=n draws seeds 1–n.
 */
const SEED_COUNT = Number(process.env["KOGANE_CARD_SETTLEMENT_SEEDS"] ?? 4);
if (!Number.isSafeInteger(SEED_COUNT) || SEED_COUNT < 1)
  throw new Error("KOGANE_CARD_SETTLEMENT_SEEDS must be a positive integer");

describe("the settlement sweep's reads on random stores", () => {
  test.each(Array.from({ length: SEED_COUNT }, (_, index) => index + 1))(
    "seed %i: the shipped rows from every cursor and around every due date",
    (seed) => {
      const store = randomSettlementStore(seed, new Set()).db;
      const seen = sameReads(store, [1, PAGE]);
      expect(seen.statements).toBeGreaterThan(0);
    },
  );

  test("every review's commit guard holds and fails exactly where the shipped one did", () => {
    const seen = new Set<string>();
    // The readiness CTEs' own seeds (packages/read-model): few random reviews are ready.
    for (let seed = 1; seed <= Math.max(12, SEED_COUNT); seed += 1) {
      const store = randomSettlementStore(seed, new Set()).db;
      const ids = (
        store.query("SELECT id FROM card_settlement_candidates ORDER BY id").values() as string[][]
      ).map(([id]) => id!);
      for (const state of sameGuards(store, [...ids, "cs_missing"])) seen.add(state);
    }
    expect([...seen].sort()).toEqual([
      "accept guard 0",
      "accept guard 0: claim held",
      "accept guard 1",
      "other guard 0",
      "other guard 1",
    ]);
  }, 180_000);
});

test(
  "revision-bound sharing preserves an existing-candidate replay and reduces repeated bank queries",
  async () => {
    const run = async (disableCache: boolean) => {
      restartSweep(db);
      const probe = { bankReads: 0, disableCache };
      const result = await cardSettlementSweep(d1(db, probe));
      return { result, bankReads: probe.bankReads };
    };
    const uncached = await run(true);
    const cached = await run(false);
    expect(cached.result).toEqual(uncached.result);
    expect(cached.result.written).toBe(0);
    expect(cached.bankReads).toBeGreaterThan(0);
    expect(cached.bankReads).toBeLessThan(uncached.bankReads);
    console.log(
      JSON.stringify({
        syntheticSettlementBankQueries: { uncached: uncached.bankReads, cached: cached.bankReads },
      }),
    );
  },
  TIMEOUT,
);

test(
  "cached and uncached fresh proposal sweeps write identical evidence on random stores",
  async () => {
    let newProposals = 0;
    let uncachedDebitEvidence = 0;
    let cachedDebitEvidence = 0;
    for (const seed of [1, 2, 3, 4]) {
      const store = randomSettlementStore(seed, new Set()).db;
      try {
        // Each reading is pinned to the same synthetic bytes and card as its
        // published statement. Numberless bank fixtures still produce actual
        // closed-reason evidence; equality must not compare two empty arrays.
        store
          .query(`INSERT OR IGNORE INTO card_debit_account_statement
          (source_id,card_source_account,fetch_artifact_id,statement_parse_run_id,
           raw_sha256,source_object_key,observed_at,reader_version,outcome,
           bank_name,branch_name,account_type,leading_digits,masked_digit_count,created_at)
          SELECT s.source_id,s.source_account,a.id,p.id,a.sha256,?,?,?,?,?,?,?,?,?,?
          FROM card_statement_facts s
          JOIN parse_runs p ON p.id=s.parse_run_id
          JOIN fetch_artifacts a ON a.id=p.fetch_artifact_id
          WHERE s.source_id=? ORDER BY s.id`)
          .run(
            "synthetic-account-context",
            "2099-01-01",
            CARD_INFORMATION_READER_VERSION,
            "read",
            "三井住友銀行",
            "架空支店",
            "普通",
            "1234",
            3,
            "2099-01-01",
            "myjcb",
          );
        const capture = async (disableCache: boolean) => {
          store.exec("BEGIN");
          try {
            store.exec(
              "UPDATE card_settlement_scan_cursor SET last_statement_id=0 WHERE singleton=1",
            );
            const probe = { bankReads: 0, disableCache };
            const result = await cardSettlementSweep(d1(store, probe));
            const proposals = store
              .query(
                "SELECT id,proposal_digest,facts_json FROM card_settlement_candidates ORDER BY id",
              )
              .all();
            const evidence = store
              .query(
                "SELECT candidate_id,statement_id,policy,outcome,reason,proposal_json,evidence_digest FROM card_settlement_debit_account_evidence ORDER BY id",
              )
              .all();
            return { result, proposals, evidence, reads: probe.bankReads };
          } finally {
            store.exec("ROLLBACK");
          }
        };
        const before = await capture(true);
        newProposals += before.result.written;
        const after = await capture(false);
        uncachedDebitEvidence += before.result.debitAccountEvidence;
        cachedDebitEvidence += after.result.debitAccountEvidence;
        expect(before.evidence).toHaveLength(before.result.debitAccountEvidence);
        expect(after.evidence).toHaveLength(after.result.debitAccountEvidence);
        expect(after.result).toEqual(before.result);
        expect(after.proposals).toEqual(before.proposals);
        expect(after.evidence).toEqual(before.evidence);
        expect(after.reads).toBeLessThanOrEqual(before.reads);
      } finally {
        store.close();
      }
    }
    expect(newProposals).toBeGreaterThan(0);
    expect(uncachedDebitEvidence).toBeGreaterThan(0);
    expect(cachedDebitEvidence).toBeGreaterThan(0);
  },
  TIMEOUT,
);

/**
 * Gives every MyJCB statement page a reading under the current reader version
 * (`refused` where `refuse` holds for its statement row, `read` otherwise), runs
 * the sweep so it records the evidence, appends rows the trigger accepts (each
 * candidate against every `read` reading of its card, then a changed outcome
 * under the current policy after every other row, then a row of another policy
 * after every row), and compares the review's debit-account read with #1019's
 * text for every candidate, 50 at a time as a page asks. Every cited reading is
 * current, so each chosen row must be the one the shipped text chose; a
 * candidate without a row has none under either text and at most gains its
 * page's refusal code. Returns how many rows were compared and refusals seen.
 */
async function sameDebitAccountRows(
  store: Database,
  refuse: string,
): Promise<{ compared: number; refused: number }> {
  store
    .query(
      `INSERT OR IGNORE INTO card_debit_account_statement
      (source_id,card_source_account,fetch_artifact_id,statement_parse_run_id,
       raw_sha256,source_object_key,observed_at,reader_version,outcome,refusal_code,
       bank_name,branch_name,account_type,leading_digits,masked_digit_count,created_at)
      SELECT s.source_id,s.source_account,a.id,p.id,a.sha256,'synthetic-account-context','2099-01-01',?1,
       CASE WHEN ${refuse} THEN 'refused' ELSE 'read' END,
       CASE WHEN ${refuse} THEN 'card_information_table_invalid' END,
       CASE WHEN NOT (${refuse}) THEN '三井住友銀行' END,
       CASE WHEN NOT (${refuse}) THEN '架空支店' END,
       CASE WHEN NOT (${refuse}) THEN '普通' END,
       CASE WHEN NOT (${refuse}) THEN '1234' END,
       CASE WHEN NOT (${refuse}) THEN 3 END,'2099-01-01'
      FROM card_statement_facts s
      JOIN parse_runs p ON p.id=s.parse_run_id
      JOIN fetch_artifacts a ON a.id=p.fetch_artifact_id
      WHERE s.source_id='myjcb' ORDER BY s.id`,
    )
    .run(CARD_INFORMATION_READER_VERSION);
  // Ticks until one pass has read every statement: its last page puts the
  // cursor back at the first one. The readings just stored are not on the
  // CORE ledger; their high-water mark in the gate's policy is what starts
  // this pass (src/sweep-pass.ts), so the gate is left as it stands.
  store.exec("UPDATE card_settlement_scan_cursor SET last_statement_id=0 WHERE singleton=1");
  const cursor = () =>
    (
      store.query("SELECT last_statement_id AS id FROM card_settlement_scan_cursor").get() as {
        id: number;
      }
    ).id;
  let ticks = 0;
  do {
    await cardSettlementSweep(d1(store));
    ticks += 1;
  } while (cursor() !== 0 && ticks < 1000);
  expect(cursor()).toBe(0);
  // Rows the sweep would not write but the evidence trigger accepts: each
  // candidate against every `read` reading of its card, whatever the page, so
  // a candidate whose own page was refused can still have a row.
  store.exec(`INSERT INTO card_settlement_debit_account_evidence
    (candidate_id,statement_id,policy,outcome,reason,proposal_json,evidence_digest,created_at)
    SELECT c.id,r.id,'${CARD_DEBIT_ACCOUNT_POLICY}',
     CASE (unicode(substr(c.id,-1))+r.id)%3 WHEN 0 THEN 'supports' WHEN 1 THEN 'names_other_account' ELSE 'not_proposed' END,
     CASE (unicode(substr(c.id,-1))+r.id)%3 WHEN 2 THEN 'no_matching_account' END,
     CASE WHEN (unicode(substr(c.id,-1))+r.id)%3<2 THEN '{"synthetic":true}' END,
     '${"b".repeat(64)}','2099-01-01'
    FROM card_settlement_candidates c
    JOIN card_debit_account_statement r ON r.outcome='read'
     AND r.card_source_account=json_extract(c.facts_json,'$.statement.sourceAccount')
    ORDER BY c.id,r.id`);
  store.exec(`INSERT INTO card_settlement_debit_account_evidence
    (candidate_id,statement_id,policy,outcome,reason,proposal_json,evidence_digest,created_at)
    SELECT candidate_id,statement_id,policy,'not_proposed','ambiguous_accounts',NULL,evidence_digest,'2099-01-02'
    FROM card_settlement_debit_account_evidence WHERE id%2=0 ORDER BY id`);
  store.exec(`INSERT INTO card_settlement_debit_account_evidence
    (candidate_id,statement_id,policy,outcome,reason,proposal_json,evidence_digest,created_at)
    SELECT candidate_id,statement_id,'card-debit-account-statement-v2',outcome,reason,proposal_json,evidence_digest,'2099-01-03'
    FROM card_settlement_debit_account_evidence ORDER BY id`);
  const candidates = (
    store.query("SELECT id FROM card_settlement_candidates ORDER BY id").values() as string[][]
  ).map(([id]) => id!);
  const byCandidate = <T extends { candidate_id: string }>(found: T[]): T[] =>
    found.sort((left, right) => left.candidate_id.localeCompare(right.candidate_id));
  let compared = 0;
  let refused = 0;
  for (let start = 0; start < candidates.length; start += 50) {
    const ids = JSON.stringify(candidates.slice(start, start + 50));
    const shipped = byCandidate(
      rows(store, LEGACY_CARD_SETTLEMENT_DEBIT_ACCOUNT_SQL, [ids, CARD_DEBIT_ACCOUNT_POLICY]) as {
        candidate_id: string;
      }[],
    );
    const current = rows(store, CARD_SETTLEMENT_DEBIT_ACCOUNT_SQL, [
      ids,
      CARD_DEBIT_ACCOUNT_POLICY,
      CARD_INFORMATION_READER_VERSION,
    ]) as { candidate_id: string; outcome: string | null; refusal_code: string | null }[];
    refused += current.filter((row) => row.refusal_code !== null).length;
    const chosen: { candidate_id: string }[] = current
      .filter((row) => row.outcome !== null)
      .map(({ refusal_code: _, ...row }) => row);
    expect(byCandidate(chosen)).toEqual(shipped);
    compared += shipped.length;
  }
  return { compared, refused };
}

describe("the review's debit-account read where every cited reading is current", () => {
  test(
    "returns #1019's rows on random stores",
    async () => {
      const seen = { compared: 0, refused: 0 };
      for (const seed of [1, 2, 3, 4]) {
        const store = randomSettlementStore(seed, new Set()).db;
        try {
          // Every page of one card refused on even seeds. Every random page
          // has the same bytes, so a card has one reading.
          const found = await sameDebitAccountRows(
            store,
            seed % 2 === 0 ? "s.source_account='myjcb:conn-b:root'" : "0",
          );
          seen.compared += found.compared;
          seen.refused += found.refused;
        } finally {
          store.close();
        }
      }
      expect(seen.compared).toBeGreaterThan(0);
      expect(seen.refused).toBeGreaterThan(0);
    },
    TIMEOUT,
  );

  test(
    "returns #1019's rows on the scaled store",
    async () => {
      db.exec("BEGIN");
      try {
        // The store's MyJCB pages are one card's; the random stores refuse.
        const found = await sameDebitAccountRows(db, "0");
        expect(found.compared).toBeGreaterThan(50);
      } finally {
        db.exec("ROLLBACK");
      }
    },
    TIMEOUT,
  );
});
