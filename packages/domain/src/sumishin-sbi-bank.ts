// The JSON two member pages of ドコモSMTBネット銀行 (CORE source
// `sumishin-sbi-bank`) load for themselves: the balance page, and one month of
// one account's statement (docs/sources/sumishin-sbi-bank.md). Each envelope
// keeps the page's `params` without the customer number, so an envelope that
// still holds one is refused. Only the yen ordinary deposit of the main
// account is in scope (ADR 0161).
import { hasExactKeys, isRecord, type UnknownRecord } from "./guards.ts";
import { parseLocalDate } from "./time.ts";

export const SUMISHIN_SBI_MAX_BYTES = 2 * 1024 * 1024;
export const SUMISHIN_SBI_BALANCE_SCHEMA = "sumishin-sbi-bank-balance-v1";
export const SUMISHIN_SBI_ACTIVITY_SCHEMA = "sumishin-sbi-bank-activity-v1";

/** The bank's code for yen. */
const YEN = "01";
/** The bank's code for the yen ordinary deposit of the main account. */
const MAIN_YEN_ORDINARY = "0101001";

function requireShape(condition: unknown): asserts condition {
  if (!condition) throw new Error("sumishin_sbi_shape_unsupported");
}

/** A yen amount as text. The statement writes it without commas. */
function yen(value: unknown): bigint {
  requireShape(
    typeof value === "string" &&
      value.length <= 20 &&
      /^(?:0|-?[1-9]\d*|-?[1-9]\d{0,2}(?:,\d{3})+)$/u.test(value),
  );
  return BigInt(value.replaceAll(",", ""));
}

function envelope(value: unknown, schema: string, keys: readonly string[]): UnknownRecord {
  requireShape(
    isRecord(value) && hasExactKeys(value, ["schema", ...keys]) && value.schema === schema,
  );
  const { params } = value;
  requireShape(
    isRecord(params) &&
      !Object.hasOwn(params, "customerNumber") &&
      typeof params.transactionDate === "string" &&
      /^\d{17}$/u.test(params.transactionDate),
  );
  return params;
}

/** One list per product besides the main account's. Securities are left to SBI Securities. */
const OTHER_PRODUCTS = [
  "prpsAccountData",
  "etradeSettleAcctBalData",
  "yenTermDepositBalData",
  "yenStructureDepositBalData",
  "otherOrdinaryBalData",
  "otherTermDepositBalData",
  "loanData",
] as const;

/**
 * The yen ordinary deposit of the main account, and where the same answer
 * reports products that are not read. `yenOrdinaryBalData` repeats this
 * deposit, so it is not one of them.
 */
export function readSumishinSbiBalance(value: unknown) {
  const params = envelope(value, SUMISHIN_SBI_BALANCE_SCHEMA, ["params"]);
  const main = params.mainAccountData;
  requireShape(Array.isArray(main) && main.every(isRecord));
  const isYenOrdinary = (row: UnknownRecord) =>
    row.crncyCode === YEN && row.acctType === "01" && row.busCode === "01" && row.pdType === "001";
  const index = main.findIndex(isYenOrdinary);
  requireShape(index >= 0 && main.filter(isYenOrdinary).length === 1);
  const unread = main.flatMap((_, at) => (at === index ? [] : [`mainAccountData[${at}]`]));
  for (const product of OTHER_PRODUCTS) {
    const rows = params[product];
    requireShape(Array.isArray(rows));
    if (rows.length > 0) unread.push(product);
  }
  const row = main[index]!;
  requireShape(!Object.hasOwn(row, "customerNumber"));
  return { index, row, balance: String(yen(row.bal)), unread };
}

const ACTIVITY_REQUEST = ["acctBusPdCode", "crncyCode", "dspYearMonth", "scStartKey"];
const ACTIVITY_PARAMS = [
  "accountBalance",
  "nefssErrFlag",
  "neoBankCode",
  "sbji020201Tr01",
  "scStartKey",
  "transactionDate",
  "ttlNumOfTransDtl",
];
const ACTIVITY_ROW = [
  "accountBalance",
  "balance",
  "billTypeAbbreviated",
  "depositAmount",
  "dpstWthdrwlDate",
  "ediData",
  "invoiceFlg",
  "irideDetailNo",
  "memoOutput",
  "sumry",
  "sumryCode",
  "withdrawalAmount",
];

function activityRow(value: unknown, month: string) {
  requireShape(
    isRecord(value) &&
      hasExactKeys(value, ACTIVITY_ROW) &&
      Object.values(value).every((cell) => typeof cell === "string" && cell.length <= 1024),
  );
  const raw = value as Record<string, string>;
  const id = raw.irideDetailNo!;
  const day = /^(\d{4})(\d{2})(\d{2})$/u.exec(raw.dpstWthdrwlDate!);
  requireShape(/^\d{20}$/u.test(id) && day);
  const date = day.slice(1).join("-");
  requireShape(parseLocalDate(date) && date.startsWith(month + "-"));
  const deposit = yen(raw.depositAmount);
  const withdrawal = yen(raw.withdrawalAmount);
  // The unused column of a row is always "0".
  requireShape((deposit > 0n && withdrawal === 0n) || (deposit === 0n && withdrawal > 0n));
  return {
    id,
    date,
    description: raw.sumry!,
    column: deposit > 0n ? ("depositAmount" as const) : ("withdrawalAmount" as const),
    amount: deposit - withdrawal,
    balance: yen(raw.balance),
    raw,
  };
}

/**
 * One month (`YYYY-MM`) of the main account's yen ordinary deposit, newest row
 * first as the page lists it. A lost, repeated or reordered row breaks the
 * count, an id or the running balance.
 */
export function readSumishinSbiActivity(value: unknown, month: string) {
  const params = envelope(value, SUMISHIN_SBI_ACTIVITY_SCHEMA, ["request", "params"]);
  const { request } = value as { request: unknown };
  requireShape(
    isRecord(request) &&
      hasExactKeys(request, ACTIVITY_REQUEST) &&
      request.acctBusPdCode === MAIN_YEN_ORDINARY &&
      request.crncyCode === YEN &&
      request.dspYearMonth === month.replace("-", "") &&
      request.scStartKey === "",
  );
  const list = params.sbji020201Tr01;
  requireShape(
    hasExactKeys(params, ACTIVITY_PARAMS) &&
      params.nefssErrFlag === "" &&
      // A key here looks like the start of a further page. Paging is unverified.
      params.scStartKey === "" &&
      Array.isArray(list) &&
      params.ttlNumOfTransDtl === String(list.length),
  );
  const rows = list.map((row) => activityRow(row, month));
  requireShape(new Set(rows.map((row) => row.id)).size === rows.length);
  for (const [index, row] of rows.entries()) {
    const older = rows[index + 1];
    requireShape(!older || (older.date <= row.date && older.balance + row.amount === row.balance));
  }
  return rows;
}
