// Small synthetic worlds for the reconstructed state's service, wire contract
// and page tests: every answer is produced by `readReconstructedState` (and
// so by `queryReconstructedState`) over a store holding both a reported state
// (read-model/test/dated-state-fixture.ts) and an economic history written
// through CORE 0070's triggers (economic-history-fixture.ts), so the client is
// tested against what the server really says. One world per account, because
// each world's bank account owns the one SMBC balance container; the scope
// world adds a second provider's account beside it. A query string is asked
// of the world of its first account. Every account, amount and date is
// invented.
import type { Grant } from "../src/grants.ts";
import { KNOWN_WRITER_RELEASES } from "../../domain/src/reconstruction-adapter.ts";
import { CARD_PURCHASE_WRITER_RELEASE } from "../../domain/src/card-purchase.ts";
import { SECURITIES_TRADE_WRITER_RELEASE } from "../../domain/src/securities-trade.ts";
import { DatedStore } from "../../read-model/test/dated-state-fixture.ts";
import {
  EconomicHistory,
  day,
  storeExecutor,
} from "../../read-model/test/economic-history-fixture.ts";
import {
  readReconstructedState,
  reconstructedStateBodyFromQuery,
  type ReconstructedStateOutcome,
} from "../src/query/reconstructed-state-read.ts";

const SMBC = { source: "smbc-bank", dataset: "balance-normalized", parser: "smbc-direct-balance" };
const SMBC_LIST = {
  source: "smbc-bank",
  dataset: "transactions-normalized",
  parser: "smbc-direct-transactions",
};
const SHINSEI = {
  source: "sbi-shinsei-bank",
  dataset: "top-accounts-balance-and-activity",
  parser: "sbi-shinsei-top-balances-and-activity",
};
const SETTLEMENT_RELEASE = KNOWN_WRITER_RELEASES["card-settlement-review"][0]!;

/**
 * A bank account with logged history: reconstructed 9,000 against a reported
 * 8,500. Its bank's list holds the settlement's 1,000 and 500 nothing recorded.
 */
export const WORLD_BANK = "acct-bank";
/** A card account: no reported container, so `unavailable`. */
export const WORLD_CARD = "acct-card";
/** A bank account whose settlement was accepted before the log: `indeterminate`. */
export const WORLD_PRE_LOG = "acct-pre-log";
/** A bank account in a store with an empty commit log: `indeterminate`, provisional cut. */
export const WORLD_EMPTY_LOG = "acct-empty-log";
/** A bank account whose settlement has no posting time, as the writer stores it today: no figure. */
export const WORLD_NO_TIME = "acct-no-time";
/** A bank account in a store without CORE 0070: `unavailable`, nothing computed. */
export const WORLD_NO_GUARD = "acct-no-guard";
/**
 * A scope of two accounts at two providers (ADR 0116): a bank account
 * reconstructed 9,000 against a reported 9,000, beside a savings account
 * reconstructed 49,900 against a reported 49,800. Ask them with `account`
 * repeated, the bank account first.
 */
export const WORLD_SCOPE_BANK = "acct-scope-bank";
export const WORLD_SCOPE_SAVINGS = "acct-scope-savings";
/** A broker account: 100 units held, 50 bought by an adopted trade, 150 reported at the end. */
export const WORLD_BROKER = "acct-broker";
export const WORLD_FROM = "2026-03-01";
export const WORLD_TO = "2026-03-31";

/** The reader authority a signed-in browser has (services/app `readerGrant`). */
export const WORLD_GRANT: Grant = {
  principal: "synthetic-reader",
  scopes: { sources: "*", accounts: "*" },
  capabilities: ["summary.read", "records.read", "evidence.read"],
  budget: { maxRows: 1000, maxProposalTargets: 1, maxExplainDepth: 6 },
};

/** A bank account with captures at both ends of March, beside a card account. */
function bankWorld(account: string, endMinor: number): EconomicHistory {
  const store = new DatedStore();
  const start = store.capture({
    ...SMBC,
    fetchedAt: "2026-03-01T03:00:00Z",
    balances: [{ account: "smbc-a", metric: "account_balance", instrument: "JPY", minor: 10_000 }],
  });
  store.identify(start, SMBC.source, account, "identified");
  const end = store.capture({
    ...SMBC,
    fetchedAt: "2026-03-31T03:00:00Z",
    balances: [
      { account: "smbc-a", metric: "account_balance", instrument: "JPY", minor: endMinor },
    ],
  });
  store.identify(end, SMBC.source, account, "identified");
  const statement = store.statement({
    card: "card-a",
    period: "2026-03",
    paymentDate: "2026-03-26",
    minor: 1_000,
    fetchedAt: "2026-03-05T01:00:00Z",
  });
  store.identify(statement, "vpass", WORLD_CARD, "identified");
  return new EconomicHistory(store);
}

/**
 * The list each of the bank world's two runs read beside its balance, one
 * artifact a month: February's row in both, March's two in the later one.
 * Returns the later run's row of the 1,000 the settlement takes.
 */
function listBankRows(world: EconomicHistory): number {
  const { store } = world;
  const runs = (
    store.db
      .query("SELECT fetch_run_id AS run FROM fetch_artifacts WHERE dataset=? ORDER BY id")
      .all(SMBC.dataset) as { run: number }[]
  ).map(({ run }) => run);
  const february = {
    artifactKey: "transactions/20260201-20260228.normalized.json",
    transactions: [
      { account: "smbc-a", id: "row-feb", date: "2026-02-10", amount: 400, balanceAfter: 10_000 },
    ],
  };
  const at = ["2026-03-01T03:00:00Z", "2026-03-31T03:00:00Z"] as const;
  store.capture({ ...SMBC_LIST, ...february, fetchedAt: at[0], inRun: runs[0]! });
  store.capture({
    ...SMBC_LIST,
    fetchedAt: at[0],
    inRun: runs[0]!,
    artifactKey: "transactions/20260301-20260301.normalized.json",
  });
  store.capture({ ...SMBC_LIST, ...february, fetchedAt: at[1], inRun: runs[1]! });
  const march = store.capture({
    ...SMBC_LIST,
    fetchedAt: at[1],
    inRun: runs[1]!,
    artifactKey: "transactions/20260301-20260331.normalized.json",
    transactions: [
      {
        account: "smbc-a",
        id: "row-atm",
        date: "2026-03-20",
        amount: -500,
        description: "Synthetic cash machine",
        balanceAfter: 8_500,
      },
      {
        account: "smbc-a",
        id: "row-card",
        date: "2026-03-15",
        amount: -1_000,
        description: "Synthetic card debit",
        balanceAfter: 9_000,
      },
    ],
  });
  return march.transactions[1]!;
}

/** A broker account whose trade carries another identifier of the instrument it holds. */
function brokerWorld(): EconomicHistory {
  const store = new DatedStore();
  for (const [fetchedAt, quantity] of [
    ["2026-02-28T21:00:00Z", "100"],
    ["2026-03-30T21:00:00Z", "150"],
  ] as const) {
    const capture = store.capture({
      source: "sbi-securities",
      dataset: "domestic-cash-positions",
      parser: "sbi-domestic-cash-positions",
      fetchedAt,
      positions: [{ account: "custody-a", code: "9001", quantity }],
    });
    store.identify(capture, "sbi-securities", WORLD_BROKER, "identified", ["inst-alpha"]);
  }
  const h = new EconomicHistory(store);
  // `inst-passing` is bought inside March and reported on neither date.
  h.db.run("INSERT INTO instruments VALUES('inst-passing','security','Synthetic','identified')");
  for (const [name, amount, date] of [
    ["alpha", "50", "2026-03-10"],
    ["passing", "5", "2026-03-11"],
  ] as const) {
    h.db.run(
      `INSERT INTO instrument_identifiers VALUES('ii-trade-${name}','synthetic','t','${name}','{}')`,
    );
    h.db.run(
      `INSERT INTO instrument_mappings VALUES('im-trade-${name}','ii-trade-${name}',1,'inst-${name}','rule','synthetic',1,'2098-01-01','Synthetic','identified')`,
    );
    h.adopt({
      eventId: `ev-buy-${name}`,
      revision: 1,
      kind: "trade",
      state: "executed",
      legs: [
        {
          subject: `account:${WORLD_BROKER}`,
          unit: `ii-trade-${name}`,
          amount,
          role: "increase",
          basis: "trade-date",
        },
      ],
      times: [
        ["trade", day(date)],
        ["settlement", day("2026-03-13")],
      ],
      knownAt: "2026-04-01T00:00:00.000Z",
      writerRelease: SECURITIES_TRADE_WRITER_RELEASE,
    });
  }
  return h;
}

/** A settlement the way the reviewed writer stores it, with a posting time row. */
function settle(
  h: EconomicHistory,
  account: string,
  eventId: string,
  fields: Partial<Parameters<EconomicHistory["adopt"]>[0]> = {},
): void {
  h.adopt({
    eventId,
    revision: 1,
    legs: [
      { subject: account, amount: "1000", role: "decrease", basis: "cash-movement" },
      { subject: WORLD_CARD, amount: null, role: "unresolved", basis: "obligation-change" },
    ],
    times: [["posting", day("2026-03-15")]],
    knownAt: "2026-04-01T00:00:00.000Z",
    writerRelease: SETTLEMENT_RELEASE,
    ...fields,
  });
}

/** Every account's world, keyed by account id. */
export function reconstructedStateWorlds(): Map<string, EconomicHistory> {
  const bank = bankWorld(WORLD_BANK, 8_500);
  settle(bank, WORLD_BANK, "ev-settle", {
    claims: [{ book: "cash-movement", observationId: listBankRows(bank) }],
  });
  bank.adopt({
    eventId: "ev-purchase",
    revision: 1,
    kind: "purchase",
    state: "captured",
    legs: [
      {
        subject: `account:${WORLD_CARD}`,
        amount: "700",
        role: "decrease",
        basis: "purchase-recognition",
      },
    ],
    times: [["usage", day("2026-03-10")]],
    knownAt: "2026-04-02T00:00:00.000Z",
    writerRelease: CARD_PURCHASE_WRITER_RELEASE,
  });
  const preLog = bankWorld(WORLD_PRE_LOG, 9_000);
  settle(preLog, WORLD_PRE_LOG, "ev-pre", { logged: false });
  const emptyLog = bankWorld(WORLD_EMPTY_LOG, 9_000);
  const noTime = bankWorld(WORLD_NO_TIME, 9_000);
  settle(noTime, WORLD_NO_TIME, "ev-no-time", { times: [] });
  const noGuard = bankWorld(WORLD_NO_GUARD, 9_000);
  noGuard.db.exec(
    "DROP VIEW unlogged_economic_revisions; DROP VIEW consumption_claim_conflicts; DROP VIEW live_consumption_claims; DROP VIEW economic_revision_claims",
  );
  // The scope world: the savings account's provider captures at the bank's instants.
  const scope = bankWorld(WORLD_SCOPE_BANK, 9_000);
  for (const [fetchedAt, minor] of [
    ["2026-03-01T03:00:00Z", 50_000],
    ["2026-03-31T03:00:00Z", 49_800],
  ] as const) {
    const capture = scope.store.capture({
      ...SHINSEI,
      fetchedAt,
      balances: [{ account: "shinsei-a", metric: "account_balance", instrument: "JPY", minor }],
    });
    scope.store.identify(capture, SHINSEI.source, WORLD_SCOPE_SAVINGS, "identified");
  }
  settle(scope, WORLD_SCOPE_BANK, "ev-scope-bank");
  settle(scope, WORLD_SCOPE_SAVINGS, "ev-scope-savings", {
    legs: [
      { subject: WORLD_SCOPE_SAVINGS, amount: "100", role: "decrease", basis: "cash-movement" },
      { subject: WORLD_CARD, amount: null, role: "unresolved", basis: "obligation-change" },
    ],
  });
  return new Map([
    [WORLD_SCOPE_BANK, scope],
    [WORLD_SCOPE_SAVINGS, scope],
    [WORLD_BANK, bank],
    [WORLD_CARD, bank],
    [WORLD_PRE_LOG, preLog],
    [WORLD_EMPTY_LOG, emptyLog],
    [WORLD_NO_TIME, noTime],
    [WORLD_NO_GUARD, noGuard],
    [WORLD_BROKER, brokerWorld()],
  ]);
}

/**
 * The outcome for a query string, as `GET /api/v2/reconstructed-state` and
 * the agent tool compute it; an account no world holds is asked of the bank
 * world (where it is `unknown_account`).
 */
export async function reconstructedStateOutcome(
  worlds: Map<string, EconomicHistory>,
  params: URLSearchParams,
  now: string = new Date().toISOString(),
): Promise<ReconstructedStateOutcome> {
  const query = reconstructedStateBodyFromQuery(params);
  if (!query.ok) return query;
  const world = worlds.get(params.get("account") ?? "") ?? worlds.get(WORLD_BANK)!;
  return readReconstructedState({
    grant: WORLD_GRANT,
    sql: storeExecutor(world.db),
    body: query.body,
    now,
  });
}
