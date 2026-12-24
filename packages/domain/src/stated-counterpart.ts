// What a bank row's own text states about the other side of an own transfer
// (ADR 0154). One adapter exists: SBI Shinsei's ordinary-deposit activity.
//
// An internet transfer between two of the customer's SBI Shinsei accounts is
// two rows, one in each account. Observed over every stored row of that shape
// (docs/sources/sbi-shinsei-bank.md, Transfers between own accounts): the debit
// carries `tradeTypeCode` RAF and the credit RCM, each description is the
// fixed text below followed by the other account's 15-digit number, and the
// credit's `txnReferenceNo` is the debit's plus one. Any other text, code or
// reference states no counterpart here; nothing is guessed from a name.
import type { RowLink } from "./own-transfer-proposals.ts";
import { isRecord } from "./guards.ts";

export const STATED_COUNTERPART_SOURCE = "sbi-shinsei-bank";
export const STATED_COUNTERPART_PARSER = "sbi-shinsei-savings-activity";
/** The transfer's side, by the provider's `tradeTypeCode`. */
export const SBI_SHINSEI_TRANSFER_CODES = { RAF: "debit", RCM: "credit" } as const;
/** The description up to the counterpart's account number (fullwidth `NET`, an ASCII space). */
export const SBI_SHINSEI_TRANSFER_PREFIX = "\uff2e\uff25\uff34 \u8cc7\u91d1\u632f\u66ff-";
const DESCRIPTION = new RegExp(`^${SBI_SHINSEI_TRANSFER_PREFIX}([0-9]{15})$`, "u");
const REFERENCE = /^[0-9]{10}$/u;

/** One stored bank row, as far as its counterpart is read from it. */
export interface StatedCounterpartRow {
  sourceId: string;
  parserName: string;
  externalId: string | null;
  description: string | null;
  /** The stored signed exact decimal text. */
  amount: string | null;
  /** `transaction_observations.extra_json`, parsed. */
  extra: unknown;
}

export interface StatedCounterpart {
  side: "debit" | "credit";
  link: RowLink;
}

/**
 * The other side as the row states it, or null. The side is the provider's
 * code and must agree with the amount's sign: a row that disagrees with itself
 * states nothing.
 */
export function statedCounterpart(row: StatedCounterpartRow): StatedCounterpart | null {
  if (
    row.sourceId !== STATED_COUNTERPART_SOURCE ||
    row.parserName !== STATED_COUNTERPART_PARSER ||
    !isRecord(row.extra)
  )
    return null;
  const code = row.extra["tradeTypeCode"];
  if (code !== "RAF" && code !== "RCM") return null;
  const side = SBI_SHINSEI_TRANSFER_CODES[code];
  const account = DESCRIPTION.exec(row.description ?? "")?.[1];
  if (account === undefined || row.externalId === null || !REFERENCE.test(row.externalId))
    return null;
  if ((row.amount ?? "").startsWith("-") !== (side === "debit")) return null;
  const reference = Number(row.externalId) + (side === "debit" ? 1 : -1);
  if (reference < 0 || reference > 9_999_999_999) return null;
  return {
    side,
    link: {
      counterpartAccount: `sbi-shinsei:${account}`,
      counterpartReference: String(reference).padStart(10, "0"),
    },
  };
}
