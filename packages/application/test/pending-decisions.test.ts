// What waits for the owner's decision (src/query/pending-decisions.ts,
// ADR 0126): every line's count, ids and oldest time against its own list's
// service on synthetic stores with the kind present and absent; the grant and
// deployment refusals; the size bound; the plans without table statistics;
// and that the read writes nothing. Every value is synthetic.
import type { Database, SQLQueryBindings } from "bun:sqlite";
import { beforeAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  PENDING_DECISION_HANDLERS,
  PENDING_DECISION_KINDS,
  type PendingDecisionKind,
  type PendingDecisionLine,
  type PendingDecisions,
} from "../../domain/src/pending-decisions.ts";
import {
  IDENTITY_OBSERVATION_COUNT_SQL,
  INSTRUMENT_FACTS_SQL,
} from "../../read-model/src/instrument-resolution.ts";
import { ACCOUNT_CONNECTION_REVIEWS_SQL } from "../../read-model/src/account-candidates.ts";
import type { SqlExecutor } from "../../read-model/src/reader.ts";
import { randomSettlementStore } from "../../read-model/test/card-settlement-random-store.ts";
import type { Grant } from "../src/grants.ts";
import { OPERATION_CATALOGUE } from "../src/operation-path/catalogue.ts";
import { reviewAccountCandidates } from "../src/query/account-candidates.ts";
import { loadPendingPostedCandidates } from "../src/query/card-purchase-candidates.ts";
import { CARD_SETTLEMENT_REVIEWS_OF_SQL } from "../src/query/card-settlements.ts";
import {
  CARD_SETTLEMENT_STATEMENT_PAGE_SQL,
  CARD_SETTLEMENT_STATEMENT_REVIEWS_SQL,
} from "../src/query/card-settlements.ts";
import {
  CURRENT_IDENTITY_OBSERVATION_BOUND,
  reviewInstrumentCandidates,
} from "../src/query/instrument-candidates-review.ts";
import {
  PENDING_CARD_OWNERSHIP_SQL,
  PENDING_CARD_SETTLEMENTS_SQL,
  PENDING_CHANGE_PLANS_SQL,
  PENDING_DECISION_CAPABILITIES,
  PENDING_DECISIONS_COUNT_BOUND,
  PENDING_DECISIONS_ID_BYTES,
  PENDING_DECISIONS_IDS_SHOWN,
  PENDING_DECISIONS_MAX_BYTES,
  PENDING_POSTED_LINKS_SQL,
  PENDING_SURVEY_PROPOSALS_SQL,
  readPendingDecisions,
  shownIds,
  type PendingDecisionsServed,
} from "../src/query/pending-decisions.ts";
import { world as accountWorld } from "./account-candidates-world.ts";
import {
  heldWorld,
  stubDatabase,
  world as instrumentWorld,
} from "./instrument-resolution-world.ts";
import { explain } from "../../read-model/test/card-usage-plan.ts";
import { validPendingDecisions } from "../../observation-shared/src/pending-decisions-contract.ts";
import { migratedDatabase } from "./sqlite-store.ts";
import { PurchaseWorld } from "./card-purchase-world.ts";

/** The authority every MCP client and the operator's page hold (ADR 0084). */
const FULL: Grant = {
  principal: "synthetic-owner",
  scopes: { sources: "*", accounts: "*", scheduleSources: "*" },
  capabilities: [
    "summary.read",
    "records.read",
    "evidence.read",
    "interpretation.propose",
    "schedules.read",
  ],
  budget: { maxRows: 1000, maxProposalTargets: 1, maxExplainDepth: 6 },
};
const SERVED: PendingDecisionsServed = {
  cardSettlements: true,
  cardPurchases: true,
  schedules: true,
  commands: true,
};
const NOW = "2099-03-01T00:00:00.000Z";

function executor(db: Database): SqlExecutor {
  return {
    all: async <T>(text: string, args: readonly unknown[]) =>
      db.query(text).all(...(args as SQLQueryBindings[])) as T[],
    first: async <T>(text: string, args: readonly unknown[]) =>
      (db.query(text).get(...(args as SQLQueryBindings[])) as T | null) ?? null,
  };
}

async function pending(
  sql: SqlExecutor,
  options: { grant?: Grant; served?: Partial<PendingDecisionsServed>; now?: string } = {},
): Promise<PendingDecisions> {
  const outcome = await readPendingDecisions({
    grant: options.grant ?? FULL,
    sql,
    served: { ...SERVED, ...options.served },
    now: options.now ?? NOW,
  });
  if (!outcome.ok) throw new Error(`refused: ${outcome.error.code}`);
  // Every answer is one the browser's wire contract admits.
  expect(validPendingDecisions({ apiVersion: 2, ...outcome.answer })).toBe(true);
  return outcome.answer;
}

const line = (answer: PendingDecisions, kind: PendingDecisionKind): PendingDecisionLine =>
  answer.kinds.find((entry) => entry.kind === kind)!;

/** Every committed change since the connection opened: a read adds none. */
const changes = (db: Database): number =>
  (db.query("SELECT total_changes() AS n").get() as { n: number }).n;

beforeAll(() => {
  stubDatabase().close();
  migratedDatabase().close();
}, 60_000);

describe("an empty store", () => {
  test("every line is counted at zero, with no id and no time, and nothing is written", async () => {
    const db = migratedDatabase();
    const before = changes(db);
    const answer = await pending(executor(db));
    expect(changes(db)).toBe(before);
    expect(answer.kinds.map((entry) => entry.kind)).toEqual([...PENDING_DECISION_KINDS]);
    for (const entry of answer.kinds)
      expect(entry).toMatchObject({
        state: "counted",
        reason: null,
        count: 0,
        complete: true,
        ids: [],
        oldestAt: null,
      });
    expect(answer.schemaVersion).toBe("kogane-pending-decisions-v1");
    expect(answer.decisions).toBe("elsewhere");
    expect(answer.asOf).toBe(NOW);
  });
});

/** A candidate as the カード照合 list's own SQL reads it. */
interface Listed {
  proposalId: string;
  status: string;
  createdAt: string;
  statementAccount: string | null;
  bankAccount: string | null;
  /** The card month its statement states (source, account, period), when all three are stated. */
  month: string | null;
  /** Its statement total and due date, as stored; null when either is absent (never equal). */
  statement: string | null;
  bankKey: string;
  /** Its statement total, bank debit and owners are as when it was proposed. */
  current: boolean;
}

/**
 * Every candidate of the カード照合 list, read through the list's own SQL:
 * its statement pages, then each statement's pages of candidates. (The
 * random stores draw malformed facts too, which the service refuses whole, so
 * the rows are read rather than the service's DTO.)
 */
function listedCandidates(db: Database): Map<string, Listed[]> {
  const found = new Map<string, Listed[]>();
  for (let offset = 0; ; offset += 10) {
    const statements = db.query(CARD_SETTLEMENT_STATEMENT_PAGE_SQL).all(11, offset) as {
      statement_key: string;
    }[];
    for (const { statement_key: key } of statements.slice(0, 10))
      for (let at = 0; ; at += 50) {
        const rows = db.query(CARD_SETTLEMENT_STATEMENT_REVIEWS_SQL).all(key, 51, at) as {
          id: string;
          status: string;
          created_at: string;
          facts_json: string;
          statement_current: number | null;
          bank_current: number | null;
          ownership_current: number | null;
        }[];
        for (const row of rows.slice(0, 50)) {
          const facts = JSON.parse(row.facts_json) as {
            statement?: {
              accountId?: unknown;
              sourceId?: unknown;
              period?: unknown;
              amount?: unknown;
              paymentDate?: unknown;
            };
            bankDebit?: { accountId?: unknown };
          };
          const account = (value: unknown) => (typeof value === "string" ? value : null);
          const stated = facts.statement;
          const month =
            typeof stated?.sourceId === "string" &&
            typeof stated.accountId === "string" &&
            typeof stated.period === "string"
              ? JSON.stringify([stated.sourceId, stated.accountId, stated.period])
              : null;
          const { bank_key: bankKey } = db
            .query("SELECT bank_key FROM card_settlement_candidates WHERE id=?")
            .get(row.id) as { bank_key: string };
          found.set(key, [
            ...(found.get(key) ?? []),
            {
              proposalId: row.id,
              status: row.status,
              createdAt: row.created_at,
              statementAccount: account(facts.statement?.accountId),
              bankAccount: account(facts.bankDebit?.accountId),
              month,
              statement:
                stated?.amount === undefined ||
                stated.amount === null ||
                stated.paymentDate === undefined ||
                stated.paymentDate === null
                  ? null
                  : JSON.stringify([stated.amount, stated.paymentDate]),
              bankKey,
              current:
                row.statement_current === 1 &&
                row.bank_current === 1 &&
                row.ownership_current === 1,
            },
          ]);
        }
        if (rows.length <= 50) break;
      }
    if (statements.length <= 10) return found;
  }
}

const newestFirst = (left: Listed, right: Listed): number =>
  left.createdAt === right.createdAt
    ? left.proposalId < right.proposalId
      ? 1
      : -1
    : left.createdAt < right.createdAt
      ? 1
      : -1;

interface RelationRow {
  position: number;
  kind: string;
  from_ref: string;
  to_ref: string;
  status: string;
  live: number;
}

/** Whether `account` holds a current accepted claim in `role`, read in TypeScript. */
function owned(rows: readonly RelationRow[], role: string, account: string): boolean {
  const aliases = [account, `account:${account}`];
  const mine = rows.filter((row) => row.kind === role && aliases.includes(row.from_ref));
  return mine.some(
    (row) =>
      row.status === "accepted" &&
      row.live === 1 &&
      !mine.some(
        (later) =>
          later.to_ref === row.to_ref &&
          later.position > row.position &&
          later.status !== "proposed",
      ),
  );
}

/** A bank key by its provider identity (source, account, provider row id), as the line compares debits. */
function debitIdentity(key: string): string {
  if (!key.startsWith("[")) return key;
  const parts = JSON.parse(key) as unknown[];
  return JSON.stringify([parts[0], parts[3], parts[4]]);
}

const leadOf = (reviews: readonly Listed[]): Listed =>
  reviews.filter((review) => review.status === "proposed").sort(newestFirst)[0]!;

/**
 * The statements the settlement line counts, as the カード照合 list shows
 * them: an undecided candidate, no acceptance of their own, and no current
 * accepted twin (another statement key of the lead's month, with the lead's
 * statement total, due date and bank debit).
 */
function waitingStatements(byStatement: Map<string, Listed[]>): [string, Listed[]][] {
  const all = [...byStatement.entries()];
  return all.filter(([key, reviews]) => {
    if (!reviews.some((review) => review.status === "proposed")) return false;
    if (reviews.some((review) => review.status === "accepted")) return false;
    const lead = leadOf(reviews);
    if (lead.month === null) return true;
    const twins = all
      .filter(([other]) => other !== key)
      .flatMap(([, others]) => others)
      .filter(
        (other) =>
          other.status === "accepted" &&
          other.month === lead.month &&
          lead.statement !== null &&
          other.statement === lead.statement &&
          debitIdentity(other.bankKey) === debitIdentity(lead.bankKey),
      )
      .sort(newestFirst);
    return !(twins[0]?.current ?? false);
  });
}

/** Whether the settlement line counts the waiting statements per card month, as the list shows them. */
function settlementLines(byStatement: Map<string, Listed[]>, answer: PendingDecisions): boolean {
  const months = new Map<string, Listed[]>();
  for (const [key, reviews] of waitingStatements(byStatement)) {
    const lead = leadOf(reviews);
    const month = lead.month ?? `statement:${key}`;
    months.set(month, [...(months.get(month) ?? []), ...reviews]);
  }
  const leads = [...months.values()].map(leadOf).sort(newestFirst);
  const proposed = [...months.values()].flat().filter((review) => review.status === "proposed");
  expect(line(answer, "card-settlement.statement")).toMatchObject({
    state: "counted",
    count: months.size,
    complete: true,
    timeBasis: "created",
    ids: shownIds(leads.map((review) => review.proposalId)),
    oldestAt: proposed.length === 0 ? null : proposed.map((review) => review.createdAt).sort()[0]!,
  });
  return true;
}

describe("card settlement statements and ownership, on random stores", () => {
  const drawn = new Set<string>();
  for (const seed of [1, 2, 3, 4])
    test(`seed ${String(seed)}: the lines count what the カード照合 list shows`, async () => {
      const { db } = randomSettlementStore(seed, new Set(), { laterProposals: seed % 2 === 0 });
      const sql = executor(db);
      const before = changes(db);
      const answer = await pending(sql);
      expect(changes(db)).toBe(before);

      const byStatement = listedCandidates(db);
      expect(settlementLines(byStatement, answer)).toBe(true);
      const waiting = waitingStatements(byStatement);
      if (waiting.length > 0) drawn.add("statement waiting");
      if (waiting.length < byStatement.size) drawn.add("statement decided");
      const proposed = waiting.flatMap(([, reviews]) =>
        reviews.filter((review) => review.status === "proposed"),
      );

      // Ownership: each (role, account) an undecided candidate of a waiting
      // statement resolved, without a current accepted claim.
      const relations = db
        .query(
          `SELECT r.rowid AS position,r.kind,r.from_ref,r.to_ref,r.status,
            (SELECT CASE WHEN d.superseded_by IS NULL THEN 1 ELSE 0 END FROM decision_revisions d WHERE d.id=r.decision_revision_id) AS live
           FROM entity_relations r WHERE r.kind IN ('liable_party','beneficial_owner')`,
        )
        .all() as RelationRow[];
      const sides = new Map<string, Listed[]>();
      for (const review of proposed)
        for (const [role, account] of [
          ["liable_party", review.statementAccount],
          ["beneficial_owner", review.bankAccount],
        ] as const) {
          if (account === null) continue;
          if (owned(relations, role, account)) {
            drawn.add("account owned");
            continue;
          }
          const key = `${role}\u0000${account}`;
          sides.set(key, [...(sides.get(key) ?? []), review]);
        }
      if (sides.size > 0) drawn.add("account without owner");
      const ownership = line(answer, "card-ownership.account");
      expect(ownership).toMatchObject({ state: "counted", count: sides.size, complete: true });
      const ownershipLeads = new Map<string, Listed>();
      for (const reviews of sides.values()) {
        const lead = [...reviews].sort(newestFirst)[0]!;
        ownershipLeads.set(lead.proposalId, lead);
      }
      expect(ownership.ids).toEqual(
        shownIds([...ownershipLeads.values()].sort(newestFirst).map((review) => review.proposalId)),
      );
      expect(ownership.oldestAt).toBe(
        sides.size === 0
          ? null
          : [...sides.values()]
              .flat()
              .map((review) => review.createdAt)
              .sort()[0]!,
      );
    }, 30_000);
  test("the seeds draw every case", () => {
    expect([...drawn].sort()).toEqual([
      "account owned",
      "account without owner",
      "statement decided",
      "statement waiting",
    ]);
  });
});

/**
 * Two statement keys of one card month for one undecided candidate of the
 * store: an accepted candidate on one, a waiting candidate on the other with
 * the same statement total, due date and bank debit, as the importer-era and
 * collector-era captures of one month are. Returns the waiting key.
 */
function twinMonth(db: Database, seed: number): string | null {
  // Even seeds copy a candidate the readiness flags call current, odd seeds one they do not.
  const flagged = db.query(CARD_SETTLEMENT_REVIEWS_OF_SQL).all(
    JSON.stringify(
      (
        db
          .query(
            `SELECT c.id FROM card_settlement_candidates c
               WHERE NOT EXISTS(SELECT 1 FROM card_settlement_decisions d WHERE d.proposal_id=c.id)
               AND json_type(c.facts_json,'$.statement.sourceId')='text'
               AND json_type(c.facts_json,'$.statement.accountId')='text'`,
          )
          .all() as { id: string }[]
      ).map((candidate) => candidate.id),
    ),
  ) as {
    id: string;
    statement_current: number | null;
    bank_current: number | null;
    ownership_current: number | null;
  }[];
  const wanted = flagged.filter(
    (review) =>
      (review.statement_current === 1 &&
        review.bank_current === 1 &&
        review.ownership_current === 1) ===
      (seed % 2 === 0),
  );
  // A bank row another settlement or claim already holds refuses the
  // acceptance (economic_claim_held); the next candidate is tried.
  for (const chosen of wanted)
    try {
      db.transaction(() => twinOf(db, chosen.id))();
      return "statement-twin-waiting";
    } catch (error) {
      if (!String(error).includes("economic_claim_held")) throw error;
    }
  return null;
}

function twinOf(db: Database, id: string): void {
  const row = db.query("SELECT * FROM card_settlement_candidates WHERE id=?").get(id) as Record<
    string,
    string | number
  >;
  const facts = JSON.parse(String(row["facts_json"])) as Record<string, Record<string, unknown>>;
  facts["statement"] = {
    ...facts["statement"],
    period: "2099-01",
    amount: { unit: "JPY", value: { status: "exact", value: { coefficient: "1000", scale: 0 } } },
    paymentDate: { kind: "local-date", value: "2099-02-10", zone: "Asia/Tokyo", basis: "provider" },
  };
  const otherDebit = db
    .query("SELECT * FROM card_settlement_candidates WHERE bank_key<>? ORDER BY rowid LIMIT 1")
    .get(row["bank_key"]!) as Record<string, string | number> | null;
  const insert = (
    id: string,
    key: string,
    stated = facts,
    debit: Record<string, string | number> = row,
  ) =>
    db.run(
      `INSERT INTO card_settlement_candidates(id,statement_key,bank_key,statement_observation_id,statement_parse_run_id,
        bank_observation_id,bank_parse_run_id,policy_release,facts_json,proposal_digest,created_at)
       VALUES(?,?,?,?,?,?,?,?,?,?,'2026-12-01T00:00:00Z')`,
      [
        id,
        key,
        debit["bank_key"]!,
        row["statement_observation_id"]!,
        row["statement_parse_run_id"]!,
        debit["bank_observation_id"]!,
        debit["bank_parse_run_id"]!,
        row["policy_release"]!,
        JSON.stringify(stated),
        createHash("sha256").update(id).digest("hex"),
      ],
    );
  // The accepted one keeps the real statement key, so its readiness can be current.
  insert("cs_twin_accepted", String(row["statement_key"]));
  insert("cs_twin_waiting", "statement-twin-waiting");
  // Not twins: another total, or another bank debit, of the same month.
  insert("cs_twin_other_total", "statement-twin-other-total", {
    ...facts,
    statement: {
      ...facts["statement"],
      amount: { unit: "JPY", value: { status: "exact", value: { coefficient: "2000", scale: 0 } } },
    },
  });
  insert("cs_twin_other_date", "statement-twin-other-date", {
    ...facts,
    statement: {
      ...facts["statement"],
      paymentDate: {
        kind: "local-date",
        value: "2099-02-11",
        zone: "Asia/Tokyo",
        basis: "provider",
      },
    },
  });
  if (otherDebit !== null)
    insert("cs_twin_other_debit", "statement-twin-other-debit", facts, otherDebit);
  // The same debit captured through another producer and namespace: still its twin.
  const debitKey = String(row["bank_key"]).startsWith("[")
    ? (JSON.parse(String(row["bank_key"])) as unknown[])
    : null;
  if (debitKey !== null)
    insert("cs_twin_other_producer", "statement-twin-other-producer", facts, {
      ...row,
      bank_key: JSON.stringify([
        debitKey[0],
        "other-producer",
        "other-namespace",
        debitKey[3],
        debitKey[4],
      ]),
    });
  const decision = (id: string, subject: string) =>
    db.run(
      `INSERT INTO decision_revisions(id,subject_kind,subject_ref,revision,decision_kind,method,actor_id,operation_id,reason,evidence_refs_json,previous_revision,superseded_by,created_at)
       VALUES(?,'relation',?,1,'accept','manual','synthetic-operator',NULL,'synthetic','[]',NULL,NULL,'2026-12-01')`,
      [id, subject],
    );
  decision("dr-twin-allocation", "allocation:alloc-twin");
  db.run(
    `INSERT INTO allocations(id,source_component_ref,target_effect_ref,role,unit_ref,coefficient,scale,decision_revision_id,superseded_by,created_at)
     VALUES('alloc-twin',?,'event:event-twin','settlement','JPY','1000',0,'dr-twin-allocation',NULL,'2026-12-01')`,
    [`transaction:${String(row["bank_observation_id"])}`],
  );
  decision("dr-twin", "card-settlement:cs_twin_accepted");
  db.run(
    `INSERT INTO card_settlement_decisions(proposal_id,revision,status,decision_revision_id,event_id,obligation_id,settlement_id,created_at)
     VALUES('cs_twin_accepted',1,'accepted','dr-twin','event-twin',NULL,'alloc-twin','2026-12-01')`,
  );
}

describe("card settlement statements of one month", () => {
  const drawn = new Set<string>();
  for (const seed of [1, 2, 3, 4, 5, 6, 7, 8])
    test(`seed ${String(seed)}: a statement whose accepted twin is current is left out`, async () => {
      const { db } = randomSettlementStore(seed, new Set());
      const key = twinMonth(db, seed);
      if (key === null) {
        db.close();
        return;
      }
      const answer = await pending(executor(db));
      const byStatement = listedCandidates(db);
      expect(settlementLines(byStatement, answer)).toBe(true);
      const twin = [...byStatement.values()]
        .flat()
        .find((review) => review.proposalId === "cs_twin_accepted")!;
      const waiting = waitingStatements(byStatement).some(([statement]) => statement === key);
      expect(waiting).toBe(!twin.current);
      const keys = waitingStatements(byStatement).map(([statement]) => statement);
      // The line's own read names the twin of the waiting statement only.
      const twins = new Map(
        (
          db.query(PENDING_CARD_SETTLEMENTS_SQL).all() as {
            statement_key: string;
            twin: string | null;
          }[]
        ).map((row) => [row.statement_key, row.twin]),
      );
      expect(twins.get(key)).toBe("cs_twin_accepted");
      if (byStatement.has("statement-twin-other-producer")) {
        drawn.add("twin through another producer");
        expect(twins.get("statement-twin-other-producer")).toBe("cs_twin_accepted");
        expect(keys.includes("statement-twin-other-producer")).toBe(!twin.current);
      }
      for (const other of ["total", "date", "debit"]) {
        const statement = `statement-twin-other-${other}`;
        if (!byStatement.has(statement)) continue;
        expect(keys).toContain(statement);
        expect(twins.get(statement)).toBeNull();
      }
      drawn.add(twin.current ? "twin current" : "twin changed");
      db.close();
    }, 30_000);
  test("the seeds draw a current twin and a changed one", () => {
    expect([...drawn].sort()).toEqual([
      "twin changed",
      "twin current",
      "twin through another producer",
    ]);
  });
});

describe("account and instrument candidates", () => {
  test("the account lines are the review's open and held totals and first ids", async () => {
    const s = accountWorld();
    const before = s.snapshot();
    const answer = await pending(s.sql);
    expect(s.snapshot()).toBe(before);
    for (const view of ["open", "held"] as const) {
      const outcome = await reviewAccountCandidates({
        grant: FULL,
        sql: s.sql,
        request: { view, offset: 0, sourceAccountId: null },
      });
      if (!outcome.ok) throw new Error(outcome.error.code);
      const entry = line(answer, `account-candidate.${view}`);
      expect(entry.count).toBe(outcome.review.total);
      expect(entry.count).toBeGreaterThan(0);
      expect(entry.ids).toEqual(
        shownIds(
          outcome.review.items.map((item) => ("candidateId" in item ? item.candidateId : "")),
        ),
      );
      expect(entry).toMatchObject({ oldestAt: null, timeBasis: "not_recorded", complete: true });
    }
  });

  test("the instrument lines are the review's open and held totals and first ids", async () => {
    for (const w of [await instrumentWorld(), (await heldWorld()).w]) {
      const before = w.snapshot();
      const answer = await pending(w.sql);
      expect(w.snapshot()).toBe(before);
      for (const view of ["open", "held"] as const) {
        const outcome = await reviewInstrumentCandidates({
          grant: FULL,
          sql: w.sql,
          request: { view, offset: 0, identifierId: null },
        });
        if (!outcome.ok) throw new Error(outcome.error.code);
        const entry = line(answer, `instrument-candidate.${view}`);
        expect(entry.count).toBe(outcome.review.total);
        expect(entry.ids).toEqual(
          shownIds(
            outcome.review.items.map((item) => ("candidateId" in item ? item.candidateId : "")),
          ),
        );
      }
    }
    const held = await pending((await heldWorld()).w.sql);
    expect(line(held, "instrument-candidate.held").count).toBeGreaterThan(0);
  });

  test("a store past the instrument read's bound leaves its lines unavailable, not the others", async () => {
    const w = await instrumentWorld();
    const sql: SqlExecutor = {
      all: w.sql.all,
      first: async <T>(text: string, args: readonly unknown[]) =>
        text === IDENTITY_OBSERVATION_COUNT_SQL
          ? ({ n: CURRENT_IDENTITY_OBSERVATION_BOUND + 1 } as T)
          : w.sql.first<T>(text, args),
    };
    const answer = await pending(sql);
    for (const kind of ["instrument-candidate.open", "instrument-candidate.held"] as const)
      expect(line(answer, kind)).toMatchObject({
        state: "unavailable",
        reason: "budget_exceeded",
        count: null,
        complete: false,
        ids: [],
      });
    expect(line(answer, "account-candidate.open").state).toBe("counted");
  });
});

/** The error the D1 binding throws for a read it refuses as overloaded (synthetic text). */
const overloaded = (): Error =>
  new Error("D1_ERROR: D1 DB is overloaded. Too many resources consumed within a 10 second window");

/** `sql`, with every read whose text `refuse` picks failing as `failure` does. */
function refusing(
  sql: SqlExecutor,
  refuse: (text: string) => boolean,
  failure: () => Error = overloaded,
): SqlExecutor {
  return {
    all: async <T>(text: string, args: readonly unknown[]) => {
      if (refuse(text)) throw failure();
      return sql.all<T>(text, args);
    },
    first: async <T>(text: string, args: readonly unknown[]) => {
      if (refuse(text)) throw failure();
      return sql.first<T>(text, args);
    },
  };
}

describe("a store that refuses a read as overloaded", () => {
  const INSTRUMENT_KINDS = ["instrument-candidate.open", "instrument-candidate.held"] as const;

  test("an overloaded instrument read leaves only its lines unavailable", async () => {
    const w = await instrumentWorld();
    const whole = await pending(w.sql);
    const answer = await pending(refusing(w.sql, (text) => text === INSTRUMENT_FACTS_SQL));
    for (const kind of INSTRUMENT_KINDS)
      expect(line(answer, kind)).toEqual({
        kind,
        state: "unavailable",
        reason: "store_overloaded",
        count: null,
        complete: false,
        ids: [],
        oldestAt: null,
        timeBasis: "not_recorded",
        handler: PENDING_DECISION_HANDLERS[kind],
      });
    for (const kind of PENDING_DECISION_KINDS)
      if (!(INSTRUMENT_KINDS as readonly string[]).includes(kind))
        expect(line(answer, kind)).toEqual(line(whole, kind));
  });

  test("an overloaded light read leaves only its own line unavailable", async () => {
    const db = migratedDatabase();
    for (const [text, kinds, timed] of [
      [PENDING_CARD_SETTLEMENTS_SQL, ["card-settlement.statement", "card-ownership.account"], true],
      [PENDING_CARD_OWNERSHIP_SQL, ["card-settlement.statement", "card-ownership.account"], true],
      [PENDING_POSTED_LINKS_SQL, ["pending-posted.link"], true],
      [PENDING_SURVEY_PROPOSALS_SQL, ["maintenance-survey.proposal"], true],
      [PENDING_CHANGE_PLANS_SQL, ["change-plan.open"], true],
    ] as const) {
      const answer = await pending(refusing(executor(db), (read) => read === text));
      for (const entry of answer.kinds)
        expect(entry).toMatchObject(
          (kinds as readonly string[]).includes(entry.kind)
            ? {
                state: "unavailable",
                reason: "store_overloaded",
                timeBasis: timed ? "created" : "not_recorded",
              }
            : { state: "counted", count: 0 },
        );
    }
  });

  test("an account read refused as overloaded leaves the account lines unavailable", async () => {
    const w = accountWorld();
    const answer = await pending(
      refusing(w.sql, (text) => text === ACCOUNT_CONNECTION_REVIEWS_SQL),
    );
    for (const kind of ["account-candidate.open", "account-candidate.held"] as const)
      expect(line(answer, kind)).toMatchObject({
        state: "unavailable",
        reason: "store_overloaded",
        timeBasis: "not_recorded",
      });
    expect(line(answer, "instrument-candidate.open").state).toBe("counted");
    expect(line(answer, "change-plan.open").state).toBe("counted");
  });

  test("any other store failure still fails the whole read", async () => {
    const w = await instrumentWorld();
    await expect(
      readPendingDecisions({
        grant: FULL,
        sql: refusing(
          w.sql,
          (text) => text === INSTRUMENT_FACTS_SQL,
          () => new Error("D1_ERROR: synthetic failure"),
        ),
        served: SERVED,
        now: NOW,
      }),
    ).rejects.toThrow("synthetic failure");
  });

  test("the instrument read runs after every other line's read", async () => {
    const w = await instrumentWorld();
    const texts: string[] = [];
    const record = (text: string) => texts.push(text);
    await pending({
      all: async <T>(text: string, args: readonly unknown[]) => {
        record(text);
        return w.sql.all<T>(text, args);
      },
      first: async <T>(text: string, args: readonly unknown[]) => {
        record(text);
        return w.sql.first<T>(text, args);
      },
    });
    const start = texts.indexOf(IDENTITY_OBSERVATION_COUNT_SQL);
    expect(start).toBeGreaterThan(0);
    expect(texts.indexOf(INSTRUMENT_FACTS_SQL)).toBeGreaterThan(start);
    for (const text of [
      PENDING_CARD_SETTLEMENTS_SQL,
      PENDING_CARD_OWNERSHIP_SQL,
      ACCOUNT_CONNECTION_REVIEWS_SQL,
      PENDING_POSTED_LINKS_SQL,
      PENDING_SURVEY_PROPOSALS_SQL,
      PENDING_CHANGE_PLANS_SQL,
    ]) {
      expect(texts).toContain(text);
      expect(texts.lastIndexOf(text)).toBeLessThan(start);
    }
  });
});

/** A pending row id of its own for proposal `id`, of the shape a canonical ref has. */
const pendingRefId = (id: string): string =>
  `transaction:${String(Number.parseInt(createHash("sha256").update(id).digest("hex").slice(0, 8), 16))}`;

interface Ref {
  kind: string;
  id: string;
  revision: string;
}

/**
 * The proposal row the purchase lane writes, between two canonical rows: by
 * default a pending row of its own and a posted row.
 */
function proposal(
  db: Database,
  id: string,
  at: string,
  kind = "pending_to_posted",
  stage = "B",
  refs: [Ref, Ref] = [
    { kind: "transaction", id: pendingRefId(id), revision: "parse_run:1" },
    { kind: "transaction", id: `transaction:${String(id.length)}2`, revision: "parse_run:2" },
  ],
) {
  db.run(
    `INSERT INTO reconciliation_proposals(id,kind,stage,target_refs_json,method,policy_release,rationale_codes_json,
      rejection_conditions_json,evidence_refs_json,status,decision_revision_id,proposal_digest,created_at)
     VALUES(?,?,?,?,'rule','synthetic-v1','[]','[]','[]','proposed',NULL,?,?)`,
    [id, kind, stage, JSON.stringify(refs), createHash("sha256").update(id).digest("hex"), at],
  );
}

/** A `proposal:` decision resolving `id`, as the review commit writes one. */
function resolve(db: Database, id: string) {
  db.run(
    `INSERT INTO decision_revisions(id,subject_kind,subject_ref,revision,decision_kind,method,actor_id,reason,evidence_refs_json,created_at)
     VALUES(?,'relation',?,1,'reject','manual','synthetic-owner','synthetic','[]','2099-02-02')`,
    [`decision-${id}`, `proposal:${id}`],
  );
  db.run(
    "UPDATE reconciliation_proposals SET status='rejected',decision_revision_id=? WHERE id=?",
    [`decision-${id}`, id],
  );
}

function survey(db: Database, id: number, source: string, at: string, decided = false) {
  db.run(
    `INSERT INTO maintenance_survey_fetches(id,target_id,source,url,fetched_at,outcome,sha256,object_key,extractor_version,windows)
     VALUES(?,'synthetic-target',?,'https://synthetic.invalid/notice',?,'extracted',?,?,'synthetic-v1',1)`,
    [
      id,
      source,
      at,
      String(id).padStart(64, "0"),
      `maintenance-survey/objects/00/${String(id).padStart(64, "0")}`,
    ],
  );
  db.run(
    `INSERT INTO maintenance_survey_proposals(id,fetch_id,target_id,source,kind,rule_id,base_revision,timezone,pattern_json,enabled,scope,status,reasons_json,proposal_key,created_at)
     VALUES(?,?,'synthetic-target',?,'new',NULL,0,'Asia/Tokyo','{}',1,'collection','proposed','[]',?,?)`,
    [id, id, source, String(id).padStart(64, "a"), at],
  );
  if (decided)
    db.run(
      "INSERT INTO maintenance_survey_decisions(proposal_id,decision,actor,decided_at) VALUES(?,'rejected','synthetic-owner',?)",
      [id, at],
    );
}

function plan(db: Database, id: string, createdAt: string, expiresAt: string, status: string) {
  db.run(
    `INSERT INTO change_plans(plan_id,kind,payload_json,base_context_id,expected_revisions_json,simulation_json,created_by,created_at,expires_at,status)
     VALUES(?,'relation.accept','{}','synthetic','{}','{}','synthetic-owner',?,?,?)`,
    [id.repeat(64).slice(0, 64), createdAt, expiresAt, status],
  );
}

describe("pending-to-posted links, survey proposals and open plans", () => {
  test("each line counts its undecided rows, oldest first, and the lists agree", async () => {
    const db = migratedDatabase();
    proposal(db, "rp_c", "2099-02-03T00:00:00Z");
    proposal(db, "rp_a", "2099-02-01T00:00:00Z");
    proposal(db, "rp_b", "2099-02-02T00:00:00Z");
    resolve(db, "rp_b");
    // Not reviewable through the purchase page: another kind, another stage.
    proposal(db, "rp_x", "2099-01-01T00:00:00Z", "supports");
    proposal(db, "rp_y", "2099-01-01T00:00:00Z", "pending_to_posted", "A");
    survey(db, 1, "vpass", "2099-02-01T00:00:00Z", true);
    survey(db, 2, "vpass", "2099-02-02T00:00:00Z");
    survey(db, 3, "myjcb", "2099-02-03T00:00:00Z");
    // Unexpired planned and approved plans wait; committed, stale and expired ones do not.
    plan(db, "a", "2099-02-28T23:50:00.000Z", "2099-03-01T00:05:00.000Z", "planned");
    plan(db, "b", "2099-02-28T23:55:00.000Z", "2099-03-01T00:10:00.000Z", "approved");
    plan(db, "c", "2099-02-28T23:56:00.000Z", "2099-03-01T00:11:00.000Z", "committed");
    plan(db, "d", "2099-02-28T23:40:00.000Z", "2099-02-28T23:55:00.000Z", "planned");
    plan(db, "e", "2099-02-27T00:00:00.000Z", "2099-02-27T00:15:00.000Z", "approved");
    plan(db, "f", "2099-02-28T23:57:00.000Z", "2099-03-01T00:12:00.000Z", "stale");
    const sql = executor(db);
    const before = changes(db);
    const answer = await pending(sql);
    expect(changes(db)).toBe(before);

    const links = line(answer, "pending-posted.link");
    expect(links).toMatchObject({
      count: 2,
      complete: true,
      ids: ["rp_c", "rp_a"],
      oldestAt: "2099-02-01T00:00:00Z",
    });
    // The purchase page's candidate reader agrees on which are still proposed.
    const open = [];
    for (const id of ["rp_a", "rp_b", "rp_c"]) {
      const [loaded] = await loadPendingPostedCandidates(sql, { proposalId: id });
      if (loaded?.view.proposalStatus === "proposed") open.push(id);
    }
    expect(links.count).toBe(open.length);

    expect(line(answer, "maintenance-survey.proposal")).toMatchObject({
      count: 2,
      ids: ["2", "3"],
      oldestAt: "2099-02-02T00:00:00Z",
    });
    const narrowed = await pending(sql, {
      grant: { ...FULL, scopes: { ...FULL.scopes, scheduleSources: ["myjcb"] } },
    });
    expect(line(narrowed, "maintenance-survey.proposal")).toMatchObject({ count: 1, ids: ["3"] });

    expect(line(answer, "change-plan.open")).toMatchObject({
      count: 2,
      ids: ["a".repeat(64), "b".repeat(64)],
      oldestAt: "2099-02-28T23:50:00.000Z",
    });
    // Five minutes later the first plan has expired.
    const later = await pending(sql, { now: "2099-03-01T00:06:00.000Z" });
    expect(line(later, "change-plan.open")).toMatchObject({ count: 1, ids: ["b".repeat(64)] });
  });

  test("past the count bound a line says so instead of counting on", async () => {
    const db = migratedDatabase();
    for (let n = 0; n <= PENDING_DECISIONS_COUNT_BOUND; n += 1)
      proposal(db, `rp_${String(n).padStart(5, "0")}`, `2099-02-01T00:00:00Z`);
    const entry = line(await pending(executor(db)), "pending-posted.link");
    expect(entry).toMatchObject({
      count: PENDING_DECISIONS_COUNT_BOUND,
      complete: false,
      ids: ["rp_00000", "rp_00001", "rp_00002", "rp_00003", "rp_00004"],
    });
  });
});

describe("pending-to-posted links count purchases", () => {
  const ref = (fact: { observationId: number; parseRunId: number }): Ref => ({
    kind: "transaction",
    id: `transaction:${String(fact.observationId)}`,
    revision: `parse_run:${String(fact.parseRunId)}`,
  });

  test("a purchase waiting on several posted rows, in any capture, is one question", async () => {
    const world = new PurchaseWorld();
    const first = world.usage({ externalId: "pending-1", status: "unconfirmed" });
    // The same provider row captured again: another observation, the same purchase.
    const again = world.usage({ externalId: "pending-1", status: "unconfirmed" });
    const other = world.usage({ externalId: "pending-2", status: "unconfirmed" });
    const posted = [1, 2, 3].map((n) => world.usage({ externalId: `posted-${String(n)}` }));
    const db = world.db;
    proposal(db, "rp_1", "2099-02-02T00:00:00Z", "pending_to_posted", "B", [
      ref(first),
      ref(posted[0]!),
    ]);
    proposal(db, "rp_2", "2099-02-01T00:00:00Z", "pending_to_posted", "B", [
      ref(first),
      ref(posted[1]!),
    ]);
    proposal(db, "rp_3", "2099-02-03T00:00:00Z", "pending_to_posted", "B", [
      ref(again),
      ref(posted[2]!),
    ]);
    proposal(db, "rp_4", "2099-02-04T00:00:00Z", "pending_to_posted", "B", [
      ref(other),
      ref(posted[0]!),
    ]);
    proposal(db, "rp_5", "2099-02-05T00:00:00Z", "pending_to_posted", "B", [
      ref(other),
      ref(posted[1]!),
    ]);
    resolve(db, "rp_4");
    // A ref no canonical row holds is its own purchase.
    proposal(db, "rp_6", "2099-02-06T00:00:00Z");
    proposal(db, "rp_7", "2099-02-07T00:00:00Z", "pending_to_posted", "B", [
      { kind: "transaction", id: pendingRefId("rp_6"), revision: "parse_run:1" },
      ref(posted[2]!),
    ]);
    const before = changes(db);
    const answer = await pending(world.sql);
    expect(changes(db)).toBe(before);
    expect(line(answer, "pending-posted.link")).toMatchObject({
      count: 3,
      complete: true,
      ids: ["rp_1", "rp_5", "rp_6"],
      oldestAt: "2099-02-01T00:00:00Z",
    });
    // The purchase page's candidate reader keys the first three rows' pending side alike.
    const keys = new Set<string>();
    for (const id of ["rp_1", "rp_2", "rp_3"]) {
      const [loaded] = await loadPendingPostedCandidates(world.sql, { proposalId: id });
      keys.add(JSON.stringify(loaded?.pending.recognitionKey));
    }
    expect(keys.size).toBe(1);
    db.close();
  });
});

describe("pending-to-posted links past the bound", () => {
  test("many rows of few purchases stay a valid answer: a lower bound under the row bound", async () => {
    const db = migratedDatabase();
    const shared = (id: string): [Ref, Ref] => [
      {
        kind: "transaction",
        id: pendingRefId(id.endsWith("0") ? "even" : "odd"),
        revision: "parse_run:1",
      },
      { kind: "transaction", id: `transaction:${String(id.length)}2`, revision: "parse_run:2" },
    ];
    for (let n = 0; n <= PENDING_DECISIONS_COUNT_BOUND; n += 1) {
      const id = `rp_${String(n).padStart(5, "0")}`;
      proposal(db, id, "2099-02-01T00:00:00Z", "pending_to_posted", "B", shared(id));
    }
    // `pending` also checks the answer against the browser's wire contract.
    const answer = await pending(executor(db));
    expect(line(answer, "pending-posted.link")).toMatchObject({
      count: 2,
      complete: false,
      ids: ["rp_00000", "rp_00001"],
    });
  });
});

describe("grant and deployment", () => {
  const untouched: SqlExecutor = {
    all: async () => {
      throw new Error("read");
    },
    first: async () => {
      throw new Error("read");
    },
  };
  test("records.read over the whole store, refused before anything is read", async () => {
    for (const [grant, code, refs] of [
      [{ ...FULL, capabilities: ["summary.read"] }, "unauthorized", ["capability:records.read"]],
      [
        { ...FULL, scopes: { sources: ["vpass"], accounts: "*" } },
        "evidence_restricted",
        ["scope:source"],
      ],
      [
        { ...FULL, scopes: { sources: "*", accounts: ["a"] } },
        "evidence_restricted",
        ["scope:account"],
      ],
    ] as const) {
      const outcome = await readPendingDecisions({
        grant: grant as Grant,
        sql: untouched,
        served: SERVED,
        now: NOW,
      });
      expect(outcome).toMatchObject({ ok: false, error: { code, refs } });
    }
  });

  test("a line the deployment or the grant cannot serve says why and reads nothing for it", async () => {
    const db = migratedDatabase();
    const answer = await pending(executor(db), {
      grant: { ...FULL, capabilities: ["records.read"] },
      served: { cardSettlements: false, cardPurchases: false, schedules: true, commands: false },
    });
    const reasons = Object.fromEntries(
      answer.kinds.map((entry) => [
        entry.kind,
        entry.state === "counted" ? "counted" : entry.reason,
      ]),
    );
    expect(reasons).toEqual({
      "card-settlement.statement": "not_served",
      "card-ownership.account": "not_served",
      "account-candidate.open": "counted",
      "account-candidate.held": "counted",
      "instrument-candidate.open": "counted",
      "instrument-candidate.held": "counted",
      "pending-posted.link": "not_served",
      "maintenance-survey.proposal": "unauthorized",
      "change-plan.open": "not_served",
    });
    const off = await pending(executor(db), { served: { schedules: false } });
    expect(line(off, "maintenance-survey.proposal").reason).toBe("not_served");
  });

  test("a line needs its own read tool's capability, so no id reaches a grant that tool refuses", async () => {
    // Each line is graded by the catalogue capability of the tool its
    // handler names.
    for (const kind of PENDING_DECISION_KINDS) {
      const operation = PENDING_DECISION_HANDLERS[kind].tool.slice("kogane.".length);
      expect(
        (OPERATION_CATALOGUE as Record<string, { capability: string }>)[operation]?.capability,
        kind,
      ).toBe(PENDING_DECISION_CAPABILITIES[kind]);
    }
    // The HTTP agent route's reader grant (records.read, no proposal, no
    // schedules) with every kind served: the plans and survey lines are
    // refused, and neither table is read.
    const db = migratedDatabase();
    const sql = executor(db);
    const seen: string[] = [];
    const watching: SqlExecutor = {
      all: async (text, args) => {
        seen.push(text);
        return sql.all(text, args);
      },
      first: async (text, args) => {
        seen.push(text);
        return sql.first(text, args);
      },
    };
    const answer = await pending(watching, {
      grant: { ...FULL, capabilities: ["summary.read", "records.read", "evidence.read"] },
    });
    expect(line(answer, "change-plan.open")).toMatchObject({
      state: "unavailable",
      reason: "unauthorized",
      count: null,
      ids: [],
    });
    expect(line(answer, "maintenance-survey.proposal").reason).toBe("unauthorized");
    expect(seen.some((text) => text.includes("change_plans"))).toBe(false);
    expect(seen.some((text) => text.includes("maintenance_survey_proposals"))).toBe(false);
  });
});

describe("size", () => {
  test("ids stop at five and at the byte budget", () => {
    expect(shownIds(["a", "b", "c", "d", "e", "f"])).toEqual(["a", "b", "c", "d", "e"]);
    const long = "x".repeat(300);
    expect(shownIds([long, long, long])).toEqual([long, long]);
    expect(shownIds(["x".repeat(PENDING_DECISIONS_ID_BYTES + 1)])).toEqual([]);
  });

  test("an answer with every line full of the longest ids stays under the bound", async () => {
    // Every line with five ids at the longest any of its id shapes may be.
    const longest: Record<PendingDecisionKind, number> = {
      "card-settlement.statement": 128,
      "card-ownership.account": 128,
      "account-candidate.open": 600,
      "account-candidate.held": 600,
      "instrument-candidate.open": 300,
      "instrument-candidate.held": 300,
      "pending-posted.link": 512,
      "maintenance-survey.proposal": 16,
      "change-plan.open": 64,
    };
    const answer = await pending(executor(migratedDatabase()));
    const full: PendingDecisions = {
      ...answer,
      kinds: answer.kinds.map((entry) => ({
        ...entry,
        count: 1_000_000,
        complete: false,
        oldestAt: "2099-12-31T23:59:59.999Z",
        ids: shownIds(
          Array.from({ length: PENDING_DECISIONS_IDS_SHOWN }, () =>
            "あ".repeat(Math.ceil(longest[entry.kind] / 3)).padEnd(longest[entry.kind], "x"),
          ),
        ),
      })),
    };
    const bytes = new TextEncoder().encode(JSON.stringify({ apiVersion: 2, ...full })).length;
    expect(bytes).toBeLessThan(PENDING_DECISIONS_MAX_BYTES);
  });
});

describe("plans without table statistics", () => {
  /**
   * The only whole-relation scans each plan may make: the candidates once
   * (`c`, as the カード照合 statement page does), the survey proposals (`p`,
   * as the survey read does), and the plans' own CTEs.
   */
  const ALLOWED = new Set([
    "c",
    "p",
    "undecided",
    "s",
    "w",
    "u",
    "a",
    "sides",
    "ranked",
    "leads",
    "waiting",
    "waiting_statements",
    "scanned",
    "keyed",
    "(subquery-7)",
    "(subquery-8)",
    "(subquery-14)",
    "lead_row",
    "described_row",
    "(subquery-9)",
    "(subquery-12)",
    "(subquery-20)",
    "(subquery-21)",
    "json_each",
  ]);
  test("every table is reached by key or by one index range, and no table statistics exist", () => {
    const db = migratedDatabase();
    expect(
      db.query("SELECT count(*) AS n FROM sqlite_master WHERE name LIKE 'sqlite_stat%'").get(),
    ).toEqual({ n: 0 });
    for (const [name, text, binds, required] of [
      [
        "statements",
        PENDING_CARD_SETTLEMENTS_SQL,
        [],
        ["card_settlement_candidates_statement", "card_settlement_candidates_statement_period"],
      ],
      ["ownership", PENDING_CARD_OWNERSHIP_SQL, [5, "[]"], ["entity_relations_from"]],
      ["links", PENDING_POSTED_LINKS_SQL, [1001, 5, 1000], ["reconciliation_proposals_status"]],
      ["survey", PENDING_SURVEY_PROPOSALS_SQL, [1001, 5, null], []],
      ["plans", PENDING_CHANGE_PLANS_SQL, [1001, 5, "2099", "2099"], ["change_plans_status"]],
    ] as const) {
      const steps = explain(db, text, binds).map((step) => step.detail);
      const scans = steps
        .filter((detail) => detail.startsWith("SCAN "))
        .map((detail) => detail.slice(5).split(" ")[0]!)
        .filter((target) => !ALLOWED.has(target));
      expect({ name, scans }).toEqual({ name, scans: [] });
      for (const index of required)
        expect({ name, index, used: steps.some((detail) => detail.includes(index)) }).toEqual({
          name,
          index,
          used: true,
        });
    }
  });
});
