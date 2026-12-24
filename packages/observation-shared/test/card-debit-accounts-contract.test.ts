// The wire contract of the per-card debit account answer (ADR 0114, owner
// settings ADR 0139): closed
// codes only, and an answer that agrees with the evidence it names, so the
// page never shows an account its own evidence does not carry. Every value is
// invented.
import { expect, test } from "bun:test";
import { validApiResponse } from "../src/api-validation.ts";
import {
  CARD_DEBIT_ACCOUNTS_PATH,
  validCardDebitAccountsReview,
} from "../src/card-debit-accounts-contract.ts";

const SMBC = { bankSourceId: "smbc-bank", bankSourceAccount: "smbc-bank:synthetic-a" };
const SHINSEI = { bankSourceId: "sbi-shinsei-bank", bankSourceAccount: "sbi-shinsei:synthetic-b" };
const reading = (id: number, accounts: unknown[]) => ({
  readingRef: {
    kind: "typed-claim",
    id: `card_debit_account_statement:${id}`,
    revision: "reader:synthetic-1",
  },
  observedAt: "2098-01-12T00:00:00Z",
  accounts,
  visibleDigitCount: accounts.length > 0 ? 4 : null,
  reasons: accounts.length > 0 ? [] : ["no_matching_account"],
});
const matched = (account: typeof SMBC, proposalId: string) => ({
  ...account,
  statements: 2,
  latest: { proposalId, debitDate: "2098-01-10", period: "2098-01" },
});

function card(overrides: Record<string, unknown> = {}) {
  const named = reading(7, [SMBC]);
  return {
    card: {
      sourceId: "myjcb",
      sourceAccount: "myjcb:synthetic:root",
      accountId: "acct-1",
      label: "Synthetic card",
    },
    latestStatement: {
      ref: { kind: "balance", id: "balance:3", revision: "parse_run:2" },
      period: "2098-01",
      paymentDate: {
        kind: "local-date",
        value: "2098-01-10",
        zone: "Asia/Tokyo",
        basis: "provider",
      },
      amount: {
        unitRef: "JPY",
        value: {
          status: "exact",
          value: { coefficient: "0", scale: 0 },
          normalizationVersion: "exact-arith-v1",
        },
      },
    },
    stated: { status: "named", reason: null, latest: named, lastNamed: named },
    settled: [matched(SHINSEI, "p-2")],
    proposed: [],
    settings: [],
    answer: {
      basis: "provider-stated",
      account: SMBC,
      readingRef: named.readingRef,
      observedAt: named.observedAt,
      codes: ["settled_account_differs"],
    },
    ...overrides,
  };
}
const page = (items: unknown[]) => ({
  apiVersion: 2,
  schemaVersion: "kogane-card-debit-accounts-v2",
  manifest: { bases: ["owner-setting", "provider-stated", "accepted-settlement"], cardsMax: 100 },
  items,
  cardsTruncated: false,
  otherSettings: [],
  settingsTruncated: false,
  bankAccounts: [{ accountId: "acct-bank", label: "Synthetic bank", references: [SMBC] }],
  bankAccountsTruncated: false,
});

test("a stated answer, a settled answer and an unknown one are each valid", () => {
  const vpassStated = {
    status: "absent",
    reason: "source_has_no_debit_account_statement",
    latest: null,
    lastNamed: null,
  };
  const settled = card({
    card: { sourceId: "vpass", sourceAccount: "vpass:card-001", accountId: null, label: null },
    stated: vpassStated,
    settled: [matched(SHINSEI, "p-2")],
    answer: {
      basis: "accepted-settlement",
      account: SHINSEI,
      proposalId: "p-2",
      debitDate: "2098-01-10",
      codes: [],
    },
  });
  const unknown = card({
    card: { sourceId: "vpass", sourceAccount: "vpass:card-002", accountId: null, label: null },
    latestStatement: null,
    stated: vpassStated,
    settled: [],
    proposed: [matched(SMBC, "p-3")],
    answer: { basis: "unknown", reason: "only_unreviewed_candidates" },
  });
  // The last named account answers while a newer reading names none, and says so.
  const older = card({
    stated: {
      status: "not_named",
      reason: null,
      latest: reading(8, []),
      lastNamed: reading(7, [SMBC]),
    },
    answer: {
      basis: "provider-stated",
      account: SMBC,
      readingRef: reading(7, [SMBC]).readingRef,
      observedAt: "2098-01-12T00:00:00Z",
      codes: ["settled_account_differs", "newer_reading_unresolved"],
    },
  });
  expect(validApiResponse(CARD_DEBIT_ACCOUNTS_PATH, page([card(), settled, unknown, older]))).toBe(
    true,
  );
});

test("an answer its evidence does not carry, or an unknown code, is refused", () => {
  const invalid = [
    // The stated answer names another account than the reading.
    card({
      answer: {
        basis: "provider-stated",
        account: SHINSEI,
        readingRef: reading(7, [SMBC]).readingRef,
        observedAt: "2098-01-12T00:00:00Z",
        codes: [],
      },
    }),
    // A settled answer while a reading names an account.
    card({
      answer: {
        basis: "accepted-settlement",
        account: SHINSEI,
        proposalId: "p-2",
        debitDate: null,
        codes: [],
      },
    }),
    // Unknown while an accepted settlement exists.
    card({
      stated: { status: "absent", reason: "evidence_not_recorded", latest: null, lastNamed: null },
      answer: { basis: "unknown", reason: "no_debit_account_evidence" },
    }),
    // Codes outside the closed lists.
    card({
      answer: {
        basis: "provider-stated",
        account: SMBC,
        readingRef: reading(7, [SMBC]).readingRef,
        observedAt: "2098-01-12T00:00:00Z",
        codes: ["guessed"],
      },
    }),
    card({ stated: { status: "absent", reason: "guessed", latest: null, lastNamed: null } }),
    // A named status whose reading names two accounts.
    card({
      stated: {
        status: "named",
        reason: null,
        latest: reading(8, [SMBC, SHINSEI]),
        lastNamed: reading(7, [SMBC]),
      },
    }),
    card({ card: { sourceId: "smbc-bank", sourceAccount: "x", accountId: null, label: null } }),
    // A card has a label exactly when it has an account.
    ...[undefined, null, "", 1].map((label) => card({ card: { ...card().card, label } })),
    card({ card: { ...card().card, accountId: null } }),
    // A named status whose newest reading is not the one that names the account.
    card({
      stated: {
        status: "named",
        reason: null,
        latest: reading(8, [SMBC]),
        lastNamed: reading(7, [SMBC]),
      },
    }),
    // A note the evidence does not carry, or one it carries left out.
    card({
      answer: {
        basis: "provider-stated",
        account: SMBC,
        readingRef: reading(7, [SMBC]).readingRef,
        observedAt: "2098-01-12T00:00:00Z",
        codes: [],
      },
    }),
    card({
      stated: {
        status: "not_named",
        reason: null,
        latest: reading(8, []),
        lastNamed: reading(7, [SMBC]),
      },
    }),
    // The stated answer's capture time is not its reading's.
    card({
      answer: {
        basis: "provider-stated",
        account: SMBC,
        readingRef: reading(7, [SMBC]).readingRef,
        observedAt: "2098-02-12T00:00:00Z",
        codes: ["settled_account_differs"],
      },
    }),
    // A settled answer with a note its evidence does not carry.
    card({
      stated: { status: "absent", reason: "evidence_not_recorded", latest: null, lastNamed: null },
      answer: {
        basis: "accepted-settlement",
        account: SHINSEI,
        proposalId: "p-2",
        debitDate: "2098-01-10",
        codes: ["settled_accounts_differ"],
      },
    }),
    // An unknown reason the evidence contradicts.
    card({
      stated: { status: "absent", reason: "evidence_not_recorded", latest: null, lastNamed: null },
      settled: [],
      proposed: [matched(SMBC, "p-3")],
      answer: { basis: "unknown", reason: "no_debit_account_evidence" },
    }),
    card({
      stated: { status: "absent", reason: "evidence_not_recorded", latest: null, lastNamed: null },
      settled: [],
      answer: { basis: "unknown", reason: "stated_reading_conflicting" },
    }),
  ];
  for (const item of invalid) expect(validCardDebitAccountsReview(page([item]))).toBe(false);
  expect(
    validCardDebitAccountsReview({ ...page([]), manifest: { bases: ["accepted-settlement"] } }),
  ).toBe(false);
  expect(validCardDebitAccountsReview(page(Array.from({ length: 101 }, () => card())))).toBe(false);
});

test("a statement total that is not exact carries its status and reason; a bare null is refused (INV05)", () => {
  const statement = card().latestStatement;
  const withTotal = (amount: unknown) => card({ latestStatement: { ...statement, amount } });
  for (const value of [
    { status: "unparsed", reasonCode: "stored:unparsed" },
    { status: "missing", reasonCode: "decimal_not_projected" },
  ])
    expect(validCardDebitAccountsReview(page([withTotal({ unitRef: "JPY", value })]))).toBe(true);
  for (const amount of [
    null,
    undefined,
    // An exact status carries a value, never a reason.
    { unitRef: "JPY", value: { status: "exact", reasonCode: "stored:exact" } },
  ])
    expect(validCardDebitAccountsReview(page([withTotal(amount)]))).toBe(false);
});

test("a null due or debit date carries its closed reason, and a date never has one (INV05)", () => {
  const statement = card().latestStatement;
  const undated = (debitDateReason: unknown) => ({
    ...SHINSEI,
    statements: 1,
    latest: { proposalId: "p-2", debitDate: null, debitDateReason, period: "2098-01" },
  });
  const settledOn = (latest: Record<string, unknown>, answer: Record<string, unknown>) =>
    card({
      card: { sourceId: "vpass", sourceAccount: "vpass:card-001", accountId: null, label: null },
      stated: {
        status: "absent",
        reason: "source_has_no_debit_account_statement",
        latest: null,
        lastNamed: null,
      },
      settled: [latest],
      answer: {
        basis: "accepted-settlement",
        account: SHINSEI,
        proposalId: "p-2",
        codes: [],
        ...answer,
      },
    });
  const valid = [
    ...["payment_date_absent", "payment_date_invalid"].map((paymentDateReason) =>
      card({ latestStatement: { ...statement, paymentDate: null, paymentDateReason } }),
    ),
    card({ proposed: [undated("debit_date_invalid")] }),
    settledOn(undated("debit_date_invalid"), {
      debitDate: null,
      debitDateReason: "debit_date_invalid",
    }),
  ];
  for (const item of valid) expect(validCardDebitAccountsReview(page([item]))).toBe(true);
  const invalid = [
    // A bare null, or a reason outside the closed list.
    card({ latestStatement: { ...statement, paymentDate: null } }),
    card({ latestStatement: { ...statement, paymentDate: null, paymentDateReason: "guessed" } }),
    card({ proposed: [undated(undefined)] }),
    card({ proposed: [undated("payment_date_absent")] }),
    // A date beside a reason.
    card({ latestStatement: { ...statement, paymentDateReason: "payment_date_absent" } }),
    card({
      proposed: [
        {
          ...matched(SMBC, "p-3"),
          latest: { ...matched(SMBC, "p-3").latest, debitDateReason: "debit_date_invalid" },
        },
      ],
    }),
    // The answer drops or changes the reason its settlement carries.
    settledOn(undated("debit_date_invalid"), { debitDate: null }),
    settledOn(undated("debit_date_invalid"), { debitDate: null, debitDateReason: "guessed" }),
  ];
  for (const item of invalid) expect(validCardDebitAccountsReview(page([item]))).toBe(false);
});

const setting = (overrides: Record<string, unknown> = {}) => ({
  settingId: "cdas_" + "a".repeat(64),
  revision: 1,
  status: "live",
  bankAccountId: "acct-bank",
  accounts: [SMBC],
  validFrom: "2098-01-01",
  validTo: null,
  decisionRevisionId: "dr-1",
  recordedAt: "2098-01-01T00:00:00.000Z",
  changedAt: "2098-01-01T00:00:00.000Z",
  ...overrides,
});
const ownerAnswer = (codes: string[]) => ({
  basis: "owner-setting",
  account: SMBC,
  bankAccountId: "acct-bank",
  settingId: setting().settingId,
  validFrom: "2098-01-01",
  validTo: null,
  codes,
});

test("an owner-setting answer is valid only from the live setting covering the due date", () => {
  // The stated account is SMBC, the newest settlement SHINSEI: one code.
  const answered = card({
    settings: [setting()],
    answer: ownerAnswer(["setting_differs_from_settled"]),
  });
  expect(validApiResponse(CARD_DEBIT_ACCOUNTS_PATH, page([answered]))).toBe(true);
  for (const bad of [
    // Codes must be exactly those that hold.
    card({ settings: [setting()], answer: ownerAnswer([]) }),
    // A covering setting must answer.
    card({ settings: [setting()] }),
    // A setting that does not cover the due date, or is withdrawn, cannot.
    card({
      settings: [setting({ validFrom: "2098-01-11" })],
      answer: ownerAnswer(["setting_differs_from_settled"]),
    }),
    card({
      settings: [setting({ status: "withdrawn", revision: 2 })],
      answer: ownerAnswer(["setting_differs_from_settled"]),
    }),
    // The answer repeats its setting.
    card({
      settings: [setting()],
      answer: { ...ownerAnswer(["setting_differs_from_settled"]), bankAccountId: "acct-other" },
    }),
    // A setting's period is ordered civil dates.
    card({ settings: [setting({ validFrom: "2098-01-01", validTo: "2097-12-31" })] }),
    // A card without a CORE account has no settings.
    card({
      card: {
        sourceId: "myjcb",
        sourceAccount: "myjcb:synthetic:root",
        accountId: null,
        label: null,
      },
      settings: [setting({ validFrom: "2099-01-01" })],
    }),
  ])
    expect(validApiResponse(CARD_DEBIT_ACCOUNTS_PATH, page([bad]))).toBe(false);
  // A withdrawn setting and one for a later period are listed beside a stated answer.
  expect(
    validApiResponse(
      CARD_DEBIT_ACCOUNTS_PATH,
      page([
        card({
          settings: [
            setting({ status: "withdrawn", revision: 2 }),
            setting({ validFrom: "2099-01-01" }),
          ],
        }),
      ]),
    ),
  ).toBe(true);
  // Settings of cards not listed carry their card account.
  const other = { ...page([]), otherSettings: [{ ...setting(), cardAccountId: "acct-9" }] };
  expect(validApiResponse(CARD_DEBIT_ACCOUNTS_PATH, other)).toBe(true);
  expect(
    validApiResponse(CARD_DEBIT_ACCOUNTS_PATH, { ...page([]), otherSettings: [setting()] }),
  ).toBe(false);
  expect(
    validApiResponse(CARD_DEBIT_ACCOUNTS_PATH, { ...page([]), settingsTruncated: undefined }),
  ).toBe(false);
  // A listed card's setting is listed under it, never apart, where it could not answer.
  const listedAccount = card().card.accountId;
  expect(
    validApiResponse(CARD_DEBIT_ACCOUNTS_PATH, {
      ...page([card()]),
      otherSettings: [{ ...setting(), cardAccountId: listedAccount }],
    }),
  ).toBe(false);
  // Past the bound no setting is listed, under a card or apart.
  expect(
    validApiResponse(CARD_DEBIT_ACCOUNTS_PATH, { ...page([card()]), settingsTruncated: true }),
  ).toBe(true);
  for (const truncated of [
    { ...page([]), otherSettings: [{ ...setting(), cardAccountId: "acct-9" }] },
    page([card({ settings: [setting({ validFrom: "2099-01-01" })] })]),
  ])
    expect(
      validApiResponse(CARD_DEBIT_ACCOUNTS_PATH, { ...truncated, settingsTruncated: true }),
    ).toBe(false);
});

test("the bank choices are distinct accounts with references, and none is listed past the bound", () => {
  const bank = { accountId: "acct-bank", label: "Synthetic bank", references: [SMBC] };
  const valid = (overrides: Record<string, unknown>) =>
    validApiResponse(CARD_DEBIT_ACCOUNTS_PATH, { ...page([]), ...overrides });
  expect(
    valid({ bankAccounts: [bank, { ...bank, accountId: "acct-2", references: [SHINSEI] }] }),
  ).toBe(true);
  expect(valid({ bankAccounts: [], bankAccountsTruncated: true })).toBe(true);
  for (const bad of [
    { bankAccounts: [bank], bankAccountsTruncated: true },
    { bankAccounts: [bank, bank] },
    { bankAccounts: [{ ...bank, references: [] }] },
    { bankAccounts: [{ ...bank, label: null }] },
    { bankAccounts: [{ ...bank, references: [{ bankSourceId: "smbc-bank" }] }] },
    { bankAccountsTruncated: undefined },
  ])
    expect(valid(bad)).toBe(false);
});
