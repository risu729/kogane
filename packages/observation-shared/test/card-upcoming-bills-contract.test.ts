// The wire contract of the upcoming view's `institutionTotal` (ADR 0114,
// 2026-12-24 amendment): only beside a line its balance alone keeps unknown,
// and only as its own figures carry it. Every value is invented.
import { describe, expect, test } from "bun:test";
import { validUpcomingCardBills } from "../src/card-upcoming-bills-contract.ts";

const exact = (value: string) => ({ value, unit: "JPY", status: "exact" });
const total = (over: object = {}) => ({
  source: "moneyforward-me",
  ...exact("200000"),
  providerFetchedAt: "2098-03-18T07:44:00.000Z",
  atLeastBills: true,
  ...over,
});
const answer = (institutionTotal: unknown, over: object = {}) => ({
  schemaVersion: "kogane-card-upcoming-bills-v1",
  view: "upcoming",
  date: "2098-03-20",
  zone: "Asia/Tokyo",
  rules: ["card-upcoming-bills-v1", "card-debit-account-answer-v2"],
  cardsMax: 100,
  cardsTruncated: false,
  bills: [],
  byDebitAccount: [
    {
      account: "acct-bank-a",
      sourceAccount: "smbc-bank:synthetic-a",
      label: null,
      debitDate: "2098-03-26",
      bills: 1,
      cardBills: exact("30000"),
      balance: { ...exact("50000"), capturedAt: "2098-02-26T01:00:00.000Z" },
      covers: "unknown",
      reasons: ["balance_before_previous_debit"],
      notes: ["other_debits_not_modelled"],
      ...(institutionTotal === undefined ? {} : { institutionTotal }),
      ...over,
    },
  ],
  notListed: [],
});

describe("institutionTotal", () => {
  test("is optional, and passes when its figures carry it", () => {
    for (const value of [
      undefined,
      total(),
      total({ value: "30000" }),
      total({ value: "29999", atLeastBills: false }),
      total({ value: "0", atLeastBills: false }),
      // Not compared: a product had no amount.
      total({ atLeastBills: null }),
    ])
      expect(validUpcomingCardBills(answer(value))).toBe(true);
  });

  test("is refused when it says what its figures do not, or is not a total", () => {
    for (const value of [
      null,
      total({ atLeastBills: false }),
      total({ value: "29999" }),
      total({ value: "-1", atLeastBills: false }),
      total({ value: "x" }),
      total({ unit: "USD" }),
      total({ status: "missing" }),
      total({ source: "smbc-bank" }),
      total({ atLeastBills: undefined }),
      total({ covers: "yes" }),
      total({ providerFetchedAt: null }),
      total({ providerFetchedAt: "2098-03-18" }),
      // After the date asked, in Tokyo.
      total({ providerFetchedAt: "2098-03-20T15:00:00.000Z" }),
    ])
      expect(validUpcomingCardBills(answer(value))).toBe(false);
  });

  test("is refused on any line but one its balance alone keeps unknown", () => {
    const refused = [
      { covers: "yes", reasons: [] },
      { reasons: ["balance_before_previous_debit", "cards_with_unknown_account"] },
      {
        reasons: ["bill_not_exact", "balance_before_previous_debit"],
        cardBills: { unit: "JPY", status: "missing", reason: "bill_not_exact" },
      },
    ];
    for (const over of refused) {
      expect(validUpcomingCardBills(answer(undefined, over))).toBe(true);
      expect(validUpcomingCardBills(answer(total(), over))).toBe(false);
    }
    // Fetched on the bill's own due date: it may already show the debit.
    const today = { debitDate: "2098-03-20" };
    expect(validUpcomingCardBills(answer(total(), today))).toBe(true);
    expect(
      validUpcomingCardBills(
        answer(total({ providerFetchedAt: "2098-03-20T01:00:00.000Z" }), today),
      ),
    ).toBe(false);
  });
});
