// Every per-card debit account answer the service can make passes the wire
// contract the page checks before it renders (ADR 0114): random synthetic
// evidence rows and owner settings (ADR 0139), as the reads return them, go through
// `reviewCardDebitAccounts` (and so the domain rule), and the JSON answer is
// validated. A refusal here would be a valid answer the page refuses to show.
// Every value is invented.
import { expect, test } from "bun:test";
import { CARD_DEBIT_ACCOUNT_REASONS } from "../../domain/src/card-debit-account.ts";
import { validApiResponse } from "../../observation-shared/src/api-validation.ts";
import { CARD_DEBIT_ACCOUNTS_PATH } from "../../observation-shared/src/card-debit-accounts-contract.ts";
import type { Grant } from "../src/grants.ts";
import { ACCOUNT_LABELS_SQL, ACCOUNT_REFERENCES_SQL } from "../src/query/account-labels.ts";
import {
  CARD_DEBIT_ACCOUNT_CANDIDATES_SQL,
  CARD_DEBIT_ACCOUNT_CARDS_SQL,
  CARD_DEBIT_ACCOUNT_READINGS_SQL,
  CARD_DEBIT_ACCOUNT_SETTING_BANKS_SQL,
  CARD_DEBIT_ACCOUNT_SETTINGS_SQL,
  CARD_DEBIT_BANK_ACCOUNTS_SQL,
  reviewCardDebitAccounts,
} from "../src/query/card-debit-accounts.ts";

const WHOLE: Grant = {
  principal: "synthetic-reader",
  scopes: { sources: "*", accounts: "*" },
  capabilities: ["records.read"],
  budget: { maxRows: 1000, maxProposalTargets: 1, maxExplainDepth: 6 },
};
const BANKS = [
  ["smbc-bank", "smbc-bank:synthetic-a"],
  ["smbc-bank", "smbc-bank:synthetic-b"],
  ["sbi-shinsei-bank", "sbi-shinsei:synthetic-c"],
] as const;
// Few values, so ties in capture time and debit date are common.
const CAPTURES = ["2098-01-12T00:00:00Z", "2098-02-12T00:00:00Z", "2098-03-12T00:00:00Z"];
const DEBIT_DATES = ["2098-01-10", "2098-02-10", "2098-02-30", ""];
/** A setting's bank account and its references; one has none left mapped. */
const SETTING_BANKS: Record<string, (typeof BANKS)[number][]> = {
  "bank-a": [BANKS[0]],
  "bank-bc": [BANKS[1], BANKS[2]],
  "bank-gone": [],
};
const SETTING_DATES = ["2098-01-01", "2098-01-10", "2098-02-10", "2098-03-01"];

/** A small deterministic generator (mulberry32), so a failure replays. */
function generator(seed: number) {
  let state = seed;
  const next = () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const int = (n: number) => Math.floor(next() * n);
  const pick = <T>(values: readonly T[]): T => values[int(values.length)]!;
  return { int, pick, chance: (p: number) => next() < p };
}

function store(seed: number) {
  const { int, pick, chance } = generator(seed);
  const statements: Record<string, unknown>[] = [];
  const readings: Record<string, unknown>[] = [];
  const candidates: Record<string, unknown>[] = [];
  const settings: Record<string, unknown>[] = [];
  let readingId = 0;
  let settingId = 0;
  // The settings of a card account: each its newest revision, any period.
  const settle = (cardAccountId: string) => {
    for (let k = 0; k < int(3); k++) {
      const from = int(SETTING_DATES.length - 1);
      const action = pick(["record", "record", "end", "withdraw"] as const);
      const to =
        action === "end"
          ? SETTING_DATES[from + int(SETTING_DATES.length - from)]!
          : chance(0.6)
            ? null
            : SETTING_DATES[from + int(SETTING_DATES.length - from)]!;
      settings.push({
        setting_id: "cdas_" + String((settingId += 1)).padStart(64, "0"),
        revision: action === "record" ? 1 : 2,
        action,
        card_account_id: cardAccountId,
        bank_account_id: pick(Object.keys(SETTING_BANKS)),
        valid_from: SETTING_DATES[from],
        valid_to: to,
        decision_revision_id: `dr-${settingId}`,
        recorded_at: "2098-01-01T00:00:00.000Z",
        changed_at: "2098-01-02T00:00:00.000Z",
      });
    }
  };
  let evidenceId = 0;
  let proposal = 0;
  for (let n = 0; n < 1 + int(5); n++) {
    const sourceId = pick(["vpass", "myjcb", "mufg-card"] as const);
    const sourceAccount = `${sourceId}:synthetic-${n}`;
    // The view's shapes: an exact total has both decimal-v1 columns, any
    // other status neither, and null is an observation without a decimal row.
    const valueStatus = pick(["exact", "exact", "missing", "unparsed", "conflict", null]);
    if (chance(0.7))
      statements.push({
        id: n + 1,
        parse_run_id: n + 1,
        source_id: sourceId,
        source_account: sourceAccount,
        unit_ref: "JPY",
        value_status: valueStatus,
        coefficient: valueStatus === "exact" ? String(int(5) * 1000) : null,
        scale: valueStatus === "exact" ? 0 : null,
        // As json_extract returns `_kogane.paymentDate`: a date, a day that
        // does not exist, nothing, or a value that is not text.
        payment_date: pick([...DEBIT_DATES.slice(0, 3), null, 20980110]),
        as_of: null,
        period: pick(["2098-01", "2098-02", null]),
        account_id: chance(0.6) ? `acct-${n}` : null,
        owner_ref: null,
        evidence_refs_json: null,
      });
    // Readings, as the readings read groups them: each with one row per
    // candidate it was compared with, naming an account or giving a reason.
    if (sourceId === "myjcb" || chance(0.1))
      for (let r = 0; r < int(4); r++) {
        readingId += 1;
        const digits = 1 + int(7);
        const rows = [] as Record<string, unknown>[];
        for (let e = 0; e < 1 + int(3); e++) {
          const outcome = pick(["supports", "names_other_account", "not_proposed"] as const);
          const [bankSourceId, bankSourceAccount] = pick(BANKS);
          rows.push({
            reading_id: readingId,
            source_id: sourceId,
            card_source_account: sourceAccount,
            observed_at: pick(CAPTURES),
            reader_version: "synthetic-1",
            evidence_id: (evidenceId += 1),
            outcome,
            reason: outcome === "not_proposed" ? pick(CARD_DEBIT_ACCOUNT_REASONS) : null,
            proposal_json:
              outcome === "not_proposed"
                ? null
                : JSON.stringify({ bankSourceId, bankSourceAccount, visibleDigitCount: digits }),
          });
        }
        // One reading has one capture time.
        for (const row of rows) row.observed_at = rows[0]!.observed_at;
        readings.push(...rows);
      }
    for (const status of ["accepted", "proposed"])
      for (const [bankSourceId, bankSourceAccount] of BANKS)
        if (chance(0.3))
          candidates.push({
            status,
            card_source_id: sourceId,
            card_source_account: sourceAccount,
            bank_source_id: bankSourceId,
            bank_source_account: bankSourceAccount,
            statements: 1 + int(3),
            latest_key: `${pick(DEBIT_DATES)}\ncs_synthetic-${(proposal += 1) % 7}`,
            latest_period: pick(["2098-01", "2098-02", null]),
          });
  }
  // Settings of listed cards' accounts, of a card whose statement was not
  // read, and of a card account no statement names.
  for (let n = 0; n < 6; n++) if (chance(0.6)) settle(`acct-${n}`);
  if (chance(0.2)) settle("acct-elsewhere");
  return { statements, readings, candidates, settings };
}

test("every answer the service makes from random evidence passes the wire contract", async () => {
  const seen = new Set<string>();
  for (let seed = 1; seed <= 3000; seed++) {
    const rows = store(seed);
    const outcome = await reviewCardDebitAccounts({
      grant: WHOLE,
      sql: {
        all: async <T>(sql: string, binds: readonly unknown[] = []) => {
          if (sql === CARD_DEBIT_ACCOUNT_CARDS_SQL) return rows.statements as T[];
          if (sql === CARD_DEBIT_ACCOUNT_READINGS_SQL) return rows.readings as T[];
          if (sql === CARD_DEBIT_ACCOUNT_CANDIDATES_SQL) return rows.candidates as T[];
          if (sql === CARD_DEBIT_ACCOUNT_SETTINGS_SQL) return rows.settings as T[];
          if (sql === CARD_DEBIT_BANK_ACCOUNTS_SQL)
            return Object.entries(SETTING_BANKS).flatMap(([account_id, references]) =>
              references.map(([source_id, reference]) => ({
                account_id,
                label: "Synthetic " + account_id,
                source_id,
                reference,
              })),
            ) as T[];
          if (sql === CARD_DEBIT_ACCOUNT_SETTING_BANKS_SQL)
            return (JSON.parse(String(binds[0])) as string[]).flatMap((id) =>
              (SETTING_BANKS[id] ?? []).map(([source_id, reference]) => ({
                account_id: id,
                source_id,
                reference,
              })),
            ) as T[];
          if (sql === ACCOUNT_REFERENCES_SQL) return [];
          if (sql === ACCOUNT_LABELS_SQL)
            return (JSON.parse(String(binds[0])) as string[]).map((id) => ({
              id,
              label: "Synthetic label of " + id,
            })) as T[];
          throw new Error("unexpected read");
        },
        first: () => Promise.reject(new Error("unexpected read")),
      },
    });
    if (!outcome.ok) throw new Error(outcome.error.code);
    const wire: unknown = JSON.parse(JSON.stringify(outcome.review));
    if (!validApiResponse(CARD_DEBIT_ACCOUNTS_PATH, wire))
      throw new Error(`seed ${seed}: the contract refuses the service's answer`);
    // Every card with an account and every bank choice has the account's label.
    for (const { card } of outcome.review.items)
      expect(card.label).toBe(
        card.accountId === null ? null : "Synthetic label of " + card.accountId,
      );
    for (const bank of outcome.review.bankAccounts)
      expect(bank.label).toBe("Synthetic label of " + bank.accountId);
    if (outcome.review.otherSettings.length > 0) seen.add("otherSettings");
    for (const item of outcome.review.items)
      for (const setting of item.settings) seen.add(`setting:${setting.status}`);
    for (const item of outcome.review.items) {
      const { answer, stated } = item;
      const statement = item.latestStatement;
      if (statement !== null)
        seen.add(`due:${statement.paymentDateReason ?? statement.paymentDate?.kind}`);
      for (const { latest } of [...item.settled, ...item.proposed])
        seen.add(`debit:${latest.debitDate === null ? latest.debitDateReason : "dated"}`);
      seen.add(
        `${stated.status}/${answer.basis}/${"reason" in answer ? answer.reason : answer.codes.join("+")}`,
      );
    }
  }
  // The generator reaches every status, basis, note and unknown reason.
  const all = [...seen].join(" ");
  for (const fragment of [
    "named/",
    "conflicting/",
    "not_named/",
    "absent/",
    "provider-stated/settled_account_differs+newer_reading_unresolved",
    "accepted-settlement/settled_accounts_differ+stated_reading_conflicting",
    "unknown/stated_reading_conflicting",
    "unknown/only_unreviewed_candidates",
    "unknown/no_debit_account_evidence",
    "/owner-setting/ ",
    "/owner-setting/setting_differs_from_provider+setting_differs_from_settled",
    "setting:live",
    "setting:withdrawn",
    "otherSettings",
    // Every null date carries its reason (INV05).
    "due:local-date",
    "due:payment_date_absent",
    "due:payment_date_invalid",
    "debit:dated",
    "debit:debit_date_invalid",
  ])
    expect(all).toContain(fragment);
});

/** One card's statement row as the cards read returns it; every value invented. */
const statementRow = (overrides: Record<string, unknown>) => ({
  id: 1,
  parse_run_id: 1,
  source_id: "vpass",
  source_account: "vpass:card-001",
  unit_ref: "JPY",
  value_status: "exact",
  coefficient: "3000",
  scale: 0,
  payment_date: "2098-01-10",
  as_of: null,
  period: "2098-01",
  account_id: null,
  owner_ref: null,
  evidence_refs_json: null,
  ...overrides,
});

async function totalOf(row: Record<string, unknown>) {
  return await reviewCardDebitAccounts({
    grant: WHOLE,
    sql: {
      all: async <T>(sql: string) =>
        (sql === CARD_DEBIT_ACCOUNT_CARDS_SQL ? [row] : []) as unknown as T[],
      first: () => Promise.reject(new Error("unexpected read")),
    },
  });
}

test("a statement total that is not exact keeps its status and reason, never null or zero (INV05)", async () => {
  const cases: [Record<string, unknown>, unknown][] = [
    [
      statementRow({}),
      {
        unitRef: "JPY",
        value: {
          status: "exact",
          value: { coefficient: "3000", scale: 0 },
          normalizationVersion: "exact-arith-v1",
        },
      },
    ],
    ...(["missing", "unparsed", "conflict"] as const).map(
      (status): [Record<string, unknown>, unknown] => [
        statementRow({ value_status: status, coefficient: null, scale: null }),
        { unitRef: "JPY", value: { status, reasonCode: `stored:${status}` } },
      ],
    ),
    // No decimal-v1 value recorded for the observation: the view's LEFT JOIN is null.
    [
      statementRow({ value_status: null, coefficient: null, scale: null }),
      { unitRef: "JPY", value: { status: "missing", reasonCode: "decimal_not_projected" } },
    ],
  ];
  for (const [row, amount] of cases) {
    const outcome = await totalOf(row);
    if (!outcome.ok) throw new Error(outcome.error.code);
    expect(outcome.review.items[0]?.latestStatement?.amount).toEqual(amount as never);
    const wire: unknown = JSON.parse(JSON.stringify(outcome.review));
    expect(validApiResponse(CARD_DEBIT_ACCOUNTS_PATH, wire)).toBe(true);
  }
});

test("an exact total without its decimal-v1 columns, or an unknown status, fails the read", async () => {
  // CORE 0024's CHECK refuses both; a read that met one would show a value nobody stored.
  for (const row of [
    statementRow({ coefficient: null }),
    statementRow({ scale: null }),
    statementRow({ value_status: "estimated", coefficient: null, scale: null }),
  ])
    await expect(totalOf(row)).rejects.toThrow("card_debit_accounts_row_invalid");
});

test("a null due date says whether nothing is recorded or the value is not a civil date (INV05)", async () => {
  const cases: [unknown, Record<string, unknown>][] = [
    [
      "2098-01-10",
      {
        paymentDate: {
          kind: "local-date",
          value: "2098-01-10",
          zone: "Asia/Tokyo",
          basis: "provider",
        },
      },
    ],
    [null, { paymentDate: null, paymentDateReason: "payment_date_absent" }],
    ["2098-02-30", { paymentDate: null, paymentDateReason: "payment_date_invalid" }],
    [20980110, { paymentDate: null, paymentDateReason: "payment_date_invalid" }],
  ];
  for (const [stored, expected] of cases) {
    const outcome = await totalOf(statementRow({ payment_date: stored }));
    if (!outcome.ok) throw new Error(outcome.error.code);
    const statement = outcome.review.items[0]!.latestStatement!;
    const { paymentDate, paymentDateReason } = statement;
    expect(
      paymentDateReason === undefined ? { paymentDate } : { paymentDate, paymentDateReason },
    ).toEqual(expected as never);
    // The reason is a key only beside a null date.
    expect(Object.hasOwn(statement, "paymentDateReason")).toBe(paymentDate === null);
    const wire: unknown = JSON.parse(JSON.stringify(outcome.review));
    expect(validApiResponse(CARD_DEBIT_ACCOUNTS_PATH, wire)).toBe(true);
  }
});

test("a settlement without a civil debit date answers with debit_date_invalid, in its list and in the answer", async () => {
  const outcome = await reviewCardDebitAccounts({
    grant: WHOLE,
    sql: {
      all: async <T>(sql: string) =>
        (sql === CARD_DEBIT_ACCOUNT_CANDIDATES_SQL
          ? [
              {
                status: "accepted",
                card_source_id: "vpass",
                card_source_account: "vpass:card-001",
                bank_source_id: "smbc-bank",
                bank_source_account: "smbc-bank:synthetic-a",
                statements: 1,
                // The read's `debit_date` is null when `bankDebit.occurred` is not a local date.
                latest_key: "\ncs_synthetic-1",
                latest_period: "2098-01",
              },
            ]
          : []) as unknown as T[],
      first: () => Promise.reject(new Error("unexpected read")),
    },
  });
  if (!outcome.ok) throw new Error(outcome.error.code);
  const item = outcome.review.items[0]!;
  expect(item.settled[0]!.latest).toEqual({
    proposalId: "cs_synthetic-1",
    debitDate: null,
    debitDateReason: "debit_date_invalid",
    period: "2098-01",
  });
  expect(item.answer).toMatchObject({
    basis: "accepted-settlement",
    debitDate: null,
    debitDateReason: "debit_date_invalid",
  });
  const wire: unknown = JSON.parse(JSON.stringify(outcome.review));
  expect(validApiResponse(CARD_DEBIT_ACCOUNTS_PATH, wire)).toBe(true);
});
