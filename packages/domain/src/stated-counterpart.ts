// What a bank row's own text states about the other side of an own transfer
// (ADR 0154). Two readings exist: the account number between two SBI Shinsei
// accounts (`statedCounterpart`), and the holder's name between SMBC and SBI
// Shinsei (`statedHolder`, at the end).
//
// An internet transfer between two of the customer's SBI Shinsei accounts is
// two rows, one in each account. Observed over every stored row of that shape
// (docs/sources/sbi-shinsei-bank.md, Transfers between own accounts): the debit
// carries `tradeTypeCode` RAF and the credit RCM, each description is the
// fixed text below followed by the other account's 15-digit number, and the
// credit's `txnReferenceNo` is the debit's plus one. Any other text, code or
// reference states no counterpart here; nothing is guessed from a name.
import type { RowHolder, RowLink } from "./own-transfer-proposals.ts";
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

// ---------------------------------------------------------------------------
// The holder a transfer between two banks names.

/** The SMBC side: yen ordinary-deposit rows. */
export const SMBC_TRANSFER_SOURCE = "smbc-bank";
export const SMBC_TRANSFER_PARSER = "smbc-direct-transactions";

/**
 * The fixed texts before the other side's holder, per bank and side, as
 * observed on transfers between the two banks (docs/sources/sbi-shinsei-bank.md
 * and docs/sources/smbc-bank.md, Transfers to another bank). An SBI Shinsei
 * text counts only with its own `tradeTypeCode`. The last SMBC text is in no
 * observed pair; it is read so that such a credit counts as a candidate.
 */
export const HOLDER_TEXTS = [
  {
    bank: "sbi-shinsei",
    side: "credit",
    code: "REB",
    route: "transfer",
    prefix: "\u632f\u8fbc\u30fb\u632f\u66ff:",
  },
  {
    bank: "sbi-shinsei",
    side: "credit",
    code: "RCE",
    route: "kotora",
    prefix: "\u3053\u3068\u3089 ",
  },
  {
    bank: "sbi-shinsei",
    side: "debit",
    code: "RAH",
    route: "kotora",
    prefix: "\u3053\u3068\u3089 ",
  },
  {
    bank: "smbc",
    side: "debit",
    code: null,
    route: "transfer",
    prefix: "\u30d1\u30bd\u30b3\u30f3\u632f\u8fbc ",
  },
  { bank: "smbc", side: "debit", code: null, route: "kotora", prefix: "CT " },
  { bank: "smbc", side: "credit", code: null, route: "kotora", prefix: "CT " },
  { bank: "smbc", side: "credit", code: null, route: "transfer", prefix: "\u632f\u8fbc\u3000" },
] as const;

const BANKS = {
  "sbi-shinsei": { sourceId: STATED_COUNTERPART_SOURCE, parserName: STATED_COUNTERPART_PARSER },
  smbc: { sourceId: SMBC_TRANSFER_SOURCE, parserName: SMBC_TRANSFER_PARSER },
} as const;
/** A holder as banks print one: halfwidth kana, Latin capitals, digits and `( ) . - /`, at least two parts. */
const HOLDER = /^[\uff66-\uff9fA-Z0-9().\-/]+(?: [\uff66-\uff9fA-Z0-9().\-/]+)+$/u;

/** The other side's holder as the row prints it, or null when it prints none in a known text. */
export function statedHolder(
  row: Omit<StatedCounterpartRow, "externalId">,
): { side: "debit" | "credit"; link: RowHolder } | null {
  const side = (row.amount ?? "").startsWith("-") ? "debit" : "credit";
  const code = isRecord(row.extra) ? row.extra["tradeTypeCode"] : undefined;
  for (const text of HOLDER_TEXTS) {
    const bank = BANKS[text.bank];
    if (
      row.sourceId !== bank.sourceId ||
      row.parserName !== bank.parserName ||
      text.side !== side ||
      (text.code !== null && text.code !== code) ||
      !row.description?.startsWith(text.prefix)
    )
      continue;
    const holder = row.description.slice(text.prefix.length);
    if (HOLDER.test(holder))
      return { side, link: { counterpartHolder: holder, route: text.route } };
  }
  return null;
}
