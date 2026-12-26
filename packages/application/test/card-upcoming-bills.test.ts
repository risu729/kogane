// `reviewUpcomingCardBills` (src/query/card-upcoming-bills.ts, ADR 0114's
// 2026-11-19 amendment) over the synthetic dated store
// (packages/read-model/test/dated-state-fixture.ts) with the CORE migrations:
// each card's next bill from its newest current statement, its debit account
// from the ADR 0114 answer, the account's balance from the reported state for
// the date, and `covers`. Also: the answer passes the page's wire contract,
// stays under 8 KB for ten cards, writes nothing, is graded before it reads,
// reads the reported state without the count of the statements before the
// window or the scheduled payments and answers byte for byte as over the full
// state (on random stores too), and reaches account labels, and each answered
// card's earlier statements, by key without table statistics. On random
// stores, a card statement due between the balance's capture and the date
// never leaves a line compared. Every card, account, label, amount and date
// is invented.
import type { SQLQueryBindings } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { validApiResponse } from "../../observation-shared/src/api-validation.ts";
import { CARD_DEBIT_ACCOUNTS_PATH } from "../../observation-shared/src/card-debit-accounts-contract.ts";
import { validUpcomingCardBills } from "../../observation-shared/src/card-upcoming-bills-contract.ts";
import {
  DATED_BALANCES_SQL,
  DATED_POSITIONS_SQL,
  DATED_SNAPSHOTS_SQL,
  DATED_SCHEDULED_PAYMENTS_SQL,
  DATED_STATEMENTS_BEFORE_WINDOW_SQL,
  DATED_STATEMENTS_SQL,
} from "../../read-model/src/dated-state.ts";
import {
  INSTITUTION_TOTAL_METRIC,
  INSTITUTION_TOTAL_PARSER,
  INSTITUTION_TOTALS_SQL,
  PRODUCT_MISSING_LOCATOR,
} from "../../read-model/src/institution-totals.ts";
import type { SqlExecutor } from "../../read-model/src/reader.ts";
import { fullCoreSchema } from "../../read-model/test/card-usage-scale-fixture.ts";
import { DatedStore, type Capture } from "../../read-model/test/dated-state-fixture.ts";
import { captureDate } from "../../domain/src/reported-state.ts";
import { parseLocalDate } from "../../domain/src/time.ts";
import { moneyForwardDetailBalances } from "../../parsers/src/parsers/moneyforward-detail-balances.ts";
import type { Grant } from "../src/grants.ts";
import { CONNECTION_REVIEWS_SQL } from "../src/query/account-connections.ts";
import {
  ACCOUNT_LABELS_SQL,
  ACCOUNT_REFERENCES_SQL,
  CARD_NAMES_SQL,
} from "../src/query/account-labels.ts";
import { readIdentityPage } from "../src/query/identity-pages.ts";
import {
  CARD_DEBIT_ACCOUNT_CANDIDATES_SQL,
  CARD_DEBIT_ACCOUNT_CARDS_SQL,
  CARD_DEBIT_ACCOUNT_READINGS_SQL,
  CARD_DEBIT_ACCOUNT_SETTING_BANKS_SQL,
  CARD_DEBIT_ACCOUNT_SETTINGS_SQL,
  reviewCardDebitAccounts,
} from "../src/query/card-debit-accounts.ts";
import { SETTLEMENT_SQL } from "../src/query/card-purchases.ts";
import {
  EARLIER_STATEMENT_DUE_SQL,
  reviewUpcomingCardBills,
  reviewUpcomingCardBillsWith,
  type UpcomingCardBillsReview,
  type UpcomingReportedStateRead,
} from "../src/query/card-upcoming-bills.ts";
import { DatedStateLimitError, queryDatedState } from "../src/query/dated-state.ts";

const WHOLE: Grant = {
  principal: "synthetic-reader",
  scopes: { sources: "*", accounts: "*" },
  capabilities: ["records.read"],
  budget: { maxRows: 1000, maxProposalTargets: 1, maxExplainDepth: 6 },
};
const DATE = "2026-09-20";
const SMBC = { source: "smbc-bank", dataset: "balance-normalized", parser: "smbc-direct-balance" };
const BANK_A = "smbc-bank:synthetic-a";
const BANK_B = "smbc-bank:synthetic-b";

function executor(store: DatedStore, seen?: string[]): SqlExecutor {
  return {
    all: async <T>(sql: string, args: readonly unknown[]) => {
      seen?.push(sql);
      return store.db.query(sql).all(...(args as SQLQueryBindings[])) as T[];
    },
    first: async <T>(sql: string, args: readonly unknown[]) => {
      seen?.push(sql);
      return (store.db.query(sql).get(...(args as SQLQueryBindings[])) as T | null) ?? null;
    },
  };
}

/**
 * A Vpass statement total of `card` as the statement parser stores it; a
 * `null` amount is one the decimal-v1 projection cannot read.
 */
function statement(
  store: DatedStore,
  input: {
    card: string;
    period: string;
    paymentDate: string | null;
    minor: number | null;
    /** The statement's unit; yen unless given. Minor units: yen have none, the others two. */
    instrument?: string;
  },
): Capture {
  const month = input.period.replace("-", "");
  const captured = store.capture({
    source: "vpass",
    dataset: "statement-page",
    parser: "vpass-statement-page",
    fetchedAt: `${input.period}-12T01:00:00Z`,
    artifactKey: `cards/${input.card}/months/${month}/top-000.json`,
  });
  const id = Number(
    store.db.run(
      `INSERT INTO balance_observations(parse_run_id,source_account,metric,amount_minor,amount_text,amount_scale,instrument,as_of,observed_at,raw_locator,extra_json)
       VALUES(?,?,'credit_statement_payment_amount',?,?,0,?,NULL,NULL,'$.total',?)`,
      [
        captured.parse,
        input.card,
        input.minor,
        input.minor === null
          ? "unreadable"
          : (input.instrument ?? "JPY") === "JPY"
            ? String(input.minor)
            : (input.minor / 100).toFixed(2),
        input.instrument ?? "JPY",
        JSON.stringify({
          _kogane: {
            statementMonth: month,
            snapshotSemantics: "provider-reported-monthly-payment-amount",
            ...(input.paymentDate === null ? {} : { paymentDate: input.paymentDate }),
          },
        }),
      ],
    ).lastInsertRowid,
  );
  return { ...captured, balances: [id] };
}

let decisions = 0;
/**
 * An accepted settlement of `statement` (period `period` of `card`) against a
 * debit from `bank` on `debitDate`: the ADR 0114 `accepted-settlement` answer.
 */
function accept(
  store: DatedStore,
  statementCapture: Capture,
  input: { card: string; period: string; bank: string; debitDate: string },
): void {
  const bank = store.capture({
    source: "smbc-bank",
    dataset: "synthetic-history",
    parser: "synthetic-bank-history",
    fetchedAt: `${input.debitDate}T03:00:00Z`,
  });
  const debit = Number(
    store.db.run(
      `INSERT INTO transaction_observations(parse_run_id,source_account,external_id,status,amount_minor,amount_text,amount_scale,currency,description,counterparty,as_of,observed_at,raw_locator,extra_json)
       VALUES(?,?,?,'posted',-1,'-1',0,'JPY',NULL,NULL,?,NULL,'$.rows[0]','{}')`,
      [bank.parse, input.bank, `debit-${bank.parse}`, `${input.debitDate}T00:00:00+09:00`],
    ).lastInsertRowid,
  );
  const id = `cs_${statementCapture.parse}_${debit}`;
  const facts = {
    statement: { sourceId: "vpass", sourceAccount: input.card, period: input.period },
    bankDebit: {
      sourceId: "smbc-bank",
      sourceAccount: input.bank,
      occurred: {
        kind: "local-date",
        value: input.debitDate,
        zone: "Asia/Tokyo",
        basis: "provider",
      },
    },
  };
  store.db.run(
    `INSERT INTO card_settlement_candidates(id,statement_key,bank_key,statement_observation_id,statement_parse_run_id,bank_observation_id,bank_parse_run_id,policy_release,facts_json,proposal_digest,created_at)
     VALUES(?,?,?,?,?,?,?,'card-statement-settlement-v1',?,?,'2026-09-01T00:00:00Z')`,
    [
      id,
      JSON.stringify(["vpass", input.card, input.period]),
      JSON.stringify(["smbc-bank", debit]),
      statementCapture.balances[0]!,
      statementCapture.parse,
      debit,
      bank.parse,
      JSON.stringify(facts),
      String(++decisions).padStart(64, "d"),
    ],
  );
  const decision = `dr-${id}`;
  store.db.run(
    `INSERT INTO decision_revisions(id,subject_kind,subject_ref,revision,decision_kind,method,actor_id,operation_id,reason,evidence_refs_json,previous_revision,superseded_by,created_at)
     VALUES(?,'relation',?,1,'accept','manual','synthetic-operator',NULL,'synthetic review','[]',NULL,NULL,'2026-09-02T00:00:00Z')`,
    [decision, `card-settlement:${id}`],
  );
  store.db.run(
    `INSERT INTO card_settlement_decisions(proposal_id,revision,status,decision_revision_id,event_id,obligation_id,settlement_id,created_at)
     VALUES(?,1,'accepted',?,?,NULL,?,'2026-09-02T00:00:00Z')`,
    [id, decision, `event-${id}`, `allocation-${id}`],
  );
}

/** An account entity with `label`, before an identity run maps to it (entities are append-only). */
function entity(store: DatedStore, id: string, label: string, status: string): void {
  store.db.run("INSERT INTO accounts VALUES(?,?,'synthetic',?)", [id, label, status]);
}

/** The bank's balance capture of `accounts` on `fetchedAt`, each mapped to its entity. */
function balances(
  store: DatedStore,
  fetchedAt: string,
  accounts: readonly [string, number | null, string][],
): void {
  for (const [account, minor, id] of accounts) {
    if (store.db.query("SELECT 1 FROM accounts WHERE id=?").get(id) === null)
      entity(store, id, `Synthetic bank ${id}`, "identified");
    const capture = store.capture({
      ...SMBC,
      fetchedAt,
      unitKey: account,
      balances: [{ account, metric: "account_balance", instrument: "JPY", minor }],
    });
    store.identify(capture, "smbc-bank", id, "identified");
  }
}

/**
 * The scenario store, on 2026-09-20:
 *
 * - card-001: 30,000 due 09-27, debited from bank A (accepted, 08-27);
 * - card-002: 20,000 due 09-26, debited from bank B (accepted, 08-26);
 * - card-003: 5,000 due 10-05, no debit-account evidence;
 * - card-004: an unreadable total due 09-28, debited from bank A (accepted);
 * - card-005: a statement the provider gave no due date, which an accepted
 *   settlement from bank A (09-10) pays (bank A: bank B's previous debit
 *   stays card-002's 08-26);
 * - card-006: its newest statement was due 08-27, debited from bank A;
 * - bank A reports 50,000 and bank B 10,000, captured 09-19.
 */
function scenario(
  bank: (store: DatedStore) => void = (store) =>
    balances(store, "2026-09-19T01:00:00Z", [
      [BANK_A, 50_000, "acct-bank-a"],
      [BANK_B, 10_000, "acct-bank-b"],
    ]),
): DatedStore {
  const store = new DatedStore();
  const card = (
    name: string,
    bill: { minor: number | null; paymentDate: string | null } | null,
    settled: { bank: string; debitDate: string } | null,
  ) => {
    const sourceAccount = `vpass:${name}`;
    const august = statement(store, {
      card: sourceAccount,
      period: "2026-08",
      paymentDate: settled?.debitDate ?? "2026-08-27",
      minor: 1000,
    });
    store.identify(august, "vpass", `acct-${name}`, "provider-local");
    if (settled !== null)
      accept(store, august, { card: sourceAccount, period: "2026-08", ...settled });
    if (bill !== null) {
      const september = statement(store, { card: sourceAccount, period: "2026-09", ...bill });
      store.identify(september, "vpass", `acct-${name}`, "provider-local");
    }
  };
  card(
    "card-001",
    { minor: 30_000, paymentDate: "2026-09-27" },
    { bank: BANK_A, debitDate: "2026-08-27" },
  );
  card(
    "card-002",
    { minor: 20_000, paymentDate: "2026-09-26" },
    { bank: BANK_B, debitDate: "2026-08-26" },
  );
  card("card-003", { minor: 5_000, paymentDate: "2026-10-05" }, null);
  card(
    "card-004",
    { minor: null, paymentDate: "2026-09-28" },
    { bank: BANK_A, debitDate: "2026-08-27" },
  );
  const undated = statement(store, {
    card: "vpass:card-005",
    period: "2026-09",
    paymentDate: null,
    minor: 4_000,
  });
  store.identify(undated, "vpass", "acct-card-005", "provider-local");
  accept(store, undated, {
    card: "vpass:card-005",
    period: "2026-09",
    bank: BANK_A,
    debitDate: "2026-09-10",
  });
  card("card-006", null, { bank: BANK_A, debitDate: "2026-08-27" });
  bank(store);
  return store;
}

async function review(
  store: DatedStore,
  seen?: string[],
  date: string = DATE,
): Promise<UpcomingCardBillsReview> {
  const outcome = await reviewUpcomingCardBills({
    grant: WHOLE,
    sql: executor(store, seen),
    date,
  });
  if (!outcome.ok) throw new Error(JSON.stringify(outcome.error));
  return outcome.review;
}

describe("each card's next bill", () => {
  test("bills due on or after the date, by debit date, with the debit account each answer names", async () => {
    const answer = await review(scenario());
    expect(answer).toMatchObject({
      schemaVersion: "kogane-card-upcoming-bills-v1",
      view: "upcoming",
      date: DATE,
      zone: "Asia/Tokyo",
      rules: ["card-upcoming-bills-v1", "card-debit-account-answer-v2"],
      cardsMax: 100,
      cardsTruncated: false,
    });
    expect(
      answer.bills.map((bill) => [
        bill.card.sourceAccount,
        bill.statementPeriod,
        bill.debitDate,
        bill.amount,
        bill.debitAccount.answer,
        bill.debitAccount.account,
      ]),
    ).toEqual([
      [
        "vpass:card-002",
        "2026-09",
        "2026-09-26",
        { value: "20000", unit: "JPY", status: "exact" },
        "accepted-settlement",
        "acct-bank-b",
      ],
      [
        "vpass:card-001",
        "2026-09",
        "2026-09-27",
        { value: "30000", unit: "JPY", status: "exact" },
        "accepted-settlement",
        "acct-bank-a",
      ],
      // Not exact: its status and reason, never a zero (INV05).
      [
        "vpass:card-004",
        "2026-09",
        "2026-09-28",
        { unit: "JPY", status: "unparsed", reason: "stored:unparsed" },
        "accepted-settlement",
        "acct-bank-a",
      ],
      [
        "vpass:card-003",
        "2026-09",
        "2026-10-05",
        { value: "5000", unit: "JPY", status: "exact" },
        "unknown",
        null,
      ],
    ]);
    expect(answer.bills[1]!.debitAccount).toEqual({
      answer: "accepted-settlement",
      account: "acct-bank-a",
      sourceAccount: BANK_A,
      label: "Synthetic bank acct-bank-a",
      since: "2026-08-27",
      codes: [],
    });
    expect(answer.bills[3]!.debitAccount).toMatchObject({
      answer: "unknown",
      codes: ["no_debit_account_evidence"],
    });
    expect(answer.bills[0]!.card.label).toBe("Synthetic");
  });

  test("an owner setting names the debit account of a card without other evidence", async () => {
    // ADR 0139: card-003's account has a setting naming bank B from 10-01;
    // its September bill is due 10-05. The settings reads are stubbed: their
    // writes go through the command lifecycle, tested in the processor.
    const store = scenario();
    const base = executor(store);
    const outcome = await reviewUpcomingCardBills({
      grant: WHOLE,
      sql: {
        ...base,
        all: async <T>(sql: string, args: readonly unknown[]) => {
          if (sql === CARD_DEBIT_ACCOUNT_SETTINGS_SQL)
            return [
              {
                setting_id: "cdas_" + "b".repeat(64),
                revision: 1,
                action: "record",
                card_account_id: "acct-card-003",
                bank_account_id: "acct-bank-b",
                valid_from: "2026-10-01",
                valid_to: null,
                decision_revision_id: "dr-synthetic",
                recorded_at: "2026-09-01T00:00:00.000Z",
                changed_at: "2026-09-01T00:00:00.000Z",
              },
            ] as T[];
          if (sql === CARD_DEBIT_ACCOUNT_SETTING_BANKS_SQL)
            // The bank's first reference (by source) is one the reported
            // state does not list; the line is still the entity's.
            return [
              { account_id: "acct-bank-b", source_id: "aaa-synthetic-bank", reference: "aaa:x" },
              { account_id: "acct-bank-b", source_id: "smbc-bank", reference: BANK_B },
            ] as T[];
          return base.all<T>(sql, args);
        },
      },
      date: DATE,
    });
    if (!outcome.ok) throw new Error(JSON.stringify(outcome.error));
    expect(validUpcomingCardBills(JSON.parse(JSON.stringify(outcome.review)))).toBe(true);
    const bill = outcome.review.bills.find((line) => line.card.sourceAccount === "vpass:card-003");
    expect(bill?.debitAccount).toEqual({
      answer: "owner-setting",
      account: "acct-bank-b",
      sourceAccount: BANK_B,
      label: "Synthetic bank acct-bank-b",
      since: "2026-10-01",
      codes: [],
    });
  });

  test("a provider that published no due date, and a card with nothing due, are listed with their reason", async () => {
    const answer = await review(scenario());
    expect(answer.notListed).toEqual([
      {
        card: "vpass:card-005",
        source: "vpass",
        reason: "payment_date_not_published",
        last: { period: "2026-09", debitDate: null },
      },
      {
        card: "vpass:card-006",
        source: "vpass",
        reason: "no_statement_due",
        last: { period: "2026-08", debitDate: "2026-08-27" },
      },
    ]);
  });
});

describe("a My Digital Connect card", () => {
  const CARD = "mufg-card:card-syntheticfixture";
  /** One read of `請求額一覧`: the confirmed bill and the amount that can still change. */
  const overview = (
    store: DatedStore,
    fetchedAt: string,
    confirmed: { on: string; minor: number },
    provisional: { on: string; minor: number },
  ) => {
    const captured = store.capture({
      source: "mufg-card",
      dataset: "billing-overview",
      parser: "mufg-card-billing-overview",
      fetchedAt,
    });
    const rows = (
      [
        ["confirmed", confirmed],
        ["provisional", provisional],
      ] as const
    ).map(([finality, bill]) =>
      store.db.run(
        `INSERT INTO balance_observations(parse_run_id,source_account,metric,amount_minor,amount_text,amount_scale,instrument,as_of,observed_at,raw_locator,extra_json)
         VALUES(?,?,?,?,?,0,'JPY',NULL,NULL,'$.bills',?)`,
        [
          captured.parse,
          CARD,
          `displayed_${finality}_payment_yen`,
          bill.minor,
          String(bill.minor),
          JSON.stringify({ _kogane: { scheduledOn: bill.on, finality } }),
        ],
      ),
    );
    store.identify(
      { ...captured, balances: rows.map((row) => Number(row.lastInsertRowid)) },
      "mufg-card",
      "acct-mdc",
      "aggregate",
    );
  };
  const NEXT = { on: "2026-10-10", minor: 7_000 };

  test("has its confirmed amount and payment day as the bill, from the newest read", async () => {
    const store = scenario();
    overview(store, "2026-09-18T01:00:00Z", { on: "2026-10-10", minor: 6_000 }, NEXT);
    overview(store, "2026-09-19T01:00:00Z", NEXT, { on: "2026-11-10", minor: 900 });
    const answer = await review(store);
    expect(validUpcomingCardBills(answer)).toBe(true);
    expect(answer.bills.filter((bill) => bill.card.source === "mufg-card")).toEqual([
      expect.objectContaining({
        card: expect.objectContaining({ sourceAccount: CARD }),
        statementPeriod: "2026-10",
        debitDate: "2026-10-10",
        amount: { value: "7000", unit: "JPY", status: "exact" },
        debitAccount: expect.objectContaining({ answer: "unknown", codes: expect.any(Array) }),
      }),
    ]);
    // The other cards' answers are the ones without it.
    expect(answer.bills.filter((bill) => bill.card.source !== "mufg-card")).toEqual(
      (await review(scenario())).bills,
    );
  });

  test("whose confirmed bill was debited has none: the amount that can change is no bill", async () => {
    const store = scenario();
    overview(store, "2026-09-19T01:00:00Z", { on: "2026-09-10", minor: 6_000 }, NEXT);
    const answer = await review(store);
    expect(answer.bills.map((bill) => bill.card.source)).not.toContain("mufg-card");
    expect(answer.notListed.find((card) => card.card === CARD)).toEqual({
      card: CARD,
      source: "mufg-card",
      reason: "no_statement_due",
      last: { period: "2026-09", debitDate: "2026-09-10" },
    });
  });

  test("whose payment day moved within the month has only the moved bill", async () => {
    const store = scenario();
    overview(store, "2026-09-18T01:00:00Z", { on: "2026-10-10", minor: 6_000 }, NEXT);
    overview(store, "2026-09-19T01:00:00Z", { on: "2026-10-13", minor: 6_500 }, NEXT);
    expect(
      (await review(store)).bills.filter((bill) => bill.card.source === "mufg-card"),
    ).toMatchObject([{ debitDate: "2026-10-13", amount: { value: "6500" } }]);
  });

  test.each([0, -500])("with a bill of %d has nothing to pay", async (minor) => {
    const store = scenario();
    overview(store, "2026-09-19T01:00:00Z", { on: "2026-10-10", minor }, NEXT);
    expect((await review(store)).notListed.find((card) => card.card === CARD)).toMatchObject({
      reason: "statement_total_refund_or_zero",
    });
  });

  test("has the earlier bill's day as an earlier debit", async () => {
    const store = scenario();
    overview(store, "2026-08-19T01:00:00Z", { on: "2026-09-10", minor: 6_000 }, NEXT);
    overview(store, "2026-09-19T01:00:00Z", NEXT, { on: "2026-11-10", minor: 900 });
    expect(
      await executor(store).first(EARLIER_STATEMENT_DUE_SQL, ["mufg-card", CARD, DATE, "2026-10"]),
    ).toEqual({ payment_date: "2026-09-10" });
  });
});

describe("covers", () => {
  test("bank A covers card-001 exactly; card-004's total makes the next line unknown", async () => {
    const lines = (await review(scenario())).byDebitAccount;
    const a = lines.filter((line) => line.account === "acct-bank-a");
    expect(
      a.map((line) => [line.debitDate, line.bills, line.cardBills, line.covers, line.reasons]),
    ).toEqual([
      ["2026-09-27", 1, { value: "30000", unit: "JPY", status: "exact" }, "yes", []],
      [
        "2026-09-28",
        2,
        { unit: "JPY", status: "missing", reason: "bill_not_exact" },
        "unknown",
        ["bill_not_exact"],
      ],
    ]);
    expect(a[0]!.balance).toEqual({
      value: "50000",
      unit: "JPY",
      status: "exact",
      capturedAt: "2026-09-19T01:00:00.000Z",
    });
    expect(a[0]!.notes).toEqual(["other_debits_not_modelled"]);
  });

  test("bank B does not cover card-002", async () => {
    const [b] = (await review(scenario())).byDebitAccount.filter(
      (line) => line.account === "acct-bank-b",
    );
    expect(b).toMatchObject({
      debitDate: "2026-09-26",
      bills: 1,
      cardBills: { value: "20000", status: "exact" },
      balance: { value: "10000", status: "exact" },
      covers: "no",
      reasons: [],
    });
  });

  test("on a bill's own due date, a balance captured that day may already show the debit", async () => {
    // Asked on card-002's due date (09-26): bank B's capture of that day may
    // come after the bank took the 20,000, so comparing it with the bill would
    // count the debit twice. Captured the day before, it is compared.
    const today = "2026-09-26";
    const sameDay = scenario((store) =>
      balances(store, "2026-09-26T03:00:00Z", [[BANK_B, 10_000, "acct-bank-b"]]),
    );
    const [b] = (await review(sameDay, undefined, today)).byDebitAccount.filter(
      (line) => line.account === "acct-bank-b",
    );
    expect(b).toMatchObject({
      debitDate: today,
      bills: 1,
      cardBills: { value: "20000", status: "exact" },
      balance: { value: "10000", status: "exact", capturedAt: "2026-09-26T03:00:00.000Z" },
      covers: "unknown",
      reasons: ["balance_before_previous_debit"],
    });
    const dayBefore = scenario((store) =>
      balances(store, "2026-09-25T03:00:00Z", [[BANK_B, 10_000, "acct-bank-b"]]),
    );
    const [earlier] = (await review(dayBefore, undefined, today)).byDebitAccount.filter(
      (line) => line.account === "acct-bank-b",
    );
    expect(earlier).toMatchObject({ debitDate: today, covers: "no", reasons: [] });
  });

  test("a refund statement to bank B never offsets card-002's bill", async () => {
    // card-007, debited from bank B (accepted 08-26), has a September refund
    // of 15,000 due 09-26: netted in, card-002's 20,000 would read 5,000 and
    // fit bank B's 10,000.
    const store = scenario((store) => {
      const august = statement(store, {
        card: "vpass:card-007",
        period: "2026-08",
        paymentDate: "2026-08-26",
        minor: 1000,
      });
      store.identify(august, "vpass", "acct-card-007", "provider-local");
      accept(store, august, {
        card: "vpass:card-007",
        period: "2026-08",
        bank: BANK_B,
        debitDate: "2026-08-26",
      });
      const refund = statement(store, {
        card: "vpass:card-007",
        period: "2026-09",
        paymentDate: "2026-09-26",
        minor: -15_000,
      });
      store.identify(refund, "vpass", "acct-card-007", "provider-local");
      balances(store, "2026-09-19T01:00:00Z", [
        [BANK_A, 50_000, "acct-bank-a"],
        [BANK_B, 10_000, "acct-bank-b"],
      ]);
    });
    const answer = await review(store);
    expect(answer.bills.map((bill) => bill.card.sourceAccount)).not.toContain("vpass:card-007");
    expect(answer.byDebitAccount.filter((line) => line.account === "acct-bank-b")).toEqual([
      expect.objectContaining({
        debitDate: "2026-09-26",
        bills: 1,
        cardBills: { value: "20000", unit: "JPY", status: "exact" },
        covers: "no",
        reasons: [],
      }),
    ]);
    expect(answer.notListed.find((card) => card.card === "vpass:card-007")).toEqual({
      card: "vpass:card-007",
      source: "vpass",
      reason: "statement_total_refund_or_zero",
      last: { period: "2026-09", debitDate: "2026-09-26" },
    });
  });

  test("a Vpass bill names the card as the account list does, from its newest credit capture", async () => {
    const store = scenario();
    for (const [index, cardName] of ["Old synthetic card", "Synthetic Gold"].entries()) {
      const credit = store.capture({
        source: "vpass",
        dataset: "credit-authori",
        parser: "vpass-credit-snapshot",
        version: "1.1.0",
        fetchedAt: `2026-09-1${index + 8}T01:00:00Z`,
        artifactKey: "credit/authori.json",
      });
      const id = Number(
        store.db.run(
          `INSERT INTO balance_observations(parse_run_id,source_account,metric,amount_minor,amount_text,amount_scale,instrument,as_of,observed_at,raw_locator,extra_json)
           VALUES(?,'vpass:card-001','reported_card_limit_thousand_yen',1000,'1000',0,'JPY',NULL,NULL,'$.limit',?)`,
          [credit.parse, JSON.stringify({ _kogane: { nonAdditive: true, cardName } })],
        ).lastInsertRowid,
      );
      credit.balances.push(id);
      store.identify(credit, "vpass", "acct-card-001", "provider-local");
    }
    const answer = await review(store);
    const named = answer.bills.map((bill) => [bill.card.sourceAccount, bill.card.label]);
    expect(named).toContainEqual(["vpass:card-001", "Synthetic Gold（card-001）"]);
    // A card with no name yet keeps its own label.
    expect(named).toContainEqual(["vpass:card-002", "Synthetic"]);
    const list = await readIdentityPage(executor(store), "account-list", {
      source: "vpass",
      offset: 0,
      mode: "latest",
    });
    const listed = new Map(
      (list.rows as { account: string; label: string }[]).map((row) => [row.account, row.label]),
    );
    for (const bill of answer.bills)
      expect(bill.card.label).toBe(listed.get(`acct-${bill.card.sourceAccount.slice(6)}`)!);
    // The per-card answer (no `view`) names the same cards the same way.
    const perCard = await reviewCardDebitAccounts({ grant: WHOLE, sql: executor(store) });
    if (!perCard.ok) throw new Error(JSON.stringify(perCard.error));
    const cards = perCard.review.items.map(({ card }) => [card.sourceAccount, card.label]);
    expect(cards).toContainEqual(["vpass:card-001", "Synthetic Gold（card-001）"]);
    for (const { card } of perCard.review.items)
      if (card.sourceId === "vpass" && card.accountId !== null)
        expect(card.label).toBe(listed.get(card.accountId)!);
  });

  test("the bill with no known debit account has its own line, unknown", async () => {
    const unknown = (await review(scenario())).byDebitAccount.filter(
      (line) => line.account === null,
    );
    expect(unknown).toEqual([
      {
        account: null,
        sourceAccount: null,
        label: null,
        debitDate: "2026-10-05",
        bills: 1,
        cardBills: { value: "5000", unit: "JPY", status: "exact" },
        balance: null,
        covers: "unknown",
        reasons: ["debit_account_unknown"],
        notes: ["other_debits_not_modelled"],
      },
    ]);
  });

  test("a statement with no due date that no settlement pays makes its account's lines unknown", async () => {
    // card-007's newest statement states no due date and is debited from bank A.
    const store = scenario();
    const august = statement(store, {
      card: "vpass:card-007",
      period: "2026-08",
      paymentDate: "2026-08-27",
      minor: 1000,
    });
    store.identify(august, "vpass", "acct-card-007", "provider-local");
    accept(store, august, {
      card: "vpass:card-007",
      period: "2026-08",
      bank: BANK_A,
      debitDate: "2026-08-27",
    });
    const september = statement(store, {
      card: "vpass:card-007",
      period: "2026-09",
      paymentDate: null,
      minor: 7_000,
    });
    store.identify(september, "vpass", "acct-card-007", "provider-local");
    const answer = await review(store);
    expect(answer.notListed.find((card) => card.card === "vpass:card-007")).toEqual({
      card: "vpass:card-007",
      source: "vpass",
      reason: "payment_date_not_published",
      last: { period: "2026-09", debitDate: null },
    });
    expect(
      answer.byDebitAccount
        .filter((line) => line.account !== null)
        .map((line) => [line.account, line.debitDate, line.covers, line.reasons]),
    ).toEqual([
      ["acct-bank-b", "2026-09-26", "no", []],
      ["acct-bank-a", "2026-09-27", "unknown", ["cards_with_unknown_due_date"]],
      ["acct-bank-a", "2026-09-28", "unknown", ["bill_not_exact", "cards_with_unknown_due_date"]],
    ]);
  });

  test("an account entity's balance is its newest reference's, never a sum (INV06)", async () => {
    // A second source account of bank A's entity, captured on its own.
    const alias = "smbc-bank:synthetic-a-second";
    const line = async (aliasAt: string) =>
      (
        await review(
          scenario((store) => {
            balances(store, aliasAt, [[alias, 70_000, "acct-bank-a"]]);
            balances(store, "2026-09-19T01:00:00Z", [
              [BANK_A, 50_000, "acct-bank-a"],
              [BANK_B, 10_000, "acct-bank-b"],
            ]);
          }),
        )
      ).byDebitAccount.find(
        (entry) => entry.account === "acct-bank-a" && entry.debitDate === "2026-09-27",
      );
    // The older reference is neither taken nor added.
    expect(await line("2026-09-18T01:00:00Z")).toMatchObject({
      balance: { value: "50000", status: "exact", capturedAt: "2026-09-19T01:00:00.000Z" },
      covers: "yes",
    });
    // Two references captured together that disagree are a conflict, not a choice.
    expect(await line("2026-09-19T01:00:00Z")).toMatchObject({
      balance: {
        unit: "JPY",
        status: "conflict",
        reason: "balances_disagree",
        capturedAt: "2026-09-19T01:00:00.000Z",
      },
      covers: "unknown",
      reasons: ["balance_not_exact"],
    });
  });

  test("a balance captured before the previous debit, or not reported, is never compared", async () => {
    // Bank B's balance is older than card-002's accepted 08-26 debit; bank A has none at all.
    const store = scenario((store) =>
      balances(store, "2026-08-25T01:00:00Z", [[BANK_B, 90_000, "acct-bank-b"]]),
    );
    const lines = (await review(store)).byDebitAccount;
    expect(lines.find((line) => line.account === "acct-bank-b")).toMatchObject({
      balance: { value: "90000", status: "exact", capturedAt: "2026-08-25T01:00:00.000Z" },
      covers: "unknown",
      reasons: ["balance_before_previous_debit"],
    });
    // Bank A's source account maps to no entity in the reported state any more.
    expect(
      lines.find((line) => line.sourceAccount === BANK_A && line.debitDate === "2026-09-27"),
    ).toMatchObject({
      account: null,
      balance: { status: "missing", reason: "balance_not_reported", capturedAt: null },
      covers: "unknown",
      reasons: ["balance_not_exact"],
    });
  });

  test("each line compares the account's balance in its own bills' unit", async () => {
    // card-a: a 100.00 USD bill due 09-27; card-b: a 30,000 JPY bill due 09-26;
    // both debited from bank B (accepted in August). Bank B reports 50,000
    // JPY and 500.00 USD, captured 09-19. The read used to take the
    // account's balance in the unit of the first card with a statement
    // (card-a's dollars), so card-b's yen line read `balance_not_exact`.
    const store = new DatedStore();
    const card = (name: string, instrument: string, minor: number, paymentDate: string) => {
      const sourceAccount = `vpass:${name}`;
      const august = statement(store, {
        card: sourceAccount,
        period: "2026-08",
        paymentDate: "2026-08-26",
        minor: 100_000,
        instrument,
      });
      store.identify(august, "vpass", `acct-${name}`, "provider-local");
      accept(store, august, {
        card: sourceAccount,
        period: "2026-08",
        bank: BANK_B,
        debitDate: "2026-08-26",
      });
      const september = statement(store, {
        card: sourceAccount,
        period: "2026-09",
        paymentDate,
        minor,
        instrument,
      });
      store.identify(september, "vpass", `acct-${name}`, "provider-local");
    };
    card("card-a", "USD", 10_000, "2026-09-27");
    card("card-b", "JPY", 30_000, "2026-09-26");
    entity(store, "acct-bank-b", "Synthetic bank B", "identified");
    const capture = store.capture({
      ...SMBC,
      fetchedAt: "2026-09-19T01:00:00Z",
      unitKey: BANK_B,
      balances: [
        { account: BANK_B, metric: "account_balance", instrument: "JPY", minor: 50_000 },
        { account: BANK_B, metric: "account_balance", instrument: "USD", minor: 50_000 },
      ],
    });
    store.identify(capture, "smbc-bank", "acct-bank-b", "identified");
    const lines = (await review(store)).byDebitAccount;
    expect(lines.map((line) => [line.debitDate, line.balance, line.covers, line.reasons])).toEqual([
      [
        "2026-09-26",
        { value: "50000", unit: "JPY", status: "exact", capturedAt: "2026-09-19T01:00:00.000Z" },
        "yes",
        [],
      ],
      [
        "2026-09-27",
        { value: "50000", unit: "JPY", status: "exact", capturedAt: "2026-09-19T01:00:00.000Z" },
        "unknown",
        ["unit_mismatch"],
      ],
    ]);
  });

  test("a card's older statement no settlement pays is a previous debit", async () => {
    // card-x: July accepted from bank B (07-27), August due 08-27 with no
    // settlement, September its newest statement and a bill. Bank B's balance
    // was captured on 08-25, before the August debit, so it may still hold
    // the 60,000 the bank has since taken: comparing it with the bill is not
    // an answer (ADR 0114: the latest card debit from the account). Before the
    // read looked at a card's older statements, the previous debit was July's
    // and the line read `yes`.
    const store = new DatedStore();
    const card = "vpass:card-x";
    const month = (period: string, paymentDate: string, minor: number) => {
      const captured = statement(store, { card, period, paymentDate, minor });
      store.identify(captured, "vpass", "acct-card-x", "provider-local");
      return captured;
    };
    accept(store, month("2026-07", "2026-07-27", 1_000), {
      card,
      period: "2026-07",
      bank: BANK_B,
      debitDate: "2026-07-27",
    });
    month("2026-08", "2026-08-27", 60_000);
    month("2026-09", "2026-09-28", 20_000);
    balances(store, "2026-08-25T01:00:00Z", [[BANK_B, 70_000, "acct-bank-b"]]);
    expect((await review(store)).byDebitAccount).toMatchObject([
      {
        account: "acct-bank-b",
        debitDate: "2026-09-28",
        cardBills: { value: "20000", status: "exact" },
        balance: { value: "70000", status: "exact", capturedAt: "2026-08-25T01:00:00.000Z" },
        covers: "unknown",
        reasons: ["balance_before_previous_debit"],
      },
    ]);
    // A balance captured after the August debit is compared with the bill.
    balances(store, "2026-08-28T01:00:00Z", [[BANK_B, 70_000, "acct-bank-b"]]);
    expect((await review(store)).byDebitAccount).toMatchObject([
      { account: "acct-bank-b", covers: "yes", reasons: [] },
    ]);
  });

  test("on random stores, a statement due between the balance's capture and the date never leaves a line compared", async () => {
    // Each card has one bank and statements of several months, some settled,
    // some due on the date itself, some with no or an impossible due date
    // (`-31` of a 30-day month). Wherever a line reads `yes` or `no`, no
    // statement of a card answered to that bank is due on or after the
    // balance's capture day and before the date (or on the date, unless it is
    // the card's newest statement: a bill compared under the 2026-11-21 rule).
    // mulberry32: a fixed seed, so a failure replays.
    let seed = 0x0f1;
    const random = (n: number): number => {
      seed = (seed + 0x6d2b79f5) | 0;
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return Math.floor((((t ^ (t >>> 14)) >>> 0) / 4_294_967_296) * n);
    };
    const pad = (n: number) => String(n).padStart(2, "0");
    const banks = [BANK_A, BANK_B, "smbc-bank:synthetic-c"] as const;
    const seen = { compared: 0, unknown: 0, older: 0 };
    for (let round = 0; round < 20; round += 1) {
      const store = new DatedStore();
      type Card = {
        bank: string;
        answered: boolean;
        statements: { period: string; due: string | null }[];
      };
      const cards: Card[] = [];
      for (let card = 0; card < 4; card += 1) {
        const sourceAccount = `vpass:card-00${card}`;
        const record: Card = { bank: banks[random(3)]!, answered: false, statements: [] };
        const statements = record.statements;
        for (let month = 6; month <= 11; month += 1) {
          if (random(4) === 0) continue;
          const period = `2026-${pad(month)}`;
          const kind = random(25);
          const due =
            kind === 0 ? null : kind === 1 ? `${period}-31` : `${period}-${pad(20 + random(9))}`;
          const capture = statement(store, {
            card: sourceAccount,
            period,
            paymentDate: due,
            minor: 1 + random(90_000),
          });
          store.identify(capture, "vpass", `acct-card-${card}`, "provider-local");
          statements.push({ period, due });
          if (random(2) === 0) {
            accept(store, capture, {
              card: sourceAccount,
              period,
              bank: record.bank,
              debitDate: `${period}-${pad(20 + random(9))}`,
            });
            record.answered = true;
          }
        }
        cards.push(record);
      }
      const dates = ["2026-07-25", "2026-08-24", "2026-09-26", "2026-10-28", "2026-11-30"];
      // A capture up to 40 days before each date: before or after the debits
      // of the month before it.
      for (const date of dates)
        balances(
          store,
          new Date(Date.parse(`${date}T01:00:00Z`) - random(40) * 86_400_000)
            .toISOString()
            .replace(".000", ""),
          [
            [BANK_A, random(300_000), "acct-bank-a"],
            [BANK_B, random(300_000), "acct-bank-b"],
          ],
        );
      for (const date of dates) {
        const answer = await review(store, undefined, date);
        for (const line of answer.byDebitAccount) {
          if (line.covers === "unknown") {
            seen.unknown += 1;
            continue;
          }
          seen.compared += 1;
          const captured = captureDate(line.balance!.capturedAt!)!;
          for (const card of cards) {
            if (!card.answered || card.bank !== line.sourceAccount) continue;
            const newest = card.statements.at(-1)?.period;
            for (const { period, due } of card.statements) {
              if (due === null || parseLocalDate(due) === null) continue;
              if (due > date || (due === date && period === newest)) continue;
              // The context names the case when it fails.
              expect({
                date,
                line: line.debitDate,
                period,
                due,
                captured,
                after: captured > due,
              }).toMatchObject({ after: true });
            }
          }
        }
        // The case the read missed: an answered card whose newest statement is
        // a bill and whose earlier statement is due after the bank's capture.
        for (const card of cards) {
          const newest = card.statements.at(-1);
          if (!card.answered || newest?.due == null || newest.due < date) continue;
          const line = answer.byDebitAccount.find((item) => item.sourceAccount === card.bank);
          const captured = line?.balance?.capturedAt ? captureDate(line.balance.capturedAt) : null;
          if (captured === null || captured === undefined) continue;
          if (
            card.statements
              .slice(0, -1)
              .some(
                ({ due }) =>
                  due !== null && parseLocalDate(due) !== null && due >= captured && due <= date,
              )
          )
            seen.older += 1;
        }
      }
    }
    // The worlds reach compared and unknown lines, and the case itself.
    expect(seen.compared).toBeGreaterThan(15);
    expect(seen.unknown).toBeGreaterThan(20);
    expect(seen.older).toBeGreaterThan(10);
  }, 60_000);
});

describe("the answer as served", () => {
  test("passes the page's wire contract, through the route's own dispatch", async () => {
    const answer = JSON.parse(JSON.stringify({ apiVersion: 2, ...(await review(scenario())) }));
    expect(validUpcomingCardBills(answer)).toBe(true);
    expect(validApiResponse(CARD_DEBIT_ACCOUNTS_PATH, answer)).toBe(true);
    // A yes its figures do not carry, or an unknown without a reason, is refused.
    const lying = structuredClone(answer);
    lying.byDebitAccount.find((line: { covers: string }) => line.covers === "no").covers = "yes";
    expect(validUpcomingCardBills(lying)).toBe(false);
    const silent = structuredClone(answer);
    silent.byDebitAccount.find((line: { covers: string }) => line.covers === "unknown").reasons =
      [];
    expect(validUpcomingCardBills(silent)).toBe(false);
    const zero = structuredClone(answer);
    zero.bills[2].amount = { value: "0", unit: "JPY", status: "unparsed" };
    expect(validUpcomingCardBills(zero)).toBe(false);
    // A refund served as a bill, where it would offset other bills, is refused.
    const refund = structuredClone(answer);
    refund.bills[0].amount = { value: "-5000", unit: "JPY", status: "exact" };
    expect(validUpcomingCardBills(refund)).toBe(false);
    refund.bills[0].amount = { value: "0", unit: "JPY", status: "exact" };
    expect(validUpcomingCardBills(refund)).toBe(false);
  });

  test("ten cards with bills and labels stay under 8 KB", async () => {
    const store = new DatedStore();
    for (let n = 1; n <= 10; n++) {
      const card = `vpass:card-${String(n).padStart(3, "0")}`;
      entity(
        store,
        `acct-card-${n}`,
        // A full-width card name of 20 characters with its ordinal (ADR 0120).
        `${"合成".repeat(10)}（card-${String(n).padStart(3, "0")}）`,
        "provider-local",
      );
      const august = statement(store, {
        card,
        period: "2026-08",
        paymentDate: "2026-08-27",
        minor: 1000,
      });
      store.identify(august, "vpass", `acct-card-${n}`, "provider-local");
      accept(store, august, {
        card,
        period: "2026-08",
        bank: n % 2 === 0 ? BANK_A : BANK_B,
        debitDate: "2026-08-27",
      });
      const september = statement(store, {
        card,
        period: "2026-09",
        paymentDate: n % 3 === 0 ? "2026-10-05" : "2026-09-27",
        minor: 123_456 + n,
      });
      store.identify(september, "vpass", `acct-card-${n}`, "provider-local");
    }
    balances(store, "2026-09-19T01:00:00Z", [
      [BANK_A, 1_000_000, "acct-bank-a"],
      [BANK_B, 1_000_000, "acct-bank-b"],
    ]);
    const answer = await review(store);
    expect(answer.bills).toHaveLength(10);
    expect(answer.bills.every((bill) => bill.card.label?.startsWith("合成合成"))).toBe(true);
    const bytes = new TextEncoder().encode(JSON.stringify({ apiVersion: 2, ...answer })).length;
    expect(bytes).toBeLessThan(8 * 1024);
  });
});

/**
 * The reported state as the view read it until 2026-11-21: the full state,
 * with the count of the statements before the window and the scheduled
 * payments (`queryDatedState(sql, { date })`, the call this branch replaced).
 */
const fullState: UpcomingReportedStateRead = (sql, date) => queryDatedState(sql, { date });

/** The view's answer as JSON text, over the state it reads and over the full state. */
async function bothAnswers(store: DatedStore, date: string): Promise<[string, string]> {
  const input = { grant: WHOLE, sql: executor(store), date };
  return [
    JSON.stringify(await reviewUpcomingCardBills(input)),
    JSON.stringify(await reviewUpcomingCardBillsWith(input, fullState)),
  ];
}

describe("the reported state it reads", () => {
  test("neither the count before the window nor the scheduled payments, and the answer is the full state's", async () => {
    // The scenario plus what only the skipped reads see: statements due long
    // before the window, an undated one captured before it, and skip pages.
    const store = scenario();
    for (const [card, period, paymentDate] of [
      ["vpass:card-001", "2026-05", "2026-05-27"],
      ["vpass:card-002", "2026-04", "2026-04-26"],
      ["vpass:card-003", "2026-06", null],
    ] as const) {
      const old = statement(store, { card, period, paymentDate, minor: 2_000 });
      store.identify(old, "vpass", `acct-${card.slice(6)}`, "provider-local");
    }
    store.scheduledPage({
      fetchedAt: "2026-09-15T02:00:00Z",
      payments: [
        { usageDate: "2026-09-01", dueDate: "2026-10-10", amount: "3000", asOf: "2026-09-01" },
        { usageDate: "2026-09-02", dueDate: "2026-09-10", amount: "-500", asOf: "2026-09-01" },
      ],
    });
    store.scheduledPage({ fetchedAt: "2026-09-16T02:00:00Z", connection: "conn-2" });
    // The skipped reads find something on this store, so the comparison means something.
    const full = await queryDatedState(executor(store), { date: DATE });
    expect(full.manifest.statementsBeforeWindow.length).toBeGreaterThan(0);
    expect(full.scheduledPayments.flatMap((capture) => capture.payments)).toHaveLength(2);

    const seen: string[] = [];
    await review(store, seen);
    expect(seen).toContain(DATED_STATEMENTS_SQL);
    expect(seen).not.toContain(DATED_STATEMENTS_BEFORE_WINDOW_SQL);
    expect(seen).not.toContain(DATED_SCHEDULED_PAYMENTS_SQL);

    for (const date of [DATE, "2026-09-26", "2026-10-01", "2026-08-20"]) {
      const [read, before] = await bothAnswers(store, date);
      expect(read).toBe(before);
    }
  });

  test("on random stores, the answer is byte-identical to the full state's", async () => {
    // mulberry32: a fixed seed, so a failure replays.
    let seed = 0x0b11;
    const random = (n: number): number => {
      seed = (seed + 0x6d2b79f5) | 0;
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return Math.floor((((t ^ (t >>> 14)) >>> 0) / 4_294_967_296) * n);
    };
    const pad = (n: number) => String(n).padStart(2, "0");
    const seen = { answers: 0, counted: 0, scheduled: 0, compared: 0, unknown: 0 };
    for (let round = 0; round < 10; round += 1) {
      const store = new DatedStore();
      for (let card = 0; card < 5; card += 1) {
        const sourceAccount = `vpass:card-00${card}`;
        const bank =
          random(5) === 0 ? `smbc-bank:synthetic-${card}` : random(2) === 0 ? BANK_A : BANK_B;
        // Distinct months per card: one statement capture per card month.
        for (let month = 4; month <= 10; month += 1) {
          if (random(3) === 0) continue;
          const period = `2026-${pad(month)}`;
          const kind = random(10);
          const capture = statement(store, {
            card: sourceAccount,
            period,
            paymentDate: kind === 0 ? null : `${period}-${pad(20 + random(9))}`,
            minor: kind === 1 ? null : kind === 2 ? -random(5_000) : 1 + random(90_000),
          });
          if (random(4) !== 0)
            store.identify(capture, "vpass", `acct-card-${card}`, "provider-local");
          if (random(3) === 0)
            accept(store, capture, {
              card: sourceAccount,
              period,
              bank,
              debitDate: `${period}-${pad(20 + random(9))}`,
            });
        }
      }
      for (let index = 0; index < 6; index += 1) {
        const at = `2026-${pad(5 + random(7))}-${pad(1 + random(28))}T01:00:00Z`;
        balances(store, at, [
          [BANK_A, random(8) === 0 ? null : random(200_000), "acct-bank-a"],
          [BANK_B, random(200_000), random(6) === 0 ? "acct-bank-a" : "acct-bank-b"],
        ]);
      }
      for (let index = 0; index < 4; index += 1) {
        const month = pad(4 + random(7));
        store.scheduledPage({
          fetchedAt: `2026-${month}-${pad(1 + random(28))}T02:00:00Z`,
          connection: `conn-${random(2)}`,
          published: random(4) !== 0,
          payments: Array.from({ length: random(4) }, () => ({
            usageDate: `2026-${month}-01`,
            dueDate: `2026-${pad(4 + random(8))}-10`,
            amount: String(1 + random(9_000)),
            asOf: `2026-${month}-01`,
          })),
        });
      }
      for (const date of ["2026-05-31", "2026-07-15", "2026-09-20", "2026-10-25", "2026-11-30"]) {
        const full = await queryDatedState(executor(store), { date });
        if (full.manifest.statementsBeforeWindow.length > 0) seen.counted += 1;
        if (full.scheduledPayments.some((capture) => capture.payments.length > 0))
          seen.scheduled += 1;
        const [read, before] = await bothAnswers(store, date);
        expect(read).toBe(before);
        const answer = JSON.parse(read) as { review: UpcomingCardBillsReview };
        for (const line of answer.review.byDebitAccount)
          if (line.covers === "unknown") seen.unknown += 1;
          else seen.compared += 1;
        seen.answers += 1;
      }
    }
    // The random worlds reach states the skipped reads find something in, and
    // answers with both compared and unknown lines.
    expect(seen.answers).toBe(10 * 5);
    expect(seen.counted).toBeGreaterThan(20);
    expect(seen.scheduled).toBeGreaterThan(10);
    expect(seen.compared).toBeGreaterThan(10);
    expect(seen.unknown).toBeGreaterThan(10);
  }, 60_000);

  test("scheduled payments past the row bound no longer blank every balance", async () => {
    // The one answer that differs: the full state refused this store for a
    // read the view never used, and every balance read `missing`.
    const store = scenario();
    store.scheduledPage({
      fetchedAt: "2026-09-15T02:00:00Z",
      payments: Array.from({ length: 5_001 }, (_, index) => ({
        usageDate: "2026-09-01",
        dueDate: "2026-10-10",
        amount: String(1 + index),
        asOf: "2026-09-01",
      })),
    });
    await expect(queryDatedState(executor(store), { date: DATE })).rejects.toBeInstanceOf(
      DatedStateLimitError,
    );
    const input = { grant: WHOLE, sql: executor(store), date: DATE };
    const before = await reviewUpcomingCardBillsWith(input, fullState);
    if (!before.ok) throw new Error("refused");
    const listed = before.review.byDebitAccount.flatMap((line) =>
      line.balance === null ? [] : [line.balance],
    );
    expect(listed.length).toBeGreaterThan(0);
    for (const balance of listed)
      expect(balance).toEqual({
        unit: "JPY",
        status: "missing",
        reason: "reported_state_limit_exceeded",
        capturedAt: null,
      });
    // Now the answer is the one this store gives without the scheduled page.
    expect(JSON.stringify(await review(store))).toBe(JSON.stringify(await review(scenario())));
  });
});

const V2 = (digit: string) => `moneyforward-account-v2-${digit.repeat(64)}`;
interface Link {
  unit: string;
  /** The link's own state and last fetch. */
  state?: "ok" | "error" | "unrecognized";
  fetchedAt?: string | null;
  /** The page's total, or null when its parse is not published. */
  total: number | null;
  productMissing?: boolean;
}
/** One MoneyForward run: its accounts index and a detail page per link, in order. */
function moneyForward(store: DatedStore, at: string, links: readonly Link[]): number[] {
  const index = store.capture({
    source: "moneyforward-me",
    dataset: "accounts-index",
    parser: "moneyforward-link-status",
    fetchedAt: at,
    artifactKey: "accounts.html",
  });
  return links.map((link, position) => {
    const ordinal = position + 1;
    store.db.run(
      `INSERT INTO aggregator_link_status_observations(parse_run_id,ordinal,link_state,reason,
         provider_last_fetched_at,provider_failed_at,observed_at,raw_locator) VALUES(?,?,?,?,?,NULL,?,?)`,
      [
        index.parse,
        ordinal,
        link.state ?? "ok",
        link.state === "error" ? "error_other" : null,
        link.fetchedAt === undefined ? "2026-09-18T07:44:00.000Z" : link.fetchedAt,
        at,
        `html:accounts-index:row-${ordinal}`,
      ],
    );
    const detail = store.capture({
      source: "moneyforward-me",
      dataset: "account-detail",
      parser: link.total === null ? "synthetic-boundary" : INSTITUTION_TOTAL_PARSER,
      fetchedAt: at,
      artifactKey: `account-detail-${String(ordinal).padStart(2, "0")}.html`,
      unitKey: link.unit,
      inRun: index.run,
      balances:
        link.total === null
          ? []
          : [
              {
                account: `moneyforward-me:${link.unit}`,
                metric: INSTITUTION_TOTAL_METRIC,
                instrument: "JPY",
                minor: link.total,
              },
              // Another measure a detail page can state: never the total.
              {
                account: `moneyforward-me:${link.unit}`,
                metric: "reported_point_value_jpy",
                instrument: "JPY",
                minor: 7,
              },
            ],
    });
    // The parser states the first on every page.
    for (const locator of [
      "html:account-detail:securities_holdings_unobserved",
      ...(link.productMissing ? [PRODUCT_MISSING_LOCATOR] : []),
    ])
      store.db.run(
        "INSERT INTO parse_issues(parse_run_id,code,locator,severity,impact,message) VALUES(?,'row_unreadable',?,'warning','field','synthetic')",
        [detail.parse, locator],
      );
    return detail.artifact;
  });
}
/** A connection review (ADR 0133) of `unit` pinning `accounts` of the bank, or an unresolved one. */
function connection(
  store: DatedStore,
  unit: string,
  detail: number,
  accounts: readonly string[] | null,
  options: {
    producer?: string;
    outcome?: "success" | "failure";
    /** The bank the review names, and the dataset its evidence is from. */
    bank?: { source: string; dataset: string; parser: string };
  } = {},
): void {
  const producer = options.producer ?? "collector-r2-importer";
  store.db.run("INSERT OR IGNORE INTO producers(id) VALUES(?)", [producer]);
  if (accounts === null) {
    store.db.run(
      `INSERT INTO account_connection_reviews_v2(producer_id,connection_key,revision,label,status,
         related_source_id,reason,reason_code,verifier_version,detail_artifact_id,direct_reference_ids_json,created_at)
       VALUES(?,?,1,'Synthetic','unresolved','smbc-bank','Synthetic','no-direct-number','mf-connection-proof-v2',?,'[]','2026-09-01')`,
      [producer, unit, detail],
    );
    return;
  }
  const bank = options.bank ?? SMBC;
  store.db.run("INSERT OR IGNORE INTO sources(id,provider) VALUES(?,'synthetic')", [bank.source]);
  const direct = store.capture({
    ...bank,
    fetchedAt: "2026-08-01T01:00:00Z",
    unitKey: "synthetic-review-evidence",
  });
  const pins = accounts.map((account) => {
    const id = `sa-pin-${bank.source}-${account}`;
    if (store.db.query("SELECT 1 FROM source_accounts WHERE id=?").get(id) === null)
      store.db.run("INSERT INTO source_accounts VALUES(?,?,'collector-r2-importer',?)", [
        id,
        bank.source,
        JSON.stringify([account]),
      ]);
    return id;
  });
  store.db.run(
    `INSERT INTO account_connection_reviews_v2(producer_id,connection_key,revision,label,status,
       related_source_id,direct_producer_id,reason,reason_code,verifier_version,detail_artifact_id,
       direct_artifact_id,direct_reference_ids_json,created_at)
     VALUES(?,?,1,'Synthetic','confirmed',?,'collector-r2-importer','Synthetic','number-match',
       'mf-connection-proof-v2',?,?,?,'2026-09-01')`,
    [producer, unit, bank.source, detail, direct.artifact, JSON.stringify(pins)],
  );
  if (options.outcome === "failure")
    store.db.run("UPDATE fetch_run_reports SET normalized_outcome='failure' WHERE fetch_run_id=?", [
      direct.run,
    ]);
}
/** Bank B's own balance is from before its last card debit (08-26); bank A's is new. */
const staleBankB = () =>
  scenario((store) => {
    balances(store, "2026-08-25T01:00:00Z", [[BANK_B, 90_000, "acct-bank-b"]]);
    balances(store, "2026-09-19T01:00:00Z", [[BANK_A, 50_000, "acct-bank-a"]]);
  });
/** Bank B's line, after checking the answer against the page's wire contract. */
async function bankB(store: DatedStore) {
  const answer = await review(store);
  expect(validUpcomingCardBills(JSON.parse(JSON.stringify(answer)))).toBe(true);
  // Only bank B's line ever carries a total here.
  for (const line of answer.byDebitAccount)
    if (line.account !== "acct-bank-b") expect(line).not.toHaveProperty("institutionTotal");
  return answer.byDebitAccount.find((line) => line.account === "acct-bank-b")!;
}
const AT = "2026-09-18T21:00:00Z";

describe("the bank's total from MoneyForward (2026-12-24 amendment)", () => {
  test("stands beside a line only the bank's old balance keeps unknown; covers does not change", async () => {
    const store = staleBankB();
    const before = await bankB(store);
    expect(before).toMatchObject({
      covers: "unknown",
      reasons: ["balance_before_previous_debit"],
    });
    const [detail] = moneyForward(store, AT, [{ unit: V2("a"), total: 200_000 }]);
    // Bank B is one of the accounts the connection holds.
    connection(store, V2("a"), detail!, ["smbc-bank:synthetic-other", BANK_B]);
    expect(await bankB(store)).toEqual({
      ...before,
      institutionTotal: {
        source: "moneyforward-me",
        value: "200000",
        unit: "JPY",
        status: "exact",
        providerFetchedAt: "2026-09-18T07:44:00.000Z",
        atLeastBills: true,
      },
    });
  });

  test("a total below the bills, and one that leaves a product out", async () => {
    for (const [link, atLeastBills] of [
      [{ unit: V2("a"), total: 19_999 }, false],
      [{ unit: V2("a"), total: 19_999, productMissing: true }, null],
    ] as const) {
      const store = staleBankB();
      const [detail] = moneyForward(store, AT, [link]);
      connection(store, V2("a"), detail!, [BANK_B]);
      expect((await bankB(store)).institutionTotal).toMatchObject({ value: "19999", atLeastBills });
    }
  });

  test("a review that pins another reference of the same account entity holds the account", async () => {
    const alias = "smbc-bank:synthetic-b-second";
    const store = staleBankB();
    balances(store, "2026-08-24T01:00:00Z", [[alias, 90_000, "acct-bank-b"]]);
    const [detail] = moneyForward(store, AT, [{ unit: V2("a"), total: 200_000 }]);
    connection(store, V2("a"), detail!, [alias]);
    expect((await bankB(store)).institutionTotal).toMatchObject({ value: "200000" });
  });

  test("the page is the newest run's, by the link's ordinal and unit", async () => {
    const store = staleBankB();
    const [detail] = moneyForward(store, "2026-09-17T21:00:00Z", [
      { unit: V2("a"), total: 111_111 },
    ]);
    connection(store, V2("a"), detail!, [BANK_B]);
    moneyForward(store, AT, [
      { unit: V2("b"), total: 222_222 },
      { unit: V2("a"), total: 333_333, fetchedAt: "2026-09-18T08:00:00.000Z" },
    ]);
    expect((await bankB(store)).institutionTotal).toMatchObject({
      value: "333333",
      providerFetchedAt: "2026-09-18T08:00:00.000Z",
    });
    // The newest index no longer names the connection: the older total is not used.
    moneyForward(store, "2026-09-19T21:00:00Z", [{ unit: V2("b"), total: 222_222 }]);
    expect(await bankB(store)).not.toHaveProperty("institutionTotal");
  });

  describe("nothing is shown unless one confirmed, working connection holds the account", () => {
    const link = { unit: V2("a"), total: 200_000 };
    const cases: [string, (store: DatedStore) => void][] = [
      ["no review", (store) => void moneyForward(store, AT, [link])],
      [
        "an unresolved review",
        (store) => connection(store, V2("a"), moneyForward(store, AT, [link])[0]!, null),
      ],
      [
        "a review that pins other accounts of the bank",
        (store) =>
          connection(store, V2("a"), moneyForward(store, AT, [link])[0]!, [
            "smbc-bank:synthetic-other",
          ]),
      ],
      [
        "a review of another bank that pins a reference of the same text",
        (store) =>
          connection(store, V2("a"), moneyForward(store, AT, [link])[0]!, [BANK_B], {
            bank: {
              source: "prestia",
              dataset: "prestia-bank-balance-html",
              parser: "synthetic-prestia",
            },
          }),
      ],
      [
        "a second chain that does not confirm it",
        (store) => {
          const [detail] = moneyForward(store, AT, [link]);
          connection(store, V2("a"), detail!, [BANK_B]);
          connection(store, V2("a"), detail!, null, { producer: "synthetic-second" });
        },
      ],
      [
        "a review whose evidence is no longer eligible",
        (store) =>
          connection(store, V2("a"), moneyForward(store, AT, [link])[0]!, [BANK_B], {
            outcome: "failure",
          }),
      ],
      [
        "two connections that hold it",
        (store) => {
          const details = moneyForward(store, AT, [link, { unit: V2("b"), total: 300_000 }]);
          connection(store, V2("a"), details[0]!, [BANK_B]);
          connection(store, V2("b"), details[1]!, [BANK_B]);
        },
      ],
      ...(
        [
          ["a link in error", { ...link, state: "error" }],
          ["a link whose state is not recognized", { ...link, state: "unrecognized" }],
          ["a link with no fetch time", { ...link, fetchedAt: null }],
          [
            "a link last fetched on the previous debit's date",
            { ...link, fetchedAt: "2026-08-26T07:00:00.000Z" },
          ],
          ["a page with no published total", { ...link, total: null }],
          ["a positional unit", { ...link, unit: "account-01" }],
        ] satisfies [string, Link][]
      ).map(([name, changed]): [string, (store: DatedStore) => void] => [
        name,
        (store) =>
          connection(store, changed.unit, moneyForward(store, AT, [changed])[0]!, [BANK_B]),
      ]),
    ];
    // One test per case: each builds a store of its own.
    test.each(cases)("%s", async (_name, arrange) => {
      const store = staleBankB();
      arrange(store);
      const line = await bankB(store);
      expect(line.reasons).toEqual(["balance_before_previous_debit"]);
      expect(line.institutionTotal).toBeUndefined();
      store.db.close();
    });
  });

  test("ten cards on four lines, each with a total, stay under 8 KB", async () => {
    // Two banks and two debit dates, as in the ten-card test above, with both
    // banks' own balances too old.
    const store = new DatedStore();
    for (let n = 1; n <= 10; n++) {
      const name = `card-${String(n).padStart(3, "0")}`;
      const card = `vpass:${name}`;
      // A full-width card name of 20 characters with its ordinal (ADR 0120).
      entity(store, `acct-${name}`, `${"合成".repeat(10)}（${name}）`, "provider-local");
      for (const [period, paymentDate] of [
        ["2026-08", "2026-08-27"],
        ["2026-09", n % 3 === 0 ? "2026-10-05" : "2026-09-27"],
      ] as const) {
        const captured = statement(store, { card, period, paymentDate, minor: 123_456 + n });
        store.identify(captured, "vpass", `acct-${name}`, "provider-local");
        if (period === "2026-08")
          accept(store, captured, {
            card,
            period,
            bank: n % 2 === 0 ? BANK_A : BANK_B,
            debitDate: "2026-08-27",
          });
      }
    }
    balances(store, "2026-08-25T01:00:00Z", [
      [BANK_A, 1_000_000, "acct-bank-a"],
      [BANK_B, 1_000_000, "acct-bank-b"],
    ]);
    const details = moneyForward(store, AT, [
      { unit: V2("a"), total: 1_234_567 },
      { unit: V2("b"), total: 1_234_567 },
    ]);
    connection(store, V2("a"), details[0]!, [BANK_A]);
    connection(store, V2("b"), details[1]!, [BANK_B]);
    const answer = await review(store);
    expect(answer.bills).toHaveLength(10);
    expect(answer.byDebitAccount.map((line) => line.institutionTotal?.atLeastBills)).toEqual([
      true,
      true,
      true,
      true,
    ]);
    const bytes = new TextEncoder().encode(JSON.stringify({ apiVersion: 2, ...answer })).length;
    expect(bytes).toBeLessThan(8 * 1024);
  });

  test("it is read once, and only when a line needs it", async () => {
    const seen: string[] = [];
    await review(scenario(), seen);
    expect(seen).not.toContain(INSTITUTION_TOTALS_SQL);
    seen.length = 0;
    const store = staleBankB();
    const before = (store.db.query("SELECT total_changes() AS n").get() as { n: number }).n;
    await review(store, seen);
    expect(seen.filter((sql) => sql === INSTITUTION_TOTALS_SQL)).toHaveLength(1);
    expect((store.db.query("SELECT total_changes() AS n").get() as { n: number }).n).toBe(before);
  });

  test("the metric and the missing-product locator are the detail parser's own", () => {
    const html = readFileSync(
      new URL(
        "../../../tests/fixtures/observation-pipeline/moneyforward/bank-detail-balances.html",
        import.meta.url,
      ),
    );
    const parsed = moneyForwardDetailBalances.parse(html, {
      id: 1,
      sourceId: "moneyforward-me",
      dataset: "account-detail",
      artifactKey: "account-detail-01.html",
      fetchUnitKey: V2("a"),
      runStatus: "success",
      runFailureCount: 0,
      statementState: null,
      period: null,
      url: null,
      mime: "text/html",
      fetchedAt: "2099-02-01T00:00:00Z",
      sha256: "a".repeat(64),
    });
    expect(moneyForwardDetailBalances.name).toBe(INSTITUTION_TOTAL_PARSER);
    expect(parsed.observations).toMatchObject([
      { kind: "balance", metric: INSTITUTION_TOTAL_METRIC, instrument: "JPY" },
    ]);
    // This page lists a product with no amount.
    expect(parsed.issues?.map((issue) => issue.locator)).toContain(PRODUCT_MISSING_LOCATOR);
  });

  test("without table statistics, no table but the bounded ones is scanned", () => {
    const db = fullCoreSchema();
    try {
      const plan = (
        db.query(`EXPLAIN QUERY PLAN ${INSTITUTION_TOTALS_SQL}`).all("moneyforward-me") as {
          detail: string;
        }[]
      ).map((row) => row.detail);
      expect(plan).toContain(
        "SEARCH a USING INDEX idx_fetch_artifacts_source_dataset_time (source_id=? AND artifact_role=? AND dataset=?)",
      );
      // The bounded sets (one index, its links, a review's pins), and the review
      // tables, which hold one row per change of a connection's review: the
      // view keeps their union, as in every read of it.
      expect(new Set(plan.filter((line) => /^SCAN /u.test(line)))).toEqual(
        new Set([
          "SCAN newest",
          "SCAN l",
          "SCAN r",
          "SCAN pin VIRTUAL TABLE INDEX 1:",
          "SCAN account_connection_reviews",
          "SCAN account_connection_reviews_v2",
        ]),
      );
      expect(new Set(plan.filter((line) => /AUTOMATIC/u.test(line)))).toEqual(
        new Set(["SEARCH c USING AUTOMATIC COVERING INDEX (connection_key=?)"]),
      );
      // The detail page is reached by its run and key, never by a key index
      // SQLite builds over every artifact of the store.
      expect(plan).toContain(
        "SEARCH a USING INDEX sqlite_autoindex_fetch_artifacts_1 (fetch_run_id=? AND artifact_key=?)",
      );
    } finally {
      db.close();
    }
  }, 60_000);
});

describe("an owner setting's bank account", () => {
  test("a bank no settlement or other card names is still resolved", async () => {
    // Bank C is named only by card-003's setting, and no settlement was
    // accepted against it: its balance is still read by its entity.
    const BANK_C = "smbc-bank:synthetic-c";
    const store = scenario((inner) => {
      balances(inner, "2026-09-19T01:00:00Z", [
        [BANK_A, 50_000, "acct-bank-a"],
        [BANK_B, 10_000, "acct-bank-b"],
        [BANK_C, 6_000, "acct-bank-c"],
      ]);
    });
    const base = executor(store);
    const outcome = await reviewUpcomingCardBills({
      grant: WHOLE,
      sql: {
        ...base,
        all: async <T>(sql: string, args: readonly unknown[]) => {
          if (sql === CARD_DEBIT_ACCOUNT_SETTINGS_SQL)
            return [
              {
                setting_id: "cdas_" + "c".repeat(64),
                revision: 1,
                action: "record",
                card_account_id: "acct-card-003",
                bank_account_id: "acct-bank-c",
                valid_from: "2026-10-01",
                valid_to: null,
                decision_revision_id: "dr-synthetic",
                recorded_at: "2026-09-01T00:00:00.000Z",
                changed_at: "2026-09-01T00:00:00.000Z",
              },
            ] as T[];
          if (sql === CARD_DEBIT_ACCOUNT_SETTING_BANKS_SQL)
            return [
              { account_id: "acct-bank-c", source_id: "smbc-bank", reference: BANK_C },
            ] as T[];
          return base.all<T>(sql, args);
        },
      },
      date: DATE,
    });
    if (!outcome.ok) throw new Error(JSON.stringify(outcome.error));
    expect(
      outcome.review.byDebitAccount.find((line) => line.account === "acct-bank-c"),
    ).toMatchObject({
      debitDate: "2026-10-05",
      balance: { value: "6000", status: "exact" },
      covers: "yes",
      reasons: [],
    });
  });
});

describe("cost and authority", () => {
  test("it writes nothing and issues only the reads it composes", async () => {
    const store = scenario();
    const before = (store.db.query("SELECT total_changes() AS n").get() as { n: number }).n;
    const seen: string[] = [];
    await review(store, seen);
    expect((store.db.query("SELECT total_changes() AS n").get() as { n: number }).n).toBe(before);
    expect(new Set(seen)).toEqual(
      new Set([
        CARD_DEBIT_ACCOUNT_CARDS_SQL,
        CARD_DEBIT_ACCOUNT_READINGS_SQL,
        CARD_DEBIT_ACCOUNT_CANDIDATES_SQL,
        CARD_DEBIT_ACCOUNT_SETTINGS_SQL,
        DATED_POSITIONS_SQL,
        DATED_BALANCES_SQL,
        DATED_SNAPSHOTS_SQL,
        DATED_STATEMENTS_SQL,
        SETTLEMENT_SQL,
        ACCOUNT_LABELS_SQL,
        ACCOUNT_REFERENCES_SQL,
        CONNECTION_REVIEWS_SQL,
        CARD_NAMES_SQL,
        EARLIER_STATEMENT_DUE_SQL,
      ]),
    );
    // One keyed read per card with a statement whose debit account is
    // answered: card-001, -002, -004, -005 and -006 (card-003 has none).
    expect(seen.filter((sql) => sql === EARLIER_STATEMENT_DUE_SQL)).toHaveLength(5);
  });

  test("a narrowed grant is refused before anything is read", async () => {
    const seen: string[] = [];
    const outcome = await reviewUpcomingCardBills({
      grant: { ...WHOLE, scopes: { sources: ["vpass"], accounts: "*" } },
      sql: executor(scenario(), seen),
      date: DATE,
    });
    expect(outcome).toMatchObject({ ok: false, error: { code: "evidence_restricted" } });
    expect(seen).toEqual([]);
  });

  test("without table statistics, account labels are reached by key", () => {
    const store = scenario();
    store.db.run("DROP TABLE IF EXISTS sqlite_stat1");
    const plan = (
      store.db.query(`EXPLAIN QUERY PLAN ${ACCOUNT_LABELS_SQL}`).all('["a","b"]') as {
        detail: string;
      }[]
    ).map((row) => row.detail);
    expect(
      plan.some((line) =>
        /^SEARCH a USING INDEX sqlite_autoindex_accounts_1 \(id=\?\)/u.test(line),
      ),
    ).toBe(true);
    expect(plan.filter((line) => /^SCAN a\b/u.test(line))).toEqual([]);
  });

  test.each([
    ["vpass", "vpass:card-001"],
    ["mufg-card", "mufg-card:card-syntheticfixture"],
  ])(
    "without table statistics, one %s card's earlier statements are reached by key",
    (source, card) => {
      // On the complete CORE schema (no `sqlite_stat*` table): the card's source
      // and source account are pushed into both rankings of `CARD_BILL_FACTS_SQL`, so
      // its statement totals come from `idx_bal_obs_account` and every other
      // table by key; the only scan is of that card's own ranked rows.
      const db = fullCoreSchema();
      try {
        expect(
          db.query("SELECT name FROM sqlite_master WHERE name LIKE 'sqlite_stat%'").all(),
        ).toEqual([]);
        const plan = (
          db
            .query(`EXPLAIN QUERY PLAN ${EARLIER_STATEMENT_DUE_SQL}`)
            .all(source, card, DATE, "2026-09") as { detail: string }[]
        ).map((row) => row.detail);
        expect(plan).toContain(
          "SEARCH b USING INDEX idx_bal_obs_account (source_account=? AND metric=?)",
        );
        expect(
          plan.filter(
            (line) => /^SCAN /u.test(line) && !/^SCAN (?:\(subquery-\d+\)|ranked)$/u.test(line),
          ),
        ).toEqual([]);
        expect(plan.filter((line) => /AUTOMATIC/u.test(line))).toEqual([]);
      } finally {
        db.close();
      }
    },
    60_000,
  );
});
