// The owner's per-card debit account setting (ADR 0139): which bank account
// pays a card's bills, from which due date to which. A card company that
// states it (MyJCB) is only a hint; the owner records the setting from their
// own notes, through the change lifecycle (planned by an MCP client today;
// the screen's form is a later slice of ADR 0139).
//
// Three change kinds write it. `record` adds a setting with its period,
// `end` sets or moves its last due date, and `withdraw` takes back a setting
// that was wrong. A correction is a withdrawal and a new record. Nothing here
// reads the store; the planner and the writer do.
import { isOneOf, isRecord, isText } from "./guards.ts";
import { validLocalDateText } from "./time.ts";

export const CARD_DEBIT_ACCOUNT_SETTING_KINDS = [
  "card-debit-account.record",
  "card-debit-account.end",
  "card-debit-account.withdraw",
] as const;
export type CardDebitAccountSettingKind = (typeof CARD_DEBIT_ACCOUNT_SETTING_KINDS)[number];

export function isCardDebitAccountSettingKind(kind: unknown): kind is CardDebitAccountSettingKind {
  return isOneOf(CARD_DEBIT_ACCOUNT_SETTING_KINDS)(kind);
}

/** `card-debit-account.record`: this bank account pays this card's bills due in the period. */
export interface CardDebitAccountRecordPayload {
  cardAccountId: string;
  bankAccountId: string;
  /** The first due date covered, inclusive, a civil date in Asia/Tokyo. */
  validFrom: string;
  /** The last due date covered, inclusive; null while the setting is open. */
  validTo: string | null;
  reason: string;
}
/** `card-debit-account.end`: the setting's last covered due date is now this one. */
export interface CardDebitAccountEndPayload {
  settingId: string;
  validTo: string;
  reason: string;
}
/** `card-debit-account.withdraw`: the setting was wrong; it no longer covers any due date. */
export interface CardDebitAccountWithdrawPayload {
  settingId: string;
  reason: string;
}
export type CardDebitAccountSettingPayload =
  | CardDebitAccountRecordPayload
  | CardDebitAccountEndPayload
  | CardDebitAccountWithdrawPayload;

/** A setting's id: the writer derives it from the recording operation. */
const CARD_DEBIT_ACCOUNT_SETTING_ID = /^cdas_[0-9a-f]{64}$/u;
const ACCOUNT_ID_MAX = 256;

/**
 * The expected-revision subject of every setting of one card: the number of
 * setting rows that name the card. Any record, end or withdrawal of the card
 * moves it, so two plans for one card cannot both commit over what each read.
 */
export function cardDebitAccountSubject(cardAccountId: string): string {
  return `card-debit-account:${cardAccountId}`;
}

/** The decision subject of one setting (`decision_revisions.subject_ref`). */
export function cardDebitAccountSettingDecisionSubject(settingId: string): string {
  return `card-debit-account-setting:${settingId}`;
}

/**
 * The card sources a setting may name and the currency each issues cards in:
 * a card is debited from an account in its issuing currency (the owner,
 * 2026-12-11; ADR 0032 amendment 2026-12-11). All are Japanese issuers.
 */
export const CARD_SETTING_ISSUING_CURRENCY: Readonly<
  Record<"vpass" | "myjcb" | "mufg-card", string>
> = {
  vpass: "JPY",
  myjcb: "JPY",
  "mufg-card": "JPY",
};
export type CardSettingSource = keyof typeof CARD_SETTING_ISSUING_CURRENCY;
export function isCardSettingSource(value: unknown): value is CardSettingSource {
  return typeof value === "string" && Object.hasOwn(CARD_SETTING_ISSUING_CURRENCY, value);
}

/** The mapping roles and statuses a setting's card and bank account must have. */
export const CARD_SETTING_CARD_ROLES = ["card-statement", "card-statement-aggregate"] as const;
export const CARD_SETTING_CARD_STATUSES = ["identified", "provider-local", "aggregate"] as const;
export const CARD_SETTING_BANK_ROLES = ["deposit"] as const;
export const CARD_SETTING_BANK_STATUSES = ["identified", "provider-local"] as const;

const REASON_MAX = 1000;

/** Exact keys, closed shapes; the reason is non-blank and bounded like every kind's. */
export function validCardDebitAccountSettingPayload(
  kind: CardDebitAccountSettingKind,
  value: unknown,
): value is CardDebitAccountSettingPayload {
  if (!isRecord(value)) return false;
  if (!isText(value.reason, REASON_MAX) || value.reason.trim() === "") return false;
  const keys = Object.keys(value).sort();
  const exact = (expected: readonly string[]) =>
    keys.length === expected.length && [...expected].sort().every((key, i) => keys[i] === key);
  switch (kind) {
    case "card-debit-account.record":
      return (
        exact(["cardAccountId", "bankAccountId", "validFrom", "validTo", "reason"]) &&
        isText(value.cardAccountId, ACCOUNT_ID_MAX) &&
        isText(value.bankAccountId, ACCOUNT_ID_MAX) &&
        value.cardAccountId !== value.bankAccountId &&
        validLocalDateText(value.validFrom) &&
        (value.validTo === null ||
          (validLocalDateText(value.validTo) && value.validFrom <= value.validTo))
      );
    case "card-debit-account.end":
      return (
        exact(["settingId", "validTo", "reason"]) &&
        typeof value.settingId === "string" &&
        CARD_DEBIT_ACCOUNT_SETTING_ID.test(value.settingId) &&
        validLocalDateText(value.validTo)
      );
    case "card-debit-account.withdraw":
      return (
        exact(["settingId", "reason"]) &&
        typeof value.settingId === "string" &&
        CARD_DEBIT_ACCOUNT_SETTING_ID.test(value.settingId)
      );
  }
}

/** Two inclusive due-date periods share a day; null is an open end. */
export function settingPeriodsOverlap(
  a: { validFrom: string; validTo: string | null },
  b: { validFrom: string; validTo: string | null },
): boolean {
  return a.validFrom <= (b.validTo ?? "9999-12-31") && b.validFrom <= (a.validTo ?? "9999-12-31");
}
