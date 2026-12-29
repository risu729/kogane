import {
  readMufgCardDetail,
  readMufgCardOverview,
  type MufgCardMonthState,
} from "../../../domain/src/mufg-card.ts";
import type { ArtifactMeta, Observation, Parser, TransactionObservation } from "../types.ts";
import { containerClaim } from "./coverage.ts";
import { stableFingerprint } from "./sbi-strict.ts";
import { decimalToMinorUnits, decodeUtf8, unitScopeAdmitted } from "./util.ts";

function requireMatch(condition: unknown): asserts condition {
  if (!condition) throw new Error("mufg_card_wrong_unit");
}

function memberParser(
  dataset: string,
  evidenceRefs: string[],
  project: (input: unknown, artifact: ArtifactMeta) => Observation[],
): Parser {
  const accepts = (a: ArtifactMeta) =>
    a.sourceId === "mufg-card" && a.dataset === dataset && a.mime === "application/json";
  return {
    name: "mufg-card-" + dataset,
    version: "1.0.5",
    accepts,
    parse(bytes, artifact) {
      requireMatch(
        accepts(artifact) &&
          bytes.length <= 1024 * 1024 &&
          artifact.url === null &&
          artifact.runStatus !== "failed" &&
          ((artifact.runStatus === "success" && artifact.runFailureCount === 0) ||
            unitScopeAdmitted(artifact)),
      );
      let input: unknown;
      try {
        input = JSON.parse(decodeUtf8(bytes));
      } catch {
        throw new Error("mufg_card_invalid_json");
      }
      const observations = project(input, artifact);
      return {
        observations,
        issues: [],
        warnings: [],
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

export const mufgCardOverview = memberParser(
  "billing-overview",
  ["json:$.bills", "json:$.points"],
  (value, artifact) => {
    const data = readMufgCardOverview(value);
    requireMatch(
      artifact.artifactKey === "overview/" + data.card + ".json" &&
        artifact.fetchUnitKey === "overview:" + data.card &&
        artifact.period == null &&
        (artifact.statementState == null || artifact.statementState === "unknown"),
    );
    const observations: Observation[] = (["confirmed", "provisional"] as const).map((state) => {
      const row = data[state];
      return {
        kind: "balance",
        sourceAccount: "mufg-card:" + data.card,
        metric:
          state === "confirmed"
            ? "displayed_confirmed_payment_yen"
            : "displayed_provisional_payment_yen",
        ...yen(row.amount),
        instrument: "JPY",
        observedAt: artifact.fetchedAt,
        rawLocator: state === "confirmed" ? "json:$.bills[1]" : "json:$.bills[0]",
        extra: {
          _kogane: {
            scheduledOn: row.scheduledOn,
            finality: state,
            amountBasis: "payment-inquiry",
          },
        },
      };
    });
    if (data.points !== null)
      observations.push({
        kind: "balance",
        sourceAccount: "mufg-card:" + data.card + ":exchangeable",
        metric: "displayed_exchangeable_points",
        amountScale: 0,
        amountText: data.points,
        instrument: "MDC_EXCHANGEABLE_POINT",
        observedAt: artifact.fetchedAt,
        rawLocator: "json:$.points[1]",
        extra: { _kogane: { amountBasis: "displayed-exchangeable" } },
      });
    return observations;
  },
);

const usageParser = (state: MufgCardMonthState, status: string) =>
  memberParser(state + "-usage", ["json:$.payment", "json:$.rows"], (value, artifact) => {
    const { card, scheduledOn, paymentCount, rows } = readMufgCardDetail(value, state);
    const month = scheduledOn.slice(0, 7);
    requireMatch(
      artifact.artifactKey === state + "/" + card + "/" + month + ".json" &&
        artifact.fetchUnitKey === state + ":" + card + ":" + month &&
        (artifact.period == null || artifact.period === month) &&
        (artifact.statementState == null ||
          artifact.statementState === "unknown" ||
          artifact.statementState === state),
    );
    const seen = new Map<string, number>();
    return rows.map((row, index): TransactionObservation => {
      const key = stableFingerprint({ card, scheduledOn, ...row });
      const ordinal = seen.get(key) ?? 0;
      seen.set(key, ordinal + 1);
      return {
        kind: "transaction",
        sourceAccount: "mufg-card:" + card,
        externalId: ["mufg-card", key, ordinal].join(":"),
        status,
        ...yen(row.amount),
        currency: "JPY",
        asOf: row.usedOn,
        description: row.place,
        observedAt: artifact.fetchedAt,
        rawLocator: "json:$.rows[" + index + "]",
        extra: {
          _kogane: {
            scheduledOn,
            amountBasis: "displayed-usage",
            paymentCount,
            // The month label without its leading zero, or null for a blank note;
            // what it dates is not stated.
            note: row.note,
            identityOrigin: "provider-fields-and-occurrence",
            duplicateOccurrenceScope: "capture",
          },
        },
      };
    });
  });

export const mufgCardConfirmedUsage = usageParser("confirmed", "reported-usage");
/** The same month before its bill is confirmed. Its lines can still change, so
 * Transactions lists them only until the confirmed ones are stored. */
export const mufgCardUnconfirmedUsage = usageParser("unconfirmed", "reported-unconfirmed-usage");
