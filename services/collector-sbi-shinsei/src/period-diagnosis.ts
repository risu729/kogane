// Failure diagnosis for the SBI Shinsei selected-period contract
// (packages/parsers/src/sbi-shinsei-period-contract.ts). The contract only says
// "refused"; this walk repeats its checks to name the first one that refuses,
// as a closed code. It lives here, not in the contract module, so the parser's
// code digest (and so its release) does not change for a diagnostic.
// `test/period-diagnosis.test.ts` keeps the two in step.
import {
  isNotYetPosted,
  type SavingsPeriodScope,
} from "../../../packages/parsers/src/sbi-shinsei-period-contract.ts";
import {
  compactDate,
  decimal,
  exactObject,
  nonEmptyString,
} from "../../../packages/parsers/src/parsers/sbi-shinsei-common.ts";

const fields = [
  "type",
  "fromDate",
  "toDate",
  "purgeflag",
  "currentBalance",
  "accountNo",
  "currency",
];
/**
 * Which check refused a selected-period response. Closed: a failure log may
 * carry only these names, never provider text, amounts or account numbers.
 */
const SAVINGS_PERIOD_CHECKS = [
  "root-shape",
  "request-not-empty",
  "header-shape",
  "adapter-result-code",
  "response-shape",
  "activity-wrapper-shape",
  "activity-shape",
  "empty-not-blank",
  "activity-status",
  "activity-type",
  "purge-flag",
  "rows-empty",
  "account-shape",
  "currency-shape",
  "period-shape",
  "period-order",
  "scope-account",
  "scope-currency",
  "scope-from-date",
  "scope-to-date",
  "current-balance",
  "row-shape",
  "row-reference-duplicate",
  "row-text-empty",
  "row-amount-side",
  "row-amount",
  "row-balance",
  "row-posting-date-shape",
  "row-posting-date-before-from",
  "row-posting-date-after-to",
  "memo-wrapper-shape",
  "memo-status",
  "memo-entry",
  "memo-count",
  "transformation-wrapper-shape",
  "transformation-status",
  "transformation-entry",
  "transformation-count",
  // Every check passed here although the contract refused the answer: the two disagree.
  "unclassified",
] as const;
export type SavingsPeriodCheck = (typeof SAVINGS_PERIOD_CHECKS)[number];

/** Closed detail of a refused check: a 5-digit provider status or a whole-day offset. */
export interface SavingsPeriodRejection {
  check: SavingsPeriodCheck;
  /** `activity.errorInfo.statusID` when it is a 5-digit code other than the accepted ones. */
  providerStatus?: string;
  /** For date checks: days from the requested (or echoed) bound to the refused date. */
  dayOffset?: number;
}

class SavingsPeriodContractError extends Error {
  constructor(readonly rejection: SavingsPeriodRejection) {
    super("history_response_invalid");
    this.name = "SavingsPeriodContractError";
  }
}

const bad = (
  check: SavingsPeriodCheck,
  detail: Omit<SavingsPeriodRejection, "check"> = {},
): never => {
  throw new SavingsPeriodContractError({ check, ...detail });
};
/** Runs one check; any helper error inside it is reported as that check. */
function checked<T>(check: SavingsPeriodCheck, read: () => T): T {
  try {
    return read();
  } catch (error) {
    if (error instanceof SavingsPeriodContractError) throw error;
    return bad(check);
  }
}
const exact = (value: unknown, keys: string[]) => exactObject(value, "history", keys, keys);
const strings = (value: Record<string, unknown>) => {
  for (const field of Object.values(value)) if (typeof field !== "string") throw new Error();
};
const array = (value: unknown): unknown[] => {
  if (!Array.isArray(value) || value.length > 100_000) throw new Error();
  return value;
};
/** Whole days from `from` to `to` (both `YYYY-MM-DD`), or none when implausible. */
function dayOffset(from: string, to: string): { dayOffset?: number } {
  const days = (Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000;
  return Number.isInteger(days) && Math.abs(days) <= 1_000 ? { dayOffset: days } : {};
}
function wrapper(value: unknown) {
  const block = exact(value, ["requestParam", "responseParam", "header", "errorInfo"]);
  const request = exact(block.requestParam, ["nationalid"]);
  strings(request);
  nonEmptyString(request.nationalid, "history");
  strings(exact(block.header, ["referenceNo", "systemCode", "langCode"]));
  const error = exact(block.errorInfo, ["statusID", "statusMessage"]);
  strings(error);
  return { response: block.responseParam, status: error.statusID, nationalid: request.nationalid };
}
/**
 * Names the check that refuses a selected-period response. Call it only after
 * `inspectSavingsPeriod` refused the response.
 */
export function diagnoseSavingsPeriod(
  value: unknown,
  requested?: SavingsPeriodScope,
): SavingsPeriodRejection {
  try {
    walk(value, requested);
    return { check: "unclassified" };
  } catch (error) {
    if (error instanceof SavingsPeriodContractError) return error.rejection;
    return { check: "unclassified" };
  }
}

/** The same checks, in the same order, as `inspectSavingsPeriod`; throws at the first refusal. */
function walk(value: unknown, requested?: SavingsPeriodScope): void {
  const root = checked("root-shape", () =>
    exact(value, ["requestParam", "responseParam", "header"]),
  );
  checked("request-not-empty", () => {
    if (
      array(exact(root.requestParam, ["accountActivityDetails"]).accountActivityDetails).length !==
      0
    )
      throw new Error();
  });
  const header = checked("header-shape", () => {
    const result = exactObject(
      root.header,
      "history",
      ["adapterResultCode", "newToken"],
      ["adapterResultCode"],
    );
    if (result.newToken !== undefined && typeof result.newToken !== "string") throw new Error();
    return result;
  });
  if (header.adapterResultCode !== "0") bad("adapter-result-code");
  const response = checked("response-shape", () => {
    const result = exactObject(
      root.responseParam,
      "history",
      ["activity", "memoInquiry", "summaryColumnTransformation", "sysTimeForCsvDownload"],
      ["activity", "sysTimeForCsvDownload"],
    );
    if (typeof result.sysTimeForCsvDownload !== "string") throw new Error();
    return result;
  });
  const block = checked("activity-wrapper-shape", () => wrapper(response.activity));
  const { activity, rows } = checked("activity-shape", () => {
    const result = exact(block.response, [...fields, "activityDetails"]);
    strings(Object.fromEntries(fields.map((key) => [key, result[key]])));
    return { activity: result, rows: array(result.activityDetails) };
  });
  if (block.status === "30024") {
    if (
      rows.length !== 0 ||
      fields.some((key) => activity[key] !== "") ||
      Object.keys(response).length !== 2
    )
      bad("empty-not-blank");
    return;
  }
  if (block.status !== "00000")
    bad(
      "activity-status",
      typeof block.status === "string" && /^\d{5}$/u.test(block.status)
        ? { providerStatus: block.status }
        : {},
    );
  if (activity.type !== "1") bad("activity-type");
  if (activity.purgeflag !== "Y") bad("purge-flag");
  if (rows.length === 0) bad("rows-empty");
  const accountNo = checked("account-shape", () => nonEmptyString(activity.accountNo, "history"));
  const currency = checked("currency-shape", () => nonEmptyString(activity.currency, "history"));
  if (!/^[A-Z]{3}$/u.test(currency)) bad("currency-shape");
  const fromDate = checked("period-shape", () => compactDate(activity.fromDate, "history")),
    toDate = checked("period-shape", () => compactDate(activity.toDate, "history"));
  if (fromDate > toDate) bad("period-order");
  if (requested) {
    if (accountNo !== requested.accountNo) bad("scope-account");
    if (currency !== requested.currency) bad("scope-currency");
    const requestedFrom = compactDate(requested.fromDate, "history"),
      requestedTo = compactDate(requested.toDate, "history");
    if (fromDate !== requestedFrom) bad("scope-from-date", dayOffset(requestedFrom, fromDate));
    if (toDate !== requestedTo) bad("scope-to-date", dayOffset(requestedTo, toDate));
  }
  checked("current-balance", () => decimal(activity.currentBalance, "history"));
  const seen = new Set<string>();
  for (const value of rows) {
    const row = checked("row-shape", () => {
      const result = exact(value, [
        "txnReferenceNo",
        "description",
        "credit",
        "debit",
        "postingDate",
        "balance",
        "tradeTypeCode",
      ]);
      strings(result);
      return result;
    });
    const ref = checked("row-text-empty", () => nonEmptyString(row.txnReferenceNo, "history"));
    if (seen.has(ref)) bad("row-reference-duplicate");
    seen.add(ref);
    checked("row-text-empty", () => {
      nonEmptyString(row.description, "history");
      nonEmptyString(row.tradeTypeCode, "history");
    });
    if ((row.credit === "") === (row.debit === "")) bad("row-amount-side");
    const amount = checked("row-amount", () =>
      decimal(row.credit === "" ? row.debit : row.credit, "history"),
    );
    if (amount.text.startsWith("-")) bad("row-amount");
    checked("row-balance", () => decimal(row.balance, "history"));
    const date = checked("row-posting-date-shape", () => compactDate(row.postingDate, "history"));
    if (date < fromDate) bad("row-posting-date-before-from", dayOffset(fromDate, date));
    if (date > toDate && !isNotYetPosted(date, toDate))
      bad("row-posting-date-after-to", dayOffset(toDate, date));
  }
  for (const [name, listKey, textKey, prefix] of [
    ["memoInquiry", "memoInquiryDetails", "memo", "memo"],
    [
      "summaryColumnTransformation",
      "descriptionTransformDetails",
      "descriptionTransform",
      "transformation",
    ],
  ] as const) {
    const enrichment = checked(`${prefix}-wrapper-shape`, () => wrapper(response[name]));
    if (enrichment.status !== "00000" || enrichment.nationalid !== block.nationalid)
      bad(`${prefix}-status`);
    const entries = checked(`${prefix}-wrapper-shape`, () =>
        array(exact(enrichment.response, [listKey])[listKey]),
      ),
      refs = new Set<string>();
    for (const value of entries) {
      checked(`${prefix}-entry`, () => {
        const row = exact(value, ["txnReferenceNo", textKey]);
        strings(row);
        const ref = nonEmptyString(row.txnReferenceNo, "history");
        if (!seen.has(ref) || refs.has(ref)) throw new Error();
        refs.add(ref);
      });
    }
    // First-response enrichment covers only the thirty visible rows; money rows are all returned.
    if (entries.length !== Math.min(30, rows.length)) bad(`${prefix}-count`);
  }
}
