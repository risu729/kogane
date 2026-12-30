// Synthetic full-chain inputs for the cash and position reconstruction tests.
import {
  PROVISIONAL_EVENT_CONTRACT,
  type ProvisionalAdoptedEventSet,
  type ProvisionalEventRevision,
  type ProvisionalLeg,
  type ProvisionalTime,
  type ReconstructionReportedBalance,
  type ReconstructionRequest,
  type StartSnapshot,
} from "../src/reconstruction.ts";
import { absentQuantity, type Quantity } from "../src/values.ts";
import { q } from "./helpers.ts";

export const A = "account:test:a";
export const B = "account:test:b";
export const CARD = "account:test:card";
export const ALPHA = "instrument:test:alpha";
export const START_DATE = "2026-03-01";
export const END_DATE = "2026-03-31";
export const START_CAPTURE = "2026-03-01T03:00:00.000Z";
export const END_CAPTURE = "2026-03-31T03:00:00.000Z";
/** The cut every test asks at unless it says otherwise, in one invented history epoch. */
export const CUT = 100;
export const EPOCH = "epoch:test:1";

export const on = (date: string, role: ProvisionalTime["role"] = "posting"): ProvisionalTime => ({
  role,
  time: { kind: "local-date", value: date, zone: "Asia/Tokyo", basis: "provider" },
});

export function leg(fields: Partial<ProvisionalLeg> & { quantity: Quantity }): ProvisionalLeg {
  return {
    legIndex: 0,
    accountId: A,
    effect: "movement",
    role: "decrease",
    ofLegIndex: null,
    basis: "cash-movement",
    ...fields,
  };
}

export type RevisionFields = Partial<ProvisionalEventRevision> & { commit?: number | null };

export function rev(fields: RevisionFields): ProvisionalEventRevision {
  const { commit = 10, ...rest } = fields;
  return {
    eventId: "event:test:1",
    revision: 1,
    kind: "card_settlement",
    state: "debited",
    unknownReason: null,
    times: [on("2026-03-15")],
    commitRef: commit === null ? null : { coreEpoch: EPOCH, commitSeq: commit },
    recordedAt: "2026-03-16T00:00:00.000Z",
    supersededBy: null,
    legs: [],
    evidenceIds: [],
    claims: [],
    flags: [],
    ...rest,
  };
}

/** One cash debit from A as an accepted settlement review stores it: a movement and its obligation correspondence. */
export function debit(eventId: string, amount: string, date: string, fields: RevisionFields = {}) {
  return rev({
    eventId,
    times: [on(date)],
    legs: [
      leg({ quantity: q("JPY", amount) }),
      leg({
        legIndex: 1,
        accountId: CARD,
        effect: "correspondence",
        role: "unresolved",
        ofLegIndex: 0,
        basis: "obligation-change",
        quantity: absentQuantity("JPY", "missing", "statement_principal_and_fees_unknown"),
      }),
    ],
    ...fields,
  });
}

export function eventSet(
  revisions: ProvisionalEventRevision[],
  fields: Partial<ProvisionalAdoptedEventSet> = {},
): ProvisionalAdoptedEventSet {
  return {
    contract: PROVISIONAL_EVENT_CONTRACT,
    resolution: "full-chains",
    setVersion: "set:test:1",
    adapterRelease: "adapter:test:v0",
    writers: ["card-settlement-review"],
    pins: {
      identityRelease: "identity:test:1",
      evidenceAliasRelease: "alias:test:1",
      coverageRelease: "coverage:test:1",
      fxReferenceRef: null,
      policyRefs: [],
    },
    revisions,
    familyCoverage: [
      { accountId: A, families: ["bank-transactions"], status: "evented" },
      { accountId: B, families: ["bank-transactions"], status: "evented" },
    ],
    historyCoverage: [
      { accountId: A, from: "2026-01-01", to: "2026-04-30", status: "complete", reasonCode: null },
      { accountId: B, from: "2026-01-01", to: "2026-04-30", status: "complete", reasonCode: null },
    ],
    ...fields,
  };
}

export function balance(
  fields: Partial<ReconstructionReportedBalance> = {},
): ReconstructionReportedBalance {
  return {
    ref: "balance:test:start",
    accountId: A,
    metricId: "bank.ledger-balance",
    providerMetric: "ledger_balance",
    measurementKind: "stock",
    signMeaning: "asset-positive",
    quantity: q("JPY", "10000"),
    snapshotRef: "artifact:test:start",
    capturedAt: START_CAPTURE,
    ...fields,
  };
}

export function endBalance(amount: string, fields: Partial<ReconstructionReportedBalance> = {}) {
  return balance({
    ref: "balance:test:end",
    quantity: q("JPY", amount),
    snapshotRef: "artifact:test:end",
    capturedAt: END_CAPTURE,
    ...fields,
  });
}

export function side(
  date: string,
  balances: ReconstructionReportedBalance[],
  fields: Partial<StartSnapshot> = {},
): StartSnapshot {
  return {
    contextId: `context:test:${date}`,
    date,
    accountsWithoutContainer: [],
    balances,
    positions: [],
    ...fields,
  };
}

export function request(fields: Partial<ReconstructionRequest> = {}): ReconstructionRequest {
  return {
    accountIds: [A],
    startDate: START_DATE,
    endDate: END_DATE,
    basis: "cash",
    knowledgeAt: "2026-04-05T00:00:00.000Z",
    knowledgeCut: { coreEpoch: EPOCH, commitSeq: CUT },
    ...fields,
  };
}
