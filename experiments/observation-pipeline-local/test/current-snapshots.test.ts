import { afterEach, describe, expect, test } from "bun:test";
import {
  insertFetchRun,
  insertObservation,
  insertParseRun,
  listArtifacts,
  publishParseRun,
  upsertSource,
  type Store,
} from "../src/store.ts";
import {
  currentPositions,
  currentTransactions,
  currentValuations,
  latestBalances,
  positionsWithValuations,
} from "../src/queries.ts";
import {
  COVERAGE_SNAPSHOT_POLICY,
  FOREIGN_POSITION_SNAPSHOT_VERSION,
  LEGACY_SNAPSHOT_POLICY,
  SNAPSHOT_DATASETS,
} from "../../../packages/parsers/src/snapshot-query.ts";
import { PARSERS } from "../../../packages/parsers/src/parsers/registry.ts";
import { sbiForeignCashBalances } from "../../../packages/parsers/src/parsers/sbi-foreign-cash-balances.ts";
import { sbiForeignCashPositions } from "../../../packages/parsers/src/parsers/sbi-foreign-cash-positions.ts";
import type {
  Observation,
  Parser,
  TransactionObservation,
} from "../../../packages/parsers/src/types.ts";
import {
  activatePolicy,
  activateUnitScope,
  balance,
  closeStores,
  count,
  currentText,
  database,
  EXPLICIT_COVERAGE,
  REPLACING_EMPTY_COVERAGE,
  facts,
  position,
  snapshot,
  type Snapshot,
  valuation,
} from "./snapshot-fixture.ts";

afterEach(closeStores);

describe("complete container snapshots", () => {
  test("the foreign snapshot version tracks the registered pagination-validating parser", () => {
    expect(PARSERS.find((parser) => parser.name === "sbi-foreign-cash-positions")?.version).toBe(
      FOREIGN_POSITION_SNAPSHOT_VERSION,
    );
  });

  test("legacy foreign position success cannot survive a rejected pagination reparse", () => {
    const store = database();
    const base = { parser: "sbi-foreign-cash-positions", dataset: "foreign-cash-positions" };
    const legacy = snapshot(store, {
      ...base,
      parserVersion: "0.2.0",
      observations: [position("OLD")],
    });
    expect(currentPositions(store)).toEqual([]);
    insertParseRun(store, {
      artifactId: legacy.artifactId,
      parserName: base.parser,
      parserVersion: FOREIGN_POSITION_SNAPSHOT_VERSION,
      parsedAt: "2026-09-02T00:00:00.000Z",
      status: "error",
      warnings: [],
    });
    expect(currentPositions(store)).toEqual([]);
    snapshot(store, { ...base, observations: [position("NEW")] });
    expect(currentPositions(store).map((row) => row.security_code)).toEqual(["NEW"]);
    expect(store.db.query("SELECT COUNT(*) AS n FROM position_observations").get()).toEqual({
      n: 2,
    });
  });

  test("complete foreign snapshots with exact text and extra fields replace older rows", () => {
    const store = database();
    const cases = [
      {
        parser: sbiForeignCashPositions,
        dataset: "foreign-cash-positions",
        old: [position("OLD")],
        body: {
          listSecuritiesBalances: {
            page: { hasNextPage: false, pageNum: 1, pageSize: 999 },
            securitiesBalances: [
              {
                securities: { securitiesCode: "NEW" },
                securitiesQuantity: "1",
                currencyCode: "USD",
                evaluationProfitLoss: { evaluationAmount: "1.5" },
              },
            ],
          },
        },
      },
      {
        parser: sbiForeignCashBalances,
        dataset: "foreign-cash-balances",
        old: [balance("OLD")],
        body: {
          listForeignScheduleCashBalances: {
            foreignCashBalances: [
              {
                currencyCashBalances: [
                  {
                    currencyCode: "USD",
                    foreignScheduleCashBalances: [
                      { daysLater: 0, keepCash: "1.001", totalBalance: "2" },
                    ],
                  },
                ],
              },
            ],
          },
        },
      },
    ];
    for (const entry of cases) {
      snapshot(store, {
        parser: entry.parser.name,
        dataset: entry.dataset,
        observations: entry.old,
      });
      const meta = listArtifacts(store).at(-1)!;
      const parsed = entry.parser.parse(new TextEncoder().encode(JSON.stringify(entry.body)), meta);
      expect(parsed.warnings.length).toBeGreaterThan(0);
      snapshot(store, {
        parser: entry.parser.name,
        dataset: entry.dataset,
        observations: parsed.observations,
        warnings: parsed.warnings,
      });
    }
    expect(currentPositions(store).map((row) => row.security_code)).toEqual(["NEW"]);
    expect(currentValuations(store).map((row) => row.amount_text)).toEqual(["1.5"]);
    expect(latestBalances(store).map((row) => row.amount_text)).toEqual(["1.001"]);
  });

  for (const [parser, dataset] of SNAPSHOT_DATASETS.filter(
    ([name]) => !EXPLICIT_COVERAGE.has(name) && !REPLACING_EMPTY_COVERAGE.has(name),
  )) {
    test(`${parser}: repeated, removed instrument/account, and empty snapshots replace old rows`, () => {
      const store = database();
      const old = facts(parser, "OLD");
      snapshot(store, { parser, dataset, observations: old });
      snapshot(store, { parser, dataset, observations: facts(parser, "NEW") });
      expect(count(store)).toBe(old.length);
      expect(currentText(store)).not.toContain("OLD");
      snapshot(store, { parser, dataset, observations: [] });
      expect(count(store)).toBe(0);
      // Historical evidence was never deleted.
      expect(store.db.query("SELECT COUNT(*) AS n FROM parse_runs").get()).toEqual({ n: 3 });
    });
  }

  test("SMBC AUD requires its exact coverage version and retains prior membership through refused or empty captures", () => {
    const store = database();
    const base = {
      parser: "smbc-foreign-ordinary-balance",
      dataset: "foreign-ordinary-aud-balance",
      source: "smbc-bank",
      unit: "foreign-ordinary-aud-balance",
    };
    snapshot(store, {
      ...base,
      observations: [{ ...balance("AUD"), amountMinor: 100 }],
      coverage: {},
    });
    const old = latestBalances(store);
    expect(old).toHaveLength(1);
    snapshot(store, {
      ...base,
      observations: [{ ...balance("AUD"), amountMinor: 200 }],
      coverage: {},
    });
    const current = latestBalances(store);
    expect(current).toHaveLength(1);
    expect(current).not.toEqual(old);
    const refused: Partial<Snapshot>[] = [
      {},
      { observations: [], coverage: {} },
      { status: "partial", unitOutcome: "success", coverage: {} },
      { status: "failed", unitOutcome: "success", coverage: {} },
      {
        observations: [],
        coverage: { completeness: "unknown", membershipComplete: false, absenceMeaning: "unknown" },
      },
      {
        coverage: {
          completeness: "partial",
          membershipComplete: false,
          failureCause: "row_unreadable",
        },
      },
      { parserVersion: "0.1.1", coverage: {} },
    ];
    for (const refusal of refused) {
      snapshot(store, {
        ...base,
        observations: [{ ...balance("AUD"), amountMinor: 300 }],
        ...refusal,
      });
      expect(latestBalances(store)).toEqual(current);
    }
    expect(store.db.query("SELECT COUNT(*) AS n FROM parse_runs").get()).toEqual({
      n: refused.length + 2,
    });
  });

  test("St.George requires a coverage claim and retains previous membership on an unverified empty portfolio", () => {
    const store = database();
    const base = { parser: "st-george-balances", dataset: "account-snapshot", source: "st-george" };
    snapshot(store, { ...base, observations: [balance("CLAIMLESS")] });
    expect(latestBalances(store)).toHaveLength(0);
    snapshot(store, { ...base, observations: [balance("OLD")], coverage: {} });
    snapshot(store, { ...base, observations: [balance("NEW")], coverage: {} });
    expect(latestBalances(store).map((row) => row.instrument)).toEqual(["NEW"]);
    // The production policy deliberately does not erase balances from a zero-account
    // projection: the observed bank contract has no verified empty portfolio layout.
    snapshot(store, { ...base, observations: [], coverage: {} });
    expect(latestBalances(store).map((row) => row.instrument)).toEqual(["NEW"]);
    expect(store.db.query("SELECT COUNT(*) AS n FROM parse_runs").get()).toEqual({ n: 4 });
  });
  test("MoneyForward observed measures require complete coverage and retain membership on an unavailable capture", () => {
    const store = database();
    const base = {
      parser: "moneyforward-detail-balances",
      dataset: "account-detail",
      source: "moneyforward-me",
    };
    snapshot(store, { ...base, observations: [balance("CLAIMLESS")] });
    expect(latestBalances(store)).toEqual([]);
    snapshot(store, { ...base, observations: [balance("OLD")], coverage: {} });
    snapshot(store, { ...base, observations: [balance("NEW")], coverage: {} });
    expect(latestBalances(store).map((row) => row.instrument)).toEqual(["NEW"]);
    snapshot(store, {
      ...base,
      observations: [],
      coverage: { completeness: "partial", membershipComplete: false },
    });
    expect(latestBalances(store).map((row) => row.instrument)).toEqual(["NEW"]);
    snapshot(store, { ...base, observations: [], coverage: {} });
    expect(latestBalances(store).map((row) => row.instrument)).toEqual(["NEW"]);
  });

  test("the SBI Shinsei exchange-rate board requires a claim and an empty board never replaces one", () => {
    const store = database();
    const base = {
      parser: "sbi-shinsei-exchange-rate",
      dataset: "exchange-rate",
      source: "sbi-shinsei-bank",
    };
    snapshot(store, { ...base, observations: [valuation("CLAIMLESS")] });
    expect(currentValuations(store)).toHaveLength(0);
    snapshot(store, { ...base, observations: [valuation("OLD")], coverage: {} });
    snapshot(store, { ...base, observations: [valuation("NEW")], coverage: {} });
    expect(currentValuations(store).map((row) => row.subject)).toEqual(["NEW"]);
    // The parser refuses an empty board; the policy keeps the last board even
    // if an empty claimed one ever reached it.
    snapshot(store, { ...base, observations: [], coverage: {} });
    expect(currentValuations(store).map((row) => row.subject)).toEqual(["NEW"]);
  });

  test("a newer unit must finish every artifact parse before replacing the old complete snapshot", () => {
    const store = database();
    const base = { parser: "sbi-vc-position-summary", dataset: "position-summary" };
    snapshot(store, { ...base, observations: [position("OLD")] });
    const incomplete = snapshot(store, { ...base, observations: [position("NEW")] });
    const missing = snapshot(store, {
      ...base,
      runId: incomplete.runId,
      parseStatus: "missing",
      observations: [],
    });
    expect(currentPositions(store).map((row) => row.security_code)).toEqual(["OLD"]);
    insertParseRun(store, {
      artifactId: missing.artifactId,
      parserName: base.parser,
      parserVersion: "0.1.0",
      parsedAt: "2026-09-01T00:00:00.000Z",
      status: "error",
      warnings: [],
    });
    expect(currentPositions(store).map((row) => row.security_code)).toEqual(["OLD"]);
    const completed = insertParseRun(store, {
      artifactId: missing.artifactId,
      parserName: base.parser,
      parserVersion: "0.1.0",
      parsedAt: "2026-09-01T00:00:00.000Z",
      status: "ok",
      warnings: [],
    });
    publishParseRun(store, missing.artifactId, base.parser, completed);
    expect(currentPositions(store).map((row) => row.security_code)).toEqual(["NEW"]);
  });

  test("parse errors, warned tolerant containers, and failed/partial parents cannot clear balances", () => {
    const store = database();
    const base = { parser: "sbi-foreign-cash-balances", dataset: "foreign-cash-balances" };
    snapshot(store, { ...base, observations: [balance()] });
    snapshot(store, { ...base, parseStatus: "error", observations: [] });
    snapshot(store, { ...base, warnings: ["unreadable container"], observations: [] });
    snapshot(store, { ...base, status: "partial", observations: [] });
    snapshot(store, { ...base, status: "failed", observations: [] });
    const inconsistent = snapshot(store, { ...base, status: "partial", observations: [] });
    store.db.query("UPDATE fetch_runs SET status = 'success' WHERE id = ?").run(inconsistent.runId);
    expect(latestBalances(store)).toHaveLength(1);
  });

  test("fetch time wins over backfill order, and equal times use append-only artifact order", () => {
    const store = database();
    const base = { parser: "sbi-vc-position-summary", dataset: "position-summary" };
    snapshot(store, { ...base, time: "2026-09-02T00:00:00.000Z", observations: [position("NEW")] });
    snapshot(store, { ...base, observations: [position("OLD")] });
    expect(currentPositions(store).map((row) => row.security_code)).toEqual(["NEW"]);
    snapshot(store, { ...base, time: "2026-09-02T00:00:00.000Z", observations: [] });
    expect(currentPositions(store)).toEqual([]);
  });

  test("source, parser, and fetch units remain independent while removed accounts disappear", () => {
    const store = database();
    const base = { parser: "sbi-vc-cash-balances", dataset: "cash-balances" };
    snapshot(store, {
      ...base,
      source: "one",
      unit: "a",
      observations: [balance(), balance("USD", "closed")],
    });
    snapshot(store, { ...base, source: "one", unit: "b", observations: [balance()] });
    snapshot(store, { ...base, source: "two", unit: "a", observations: [balance()] });
    snapshot(store, {
      parser: "sbi-vc-account-margin",
      dataset: "account-margin",
      source: "one",
      unit: "a",
      observations: [balance()],
    });
    snapshot(store, { ...base, source: "one", unit: "a", observations: [balance()] });
    expect(latestBalances(store)).toHaveLength(4);
    expect(latestBalances(store).some((row) => row.source_account === "closed")).toBe(false);
  });
});

// Contract v2 selection (design review D01, PR-07): under coverage-v1 the
// stored claim decides membership; warning text is not read at all.
describe("coverage-v1 policy", () => {
  const FOREIGN = { parser: "sbi-foreign-cash-balances", dataset: "foreign-cash-balances" };
  const body = {
    listForeignScheduleCashBalances: {
      foreignCashBalances: [
        {
          currencyCashBalances: [
            {
              currencyCode: "USD",
              foreignScheduleCashBalances: [{ daysLater: 0, keepCash: "1.001", totalBalance: "2" }],
            },
          ],
        },
      ],
    },
  };
  /** The real parser with every warning reworded, as a translation would. */
  const reworded: Parser = {
    ...sbiForeignCashBalances,
    parse: (bytes, artifact) => {
      const result = sbiForeignCashBalances.parse(bytes, artifact);
      return {
        ...result,
        warnings: result.warnings.map((text, index) => `警告 ${index}: 表現変更`),
      };
    },
  };
  function parseInto(store: Store, parser: Parser, old: Observation[]) {
    snapshot(store, { ...FOREIGN, observations: old, coverage: {} });
    const meta = listArtifacts(store).at(-1)!;
    const parsed = parser.parse(new TextEncoder().encode(JSON.stringify(body)), meta);
    expect(parsed.warnings).toHaveLength(2);
    const result = snapshot(store, {
      ...FOREIGN,
      observations: parsed.observations,
      warnings: parsed.warnings,
      issues: parsed.issues!,
      coverage: parsed.coverage![0]!,
    });
    return { ...result, parsed };
  }

  test("changing warning text does not change the selected snapshot", () => {
    const original = database();
    const translated = database();
    activatePolicy(original, FOREIGN.parser, COVERAGE_SNAPSHOT_POLICY);
    activatePolicy(translated, FOREIGN.parser, COVERAGE_SNAPSHOT_POLICY);
    const a = parseInto(original, sbiForeignCashBalances, [balance("OLD")]);
    const b = parseInto(translated, reworded, [balance("OLD")]);
    expect(a.parsed.warnings).not.toEqual(b.parsed.warnings);
    expect(a.parsed.coverage).toEqual(b.parsed.coverage);
    expect(latestBalances(original)).toEqual(latestBalances(translated));
    expect(latestBalances(original).map((row) => row.amount_text)).toEqual(["1.001"]);
  });

  test("the legacy adapter, by contrast, is changed by the same rewording", () => {
    const translated = database();
    activatePolicy(translated, FOREIGN.parser, LEGACY_SNAPSHOT_POLICY);
    parseInto(translated, reworded, [balance("OLD")]);
    expect(latestBalances(translated).map((row) => row.instrument)).toEqual(["OLD"]);
  });

  test("a complete-empty claim supersedes; partial-empty, unknown and claimless parses do not", () => {
    const store = database();
    activatePolicy(store, FOREIGN.parser, COVERAGE_SNAPSHOT_POLICY);
    snapshot(store, { ...FOREIGN, observations: [balance("OLD")], coverage: {} });
    const old = () => latestBalances(store).map((row) => row.instrument);
    expect(old()).toEqual(["OLD"]);
    // Pages missing: zero readable rows, membership incomplete.
    snapshot(store, {
      ...FOREIGN,
      observations: [],
      coverage: {
        completeness: "partial",
        membershipComplete: false,
        failureCause: "container_unreadable",
        absenceMeaning: "not-observed",
      },
    });
    expect(old()).toEqual(["OLD"]);
    // The scope of the container is not known.
    snapshot(store, {
      ...FOREIGN,
      observations: [],
      coverage: { completeness: "unknown", membershipComplete: false, absenceMeaning: "unknown" },
    });
    expect(old()).toEqual(["OLD"]);
    // A claim about some other scope says nothing about this dataset.
    snapshot(store, { ...FOREIGN, observations: [], coverage: { scopeKey: "elsewhere/other" } });
    expect(old()).toEqual(["OLD"]);
    // A parse with no claim at all (a legacy parser) is never adopted under coverage-v1.
    snapshot(store, { ...FOREIGN, observations: [balance("LEGACY")] });
    expect(old()).toEqual(["OLD"]);
    // A complete container observed to be empty replaces the previous holdings.
    snapshot(store, { ...FOREIGN, observations: [], coverage: {} });
    expect(old()).toEqual([]);
    expect(store.db.query("SELECT COUNT(*) AS n FROM parse_runs").get()).toEqual({ n: 6 });
  });

  test("a policy row may keep the previous snapshot on a complete-empty claim", () => {
    const store = database();
    activatePolicy(store, FOREIGN.parser, COVERAGE_SNAPSHOT_POLICY);
    store.db
      .query(
        "UPDATE dataset_snapshot_policies SET replaces_previous_on_complete_empty = 0 WHERE parser_name = ?",
      )
      .run(FOREIGN.parser);
    snapshot(store, { ...FOREIGN, observations: [balance("OLD")], coverage: {} });
    snapshot(store, { ...FOREIGN, observations: [], coverage: {} });
    expect(latestBalances(store).map((row) => row.instrument)).toEqual(["OLD"]);
    snapshot(store, { ...FOREIGN, observations: [balance("NEW")], coverage: {} });
    expect(latestBalances(store).map((row) => row.instrument)).toEqual(["NEW"]);
  });

  test("a warning with membership impact hides its own rows but never the older complete snapshot", () => {
    const store = database();
    activatePolicy(store, FOREIGN.parser, COVERAGE_SNAPSHOT_POLICY);
    snapshot(store, { ...FOREIGN, observations: [balance("OLD")], coverage: {} });
    snapshot(store, {
      ...FOREIGN,
      observations: [balance("PARTIAL")],
      warnings: ["json:$.x: fields not modelled as metrics were kept only in extra: y"],
      coverage: {
        completeness: "partial",
        membershipComplete: false,
        failureCause: "row_unreadable",
      },
    });
    expect(latestBalances(store).map((row) => row.instrument)).toEqual(["OLD"]);
  });

  for (const [parser, dataset] of SNAPSHOT_DATASETS.filter(
    ([name]) => !EXPLICIT_COVERAGE.has(name),
  )) {
    test(`${parser}: repeated, removed and empty claimed snapshots replace old rows under coverage-v1`, () => {
      const store = database();
      activatePolicy(store, parser, COVERAGE_SNAPSHOT_POLICY);
      const old = facts(parser, "OLD");
      snapshot(store, { parser, dataset, observations: old, coverage: {} });
      snapshot(store, { parser, dataset, observations: facts(parser, "NEW"), coverage: {} });
      expect(count(store)).toBe(old.length);
      expect(currentText(store)).not.toContain("OLD");
      snapshot(store, { parser, dataset, observations: [], coverage: {} });
      expect(count(store)).toBe(0);
      expect(store.db.query("SELECT COUNT(*) AS n FROM parse_coverage_claims").get()).toEqual({
        n: 3,
      });
    });
  }
});

describe("position valuation membership", () => {
  test("a new position never inherits another snapshot's valuation and exposes no internal identity", () => {
    const store = database();
    const base = { parser: "sbi-foreign-cash-positions", dataset: "foreign-cash-positions" };
    const own = { ...valuation(), rawLocator: "json:$.rows[0].evaluationProfitLoss" };
    snapshot(store, { ...base, observations: [position(), own] });
    snapshot(store, { ...base, observations: [position()] });
    const result = positionsWithValuations(store);
    expect(result).toHaveLength(1);
    expect(result[0]?.valuations).toEqual([]);
    expect(JSON.stringify(result)).not.toContain("parse_run_id");
    expect(JSON.stringify(result)).not.toContain("fetch_run_id");
  });

  test("equal security codes in different foreign markets attach only their own provider row", () => {
    const store = database();
    snapshot(store, {
      parser: "sbi-foreign-cash-positions",
      dataset: "foreign-cash-positions",
      observations: [
        position(),
        { ...position(), market: "XOTHER", rawLocator: "json:$.rows[1]" },
        { ...valuation(), rawLocator: "json:$.rows[0].evaluationProfitLoss" },
        { ...valuation(), currency: "USD", rawLocator: "json:$.rows[1].evaluationProfitLoss" },
      ],
    });
    expect(
      positionsWithValuations(store).map((row) => row.valuations.map((value) => value.currency)),
    ).toEqual([["JPY"], ["USD"]]);
  });

  test("domestic fixed-width locators keep equal codes in separate market records", () => {
    const store = database();
    snapshot(store, {
      parser: "sbi-domestic-cash-positions",
      dataset: "domestic-cash-positions",
      observations: [
        { ...position(), rawLocator: "mts-shift-jis:payload-byte=34,width=423" },
        { ...position(), market: "XOTHER", rawLocator: "mts-shift-jis:payload-byte=457,width=423" },
        { ...valuation(), rawLocator: "mts-shift-jis:payload-byte=125,width=16" },
        { ...valuation(), currency: "USD", rawLocator: "mts-shift-jis:payload-byte=548,width=16" },
      ],
    });
    expect(
      positionsWithValuations(store).map((row) => row.valuations.map((value) => value.currency)),
    ).toEqual([["JPY"], ["USD"]]);
  });
});

const EVENT_PARSERS = [
  "mobile-suica-sf-history",
  "sbi-vc-cashflows",
  "sbi-yen-detail-history",
  "sbi-foreign-trade-records",
  "sbi-domestic-trade-records",
] as const;
const event = (externalId?: string): TransactionObservation => ({
  kind: "transaction",
  sourceAccount: "synthetic-account",
  amountMinor: 1,
  currency: "JPY",
  ...(externalId === undefined ? {} : { externalId }),
  rawLocator: "json:$.rows[0]",
  extra: {},
});
describe("history event identity", () => {
  for (const parser of EVENT_PARSERS) {
    test(`${parser}: replay collapses but occurrences and absent IDs survive`, () => {
      const store = database();
      const observations = [event("fingerprint:1"), event("fingerprint:2"), event()];
      snapshot(store, { parser, dataset: "history", observations });
      snapshot(store, { parser, dataset: "history", observations });
      expect(currentTransactions(store)).toHaveLength(4);
      snapshot(store, { parser, dataset: "history", observations: [] });
      expect(currentTransactions(store)).toHaveLength(4);
    });
  }
  test("event families, sources and accounts cannot collapse one another's IDs", () => {
    const store = database();
    for (const parser of ["sbi-vc-executions", "sbi-vc-cashflows"]) {
      snapshot(store, { parser, dataset: "history", observations: [event("same")] });
      snapshot(store, {
        parser,
        dataset: "history",
        source: "another-source",
        observations: [event("same")],
      });
      snapshot(store, {
        parser,
        dataset: "history",
        observations: [{ ...event("same"), sourceAccount: "another-account" }],
      });
    }
    expect(currentTransactions(store)).toHaveLength(6);
  });
});

// D13 / PR-14: unit-scoped partial-run eligibility (`unit-independent-v1`).
// The dataset here is a synthetic stand-in for a per-card source; the
// independence argument for the real dataset (MyJCB) is in
// docs/parser-coverage.md. What these cases fix is the machinery: an
// independent unit's failure must not stop a proven sibling, a gap inside one
// unit must still stop adoption, and setting the policy row back to `run` must
// reproduce today's behaviour exactly.
describe("unit-scoped eligibility", () => {
  // The policy row's declared owner source is a join key for eligibility (it
  // is not one for snapshot selection), so the fixture uses the seeded row's
  // own source id rather than the generic synthetic one.
  const SOURCE = "smbc-bank";
  const CARDS = { parser: "smbc-direct-balance", dataset: "balance-normalized", source: SOURCE };
  const instruments = (store: Store) =>
    latestBalances(store)
      .map((row) => row.instrument)
      .sort();

  function synthetic(store: Store): void {
    upsertSource(store, { id: SOURCE, provider: "Synthetic", ingestion: "collector-r2" });
  }

  /** One partial run: some unit of it failed, so the run is not a clean success. */
  function partialRun(store: Store, label: string): number {
    synthetic(store);
    return insertFetchRun(store, {
      sourceId: SOURCE,
      externalRunId: `partial-${label}`,
      tool: "synthetic-query-test",
      startedAt: "2026-09-05T00:00:00.000Z",
      completedAt: "2026-09-05T00:00:00.000Z",
      status: "partial",
      failureCount: 1,
    });
  }

  test("a failed card does not stop the proven card, and the failed card never adopts", () => {
    const store = database();
    synthetic(store);
    // Yesterday: both cards captured by a clean run.
    for (const card of ["card-a", "card-b"])
      snapshot(store, {
        ...CARDS,
        unit: card,
        unitOutcome: "success",
        time: "2026-09-01T00:00:00.000Z",
        observations: [balance(`OLD-${card}`, card)],
        coverage: {},
      });
    expect(instruments(store)).toEqual(["OLD-card-a", "OLD-card-b"]);

    // Today: one run, card A succeeded, card B failed. Both cards produced a
    // complete parse of what they captured; only card A's unit is proven.
    const runId = partialRun(store, "one");
    snapshot(store, {
      ...CARDS,
      runId,
      unit: "card-a",
      unitOutcome: "success",
      time: "2026-09-05T00:00:00.000Z",
      observations: [balance("NEW-card-a", "card-a")],
      coverage: {},
    });
    snapshot(store, {
      ...CARDS,
      runId,
      unit: "card-b",
      unitOutcome: "failed",
      time: "2026-09-05T00:00:00.000Z",
      observations: [balance("NEW-card-b", "card-b")],
      coverage: {},
    });

    // Run scope (today's default): the partial run changes nothing at all.
    expect(instruments(store)).toEqual(["OLD-card-a", "OLD-card-b"]);

    activateUnitScope(store, CARDS.parser, "unit");
    expect(instruments(store)).toEqual(["NEW-card-a", "OLD-card-b"]);

    // Rollback: back on the `run` scope the same store behaves exactly as it
    // did before the policy row was flipped.
    activateUnitScope(store, CARDS.parser, "run");
    expect(instruments(store)).toEqual(["OLD-card-a", "OLD-card-b"]);
  });

  test("a page missing inside one card blocks that card even under unit scope", () => {
    const store = database();
    synthetic(store);
    snapshot(store, {
      ...CARDS,
      unit: "card-a",
      unitOutcome: "success",
      time: "2026-09-01T00:00:00.000Z",
      observations: [balance("OLD-card-a", "card-a")],
      coverage: {},
    });
    activateUnitScope(store, CARDS.parser, "unit");

    // Two pages of the same card in one partial run; only page 1 parsed.
    const runId = partialRun(store, "pages");
    snapshot(store, {
      ...CARDS,
      runId,
      unit: "card-a",
      unitOutcome: "success",
      time: "2026-09-05T00:00:00.000Z",
      observations: [balance("NEW-card-a", "card-a")],
      coverage: {},
    });
    snapshot(store, {
      ...CARDS,
      runId,
      unit: "card-a",
      unitOutcome: "success",
      time: "2026-09-05T00:00:00.000Z",
      parseStatus: "missing",
      observations: [],
    });
    // The unit reported success, but one of its artifacts has no complete
    // parse: membership inside the container is still incomplete.
    expect(instruments(store)).toEqual(["OLD-card-a"]);

    // Parsing the second page completes the unit and the card advances.
    const pending = listArtifacts(store).at(-1)!;
    const parseId = insertParseRun(store, {
      artifactId: pending.id,
      parserName: CARDS.parser,
      parserVersion: "0.1.0",
      parsedAt: "2026-09-05T00:00:00.000Z",
      status: "ok",
      warnings: [],
    });
    insertObservation(store, parseId, balance("NEW-card-a-page2", "card-a"));
    publishParseRun(store, pending.id, CARDS.parser, parseId);
    expect(instruments(store)).toEqual(["NEW-card-a", "NEW-card-a-page2"]);
  });

  test("an artifact without a fetch unit is never rescued by the unit scope", () => {
    const store = database();
    snapshot(store, {
      ...CARDS,
      time: "2026-09-01T00:00:00.000Z",
      observations: [balance("OLD")],
      coverage: {},
    });
    activateUnitScope(store, CARDS.parser, "unit");
    snapshot(store, {
      ...CARDS,
      status: "partial",
      time: "2026-09-05T00:00:00.000Z",
      observations: [balance("NEW")],
      coverage: {},
    });
    expect(instruments(store)).toEqual(["OLD"]);
  });

  test("the claim of a rescued parse records the partial parent run and its unit outcome", () => {
    const store = database();
    activateUnitScope(store, CARDS.parser, "unit");
    const runId = partialRun(store, "claim");
    const rescued = snapshot(store, {
      ...CARDS,
      runId,
      unit: "card-a",
      unitOutcome: "success",
      observations: [balance("NEW", "card-a")],
      coverage: {},
    });
    expect(
      store.db
        .query(
          `SELECT unit_scope, unit_report_outcome, parent_run_status, parent_run_failure_count
             FROM parse_coverage_claims WHERE parse_run_id = ?1`,
        )
        .get(rescued.parseId!),
    ).toEqual({
      unit_scope: "unit",
      unit_report_outcome: "success",
      parent_run_status: "partial",
      parent_run_failure_count: 1,
    });
  });
});

function annualRows(year: number, currency: string, gain: number, interest: number): Observation[] {
  return (
    [
      ["annual_realised_fx_gain", gain],
      ["annual_after_tax_interest", interest],
    ] as const
  ).map(([metric, amount]) => ({
    ...valuation(`sony-bank:realised:${year}:${currency}`),
    sourceAccount: `sony-bank:deposit:${currency}`,
    metric,
    amountMinor: amount,
    extra: { _kogane: { period: String(year), sourceCurrency: currency } },
  }));
}
const annualScope = (year: number) => ({
  parser: "sony-bank-realised-gains",
  dataset: "realised-gains",
  source: "sony-bank",
  unit: `realised-year-${year}`,
});
describe("Sony annual realised containers", () => {
  test("revisions remove currencies only within their year and rollover preserves previously collected years", () => {
    const store = database();
    snapshot(store, {
      ...annualScope(2098),
      observations: annualRows(2098, "USD", 456, 8),
      coverage: {},
    });
    snapshot(store, {
      ...annualScope(2099),
      observations: [...annualRows(2099, "USD", -123, 7), ...annualRows(2099, "AUD", 5, 2)],
      coverage: {},
    });
    expect(currentValuations(store)).toHaveLength(6);
    snapshot(store, {
      ...annualScope(2099),
      observations: annualRows(2099, "USD", -124, 9),
      coverage: {},
    });
    const revised = currentValuations(store);
    expect(revised).toHaveLength(4);
    expect(revised.some((row) => row.subject === "sony-bank:realised:2099:AUD")).toBe(false);
    expect(
      revised.find(
        (row) =>
          row.subject === "sony-bank:realised:2099:USD" && row.metric === "annual_realised_fx_gain",
      )?.amount_minor,
    ).toBe("-124");
    snapshot(store, {
      ...annualScope(2100),
      observations: annualRows(2100, "USD", 10, 2),
      coverage: {},
    });
    snapshot(store, {
      ...annualScope(2099),
      observations: annualRows(2099, "USD", -125, 11),
      coverage: {},
    });
    const rollover = currentValuations(store);
    expect(rollover).toHaveLength(6);
    expect(
      rollover.find(
        (row) =>
          row.subject === "sony-bank:realised:2098:USD" && row.metric === "annual_realised_fx_gain",
      )?.amount_minor,
    ).toBe("456");
    expect(
      rollover.find(
        (row) =>
          row.subject === "sony-bank:realised:2099:USD" && row.metric === "annual_realised_fx_gain",
      )?.amount_minor,
    ).toBe("-125");
    expect(store.db.query("SELECT count(*) n FROM valuation_observations").get()).toEqual({
      n: 12,
    });
  });
  test("unconfirmed annual revisions cannot replace a year, and a proven empty year clears only its own membership", () => {
    const store = database();
    snapshot(store, {
      ...annualScope(2098),
      observations: annualRows(2098, "USD", 456, 8),
      coverage: {},
    });
    snapshot(store, {
      ...annualScope(2099),
      observations: annualRows(2099, "USD", -123, 7),
      coverage: {},
    });
    const baseline = currentValuations(store);
    snapshot(store, { ...annualScope(2099), observations: annualRows(2099, "USD", 901, 1) });
    snapshot(store, {
      ...annualScope(2099),
      observations: annualRows(2099, "USD", 902, 2),
      status: "partial",
      coverage: {},
    });
    snapshot(store, {
      ...annualScope(2099),
      observations: annualRows(2099, "USD", 903, 3),
      parseStatus: "error",
      coverage: {},
    });
    snapshot(store, {
      ...annualScope(2099),
      observations: annualRows(2099, "USD", 904, 4),
      coverage: {
        completeness: "partial",
        membershipComplete: false,
        failureCause: "row_unreadable",
      },
    });
    expect(currentValuations(store)).toEqual(baseline);
    snapshot(store, { ...annualScope(2099), observations: [], coverage: {} });
    const emptyYear = currentValuations(store);
    expect(emptyYear).toHaveLength(2);
    expect(emptyYear.every((row) => row.subject === "sony-bank:realised:2098:USD")).toBe(true);
    expect(store.db.query("SELECT count(*) n FROM parse_runs").get()).toEqual({ n: 7 });
  });
});
