import {
  eposBill,
  eposEmptyUsage,
  eposPaymentRow,
  eposPointMonth,
  eposPointsBalance,
  eposPrepaid,
  eposShoppingRow,
  readEposMonthlyUsage,
  readEposPaymentHistory,
  readEposPayments,
  readEposPoints,
  readEposPrepaidBalance,
} from "../../../domain/src/epos.ts";
import type { ArtifactMeta, Observation, Parser, TransactionObservation } from "../types.ts";
import { containerClaim } from "./coverage.ts";
import { stableFingerprint } from "./sbi-strict.ts";
import { decimalToMinorUnits, decodeUtf8, unitScopeAdmitted } from "./util.ts";

const CARD = "epos:member:card";

function eposParser(
  dataset: string,
  evidenceRefs: string[],
  project: (value: unknown, artifact: ArtifactMeta, month: string) => Observation[],
): Parser {
  const accepts = (a: ArtifactMeta) =>
    a.sourceId === "epos" && a.dataset === dataset && a.mime === "application/json";
  return {
    name: "epos-" + dataset,
    version: "1.0.0",
    accepts,
    parse(bytes, artifact) {
      const usage = dataset === "monthly-usage";
      const month = usage ? /^usage:(\d{4}-\d{2})$/u.exec(artifact.fetchUnitKey ?? "")?.[1] : "";
      if (
        !accepts(artifact) ||
        bytes.length > 1024 * 1024 ||
        artifact.url !== null ||
        month === undefined ||
        (!usage && artifact.fetchUnitKey !== dataset) ||
        artifact.artifactKey !== (usage ? "usage/" + month + ".json" : dataset + ".json") ||
        (artifact.statementState != null && artifact.statementState !== "unknown") ||
        (artifact.period != null && (!usage || artifact.period !== month)) ||
        artifact.runStatus === "failed" ||
        ((artifact.runStatus !== "success" || artifact.runFailureCount !== 0) &&
          !unitScopeAdmitted(artifact))
      )
        throw new Error("epos_unit_ineligible");
      let value: unknown;
      try {
        value = JSON.parse(decodeUtf8(bytes));
      } catch {
        throw new Error("epos_json_invalid");
      }
      const observations = project(value, artifact, month);
      // Only membership of this rendered projection is known. No count of
      // historical transactions, pagination or retention is inferred.
      return {
        observations,
        warnings: [],
        issues: [],
        coverage: [
          containerClaim({
            artifact,
            issues: [],
            observedCount: observations.length,
            evidenceRefs,
          }),
        ],
      };
    },
  };
}

function yen(amountText: string) {
  const amountMinor = decimalToMinorUnits(amountText, "JPY");
  return { amountText, amountScale: 0, ...(amountMinor === undefined ? {} : { amountMinor }) };
}

// Count identical rows within the captured table. A stable fingerprint is
// evidence for locating one occurrence only, never a provider transaction id.
function cardRows(artifact: ArtifactMeta) {
  const occurrences = new Map<string, number>();
  return (fields: {
    amount: string;
    date: string;
    description: string;
    status: string;
    rawLocator: string;
    details: Record<string, unknown>;
  }): TransactionObservation => {
    const { rawLocator, ...identity } = fields;
    const fingerprint = stableFingerprint(identity);
    const occurrence = occurrences.get(fingerprint) ?? 0;
    occurrences.set(fingerprint, occurrence + 1);
    return {
      kind: "transaction",
      sourceAccount: CARD,
      externalId: ["epos", artifact.dataset, fingerprint, occurrence].join(":"),
      status: fields.status,
      ...yen(fields.amount),
      currency: "JPY",
      asOf: fields.date,
      observedAt: artifact.fetchedAt,
      description: fields.description,
      rawLocator,
      extra: {
        _kogane: {
          ...fields.details,
          identityOrigin: "provider-fields-and-occurrence",
          duplicateOccurrenceScope: "capture",
        },
      },
    };
  };
}

export const eposMonthlyUsage = eposParser(
  "monthly-usage",
  ["json:$.month", "json:$.shopping.rows", "json:$.cashAdvances.rows"],
  (value, artifact, month) => {
    const { shopping } = readEposMonthlyUsage(value, month);
    if (eposEmptyUsage(shopping.rows)) return [];
    const observe = cardRows(artifact);
    return shopping.rows.map((row, index) => {
      const { usedOn, place, amount, paymentStartMonth, cancelledOn } = eposShoppingRow(row, month);
      return observe({
        amount,
        date: usedOn,
        description: place,
        status: cancelledOn === null ? "reported-usage" : "reported-cancellation",
        rawLocator: "json:$.shopping.rows[" + index + "]",
        details: {
          usageMonth: month,
          paymentStartMonth,
          cancelledOn,
          paymentType: row[4],
          amountBasis: "usage-principal",
        },
      });
    });
  },
);

export const eposPaymentHistory = eposParser(
  "payment-history",
  ["json:$.rows"],
  (value, artifact) => {
    const history = readEposPaymentHistory(value);
    const observe = cardRows(artifact);
    return history.rows.map((row, index) => {
      const { paidOn, amount } = eposPaymentRow(row);
      return observe({
        amount,
        date: paidOn,
        description: row[2]!,
        status: "reported-payment",
        rawLocator: "json:$.rows[" + index + "]",
        details: { paymentMethod: row[2], amountBasis: "card-reported-payment" },
      });
    });
  },
);

export const eposPayments = eposParser(
  "payments",
  ["json:$.columns", "json:$.dates", "json:$.amounts"],
  (value, artifact) => {
    const payments = readEposPayments(value);
    return ([1, 2] as const).map((index) => {
      const { scheduledOn, debitOn, amount, finality } = eposBill(payments, index);
      return {
        kind: "balance",
        sourceAccount: CARD,
        metric: index === 1 ? "displayed_current_payment_yen" : "displayed_next_payment_yen",
        ...yen(amount),
        instrument: "JPY",
        observedAt: artifact.fetchedAt,
        rawLocator: "json:$.amounts[" + index + "]",
        extra: { _kogane: { scheduledOn, debitOn, finality, amountBasis: "payment-inquiry" } },
      };
    });
  },
);

export const eposPoints = eposParser(
  "points",
  ["json:$.balance", "json:$.months"],
  (value, artifact) => {
    const points = readEposPoints(value);
    return [
      {
        kind: "balance",
        sourceAccount: "epos:member:points:total",
        metric: "displayed_epos_point_total",
        amountText: eposPointsBalance(points.balance),
        amountScale: 0,
        instrument: "EPOS_POINT",
        observedAt: artifact.fetchedAt,
        rawLocator: "json:$.balance",
        extra: {
          _kogane: {
            amountBasis: "displayed-total",
            monthlyMovements: points.months.map(eposPointMonth),
          },
        },
      },
    ];
  },
);

export const eposPrepaidBalance = eposParser(
  "prepaid-balance",
  ["json:$.label", "json:$.balance"],
  (value, artifact) => {
    const { asOf, amount } = eposPrepaid(readEposPrepaidBalance(value));
    return [
      {
        kind: "balance",
        sourceAccount: "epos:member:prepaid",
        metric: "displayed_epos_prepaid_balance",
        ...yen(amount),
        instrument: "JPY",
        asOf,
        observedAt: artifact.fetchedAt,
        rawLocator: "json:$.balance",
        extra: { _kogane: { amountBasis: "displayed-prepaid-balance" } },
      },
    ];
  },
);
