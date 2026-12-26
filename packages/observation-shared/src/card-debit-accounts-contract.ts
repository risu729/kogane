// The wire shape of `GET /api/v2/reconciliation/card-debit-accounts`
// (docs/card-settlements.md, Debit account per card; ADR 0114), checked by the
// browser before it renders the cards. Every code is checked against the
// domain's closed lists, and every answer against the evidence beside it, so
// the page never shows an answer its own evidence does not carry; the client
// recomputes nothing.
import { CARD_DEBIT_ACCOUNT_REASONS } from "../../domain/src/card-debit-account.ts";
import {
  CARD_DEBIT_ACCOUNT_ANSWER_CODES,
  CARD_DEBIT_ACCOUNT_UNKNOWN_REASONS,
  STATED_ABSENT_REASONS,
} from "../../domain/src/card-debit-account-answer.ts";
import {
  SETTLEMENT_DEBIT_DATE_REASONS,
  STATEMENT_DUE_DATE_REASONS,
} from "../../domain/src/card-settlement.ts";
import { validSourceFactRef } from "../../domain/src/events.ts";
import { validTemporalValue } from "../../domain/src/time.ts";
import { validQuantity } from "../../domain/src/values.ts";

/** The path the browser reads the cards from. */
export const CARD_DEBIT_ACCOUNTS_PATH = "/api/v2/reconciliation/card-debit-accounts";
const CARDS_LIMIT = 100;
const SETTINGS_LIMIT = 500;
const BANK_REFERENCES_LIMIT = 500;
const DATE = /^\d{4}-\d{2}-\d{2}$/u;

const record = (value: unknown): value is Record<string, any> =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const text = (value: unknown): value is string => typeof value === "string" && value.length > 0;
const nullableText = (value: unknown): boolean => value === null || text(value);
const positive = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value > 0;
const oneOf = (values: readonly string[], value: unknown): boolean =>
  typeof value === "string" && values.includes(value);
const codes = (values: readonly string[], value: unknown): boolean =>
  Array.isArray(value) && value.every((code) => oneOf(values, code));
/**
 * A date and its closed reason: the reason is there exactly when the date is
 * null, so a null date is never shown without why (INV05).
 */
const dateReason = (
  owner: Record<string, any>,
  date: string,
  reason: string,
  reasons: readonly string[],
): boolean =>
  owner[date] === null ? oneOf(reasons, owner[reason]) : !Object.hasOwn(owner, reason);
const sameAccount = (a: Record<string, any>, b: Record<string, any>): boolean =>
  a.bankSourceId === b.bankSourceId && a.bankSourceAccount === b.bankSourceAccount;

const validAccount = (value: unknown): value is Record<string, any> =>
  record(value) && text(value.bankSourceId) && text(value.bankSourceAccount);

function validReading(value: unknown): value is Record<string, any> {
  return (
    record(value) &&
    validSourceFactRef(value.readingRef) &&
    value.readingRef.kind === "typed-claim" &&
    text(value.observedAt) &&
    Array.isArray(value.accounts) &&
    value.accounts.every(validAccount) &&
    (value.accounts.length === 0
      ? value.visibleDigitCount === null
      : positive(value.visibleDigitCount)) &&
    codes(CARD_DEBIT_ACCOUNT_REASONS, value.reasons)
  );
}

function validStated(value: unknown): value is Record<string, any> {
  if (!record(value)) return false;
  if (value.status === "absent")
    return (
      oneOf(STATED_ABSENT_REASONS, value.reason) &&
      value.latest === null &&
      value.lastNamed === null
    );
  if (value.reason !== null || !validReading(value.latest)) return false;
  if (
    value.lastNamed !== null &&
    !(validReading(value.lastNamed) && value.lastNamed.accounts.length === 1)
  )
    return false;
  const named = value.latest.accounts.length;
  return value.status === "named"
    ? named === 1 &&
        value.lastNamed !== null &&
        value.lastNamed.readingRef.id === value.latest.readingRef.id
    : value.status === "conflicting"
      ? named > 1
      : value.status === "not_named" && named === 0;
}

const validMatched = (value: unknown): boolean =>
  validAccount(value) &&
  positive(value.statements) &&
  record(value.latest) &&
  text(value.latest.proposalId) &&
  nullableText(value.latest.debitDate) &&
  dateReason(value.latest, "debitDate", "debitDateReason", SETTLEMENT_DEBIT_DATE_REASONS) &&
  nullableText(value.latest.period);

/** One setting (ADR 0139): its period is ordered and it names its bank's references. */
const validSetting = (value: unknown): value is Record<string, any> =>
  record(value) &&
  text(value.settingId) &&
  positive(value.revision) &&
  oneOf(["live", "withdrawn"], value.status) &&
  text(value.bankAccountId) &&
  Array.isArray(value.accounts) &&
  value.accounts.every(validAccount) &&
  typeof value.validFrom === "string" &&
  DATE.test(value.validFrom) &&
  (value.validTo === null ||
    (typeof value.validTo === "string" &&
      DATE.test(value.validTo) &&
      value.validFrom <= value.validTo)) &&
  text(value.decisionRevisionId) &&
  text(value.recordedAt) &&
  text(value.changedAt);

/** The live setting covering the latest statement's due date, as the server picks it. */
function coveringSetting(item: Record<string, any>): Record<string, any> | undefined {
  const due = item.latestStatement?.paymentDate;
  if (!record(due) || due.kind !== "local-date" || typeof due.value !== "string") return undefined;
  return item.settings.find(
    (setting: Record<string, any>) =>
      setting.status === "live" &&
      setting.accounts.length > 0 &&
      setting.validFrom <= due.value &&
      (setting.validTo === null || due.value <= setting.validTo),
  );
}

/** Exactly the notes whose condition holds, in the closed list's order. */
const exactCodes = (value: unknown, holds: Record<string, boolean>): boolean =>
  codes(CARD_DEBIT_ACCOUNT_ANSWER_CODES, value) &&
  (value as string[]).join() ===
    CARD_DEBIT_ACCOUNT_ANSWER_CODES.filter((code) => holds[code] === true).join();

/**
 * The answer, its notes and its unknown reason agree with the evidence beside
 * it: the client never decides an answer, and one the evidence does not carry
 * is refused, never shown.
 */
function validAnswer(value: unknown, item: Record<string, any>): boolean {
  if (!record(value)) return false;
  const stated = item.stated;
  const newestSettled = item.settled[0];
  const setting = coveringSetting(item);
  if (value.basis === "owner-setting") {
    if (setting === undefined) return false;
    const holds = (account: Record<string, any>) =>
      setting.accounts.some((held: Record<string, any>) => sameAccount(held, account));
    return (
      validAccount(value.account) &&
      sameAccount(value.account, setting.accounts[0]) &&
      value.bankAccountId === setting.bankAccountId &&
      value.settingId === setting.settingId &&
      value.validFrom === setting.validFrom &&
      value.validTo === setting.validTo &&
      exactCodes(value.codes, {
        setting_differs_from_provider:
          stated.lastNamed !== null && !holds(stated.lastNamed.accounts[0]),
        setting_differs_from_settled: item.settled.some(
          (match: Record<string, any>) =>
            typeof match.latest.debitDate === "string" &&
            match.latest.debitDate >= setting.validFrom &&
            !holds(match),
        ),
      })
    );
  }
  if (setting !== undefined) return false;
  if (value.basis === "unknown") {
    if (stated.lastNamed !== null || newestSettled !== undefined) return false;
    const reason =
      stated.status === "conflicting"
        ? "stated_reading_conflicting"
        : item.proposed.length > 0
          ? "only_unreviewed_candidates"
          : "no_debit_account_evidence";
    return oneOf(CARD_DEBIT_ACCOUNT_UNKNOWN_REASONS, value.reason) && value.reason === reason;
  }
  if (!validAccount(value.account)) return false;
  if (value.basis === "provider-stated")
    return (
      stated.lastNamed !== null &&
      sameAccount(value.account, stated.lastNamed.accounts[0]) &&
      validSourceFactRef(value.readingRef) &&
      value.readingRef.id === stated.lastNamed.readingRef.id &&
      value.observedAt === stated.lastNamed.observedAt &&
      exactCodes(value.codes, {
        settled_account_differs:
          newestSettled !== undefined && !sameAccount(newestSettled, value.account),
        newer_reading_unresolved: stated.latest.readingRef.id !== stated.lastNamed.readingRef.id,
      })
    );
  return (
    value.basis === "accepted-settlement" &&
    stated.lastNamed === null &&
    newestSettled !== undefined &&
    sameAccount(value.account, newestSettled) &&
    value.proposalId === newestSettled.latest.proposalId &&
    value.debitDate === newestSettled.latest.debitDate &&
    value.debitDateReason === newestSettled.latest.debitDateReason &&
    Object.hasOwn(value, "debitDateReason") ===
      Object.hasOwn(newestSettled.latest, "debitDateReason") &&
    exactCodes(value.codes, {
      settled_accounts_differ: item.settled.length > 1,
      stated_reading_conflicting: stated.status === "conflicting",
    })
  );
}

/** Validate the wire shape only. */
export function validCardDebitAccountsReview(value: unknown): boolean {
  if (
    !record(value) ||
    value.schemaVersion !== "kogane-card-debit-accounts-v2" ||
    !record(value.manifest) ||
    !Array.isArray(value.manifest.bases) ||
    value.manifest.bases.join() !== "owner-setting,provider-stated,accepted-settlement" ||
    !Array.isArray(value.items) ||
    value.items.length > CARDS_LIMIT ||
    typeof value.cardsTruncated !== "boolean" ||
    typeof value.settingsTruncated !== "boolean" ||
    !Array.isArray(value.otherSettings) ||
    value.otherSettings.length > SETTINGS_LIMIT ||
    !value.otherSettings.every(
      (setting: unknown) => validSetting(setting) && text(setting.cardAccountId),
    ) ||
    typeof value.bankAccountsTruncated !== "boolean" ||
    !Array.isArray(value.bankAccounts) ||
    // Past the bound no choice is listed, rather than some of them.
    (value.bankAccountsTruncated && value.bankAccounts.length > 0) ||
    !value.bankAccounts.every(
      (bank: unknown) =>
        record(bank) &&
        text(bank.accountId) &&
        typeof bank.label === "string" &&
        Array.isArray(bank.references) &&
        bank.references.length > 0 &&
        bank.references.every(validAccount),
    ) ||
    new Set(value.bankAccounts.map((bank: Record<string, any>) => bank.accountId)).size !==
      value.bankAccounts.length ||
    value.bankAccounts.reduce(
      (count: number, bank: Record<string, any>) => count + bank.references.length,
      0,
    ) > BANK_REFERENCES_LIMIT
  )
    return false;
  const listedAccounts = new Set(
    value.items.flatMap((item: unknown) =>
      record(item) && record(item.card) && text(item.card.accountId) ? [item.card.accountId] : [],
    ),
  );
  if (
    // A setting of a listed card's account is listed under that card, where it can answer.
    value.otherSettings.some((setting: Record<string, any>) =>
      listedAccounts.has(setting.cardAccountId),
    ) ||
    // Past the bound no setting is listed or answers, rather than some of them.
    (value.settingsTruncated &&
      (value.otherSettings.length > 0 ||
        value.items.some(
          (item: unknown) =>
            record(item) && Array.isArray(item.settings) && item.settings.length > 0,
        )))
  )
    return false;
  return value.items.every((item: unknown) => {
    if (!record(item) || !record(item.card)) return false;
    const statement = item.latestStatement;
    return (
      oneOf(["vpass", "myjcb", "mufg-card"], item.card.sourceId) &&
      text(item.card.sourceAccount) &&
      nullableText(item.card.accountId) &&
      // A label names a CORE card account: a card has one exactly when it has the other.
      nullableText(item.card.label) &&
      (item.card.accountId === null) === (item.card.label === null) &&
      (statement === null ||
        (record(statement) &&
          validSourceFactRef(statement.ref) &&
          nullableText(statement.period) &&
          (statement.paymentDate === null || validTemporalValue(statement.paymentDate)) &&
          dateReason(statement, "paymentDate", "paymentDateReason", STATEMENT_DUE_DATE_REASONS) &&
          // A total that is not exact carries its status and reason (INV05).
          validQuantity(statement.amount))) &&
      validStated(item.stated) &&
      Array.isArray(item.settled) &&
      item.settled.every(validMatched) &&
      Array.isArray(item.proposed) &&
      item.proposed.every(validMatched) &&
      Array.isArray(item.settings) &&
      item.settings.length <= SETTINGS_LIMIT &&
      // A setting names a CORE card account; a card without one has none.
      (item.settings.length === 0 || item.card.accountId !== null) &&
      item.settings.every(validSetting) &&
      validAnswer(item.answer, item)
    );
  });
}
