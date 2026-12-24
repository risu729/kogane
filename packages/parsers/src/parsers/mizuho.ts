import type {
  ArtifactMeta,
  BalanceObservation,
  Parser,
  ParseResult,
  TransactionObservation,
} from "../types.ts";
import { containerClaim } from "./coverage.ts";
import { parseAccountPage, parseHistoryPage, MizuhoParseError } from "./mizuho-html.ts";
import { stableFingerprint } from "./sbi-strict.ts";
import { unitScopeAdmitted } from "./util.ts";

const SOURCE = "mizuho-bank";
const ACCOUNT_DATASET = "mizuho-account-list-html";
const HISTORY_DATASET = "mizuho-ordinary-history-html";
// `page:<from>:<to>` is a listed page; `page:empty` the observed empty page.
// `period:<from>:<to>` names the days (YYYYMMDD) of a page read for a shorter
// period, when the whole window did not fit on one page.
const HISTORY_UNIT =
  /^ordinary:(?<branch>\d{3}):(?<number>\d{7}):(?:period:(?<start>\d{8}):(?<end>\d{8}):)?page:(?:(?<from>[1-9]\d*):(?<to>[1-9]\d*)|empty)$/u;
interface HistoryUnit {
  branch: string;
  number: string;
  period: { start: string; end: string } | null;
  /** Null for the empty page. */
  range: { from: string; to: string } | null;
}
function historyUnit(unitKey: string | null | undefined): HistoryUnit | null {
  const groups = HISTORY_UNIT.exec(unitKey ?? "")?.groups;
  if (!groups) return null;
  const { branch, number, start, end, from, to } = groups;
  return {
    branch: branch!,
    number: number!,
    period: start === undefined ? null : { start, end: end! },
    range: from === undefined ? null : { from, to: to! },
  };
}
const historyArtifactKey = (unit: HistoryUnit): string =>
  [
    `ordinary/${unit.branch}-${unit.number}/history`,
    ...(unit.period === null ? [] : [`${unit.period.start}-${unit.period.end}`]),
    `${unit.range === null ? "empty" : `${unit.range.from}-${unit.range.to}`}.html`,
  ].join("/");

function requireRun(artifact: ArtifactMeta): void {
  if (
    (artifact.runStatus !== "success" || artifact.runFailureCount !== 0) &&
    !unitScopeAdmitted(artifact)
  ) {
    throw new MizuhoParseError("unsuccessful-fetch-unit");
  }
  const observed = new Date(artifact.fetchedAt);
  if (Number.isNaN(observed.valueOf()) || observed.toISOString() !== artifact.fetchedAt) {
    throw new MizuhoParseError("invalid-observed-at");
  }
}
function html(bytes: Uint8Array): string {
  if (!bytes.byteLength || bytes.byteLength > 1024 * 1024)
    throw new MizuhoParseError("invalid-html-size");
  // The collector persists an explicitly sanitized UTF-8 capture. Never guess
  // between original Shift_JIS and transformed bytes in the observation layer.
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new MizuhoParseError("invalid-utf8-capture");
  }
}
function amount(amountText: string): {
  amountText: string;
  amountScale: number;
  amountMinor?: number;
} {
  const minor = Number(amountText);
  return {
    amountText,
    amountScale: 0,
    ...(Number.isSafeInteger(minor) ? { amountMinor: minor } : {}),
  };
}
const sourceAccount = (branch: string, account: string): string =>
  `${SOURCE}:ordinary:${branch}:${account}`;

export const mizuhoAccountList: Parser = {
  name: "mizuho-account-list",
  version: "1.1.0",
  accepts(artifact: ArtifactMeta): boolean {
    return (
      artifact.sourceId === SOURCE &&
      (artifact.dataset === ACCOUNT_DATASET || artifact.dataset === null) &&
      artifact.mime === "text/html" &&
      artifact.artifactKey === "account-list.html" &&
      artifact.fetchUnitKey === "account-list"
    );
  },
  parse(bytes: Uint8Array, artifact: ArtifactMeta): ParseResult {
    if (!this.accepts(artifact)) throw new MizuhoParseError("invalid-artifact-metadata");
    requireRun(artifact);
    const { accounts, otherAccountCount } = parseAccountPage(html(bytes));
    const observations: BalanceObservation[] = accounts.flatMap((account) =>
      (["account_balance", "available_balance"] as const).map((metric): BalanceObservation => ({
        kind: "balance",
        sourceAccount: sourceAccount(account.branchCode, account.accountNumber),
        metric,
        ...amount(metric === "account_balance" ? account.balanceYen : account.availableBalanceYen),
        instrument: "JPY",
        asOf: artifact.fetchedAt,
        observedAt: artifact.fetchedAt,
        rawLocator: `html:#${metric === "account_balance" ? "txtCrntBalBrrwBal" : "txtBrrwUsblBal"}_${account.sourceIndex}`,
        extra: {
          accountType: account.accountType,
          branchCode: account.branchCode,
          accountNumber: account.accountNumber,
          branchName: account.branchName,
          _kogane: {
            captureProvenance: "sanitized_provider_capture",
            currency: "JPY",
            identityOrigin: "provider-branch-and-account",
          },
        },
      })),
    );
    return {
      observations,
      // The ordinary accounts are whole without them; the collector's usage
      // check is what makes an account of another kind noticed (ADR 0152).
      warnings: otherAccountCount === 0 ? [] : ["mizuho_other_account_kind_not_read"],
      issues: [],
      coverage: [
        containerClaim({
          artifact,
          issues: [],
          observedCount: accounts.length,
          evidenceRefs: ["html:form[name=BALINQ_03010B]"],
        }),
      ],
    };
  },
};

export const mizuhoOrdinaryHistory: Parser = {
  name: "mizuho-ordinary-history",
  version: "1.2.1",
  accepts(artifact: ArtifactMeta): boolean {
    const unit = historyUnit(artifact.fetchUnitKey);
    return (
      artifact.sourceId === SOURCE &&
      (artifact.dataset === HISTORY_DATASET || artifact.dataset === null) &&
      artifact.mime === "text/html" &&
      unit !== null &&
      artifact.artifactKey === historyArtifactKey(unit)
    );
  },
  parse(bytes: Uint8Array, artifact: ArtifactMeta): ParseResult {
    if (!this.accepts(artifact)) throw new MizuhoParseError("invalid-artifact-metadata");
    requireRun(artifact);
    const unit = historyUnit(artifact.fetchUnitKey)!;
    const result = parseHistoryPage(html(bytes), {
      source: "mizuho",
      accountType: "ordinary-deposit",
      currency: "JPY",
      branchCode: unit.branch,
      accountNumber: unit.number,
    });
    if (
      unit.range === null
        ? result.state !== "empty"
        : result.state !== "listed" ||
          String(result.displayedRange.from) !== unit.range.from ||
          String(result.displayedRange.to) !== unit.range.to
    ) {
      throw new MizuhoParseError("artifact-page-range-mismatch");
    }
    const { period } = unit;
    if (
      period !== null &&
      result.transactions.some((transaction) => {
        const day = transaction.date.replaceAll("-", "");
        return day < period.start || day > period.end;
      })
    )
      throw new MizuhoParseError("artifact-page-period-mismatch");
    const account = sourceAccount(result.branchCode, result.accountNumber);
    const occurrences = new Map<string, number>();
    const observations: TransactionObservation[] = result.transactions.map((transaction) => {
      const fingerprint = stableFingerprint({
        account,
        date: transaction.date,
        description: transaction.description,
        amountYen: transaction.amountYen,
        balanceAfterYen: transaction.balanceAfterYen,
      });
      const occurrence = occurrences.get(fingerprint) ?? 0;
      occurrences.set(fingerprint, occurrence + 1);
      return {
        kind: "transaction",
        sourceAccount: account,
        externalId: `${SOURCE}:${fingerprint}:${occurrence}`,
        status: "posted",
        ...amount(transaction.amountYen),
        currency: "JPY",
        description: transaction.description,
        asOf: `${transaction.date}T00:00:00+09:00`,
        observedAt: artifact.fetchedAt,
        rawLocator: `html:#txtTransCntnt_${transaction.sourceIndex}`,
        extra: {
          balanceAfterYen: transaction.balanceAfterYen,
          displayedRange: result.displayedRange,
          _kogane: {
            captureProvenance: "sanitized_provider_capture",
            amountSignSource: "provider-signed",
            identityOrigin: "provider-fields-and-occurrence",
            duplicateOccurrenceScope: "observed-page",
            // A page that lists its whole period holds every row of each of its
            // days, and equal rows share a day, so their occurrence numbers are
            // the same in every such page. A page cut at a row proves less.
            crossPageDuplicateIdentity:
              result.state === "listed" && (result.hasMore || result.displayedRange.from !== 1)
                ? "unproven"
                : "whole-days",
            coverageScope: "observed-page-only",
            hasMore: result.hasMore,
          },
        },
      };
    });
    return {
      observations,
      warnings: [],
      issues: [],
      coverage: [
        result.state === "empty"
          ? // The page lists nothing and states no count: a complete, empty page.
            containerClaim({
              artifact,
              issues: [],
              observedCount: 0,
              expectedCount: null,
              evidenceRefs: ["html:form[name=ACCHST_04110B]"],
            })
          : containerClaim({
              artifact,
              issues: [],
              observedCount: result.transactions.length,
              expectedCount: result.displayedRange.to - result.displayedRange.from + 1,
              evidenceRefs: ["html:#txtDispDetails", "html:#txtAllDispDetails"],
            }),
      ],
    };
  },
};
