import { expect, test } from "bun:test";
import {
  assessSettingAutomation,
  type SettingAutomationPair,
} from "../src/card-setting-automation.ts";
import { cardSettlementCandidate } from "../src/card-settlement.ts";
import { exactQuantity, integerDecimal } from "../src/values.ts";

const amount = exactQuantity("JPY", integerDecimal(3000));
const date = {
  kind: "local-date" as const,
  value: "2099-01-10",
  zone: "Asia/Tokyo",
  basis: "provider" as const,
};
const facts = (bankAccountId: string) =>
  cardSettlementCandidate(
    {
      ref: { kind: "balance", id: "balance:1", revision: "parse_run:1" },
      sourceId: "vpass",
      sourceAccount: "vpass:card-001",
      accountId: "card-a",
      ownerRef: "party:a",
      amount,
      paymentDate: date,
      period: "2099-01",
    },
    {
      ref: { kind: "transaction", id: "transaction:2", revision: "parse_run:2" },
      sourceId: "smbc-bank",
      sourceAccount: "smbc-bank:ordinary-yen",
      accountId: bankAccountId,
      ownerRef: "party:a",
      amount,
      occurred: date,
    },
    ["ownership:synthetic"],
  )!;
const pair = (overrides: Partial<SettingAutomationPair> = {}): SettingAutomationPair => ({
  proposalId: "cs_a",
  bankKey: "debit-a",
  facts: { ...facts("bank-a"), ownership: "established-same" },
  statementCurrent: true,
  bankCurrent: true,
  ownershipCurrent: true,
  allocationAvailable: true,
  debitIdentityAdmitted: true,
  priorDecision: false,
  providerAccount: "none",
  debitAccountMeans: "one",
  otherStatements: 0,
  ...overrides,
});
const scope = { settingId: "cdas_a", bankAccountId: "bank-a" };

test("one in-scope pair that passes every check would be accepted", () => {
  expect(assessSettingAutomation(scope, [pair()])).toEqual({
    outcome: "would_accept",
    proposalId: "cs_a",
  });
  expect(assessSettingAutomation(scope, [pair({ providerAccount: "supports" })])).toMatchObject({
    outcome: "would_accept",
  });
});

test("no debit of the setting's bank account blocks the statement", () => {
  expect(
    assessSettingAutomation(scope, [
      pair({ facts: { ...facts("bank-b"), ownership: "established-same" } }),
    ]),
  ).toEqual({ outcome: "blocked", blockers: ["bank_account_not_set"] });
  expect(assessSettingAutomation(scope, [])).toEqual({
    outcome: "blocked",
    blockers: ["bank_account_not_set"],
  });
});

test("a debit of another account neither competes nor blocks", () => {
  const other = pair({
    proposalId: "cs_b",
    bankKey: "debit-b",
    facts: { ...facts("bank-b"), ownership: "established-same" },
  });
  expect(assessSettingAutomation(scope, [pair(), other])).toEqual({
    outcome: "would_accept",
    proposalId: "cs_a",
  });
});

test("every failed check is listed once, in the closed order", () => {
  const verdict = assessSettingAutomation(scope, [
    pair({
      statementCurrent: false,
      bankCurrent: false,
      ownershipCurrent: false,
      allocationAvailable: false,
      debitIdentityAdmitted: false,
      priorDecision: true,
      providerAccount: "names_other_account",
      debitAccountMeans: "several",
      otherStatements: 1,
    }),
  ]);
  expect(verdict).toEqual({
    outcome: "blocked",
    blockers: [
      "statement_changed",
      "bank_debit_changed",
      "ownership_not_established",
      "allocation_unavailable",
      "debit_identity_not_admitted",
      "bank_account_not_single",
      "debit_has_multiple_statements",
      "prior_decision",
      "provider_account_conflict",
    ],
  });
  expect(assessSettingAutomation(scope, [pair({ debitAccountMeans: "unreviewed" })])).toEqual({
    outcome: "blocked",
    blockers: ["bank_account_review_missing"],
  });
});

test("ownership is read from the facts too, not only from the flag", () => {
  expect(
    assessSettingAutomation(scope, [pair({ facts: { ...facts("bank-a"), ownership: "unknown" } })]),
  ).toEqual({ outcome: "blocked", blockers: ["ownership_not_established"] });
});

test("two current in-scope debits compete; a stale one does not", () => {
  const second = pair({ proposalId: "cs_b", bankKey: "debit-b" });
  expect(assessSettingAutomation(scope, [pair(), second])).toEqual({
    outcome: "blocked",
    blockers: ["statement_has_multiple_debits"],
  });
  expect(assessSettingAutomation(scope, [pair(), { ...second, bankCurrent: false }])).toEqual({
    outcome: "would_accept",
    proposalId: "cs_a",
  });
});
