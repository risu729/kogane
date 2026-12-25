import {
  readSumishinSbiActivity,
  readSumishinSbiBalance,
  SUMISHIN_SBI_MAX_BYTES,
} from "../../../domain/src/sumishin-sbi-bank.ts";
import type { ArtifactMeta, ParseIssue, Parser, TransactionObservation } from "../types.ts";
import { containerClaim } from "./coverage.ts";
import { exactMoney } from "./sbi-strict.ts";
import { decodeUtf8, unitScopeAdmitted } from "./util.ts";

/** The yen ordinary deposit of the login's one main account. */
const SOURCE_ACCOUNT = "sumishin-sbi-bank:main:ordinary:JPY";

const accepts = (a: ArtifactMeta, dataset: "balance" | "activity") =>
  a.sourceId === "sumishin-sbi-bank" && a.dataset === dataset && a.mime === "application/json";

function read(bytes: Uint8Array, a: ArtifactMeta, month: string | null): unknown {
  const dataset = month === null ? "balance" : "activity";
  if (
    !accepts(a, dataset) ||
    a.url !== null ||
    bytes.length > SUMISHIN_SBI_MAX_BYTES ||
    a.fetchUnitKey !== (month === null ? "balance" : "activity:JPY:" + month) ||
    a.artifactKey !== (month === null ? "balance.json" : "activity/JPY/" + month + ".json") ||
    (a.period != null && a.period !== month) ||
    (a.statementState != null && a.statementState !== "unknown") ||
    a.runStatus === "failed" ||
    ((a.runStatus !== "success" || a.runFailureCount !== 0) && !unitScopeAdmitted(a))
  )
    throw new Error("sumishin_sbi_unit_ineligible");
  try {
    return JSON.parse(decodeUtf8(bytes));
  } catch {
    throw new Error("sumishin_sbi_json_invalid");
  }
}

export const sumishinSbiBankBalance: Parser = {
  name: "sumishin-sbi-bank-balance",
  version: "1.0.0",
  accepts: (a) => accepts(a, "balance"),
  parse(bytes, a) {
    const { index, row, balance, unread } = readSumishinSbiBalance(read(bytes, a, null));
    const money = exactMoney(balance, "JPY", "balance");
    const issues = unread.map((locator): ParseIssue => ({
      code: "unknown_fields_preserved",
      locator: "json:$.params." + locator,
      severity: "info",
      impact: "none",
      message: "a product this parser does not read stays in the raw capture",
    }));
    const rawLocator = `json:$.params.mainAccountData[${index}].bal`;
    return {
      observations: [
        {
          kind: "balance",
          sourceAccount: SOURCE_ACCOUNT,
          metric: "account_balance",
          amountMinor: money.minor,
          amountText: money.text,
          amountScale: money.scale,
          instrument: "JPY",
          observedAt: a.fetchedAt,
          rawLocator,
          extra: { ...row, _kogane: { balanceScope: "main_account_yen_ordinary_deposit" } },
        },
      ],
      warnings: [],
      issues,
      coverage: [
        containerClaim({
          artifact: a,
          issues,
          observedCount: 1,
          expectedCount: 1,
          evidenceRefs: [rawLocator],
        }),
      ],
    };
  },
};

export const sumishinSbiBankActivity: Parser = {
  name: "sumishin-sbi-bank-activity",
  version: "1.0.0",
  accepts: (a) => accepts(a, "activity"),
  parse(bytes, a) {
    const month = /^activity:JPY:(\d{4}-(?:0[1-9]|1[0-2]))$/u.exec(a.fetchUnitKey ?? "")?.[1];
    if (!month) throw new Error("sumishin_sbi_unit_ineligible");
    const rows = readSumishinSbiActivity(read(bytes, a, month), month);
    const observations = rows.map((row, index): TransactionObservation => {
      const money = exactMoney(String(row.amount), "JPY", "amount");
      return {
        kind: "transaction",
        sourceAccount: SOURCE_ACCOUNT,
        externalId: row.id,
        amountMinor: money.minor,
        amountText: money.text,
        amountScale: money.scale,
        currency: "JPY",
        description: row.description,
        asOf: row.date,
        observedAt: a.fetchedAt,
        rawLocator: `json:$.params.sbji020201Tr01[${index}]`,
        extra: {
          ...row.raw,
          _kogane: { identityOrigin: "provider-id", amountSignSource: row.column },
        },
      };
    });
    return {
      observations,
      warnings: [],
      issues: [],
      coverage: [
        containerClaim({
          artifact: a,
          issues: [],
          observedCount: observations.length,
          expectedCount: observations.length,
          evidenceRefs: ["json:$.request", "json:$.params.ttlNumOfTransDtl"],
        }),
      ],
    };
  },
};
