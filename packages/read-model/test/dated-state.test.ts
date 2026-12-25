// The reported state on a date (src/dated-state.ts) over a synthetic store:
// which snapshot a cutoff chooses, what it holds, and the statements as they
// stood. Every account, code and amount is invented.
import type { SQLQueryBindings } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import {
  payablesFromPaymentDate,
  reportedStateCutoff,
  UNDATED_STATEMENT_WINDOW_DAYS,
} from "../../domain/src/reported-state";
import {
  DATED_BALANCES_SQL,
  DATED_POSITION_CONTAINER_PARSERS,
  DATED_POSITION_QUANTITIES_SQL,
  DATED_POSITIONS_SQL,
  DATED_SCHEDULED_PAYMENTS_SQL,
  DATED_SNAPSHOT_UNITS_SQL,
  DATED_SNAPSHOTS_SQL,
  DATED_STATEMENTS_BEFORE_WINDOW_SQL,
  DATED_STATEMENTS_SQL,
  type DatedBalanceRow,
  type DatedPositionQuantityRow,
  type DatedPositionRow,
  type DatedScheduledPaymentRow,
  type DatedSnapshotRow,
  type DatedSnapshotUnitRow,
  type DatedStatementRow,
  type DatedStatementsBeforeWindowRow,
} from "../src/dated-state";
import { parserModules } from "../../parsers/scripts/parser-digests";
import { PARSERS } from "../../parsers/src/parsers/registry";
import { snapshotCtes } from "../../parsers/src/snapshot-query";
import { SNAPSHOT_RELATIONS } from "../src/concepts";
import { DatedStore } from "./dated-state-fixture";

const SBI = {
  source: "sbi-securities",
  dataset: "domestic-cash-positions",
  parser: "sbi-domestic-cash-positions",
} as const;
const SMBC = {
  source: "smbc-bank",
  dataset: "balance-normalized",
  parser: "smbc-direct-balance",
} as const;
const ST_GEORGE = {
  source: "st-george",
  dataset: "account-snapshot",
  parser: "st-george-balances",
  version: "1.1.0",
} as const;
const MIZUHO = {
  source: "mizuho-bank",
  dataset: "mizuho-account-list-html",
  parser: "mizuho-account-list",
  artifactKey: "account-list.html",
  unitKey: "account-list",
} as const;

function all<T>(store: DatedStore, sql: string, ...args: SQLQueryBindings[]): T[] {
  return store.db.query(sql).all(...args) as T[];
}
const positions = (store: DatedStore, date: string) =>
  all<DatedPositionRow>(store, DATED_POSITIONS_SQL, reportedStateCutoff(date));
const balances = (store: DatedStore, date: string) =>
  all<DatedBalanceRow>(store, DATED_BALANCES_SQL, reportedStateCutoff(date));
const snapshots = (store: DatedStore, date: string) =>
  all<DatedSnapshotRow>(store, DATED_SNAPSHOTS_SQL, reportedStateCutoff(date));
const codes = (rows: DatedPositionRow[]) => [...new Set(rows.map((row) => row.security_code))];

describe("the snapshot a cutoff chooses", () => {
  test("the cutoff is the end of the date in Asia/Tokyo, as stored UTC text", () => {
    expect(reportedStateCutoff("2026-09-10")).toBe("2026-09-10T15:00:00.000Z");
    expect(reportedStateCutoff("2026-12-31")).toBe("2026-12-31T15:00:00.000Z");
  });

  test("a snapshot captured after the cutoff is ignored", () => {
    const store = new DatedStore();
    // 23:59:59 on 9/10 in Tokyo, then 00:00:00 on 9/11.
    store.capture({
      ...SBI,
      fetchedAt: "2026-09-10T14:59:59Z",
      positions: [{ account: "sbi-a", code: "1001", quantity: "10" }],
    });
    store.capture({
      ...SBI,
      fetchedAt: "2026-09-10T15:00:00Z",
      positions: [{ account: "sbi-a", code: "2002", quantity: "5" }],
    });
    expect(codes(positions(store, "2026-09-10"))).toEqual(["1001"]);
    expect(codes(positions(store, "2026-09-11"))).toEqual(["2002"]);
    expect(positions(store, "2026-09-09")).toEqual([]);
    expect(snapshots(store, "2026-09-09").find((row) => row.parser_name === SBI.parser)).toEqual({
      perimeter_source_id: SBI.source,
      parser_name: SBI.parser,
      dataset: SBI.dataset,
      source_id: null,
      snapshot_artifact_id: null,
      captured_at: null,
    });
  });

  test("an incomplete capture is never chosen, before or after the cutoff", () => {
    const store = new DatedStore();
    store.capture({
      ...SBI,
      fetchedAt: "2026-09-08T01:00:00Z",
      positions: [{ account: "sbi-a", code: "1001", quantity: "10" }],
    });
    // A partial run is not a complete container.
    store.capture({
      ...SBI,
      fetchedAt: "2026-09-09T01:00:00Z",
      outcome: "failure",
      positions: [{ account: "sbi-a", code: "3003", quantity: "1" }],
    });
    // coverage-v1: a partial claim never participates.
    store.capture({
      ...ST_GEORGE,
      fetchedAt: "2026-09-08T01:00:00Z",
      balances: [{ account: "sg-a", metric: "account_balance", instrument: "AUD", minor: 100 }],
      claim: "complete",
    });
    store.capture({
      ...ST_GEORGE,
      fetchedAt: "2026-09-09T01:00:00Z",
      balances: [{ account: "sg-a", metric: "account_balance", instrument: "AUD", minor: 999 }],
      claim: "partial",
    });
    expect(codes(positions(store, "2026-09-10"))).toEqual(["1001"]);
    expect(balances(store, "2026-09-10").map((row) => row.amount_text)).toEqual(["1.00"]);
  });

  test("a capture still read by an older parser version counts until it is read again", () => {
    const store = new DatedStore();
    const capture = (fetchedAt: string, version: string, minor: number) =>
      store.capture({
        ...ST_GEORGE,
        fetchedAt,
        version,
        balances: [{ account: "sg-a", metric: "account_balance", instrument: "AUD", minor }],
        claim: "complete",
      });
    const older = capture("2026-09-08T01:00:00Z", "1.0.1", 100);
    capture("2026-09-10T01:00:00Z", ST_GEORGE.version, 300);
    const read = (date: string) => balances(store, date).map((row) => [row.id, row.amount_text]);
    expect(read("2026-09-09")).toEqual([[older.balances[0]!, "1.00"]]);
    expect(balances(store, "2026-09-10").map((row) => row.amount_text)).toEqual(["3.00"]);
    // Read again: the same capture's newer result replaces the older one.
    const again = older.parse + 1_000;
    store.db.run(
      "INSERT INTO parse_runs(id,fetch_artifact_id,parser_name,parser_version,parsed_at,status,warnings_json) VALUES(?,?,?,?,'2026-09-11','ok','[]')",
      [again, older.artifact, ST_GEORGE.parser, ST_GEORGE.version],
    );
    const reread = Number(
      store.db.run(
        "INSERT INTO balance_observations(parse_run_id,source_account,metric,amount_minor,amount_text,amount_scale,instrument,raw_locator,extra_json) SELECT ?,source_account,metric,amount_minor,amount_text,amount_scale,instrument,raw_locator,extra_json FROM balance_observations WHERE parse_run_id=?",
        [again, older.parse],
      ).lastInsertRowid,
    );
    store.db.run(
      `INSERT INTO parse_coverage_claims(parse_run_id,claim_id,scope_key,mode,completeness,membership_complete,observed_count,expected_count,evidence_refs_json,policy_version,failure_cause,absence_meaning,parent_run_status,parent_run_failure_count)
       SELECT ?,claim_id,scope_key,mode,completeness,membership_complete,observed_count,expected_count,evidence_refs_json,policy_version,failure_cause,absence_meaning,parent_run_status,parent_run_failure_count FROM parse_coverage_claims WHERE parse_run_id=?`,
      [again, older.parse],
    );
    store.db.run(
      "UPDATE published_parse_runs SET parse_run_id=?,parser_version=? WHERE fetch_artifact_id=?",
      [again, ST_GEORGE.version, older.artifact],
    );
    expect(read("2026-09-09")).toEqual([[reread, "1.00"]]);
    // The control: the one policy that names a version admits no other.
    const foreign = {
      source: "sbi-securities",
      dataset: "foreign-cash-positions",
      parser: "sbi-foreign-cash-positions",
      positions: [{ account: "sbi-f", code: "US1", quantity: "1", currency: "USD" }],
    } as const;
    store.capture({ ...foreign, version: "0.2.0", fetchedAt: "2026-09-08T01:00:00Z" });
    expect(codes(positions(store, "2026-09-10"))).toEqual([]);
    store.capture({ ...foreign, version: "0.3.1", fetchedAt: "2026-09-09T01:00:00Z" });
    expect(codes(positions(store, "2026-09-10"))).toEqual(["US1"]);
  });

  test("a complete-empty snapshot removes positions and is still a snapshot", () => {
    const store = new DatedStore();
    store.capture({
      ...SBI,
      fetchedAt: "2026-09-08T01:00:00Z",
      positions: [{ account: "sbi-a", code: "1001", quantity: "10" }],
    });
    const empty = store.capture({ ...SBI, fetchedAt: "2026-09-09T01:00:00Z" });
    expect(codes(positions(store, "2026-09-08"))).toEqual(["1001"]);
    expect(positions(store, "2026-09-09")).toEqual([]);
    expect(snapshots(store, "2026-09-09").filter((row) => row.parser_name === SBI.parser)).toEqual([
      {
        perimeter_source_id: SBI.source,
        parser_name: SBI.parser,
        dataset: SBI.dataset,
        source_id: SBI.source,
        snapshot_artifact_id: empty.artifact,
        captured_at: "2026-09-09T01:00:00.000Z",
      },
    ]);
  });

  test("a position missing from the later snapshot is not held", () => {
    const store = new DatedStore();
    store.capture({
      ...SBI,
      fetchedAt: "2026-09-08T01:00:00Z",
      positions: [
        { account: "sbi-a", code: "1001", quantity: "10", value: 12_000 },
        { account: "sbi-a", code: "2002", quantity: "3", value: 4_500 },
      ],
    });
    store.capture({
      ...SBI,
      fetchedAt: "2026-09-09T01:00:00Z",
      positions: [{ account: "sbi-a", code: "1001", quantity: "12", value: 14_000 }],
    });
    const on8 = positions(store, "2026-09-08");
    expect(codes(on8)).toEqual(["1001", "2002"]);
    const on9 = positions(store, "2026-09-09");
    expect(
      on9.map((row) => [row.security_code, row.quantity_text, row.valuation_coefficient]),
    ).toEqual([["1001", "12", "14000"]]);
  });

  test("an artifact container (Mizuho) is chosen by the same cutoff", () => {
    const store = new DatedStore();
    for (const [fetchedAt, minor] of [
      ["2026-09-08T01:00:00Z", 100],
      ["2026-09-11T01:00:00Z", 200],
    ] as const)
      store.capture({
        ...MIZUHO,
        fetchedAt,
        balances: [{ account: "mz-a", metric: "account_balance", instrument: "JPY", minor }],
        claim: "complete",
      });
    expect(balances(store, "2026-09-10").map((row) => [row.dataset, row.coefficient])).toEqual([
      [MIZUHO.dataset, "100"],
    ]);
    expect(balances(store, "2026-09-11").map((row) => row.coefficient)).toEqual(["200"]);
  });

  test("the excluded aggregates are neither read nor expected", () => {
    const store = new DatedStore();
    store.capture({
      source: "sony-bank",
      dataset: "gross-balance",
      parser: "sony-bank-gross-balance",
      fetchedAt: "2026-09-08T01:00:00Z",
      balances: [{ account: "sony", metric: "gross_asset_balance", instrument: "JPY", minor: 1 }],
    });
    expect(balances(store, "2026-09-10")).toEqual([]);
    expect(snapshots(store, "2026-09-10").map((row) => row.parser_name)).not.toContain(
      "sony-bank-gross-balance",
    );
  });

  test("MoneyForward, an aggregator, is neither read nor expected, though its policy selects", () => {
    // The aggregator restates accounts the direct sources list (ADR 0019,
    // decision 2). Its detail container has a selecting policy row (0091), so
    // the perimeter must leave it out by source, not rely on the policy table.
    const store = new DatedStore();
    store.capture({
      source: "moneyforward-me",
      dataset: "account-detail",
      parser: "moneyforward-detail-balances",
      version: "1.0.3",
      unitKey: "synthetic-connection",
      claim: "complete",
      fetchedAt: "2026-09-08T01:00:00Z",
      balances: [
        {
          account: "moneyforward-me:synthetic-connection",
          metric: "reported_account_value_jpy",
          instrument: "JPY",
          minor: 1_000,
        },
      ],
    });
    store.capture({ ...SMBC, fetchedAt: "2026-09-08T02:00:00Z", balances: [] });
    // The MoneyForward capture is complete and eligible as the current state's.
    expect(
      all<{ n: number }>(
        store,
        `WITH ${snapshotCtes(SNAPSHOT_RELATIONS)} SELECT count(*) AS n FROM current_snapshots WHERE source_id='moneyforward-me'`,
      ),
    ).toEqual([{ n: 1 }]);
    expect(balances(store, "2026-09-10")).toEqual([]);
    const perimeter = snapshots(store, "2026-09-10");
    expect(perimeter.map((row) => row.perimeter_source_id)).not.toContain("moneyforward-me");
    expect(perimeter.map((row) => row.source_id)).not.toContain("moneyforward-me");
    expect(perimeter.map((row) => row.parser_name)).toContain("smbc-direct-balance");
  });
});

describe("identity of a dated row", () => {
  test("a resolved position and an unresolved balance", () => {
    const store = new DatedStore();
    const sbi = store.capture({
      ...SBI,
      fetchedAt: "2026-09-08T01:00:00Z",
      positions: [{ account: "sbi-a", code: "1001", quantity: "10" }],
    });
    store.identify(sbi, SBI.source, "acct-sbi", "identified", ["inst-1001"]);
    const smbc = store.capture({
      ...SMBC,
      fetchedAt: "2026-09-08T01:00:00Z",
      balances: [{ account: "smbc-a", metric: "account_balance", instrument: "JPY", minor: 500 }],
    });
    const unresolved = store.capture({
      ...ST_GEORGE,
      fetchedAt: "2026-09-08T01:00:00Z",
      balances: [{ account: "sg-a", metric: "account_balance", instrument: "AUD", minor: 7 }],
      claim: "complete",
    });
    store.identify(unresolved, ST_GEORGE.source, "acct-sg", "unresolved");
    const [position] = positions(store, "2026-09-10");
    expect(position).toMatchObject({
      identity_recorded: 1,
      account_id: "acct-sbi",
      account_status: "identified",
      instrument_id: "inst-1001",
      instrument_status: "identified",
    });
    const rows = balances(store, "2026-09-10");
    expect(rows.find((row) => row.id === smbc.balances[0])).toMatchObject({
      identity_recorded: 0,
      account_id: null,
      instrument_id: null,
    });
    expect(rows.find((row) => row.id === unresolved.balances[0])).toMatchObject({
      identity_recorded: 1,
      account_id: "acct-sg",
      account_status: "unresolved",
    });
  });
});

describe("dated identity equals current_identity_observations", () => {
  // The keyed identity CTEs restrict the view's candidate runs to the chosen
  // parses; for those parses they must give the view's rows exactly: the
  // latest sealed policy version, never an unsealed run.
  const expected = (store: DatedStore, kind: "position" | "balance", ids: number[]) =>
    all<{
      id: number;
      identity_recorded: number;
      account_id: string | null;
      instrument_id: string | null;
    }>(
      store,
      `SELECT o.id,CASE WHEN io.id IS NULL THEN 0 ELSE 1 END AS identity_recorded,
         am.account_id,im.instrument_id
       FROM ${kind}_observations o
       LEFT JOIN current_identity_observations io ON io.kind='${kind}' AND io.observation_id=o.id
       LEFT JOIN current_account_mappings am ON am.source_account_id=io.source_account_id
       LEFT JOIN identity_instrument_uses u ON u.identity_observation_id=io.id
        AND u.role='${kind === "position" ? "security" : "unit"}'
       LEFT JOIN current_instrument_mappings im ON im.identifier_id=u.identifier_id
       WHERE o.id IN (SELECT value FROM json_each(?)) ORDER BY o.id`,
      JSON.stringify(ids),
    );
  const actual = (rows: (DatedPositionRow | DatedBalanceRow)[]) =>
    [
      ...new Map(
        rows.map((row) => [
          row.id,
          {
            id: row.id,
            identity_recorded: row.identity_recorded,
            account_id: row.account_id,
            instrument_id: row.instrument_id,
          },
        ]),
      ).values(),
    ].sort((a, b) => a.id - b.id);

  test("latest sealed policy version, unsealed and unidentified rows alike", () => {
    const store = new DatedStore();
    const older = store.capture({
      ...SBI,
      fetchedAt: "2026-09-08T01:00:00Z",
      positions: [
        { account: "sbi-a", code: "1001", quantity: "10" },
        { account: "sbi-a", code: "1002", quantity: "5" },
      ],
    });
    store.identify(older, SBI.source, "acct-v1", "identified", ["inst-1001"]);
    store.identify(older, SBI.source, "acct-v2", "provider-local", [undefined, "inst-1002"], {
      policyVersion: 2,
    });
    store.identify(older, SBI.source, "acct-v3", "identified", ["inst-1001"], {
      policyVersion: 3,
      sealed: false,
    });
    const newer = store.capture({
      ...SBI,
      fetchedAt: "2026-09-11T01:00:00Z",
      positions: [{ account: "sbi-a", code: "1003", quantity: "1" }],
    });
    store.identify(newer, SBI.source, "acct-new", "identified", ["inst-1003"]);
    const smbc = store.capture({
      ...SMBC,
      fetchedAt: "2026-09-08T01:00:00Z",
      balances: [{ account: "smbc-a", metric: "account_balance", instrument: "JPY", minor: 500 }],
    });
    store.identify(smbc, SMBC.source, "acct-smbc", "identified", [], { policyVersion: 2 });
    store.capture({
      ...ST_GEORGE,
      fetchedAt: "2026-09-08T01:00:00Z",
      balances: [{ account: "sg-a", metric: "account_balance", instrument: "AUD", minor: 7 }],
      claim: "complete",
    });

    for (const date of ["2026-09-10", "2026-09-30"]) {
      const positionRows = positions(store, date);
      const balanceRows = balances(store, date);
      expect(positionRows.length).toBeGreaterThan(0);
      expect(balanceRows).toHaveLength(2);
      expect(actual(positionRows)).toEqual(
        expected(
          store,
          "position",
          positionRows.map((row) => row.id),
        ),
      );
      expect(actual(balanceRows)).toEqual(
        expected(
          store,
          "balance",
          balanceRows.map((row) => row.id),
        ),
      );
    }
    // The earlier date reads the older capture under its latest sealed policy.
    expect(actual(positions(store, "2026-09-10")).map((row) => row.account_id)).toEqual([
      "acct-v2",
      "acct-v2",
    ]);
  });
});

describe("statements as of the cutoff", () => {
  const statements = (store: DatedStore, date: string, from = "0000-00-00", undated = "") =>
    all<DatedStatementRow>(store, DATED_STATEMENTS_SQL, reportedStateCutoff(date), from, undated);

  test("the newest capture before the cutoff, never a later restatement", () => {
    const store = new DatedStore();
    store.statement({
      card: "card-a",
      period: "2026-09",
      paymentDate: null,
      minor: 1_000,
      fetchedAt: "2026-09-05T01:00:00Z",
    });
    store.statement({
      card: "card-a",
      period: "2026-09",
      paymentDate: "2026-09-26",
      minor: 1_200,
      fetchedAt: "2026-09-12T01:00:00Z",
    });
    expect(
      statements(store, "2026-09-10").map((row) => [row.coefficient, row.payment_date]),
    ).toEqual([["1000", null]]);
    expect(
      statements(store, "2026-09-12").map((row) => [row.coefficient, row.payment_date]),
    ).toEqual([["1200", "2026-09-26"]]);
    expect(statements(store, "2026-09-04")).toEqual([]);
  });

  test("each names its account with the status of the mapping, or neither", () => {
    const store = new DatedStore();
    for (const status of ["identified", "aggregate", "unresolved", null] as const) {
      const capture = store.statement({
        card: `card-${status}`,
        period: "2026-09",
        paymentDate: "2026-09-26",
        minor: 1_000,
        fetchedAt: "2026-09-05T01:00:00Z",
      });
      if (status !== null) store.identify(capture, "vpass", `acct-${status}`, status);
    }
    expect(
      statements(store, "2026-09-10")
        .map((row) => [row.account_id, row.account_status])
        .sort(),
    ).toEqual([
      [null, null],
      ["acct-aggregate", "aggregate"],
      ["acct-identified", "identified"],
      ["acct-unresolved", "unresolved"],
    ]);
  });

  test("with a bound past every capture it is card_statement_facts, unchanged", () => {
    const store = new DatedStore();
    for (const [period, day, paymentDate] of [
      ["2026-07", "05", "2026-07-26"],
      ["2026-08", "05", null],
      ["2026-08", "06", "2026-08-26"],
      ["2026-09", "01", "2026-09-26"],
    ] as const)
      store.statement({
        card: "card-a",
        period,
        paymentDate,
        minor: 900,
        fetchedAt: `2026-09-${day}T01:00:00Z`,
      });
    const dated = statements(store, "9998-12-30").map((row) => row.id);
    const view = (
      store.db
        .query("SELECT id FROM card_statement_facts ORDER BY source_id,source_account,period,id")
        .all() as {
        id: number;
      }[]
    ).map((row) => row.id);
    expect(dated).toEqual(view);
    expect(dated).toHaveLength(3);
  });

  test("the payable window: due on or after ?2, or undated and captured on or after ?3", () => {
    const store = new DatedStore();
    store.statement({
      card: "card-a",
      period: "2026-06",
      paymentDate: "2026-06-26",
      minor: 1,
      fetchedAt: "2026-06-05T01:00:00Z",
    });
    store.statement({
      card: "card-a",
      period: "2026-09",
      paymentDate: "2026-09-26",
      minor: 2,
      fetchedAt: "2026-09-05T01:00:00Z",
    });
    store.statement({
      card: "card-b",
      period: "2026-05",
      paymentDate: null,
      minor: 3,
      fetchedAt: "2026-05-05T01:00:00Z",
    });
    store.statement({
      card: "card-b",
      period: "2026-09",
      paymentDate: null,
      minor: 4,
      fetchedAt: "2026-09-05T01:00:00Z",
    });
    expect(
      statements(store, "2026-09-10", "2026-08-10", "2026-07-27T15:00:00.000Z").map(
        (row) => row.coefficient,
      ),
    ).toEqual(["2", "4"]);
  });
});

describe("statements the payable window leaves out", () => {
  const listed = (store: DatedStore, date: string, from: string, undated: string) =>
    all<DatedStatementRow>(store, DATED_STATEMENTS_SQL, reportedStateCutoff(date), from, undated);
  const counted = (store: DatedStore, date: string, from: string, undated: string) =>
    all<DatedStatementsBeforeWindowRow>(
      store,
      DATED_STATEMENTS_BEFORE_WINDOW_SQL,
      reportedStateCutoff(date),
      from,
      undated,
    );
  const DUE = /^[0-9]{4}-[0-9]{2}-[0-9]{2}$/u;

  test("counted per source, account and reason, and never listed", () => {
    const store = new DatedStore();
    // Due before the window, resolved; due before it, unresolved; undated and
    // captured before the undated bound; one listed of each kind.
    const old = store.statement({
      card: "card-a",
      period: "2026-06",
      paymentDate: "2026-06-26",
      minor: 1,
      fetchedAt: "2026-06-05T01:00:00Z",
    });
    store.identify(old, "vpass", "acct-card", "identified");
    store.statement({
      card: "card-b",
      period: "2026-07",
      paymentDate: "2026-07-26",
      minor: 2,
      fetchedAt: "2026-07-05T01:00:00Z",
    });
    store.statement({
      card: "card-b",
      period: "2026-05",
      paymentDate: null,
      minor: 3,
      fetchedAt: "2026-05-05T01:00:00Z",
    });
    store.statement({
      card: "card-a",
      period: "2026-09",
      paymentDate: "2026-09-26",
      minor: 4,
      fetchedAt: "2026-09-05T01:00:00Z",
    });
    store.statement({
      card: "card-b",
      period: "2026-09",
      paymentDate: null,
      minor: 5,
      fetchedAt: "2026-09-05T01:00:00Z",
    });
    const window = ["2026-09-10", "2026-08-10", "2026-07-27T15:00:00.000Z"] as const;
    expect(listed(store, ...window).map((row) => row.coefficient)).toEqual(["4", "5"]);
    expect(counted(store, ...window)).toEqual([
      {
        source_id: "vpass",
        account_id: null,
        reason_code: "due_before_window",
        statements: 1,
      },
      {
        source_id: "vpass",
        account_id: null,
        reason_code: "undated_captured_before_window",
        statements: 1,
      },
      {
        source_id: "vpass",
        account_id: "acct-card",
        reason_code: "due_before_window",
        statements: 1,
      },
    ]);
    // A window that reaches every statement leaves none out.
    expect(counted(store, "2026-09-10", "0000-00-00", "")).toEqual([]);
  });

  test("on random stores, listed and counted split the statements as of the cutoff exactly", () => {
    // mulberry32: a fixed seed, so a failure replays.
    let seed = 0x5eed;
    const random = (n: number): number => {
      seed = (seed + 0x6d2b79f5) | 0;
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return Math.floor((((t ^ (t >>> 14)) >>> 0) / 4_294_967_296) * n);
    };
    // The bounds the query layer passes (queryDatedState): the first listed
    // due date, and the first listed capture instant of an undated statement.
    const windows = ["2026-09-10", "2026-05-20", "2026-11-01"].map((date) => {
      const cutoff = reportedStateCutoff(date);
      return {
        date,
        cutoff,
        from: payablesFromPaymentDate(date),
        undated: new Date(
          Date.parse(cutoff) - UNDATED_STATEMENT_WINDOW_DAYS * 86_400_000,
        ).toISOString(),
      };
    });
    expect(windows.map(({ from, undated }) => [from, undated])).toEqual([
      ["2026-08-10", "2026-07-27T15:00:00.000Z"],
      ["2026-04-19", "2026-04-05T15:00:00.000Z"],
      ["2026-10-01", "2026-09-17T15:00:00.000Z"],
    ]);
    const dayBefore = (date: string): string =>
      new Date(Date.parse(`${date}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10);
    const shifted = (instant: string, ms: number): string =>
      new Date(Date.parse(instant) + ms).toISOString();
    const seen = { listed: 0, due: 0, undated: 0, resolved: 0 };
    // Statements placed on each boundary of some window, and where each went.
    const edges = {
      dueOnFrom: { listed: 0, counted: 0 },
      dueDayBeforeFrom: { listed: 0, counted: 0 },
      undatedOnBound: { listed: 0, counted: 0 },
      undatedJustBeforeBound: { listed: 0, counted: 0 },
      atCutoff: { listed: 0, counted: 0 },
      justBeforeCutoff: { listed: 0, counted: 0 },
    };
    type Edge = keyof typeof edges;
    const EDGES = Object.keys(edges) as Edge[];
    for (let round = 0; round < 6; round += 1) {
      const store = new DatedStore();
      // Observation id -> the boundary it sits on, and for which date.
      const placed = new Map<number, { edge: Edge; date: string }>();
      for (let index = 0; index < 36; index += 1) {
        const month = String(1 + random(10)).padStart(2, "0");
        const card = `card-${random(4)}`;
        const due = random(4);
        const window = windows[random(windows.length)]!;
        // A third of the statements sit on a boundary of one window.
        const edge: Edge | null = random(3) === 0 ? EDGES[random(EDGES.length)]! : null;
        const paymentDate =
          edge === "dueOnFrom"
            ? window.from
            : edge === "dueDayBeforeFrom"
              ? dayBefore(window.from)
              : edge === "undatedOnBound" || edge === "undatedJustBeforeBound"
                ? null
                : // A readable due date, none, or text that is not one.
                  due === 0
                  ? null
                  : due === 1
                    ? "unknown"
                    : `2026-${month}-26`;
        const fetchedAt =
          edge === "undatedOnBound"
            ? window.undated
            : edge === "undatedJustBeforeBound"
              ? shifted(window.undated, -1)
              : edge === "atCutoff"
                ? window.cutoff
                : edge === "justBeforeCutoff"
                  ? shifted(window.cutoff, -1)
                  : edge === "dueOnFrom" || edge === "dueDayBeforeFrom"
                    ? shifted(window.cutoff, -86_400_000)
                    : `2026-${month}-${String(1 + random(28)).padStart(2, "0")}T0${random(10)}:00:00Z`;
        const capture = store.statement({
          card,
          // A boundary statement has a period of its own, so a later random
          // capture never replaces it as the newest of its statement key.
          period:
            edge === null ? `2026-${month}` : `2025-${String(1 + (index % 12)).padStart(2, "0")}`,
          paymentDate,
          minor: 1 + random(9_000),
          fetchedAt,
        });
        if (edge !== null && !placed.has(capture.balances[0]!))
          placed.set(capture.balances[0]!, { edge, date: window.date });
        if (random(3) > 0) store.identify(capture, "vpass", `acct-${card}`, "identified");
      }
      for (const { date, from, undated } of windows) {
        const every = listed(store, date, "0000-00-00", "");
        const shown = new Set(listed(store, date, from, undated).map((row) => row.id));
        const asOf = new Set(every.map((row) => row.id));
        for (const [id, { edge, date: on }] of placed) {
          if (on !== date || !asOf.has(id)) continue;
          edges[edge][shown.has(id) ? "listed" : "counted"] += 1;
        }
        // A capture at the cutoff is after the date: neither listed nor counted.
        for (const [id, { edge, date: on }] of placed)
          if (on === date && edge === "atCutoff") expect(asOf.has(id)).toBe(false);
        const expected = new Map<string, number>();
        for (const row of every) {
          if (shown.has(row.id)) continue;
          const reason =
            row.payment_date !== null && DUE.test(row.payment_date)
              ? "due_before_window"
              : "undated_captured_before_window";
          const key = JSON.stringify([row.source_id, row.account_id, reason]);
          expected.set(key, (expected.get(key) ?? 0) + 1);
          seen[reason === "due_before_window" ? "due" : "undated"] += 1;
          if (row.account_id !== null) seen.resolved += 1;
        }
        seen.listed += shown.size;
        const rows = counted(store, date, from, undated);
        expect(
          Object.fromEntries(
            rows.map((row) => [
              JSON.stringify([row.source_id, row.account_id, row.reason_code]),
              row.statements,
            ]),
          ),
        ).toEqual(Object.fromEntries(expected));
        expect(shown.size + rows.reduce((total, row) => total + row.statements, 0)).toBe(
          every.length,
        );
      }
    }
    // The rounds exercise every branch, not only an empty split.
    for (const value of Object.values(seen)) expect(value).toBeGreaterThan(0);
    // Each boundary is reached, and falls on its side: a due date on D − 31
    // days and an undated capture on the 45-day bound are listed, a day or a
    // millisecond earlier counted; a capture just before the cutoff is a
    // statement of the date, one at the cutoff is not (checked above).
    expect(edges.dueOnFrom.listed).toBeGreaterThan(0);
    expect(edges.dueOnFrom.counted).toBe(0);
    expect(edges.dueDayBeforeFrom.counted).toBeGreaterThan(0);
    expect(edges.dueDayBeforeFrom.listed).toBe(0);
    expect(edges.undatedOnBound.listed).toBeGreaterThan(0);
    expect(edges.undatedOnBound.counted).toBe(0);
    expect(edges.undatedJustBeforeBound.counted).toBeGreaterThan(0);
    expect(edges.undatedJustBeforeBound.listed).toBe(0);
    expect(edges.justBeforeCutoff.listed).toBeGreaterThan(0);
    expect(edges.atCutoff).toEqual({ listed: 0, counted: 0 });
  });
});

describe("the quantities of dated positions", () => {
  test("each named position with its parse run and decimal-v1 quantity, an unreadable one null-valued", () => {
    const store = new DatedStore();
    const capture = store.capture({
      ...SBI,
      fetchedAt: "2026-09-09T01:00:00Z",
      positions: [
        { account: "sbi-a", code: "1001", quantity: "12" },
        { account: "sbi-a", code: "1002", quantity: "0.25" },
        { account: "sbi-a", code: "1003", quantity: "unreadable" },
      ],
    });
    const [twelve, quarter, unreadable] = capture.positions as [number, number, number];
    const rows = all<DatedPositionQuantityRow>(
      store,
      DATED_POSITION_QUANTITIES_SQL,
      JSON.stringify([...capture.positions].reverse()),
    );
    expect(
      rows.map((row) => [row.id, row.parse_run_id, row.value_status, row.coefficient, row.scale]),
    ).toEqual([
      [twelve, capture.parse, "exact", "12", 0],
      [quarter, capture.parse, "exact", "25", 2],
      [unreadable, capture.parse, "unparsed", null, null],
    ]);
    // An id that is not a position is simply absent.
    expect(all(store, DATED_POSITION_QUANTITIES_SQL, JSON.stringify([999_999]))).toEqual([]);
  });

  test("without table statistics it reaches positions and decimals by primary key only", () => {
    const store = new DatedStore();
    expect(
      store.db
        .query("SELECT count(*) AS n FROM sqlite_master WHERE name LIKE 'sqlite_stat%'")
        .get(),
    ).toEqual({ n: 0 });
    const plan = (
      store.db.query(`EXPLAIN QUERY PLAN ${DATED_POSITION_QUANTITIES_SQL}`).all("[1,2]") as {
        detail: string;
      }[]
    ).map((row) => row.detail);
    expect(plan.some((line) => /^SEARCH po USING INTEGER PRIMARY KEY/u.test(line))).toBe(true);
    expect(
      plan.some((line) =>
        /^SEARCH d USING INDEX sqlite_autoindex_observation_decimal_values_1/u.test(line),
      ),
    ).toBe(true);
    expect(plan.filter((line) => /^SCAN (po|d)\b/u.test(line))).toEqual([]);
  });
});

describe("the fetch units of chosen snapshots", () => {
  test("each named artifact with its unit key, null for a run without units, as the view gives it", () => {
    const store = new DatedStore();
    const unitless = store.capture({
      ...SBI,
      fetchedAt: "2026-09-09T01:00:00Z",
      claim: "complete",
    });
    const unit = store.capture({
      ...SBI,
      fetchedAt: "2026-09-09T02:00:00Z",
      claim: "complete",
      unitKey: "synthetic-unit",
    });
    const ids = [unit.artifact, unitless.artifact];
    const rows = all<DatedSnapshotUnitRow>(store, DATED_SNAPSHOT_UNITS_SQL, JSON.stringify(ids));
    expect(rows).toEqual([
      { id: unitless.artifact, unit_key: null },
      { id: unit.artifact, unit_key: "synthetic-unit" },
    ]);
    // The same unit the snapshot CTEs partition by.
    expect(
      all<{ id: number; fetch_unit_key: string | null }>(
        store,
        "SELECT id,fetch_unit_key FROM observation_fetch_artifacts WHERE id IN (SELECT value FROM json_each(?1)) ORDER BY id",
        JSON.stringify(ids),
      ).map((row) => ({ id: row.id, unit_key: row.fetch_unit_key })),
    ).toEqual(rows);
    expect(all(store, DATED_SNAPSHOT_UNITS_SQL, JSON.stringify([999_999]))).toEqual([]);
  });

  test("without table statistics it reaches artifacts and units by primary key only", () => {
    const store = new DatedStore();
    expect(
      store.db
        .query("SELECT count(*) AS n FROM sqlite_master WHERE name LIKE 'sqlite_stat%'")
        .get(),
    ).toEqual({ n: 0 });
    const plan = (
      store.db.query(`EXPLAIN QUERY PLAN ${DATED_SNAPSHOT_UNITS_SQL}`).all("[1,2]") as {
        detail: string;
      }[]
    ).map((row) => row.detail);
    expect(plan.some((line) => /^SEARCH a USING INTEGER PRIMARY KEY/u.test(line))).toBe(true);
    expect(plan.some((line) => /^SEARCH u USING INTEGER PRIMARY KEY/u.test(line))).toBe(true);
    expect(plan.filter((line) => /^SCAN (a|u)\b/u.test(line))).toEqual([]);
  });
});

describe("scheduled payments as of the cutoff", () => {
  const scheduled = (store: DatedStore, date: string) =>
    all<DatedScheduledPaymentRow>(store, DATED_SCHEDULED_PAYMENTS_SQL, reportedStateCutoff(date));
  const row = { usageDate: "2026-08-03", dueDate: "2026-10-10", asOf: "2026-09-05" };

  test("per fetch unit, the newest run's published pages before the cutoff, each row as stored", () => {
    const store = new DatedStore();
    store.scheduledPage({
      fetchedAt: "2026-09-01T12:00:00Z",
      payments: [{ ...row, amount: "100" }],
    });
    const newest = store.scheduledPage({
      fetchedAt: "2026-09-05T12:00:00Z",
      payments: [
        { ...row, dueDate: "2026-11-10", amount: "-30" },
        { ...row, amount: "4500" },
      ],
    });
    // Captured after the end of 2026-09-10 in Tokyo: not as of that date.
    const late = store.scheduledPage({ fetchedAt: "2026-09-10T15:00:00Z", payments: [] });
    // Another connection is its own unit, with a page that listed none.
    const other = store.scheduledPage({ fetchedAt: "2026-09-02T12:00:00Z", connection: "conn-2" });
    const rows = scheduled(store, "2026-09-10");
    expect(rows).toEqual([
      {
        artifact_id: newest.artifact,
        source_id: "myjcb",
        fetched_at: "2026-09-05T12:00:00.000Z",
        parse_run_id: newest.parse,
        id: newest.payments[1]!,
        source_account: "myjcb:conn-1:root",
        schedule_kind: "card-skip-payment",
        usage_date: "2026-08-03",
        due_date: "2026-10-10",
        amount_text: "4500",
        amount_scale: 0,
        currency: "JPY",
        counterparty: "Synthetic merchant 1",
        as_of: "2026-09-05",
      },
      expect.objectContaining({
        artifact_id: newest.artifact,
        id: newest.payments[0]!,
        amount_text: "-30",
      }),
      // The empty page is listed as itself, never dropped.
      {
        artifact_id: other.artifact,
        source_id: "myjcb",
        fetched_at: "2026-09-02T12:00:00.000Z",
        parse_run_id: other.parse,
        id: null,
        source_account: null,
        schedule_kind: null,
        usage_date: null,
        due_date: null,
        amount_text: null,
        amount_scale: null,
        currency: null,
        counterparty: null,
        as_of: null,
      },
    ]);
    // On the next day the later empty page is the capture: it listed none.
    expect(scheduled(store, "2026-09-11").map((entry) => [entry.artifact_id, entry.id])).toEqual([
      [late.artifact, null],
      [other.artifact, null],
    ]);
    // Before any capture there is nothing.
    expect(scheduled(store, "2026-08-31")).toEqual([]);
  });

  test("an unpublished newer page leaves the older published run current; one run's two pages are both listed", () => {
    const store = new DatedStore();
    const older = store.scheduledPage({
      fetchedAt: "2026-09-01T12:00:00Z",
      payments: [{ ...row, amount: "100" }],
    });
    const second = store.scheduledPage({
      fetchedAt: "2026-09-01T12:00:01Z",
      position: 9,
      run: { run: older.run, unit: older.unit },
    });
    store.scheduledPage({
      fetchedAt: "2026-09-03T12:00:00Z",
      payments: [{ ...row, amount: "999" }],
      published: false,
    });
    expect(
      scheduled(store, "2026-09-10").map((entry) => [entry.artifact_id, entry.amount_text]),
    ).toEqual([
      [older.artifact, "100"],
      [second.artifact, null],
    ]);
  });

  test("without table statistics it reaches artifacts by primary key and rows by their parse run", () => {
    const store = new DatedStore();
    expect(
      store.db
        .query("SELECT count(*) AS n FROM sqlite_master WHERE name LIKE 'sqlite_stat%'")
        .get(),
    ).toEqual({ n: 0 });
    const plan = (
      store.db
        .query(`EXPLAIN QUERY PLAN ${DATED_SCHEDULED_PAYMENTS_SQL}`)
        .all(reportedStateCutoff("2026-09-10")) as { detail: string }[]
    ).map((entry) => entry.detail);
    expect(
      plan.some((line) => /^SEARCH s USING INDEX idx_sched_pay_obs_parse_run/u.test(line)),
    ).toBe(true);
    expect(plan.some((line) => /^SEARCH a USING INTEGER PRIMARY KEY/u.test(line))).toBe(true);
    // Of the stored tables, only the publication pointers are scanned (filtered
    // by parser name); the rows are never scanned. (The view's correlated
    // `collector_error` probe scans artifacts here only because this stub has
    // no `idx_fetch_artifacts_run_role`, and the status it feeds is not read.)
    expect(plan.filter((line) => /^SCAN (s|pub|u|seal|t)\b/u.test(line))).toEqual(["SCAN pub"]);
  });
});

describe("which containers hold positions", () => {
  // Structural over the registry: every parser the registry lists, the
  // module that defines it (as the digest generator resolves it) and that
  // module's whole local import closure, so a position built in a helper
  // module is found, and two parsers in one module are each checked. The
  // limit: within the closure the test looks for an object literal stating
  // `kind: "position"`; a kind computed at run time would not be seen, and a
  // module shared by parsers marks each of them (which fails loudly here
  // rather than slipping).
  const RELATIVE_IMPORT = /(?:^|[\s;])(?:import|export)\b[^;]*?from\s*"(\.[^"]*)"/gu;
  const EMITS_POSITION = /kind:\s*"position"\s*,/u;
  function closure(entry: URL, seen = new Map<string, string>()): Map<string, string> {
    if (seen.has(entry.href)) return seen;
    let text: string;
    try {
      text = readFileSync(entry, "utf8");
    } catch {
      return seen; // an extension-less or directory specifier names no file here
    }
    seen.set(entry.href, text);
    for (const match of text.matchAll(RELATIVE_IMPORT)) closure(new URL(match[1]!, entry), seen);
    return seen;
  }

  test("exactly the registered parsers whose code emits a position observation", async () => {
    const modules = await parserModules();
    const emitting: string[] = [];
    for (const parser of PARSERS) {
      const entry = modules.get(parser.name);
      if (entry === undefined) throw new Error(`${parser.name} has no defining module`);
      const texts = [...closure(entry.module).values()];
      if (texts.some((text) => EMITS_POSITION.test(text))) emitting.push(parser.name);
    }
    expect(PARSERS.length).toBeGreaterThan(20);
    // A container whose parser refuses every position-bearing body still
    // holds positions: a refused capture is holdings the date cannot include,
    // never an empty book. Such a parser emits no position and is named here.
    // sbi-vc-position-summary 0.3.0 refuses a non-empty summary (issue 1601).
    const refusingPositions = ["sbi-vc-position-summary"];
    for (const name of refusingPositions) expect(emitting).not.toContain(name);
    expect([...emitting, ...refusingPositions].sort()).toEqual(
      [...DATED_POSITION_CONTAINER_PARSERS].sort(),
    );
  });
});
