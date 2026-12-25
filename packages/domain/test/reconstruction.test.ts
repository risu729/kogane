// The reconstruction fold (docs/reconstructed-state.md, ADR 0052) on synthetic
// inputs only: invented account and instrument ids, round invented amounts,
// invented dates and invented commit sequences. The shapes mirror what an
// adapter maps the two writers onto (a card settlement's cash movement and
// its obligation correspondence, a card purchase's purchase-recognition
// movement, retirement and withdrawal without legs, cross-id merge and
// split); no value comes from production.
import { describe, expect, test } from "bun:test";
import { canonicalDigest, canonicalJson, sha256Hex } from "../src/context.ts";
import {
  canonicalReconstructionManifest,
  explainLate,
  PROVISIONAL_EVENT_CONTRACT,
  RECONSTRUCTION_BUDGET,
  RECONSTRUCTION_FOLD_V2,
  reconstructState,
  reconstructStateWithLate,
  selectKnowledge,
  type EndReported,
  type KnowledgeSelection,
  type ProvisionalAdoptedEventSet,
  type ProvisionalEventRevision,
  type ProvisionalLeg,
  type ProvisionalTime,
  type ReconstructedState,
  type ReconstructionReportedBalance,
  type ReconstructionReportedPosition,
  type ReconstructionRequest,
  type ReconstructionInput,
  type ReconstructionError,
  type StartSnapshot,
} from "../src/reconstruction.ts";
import { absentQuantity, type Quantity } from "../src/values.ts";
import { ok, q, quantityText } from "./helpers.ts";

const A = "account:test:a";
const B = "account:test:b";
const CARD = "account:test:card";
const ALPHA = "instrument:test:alpha";
const START_DATE = "2026-03-01";
const END_DATE = "2026-03-31";
const START_CAPTURE = "2026-03-01T03:00:00.000Z";
const END_CAPTURE = "2026-03-31T03:00:00.000Z";
/** The cut every test asks at unless it says otherwise, in one invented history epoch. */
const CUT = 100;
const EPOCH = "epoch:test:1";

const on = (date: string, role: ProvisionalTime["role"] = "posting"): ProvisionalTime => ({
  role,
  time: { kind: "local-date", value: date, zone: "Asia/Tokyo", basis: "provider" },
});

function leg(fields: Partial<ProvisionalLeg> & { quantity: Quantity }): ProvisionalLeg {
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

type RevisionFields = Partial<ProvisionalEventRevision> & { commit?: number | null };

function rev(fields: RevisionFields): ProvisionalEventRevision {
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
function debit(eventId: string, amount: string, date: string, fields: RevisionFields = {}) {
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

function eventSet(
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

function balance(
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

function endBalance(amount: string, fields: Partial<ReconstructionReportedBalance> = {}) {
  return balance({
    ref: "balance:test:end",
    quantity: q("JPY", amount),
    snapshotRef: "artifact:test:end",
    capturedAt: END_CAPTURE,
    ...fields,
  });
}

function side(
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

function request(fields: Partial<ReconstructionRequest> = {}): ReconstructionRequest {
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

const select = (set: ProvisionalAdoptedEventSet, commitSeq: number): KnowledgeSelection =>
  ok(selectKnowledge(set, { coreEpoch: EPOCH, commitSeq })).selection;

function run(input: {
  set: ProvisionalAdoptedEventSet;
  start?: StartSnapshot;
  end?: EndReported;
  request?: Partial<ReconstructionRequest>;
  /** The cut of the end capture, for `lateRecorded`. */
  baselineCut?: number;
}): ReconstructedState {
  const asked = request(input.request);
  const state = ok(
    reconstructState({
      request: asked,
      policy: RECONSTRUCTION_FOLD_V2,
      start: input.start ?? side(asked.startDate, [balance()]),
      end: input.end ?? side(asked.endDate, [endBalance("10000")]),
      selection: select(input.set, asked.knowledgeCut.commitSeq),
      baseline: input.baselineCut === undefined ? null : select(input.set, input.baselineCut),
    }),
  ).state;
  // Every cell without a figure names at least one gap.
  for (const row of state.cells)
    if (row.partition === "not-computable") expect(row.gaps.length).toBeGreaterThan(0);
  return state;
}

function cell(state: ReconstructedState, accountId = A, unitRef: string | null = "JPY") {
  const found = state.cells.find((row) => row.accountId === accountId && row.unitRef === unitRef);
  if (found === undefined) throw new Error(`no cell ${accountId} ${unitRef}`);
  return found;
}

const text = (quantity: Quantity) => quantityText(quantity);
const reason = (quantity: Quantity) =>
  quantity.value.status === "exact" ? null : quantity.value.reasonCode;
const disposition = (state: ReconstructedState, ref: string) =>
  state.dispositions.find((row) => row.ref === ref)?.disposition;

describe("the fold of one cell", () => {
  test("folds exact decimals at their own scale", () => {
    const state = run({
      set: eventSet([
        rev({ legs: [leg({ quantity: q("USD", "0.75") })] }),
        rev({
          eventId: "event:test:2",
          legs: [leg({ role: "increase", quantity: q("USD", "10.005") })],
        }),
      ]),
      start: side(START_DATE, [balance({ quantity: q("USD", "100.25") })]),
      end: side(END_DATE, [endBalance("109.505", { quantity: q("USD", "109.505") })]),
    });
    const usd = cell(state, A, "USD");
    expect(text(usd.reconstructed)).toBe("109.505");
    expect(text(usd.applied.total)).toBe("9.255");
    expect(usd.partition).toBe("complete");
    expect(usd.explanation.status).toBe("reconciled");
    expect(text(usd.explanation.remainder)).toBe("0");
  });

  test("keeps JPY and USD in separate cells, never added", () => {
    const state = run({
      set: eventSet([
        debit("event:test:1", "1000", "2026-03-15"),
        rev({
          eventId: "event:test:2",
          legs: [leg({ role: "increase", quantity: q("USD", "5") })],
        }),
      ]),
      start: side(START_DATE, [
        balance(),
        balance({ ref: "balance:test:usd", quantity: q("USD", "50") }),
      ]),
    });
    expect(text(cell(state, A, "JPY").reconstructed)).toBe("9000");
    expect(text(cell(state, A, "USD").reconstructed)).toBe("55");
    for (const row of state.cells)
      for (const quantity of [row.reconstructed, row.applied.total])
        expect(quantity.unitRef).toBe(row.unitRef!);
  });

  test("a missing start leaves the figure absent with a reason, never zero, and still lists the flow", () => {
    const state = run({
      set: eventSet([debit("event:test:1", "1000", "2026-03-15")]),
      start: side(START_DATE, []),
    });
    const jpy = cell(state);
    expect(jpy.start).toBeNull();
    expect(jpy.reconstructed.value.status).toBe("missing");
    expect(reason(jpy.reconstructed)).toBe("no_start_snapshot");
    expect(jpy.gaps).toContain("no_start_snapshot");
    expect(jpy.applied.count).toBe(1);
    expect(text(jpy.applied.total)).toBe("-1000");
    expect(jpy.partition).toBe("not-computable");
    expect(jpy.explanation.status).toBe("not_comparable");
  });

  test("a movement without an exact value makes the cell incomplete", () => {
    const state = run({
      set: eventSet([
        rev({ legs: [leg({ quantity: absentQuantity("JPY", "unparsed", "test") })] }),
      ]),
    });
    const jpy = cell(state);
    expect(jpy.gaps).toEqual(["leg_value_not_exact"]);
    expect(reason(jpy.reconstructed)).toBe("leg_value_not_exact");
    expect(jpy.unknown.refs).toEqual(["event:test:1@1#0"]);
    expect(jpy.explanation.reasonCode).toBe("reconstruction_incomplete");
  });

  test("an empty set with unknown coverage is not reconciled even at a zero remainder", () => {
    const state = run({
      set: eventSet([], {
        familyCoverage: [],
        historyCoverage: [
          {
            accountId: A,
            from: "2026-01-01",
            to: "2026-04-30",
            status: "unknown",
            reasonCode: "no_history_claim",
          },
        ],
      }),
    });
    const jpy = cell(state);
    expect(text(jpy.reconstructed)).toBe("10000");
    expect(jpy.gaps).toEqual(["family_not_evented", "history_coverage_unknown"]);
    expect(jpy.partition).toBe("partial-verified-scope");
    expect(text(jpy.explanation.remainder)).toBe("0");
    expect(jpy.explanation.status).toBe("not_comparable");
    expect(jpy.explanation.reasonCode).toBe("reconstruction_incomplete");
    expect(state.accounts[0]!.familyCoverage).toBe("not-declared");
  });

  test("an empty set with declared complete coverage is the start, reconciled", () => {
    const jpy = cell(run({ set: eventSet([]) }));
    expect(text(jpy.reconstructed)).toBe("10000");
    expect(jpy.partition).toBe("complete");
    expect(jpy.explanation.status).toBe("reconciled");
  });

  test("history filled in later recomputes the gap", () => {
    const partial = eventSet([], {
      historyCoverage: [
        {
          accountId: A,
          from: "2026-01-01",
          to: "2026-03-10",
          status: "complete",
          reasonCode: null,
        },
      ],
    });
    expect(cell(run({ set: partial })).gaps).toEqual(["history_coverage_unknown"]);
    const filled = eventSet([], {
      historyCoverage: [
        {
          accountId: A,
          from: "2026-01-01",
          to: "2026-03-10",
          status: "complete",
          reasonCode: null,
        },
        {
          accountId: A,
          from: "2026-03-11",
          to: "2026-04-30",
          status: "complete",
          reasonCode: null,
        },
      ],
    });
    expect(cell(run({ set: filled })).partition).toBe("complete");
    const gap = eventSet([], {
      historyCoverage: [
        {
          accountId: A,
          from: "2026-01-01",
          to: "2026-04-30",
          status: "complete",
          reasonCode: null,
        },
        {
          accountId: A,
          from: "2026-03-05",
          to: "2026-03-06",
          status: "gap",
          reasonCode: "fetch_failed",
        },
      ],
    });
    expect(cell(run({ set: gap })).gaps).toEqual(["history_gap"]);
  });

  test("a liability-positive start is negated into the asset-positive orientation", () => {
    const state = run({
      set: eventSet([rev({ legs: [leg({ role: "increase", quantity: q("JPY", "1000") })] })]),
      start: side(START_DATE, [
        balance({ signMeaning: "liability-positive", quantity: q("JPY", "5000") }),
      ]),
      end: side(END_DATE, [endBalance("4000", { signMeaning: "liability-positive" })]),
    });
    const jpy = cell(state);
    expect(text(jpy.start!.oriented)).toBe("-5000");
    expect(text(jpy.reconstructed)).toBe("-4000");
    expect(jpy.explanation.status).toBe("reconciled");
  });

  test("a start that is not one stock figure with a known sign is refused per cell", () => {
    const capacity = cell(
      run({
        set: eventSet([]),
        start: side(START_DATE, [balance({ measurementKind: "capacity" })]),
      }),
    );
    expect(capacity.gaps).toContain("start_metric_not_stock");
    expect(reason(capacity.reconstructed)).toBe("start_metric_not_stock");
    const unsigned = cell(
      run({
        set: eventSet([]),
        start: side(START_DATE, [balance({ signMeaning: "provider-sign" })]),
      }),
    );
    expect(reason(unsigned.reconstructed)).toBe("start_sign_unknown");
    const ambiguous = cell(
      run({
        set: eventSet([]),
        start: side(START_DATE, [
          balance(),
          balance({ ref: "balance:test:two", metricId: "bank.other" }),
        ]),
      }),
    );
    expect(reason(ambiguous.reconstructed)).toBe("start_ambiguous_metrics");
    const absent = cell(
      run({
        set: eventSet([]),
        start: side(START_DATE, [balance({ quantity: absentQuantity("JPY", "missing", "test") })]),
      }),
    );
    expect(reason(absent.reconstructed)).toBe("start_value_not_exact");
  });

  test("balances that restate one figure are one start and one end", () => {
    const twice = (fields: Partial<ReconstructionReportedBalance>) => [
      balance({ ref: "balance:test:b", providerMetric: "savings_list", ...fields }),
      balance({ ref: "balance:test:a", providerMetric: "top_list", ...fields }),
    ];
    const state = cell(
      run({
        set: eventSet([debit("event:test:1", "300", "2026-03-05")]),
        start: side(START_DATE, twice({})),
        end: side(END_DATE, twice({ quantity: q("JPY", "9700"), capturedAt: END_CAPTURE })),
      }),
    );
    expect(state.start!.ref).toBe("balance:test:a");
    expect(text(state.reconstructed)).toBe("9700");
    expect(state.explanation.status).toBe("reconciled");
  });

  test("lists that disagree at the end leave nothing to compare with", () => {
    const state = cell(
      run({
        set: eventSet([]),
        end: side(END_DATE, [
          endBalance("10000"),
          endBalance("9999", { ref: "balance:test:two", providerMetric: "top_list" }),
        ]),
      }),
    );
    expect(state.explanation.reported).toBeNull();
    expect(state.explanation.reasonCode).toBe("snapshot_basis_unknown");
  });

  test.each<[string, Partial<ReconstructionReportedBalance>]>([
    ["another amount", { quantity: q("JPY", "10001") }],
    ["no exact amount", { quantity: absentQuantity("JPY", "missing", "test") }],
    ["another metric", { metricId: "bank.other" }],
    ["another sign meaning", { signMeaning: "liability-positive" }],
    ["another capture", { capturedAt: "2026-02-28T03:00:00.000Z" }],
    ["the same list", { providerMetric: "ledger_balance" }],
  ])("a second balance with %s does not restate the first", (_name, fields) => {
    const state = cell(
      run({
        set: eventSet([]),
        start: side(START_DATE, [
          balance(),
          balance({ ref: "balance:test:two", providerMetric: "top_list", ...fields }),
        ]),
      }),
    );
    expect(state.start).toBeNull();
    expect(reason(state.reconstructed)).toBe("start_ambiguous_metrics");
  });

  test("a stale start capture counts the events between its day and the start date", () => {
    const state = run({
      set: eventSet([debit("event:test:1", "300", "2026-02-27")]),
      start: side(START_DATE, [balance({ capturedAt: "2026-02-25T03:00:00.000Z" })]),
    });
    const jpy = cell(state);
    expect(jpy.applied.count).toBe(1);
    expect(text(jpy.reconstructed)).toBe("9700");
  });
});

describe("leg effects", () => {
  test("a purchase-recognition movement is not applied on the cash basis", () => {
    const state = run({
      set: eventSet([
        rev({
          kind: "purchase",
          state: "captured",
          times: [on("2026-03-15", "usage")],
          legs: [
            leg({ accountId: CARD, basis: "purchase-recognition", quantity: q("JPY", "800") }),
          ],
        }),
      ]),
      request: { accountIds: [A, CARD] },
      start: side(START_DATE, [balance()], { accountsWithoutContainer: [CARD] }),
      end: side(END_DATE, [endBalance("10000")], { accountsWithoutContainer: [CARD] }),
    });
    expect(disposition(state, "event:test:1@1#0")).toBe("other_basis");
    expect(state.cells.some((row) => row.accountId === CARD)).toBe(false);
    expect(state.accounts.find((row) => row.accountId === CARD)!.startContainer).toBe(false);
    expect(cell(state).explanation.status).toBe("reconciled");
  });

  test("101 out = principal 100 + fee 1: each movement counts once, the breakdown never", () => {
    const state = run({
      set: eventSet([
        rev({
          kind: "transfer",
          legs: [
            leg({ quantity: q("JPY", "101") }),
            leg({ legIndex: 1, role: "increase", quantity: q("JPY", "100") }),
            leg({
              legIndex: 2,
              effect: "breakdown",
              role: "fee",
              ofLegIndex: 0,
              quantity: q("JPY", "1"),
            }),
          ],
        }),
      ]),
      end: side(END_DATE, [endBalance("9999")]),
    });
    const jpy = cell(state);
    expect(jpy.applied.refs).toEqual(["event:test:1@1#0", "event:test:1@1#1"]);
    expect(text(jpy.applied.total)).toBe("-1");
    expect(jpy.ignored.breakdown_attribution).toBe(1);
    expect(text(jpy.reconstructed)).toBe("9999");
    expect(jpy.explanation.status).toBe("reconciled");
  });

  test("the same 101 = 100 + 1 between two own accounts is held, not applied", () => {
    const state = run({
      set: eventSet([
        rev({
          kind: "transfer",
          legs: [
            leg({ quantity: q("JPY", "101") }),
            leg({ legIndex: 1, accountId: B, role: "increase", quantity: q("JPY", "100") }),
            leg({
              legIndex: 2,
              effect: "breakdown",
              role: "fee",
              ofLegIndex: 0,
              quantity: q("JPY", "1"),
            }),
          ],
        }),
      ]),
      request: { accountIds: [A, B] },
      start: side(START_DATE, [balance(), balance({ ref: "balance:test:b", accountId: B })]),
      end: side(END_DATE, [
        endBalance("10000"),
        endBalance("10000", { ref: "balance:test:b-end", accountId: B }),
      ]),
    });
    for (const accountId of [A, B]) {
      const row = cell(state, accountId);
      expect(row.gaps).toContain("own_transfer_held");
      expect(row.applied.count).toBe(0);
      expect(row.reconstructed.value.status).toBe("missing");
    }
    expect(disposition(state, "event:test:1@1#2")).toBe("breakdown_attribution");
  });

  test("a whole transfer between two own accounts moves each side on its own account", () => {
    const transfer = (
      credit: Partial<Parameters<typeof leg>[0]> = {},
      extra: ReturnType<typeof leg>[] = [],
    ) =>
      run({
        set: eventSet([
          rev({
            kind: "transfer",
            state: "credited",
            legs: [
              leg({ quantity: q("JPY", "100") }),
              leg({
                legIndex: 1,
                accountId: B,
                role: "increase",
                ...credit,
                quantity: credit.quantity ?? q("JPY", "100"),
              }),
              ...extra,
            ],
          }),
        ]),
        request: { accountIds: [A, B] },
        start: side(START_DATE, [balance(), balance({ ref: "balance:test:b", accountId: B })]),
        end: side(END_DATE, [
          endBalance("9900"),
          endBalance("10100", { ref: "balance:test:b-end", accountId: B }),
        ]),
      });
    const state = transfer();
    expect(cell(state, A).applied.refs).toEqual(["event:test:1@1#0"]);
    expect(cell(state, B).applied.refs).toEqual(["event:test:1@1#1"]);
    expect(text(cell(state, A).reconstructed)).toBe("9900");
    expect(text(cell(state, B).reconstructed)).toBe("10100");
    for (const accountId of [A, B]) {
      expect(cell(state, accountId).gaps).not.toContain("own_transfer_held");
      expect(cell(state, accountId).explanation.status).toBe("reconciled");
    }
    // Unequal sides, two units, two movements the same way, or a third movement stay held.
    for (const held of [
      transfer({ quantity: q("JPY", "99") }),
      transfer({ quantity: q("USD", "100") }),
      transfer({ role: "decrease" }),
      transfer({}, [leg({ legIndex: 2, quantity: q("JPY", "1") })]),
    ]) {
      expect(cell(held, A).gaps).toContain("own_transfer_held");
      expect(cell(held, A).applied.count).toBe(0);
    }
  });

  test("a settlement's obligation correspondence stays on its own basis and is never added", () => {
    const state = run({
      set: eventSet([debit("event:test:1", "1000", "2026-03-15")]),
      end: side(END_DATE, [endBalance("9000")]),
    });
    expect(disposition(state, "event:test:1@1#1")).toBe("other_basis");
    expect(cell(state).explanation.status).toBe("reconciled");
  });

  test("a leg on an unknown basis has an unknown effect", () => {
    const state = run({
      set: eventSet([rev({ legs: [leg({ basis: "unknown", quantity: q("JPY", "50") })] })]),
    });
    expect(cell(state).unknown.count).toBe(1);
    expect(reason(cell(state).reconstructed)).toBe("leg_effect_unknown");
  });

  test("a movement no account resolves blocks every requested cell of its unit", () => {
    const state = run({
      set: eventSet([rev({ legs: [leg({ accountId: null, quantity: q("JPY", "10") })] })]),
    });
    const jpy = cell(state);
    expect(jpy.gaps).toContain("leg_subject_unrecognized");
    expect(jpy.unknown.refs).toEqual(["event:test:1@1#0"]);
    expect(state.dispositions.filter((row) => row.ref === "event:test:1@1#0")).toHaveLength(1);
  });

  test("another account's leg is recorded once and touches no cell", () => {
    const state = run({
      set: eventSet([rev({ legs: [leg({ accountId: B, quantity: q("JPY", "10") })] })]),
    });
    expect(disposition(state, "event:test:1@1#0")).toBe("other_account");
    expect(state.cells.map((row) => row.accountId)).toEqual([A]);
  });

  test("a breakdown must refer to a movement of its own unit", () => {
    const set = eventSet([
      rev({
        legs: [
          leg({ quantity: q("JPY", "101") }),
          leg({
            legIndex: 1,
            effect: "breakdown",
            role: "fee",
            ofLegIndex: 0,
            quantity: q("USD", "1"),
          }),
        ],
      }),
    ]);
    expect(selectKnowledge(set, { coreEpoch: EPOCH, commitSeq: CUT }).ok).toBe(false);
  });
});

describe("states and adapter flags", () => {
  test("an authorized purchase is shown apart and never added", () => {
    const state = run({
      set: eventSet([
        rev({ kind: "purchase", state: "authorized", legs: [leg({ quantity: q("JPY", "700") })] }),
      ]),
    });
    const jpy = cell(state);
    expect(jpy.pending.count).toBe(1);
    expect(text(jpy.pending.total)).toBe("-700");
    expect(text(jpy.reconstructed)).toBe("10000");
    expect(text(jpy.explanation.pendingShownApart.total)).toBe("-700");
  });

  test("a canceled purchase has no effect", () => {
    const state = run({
      set: eventSet([
        rev({ kind: "purchase", state: "canceled", legs: [leg({ quantity: q("JPY", "700") })] }),
      ]),
    });
    expect(cell(state).ignored.state_no_effect).toBe(1);
    expect(text(cell(state).reconstructed)).toBe("10000");
  });

  test("a retirement (unknown, no legs) supersedes and has no effect", () => {
    const state = run({
      set: eventSet([
        rev({
          kind: "purchase",
          state: "captured",
          legs: [leg({ quantity: q("JPY", "700") })],
          supersededBy: "event:test:1@2",
        }),
        rev({
          kind: "purchase",
          revision: 2,
          state: "unknown",
          unknownReason: "provider_status_absent",
          commit: 20,
        }),
      ]),
    });
    expect(disposition(state, "event:test:1@1#0")).toBe("superseded_at_knowledge_time");
    expect(disposition(state, "event:test:1@2")).toBe("state_no_effect");
    expect(text(cell(state).reconstructed)).toBe("10000");
  });

  test("a charge state the policy does not map has an unknown effect", () => {
    const state = run({
      set: eventSet([
        rev({ kind: "charge", state: "issued", legs: [leg({ quantity: q("JPY", "10") })] }),
      ]),
    });
    expect(reason(cell(state).reconstructed)).toBe("leg_effect_unknown");
  });

  test("an adapter flag is never applied through: the cell needs review", () => {
    for (const flag of [
      "identity_changed",
      "alias_conflict",
      "claim_conflict",
      "writer_unsupported",
    ] as const) {
      const state = run({
        set: eventSet([debit("event:test:1", "1000", "2026-03-15", { flags: [flag] })]),
      });
      const jpy = cell(state);
      expect(disposition(state, "event:test:1@1#0")).toBe(flag);
      expect(jpy.gaps).toContain(flag);
      expect(jpy.needsReview).toBe(true);
      expect(jpy.applied.count).toBe(0);
      expect(reason(jpy.reconstructed)).toBe(flag);
    }
  });
});

describe("knowledge selection", () => {
  const corrected = [
    debit("event:test:1", "1000", "2026-03-15", { supersededBy: "event:test:1@2" }),
    debit("event:test:1", "1200", "2026-03-15", { revision: 2, commit: 60 }),
  ];

  test("a correction committed after the cut leaves the earlier revision applied", () => {
    const state = run({
      set: eventSet(corrected),
      request: { knowledgeCut: { coreEpoch: EPOCH, commitSeq: 50 } },
    });
    expect(disposition(state, "event:test:1@1#0")).toBe("applied");
    expect(disposition(state, "event:test:1@2#0")).toBe("recorded_after_knowledge_time");
    expect(text(cell(state).reconstructed)).toBe("9000");
  });

  test("the change committed after the end capture's cut is late_recorded", () => {
    const state = run({
      set: eventSet(corrected),
      end: side(END_DATE, [endBalance("8800")]),
      baselineCut: 50,
    });
    const jpy = cell(state);
    expect(text(jpy.reconstructed)).toBe("8800");
    expect(text(jpy.explanation.lateRecorded!.total)).toBe("-200");
    expect(jpy.explanation.lateRecorded!.refs).toEqual(["event:test:1@1#0", "event:test:1@2#0"]);
    expect(jpy.explanation.status).toBe("reconciled");
    expect(state.manifest.baselineCut).toEqual({ coreEpoch: EPOCH, commitSeq: 50 });
    const late = ok(
      explainLate(select(eventSet(corrected), 50), select(eventSet(corrected), CUT)),
    ).late;
    expect(late).toEqual({
      baselineCut: { coreEpoch: EPOCH, commitSeq: 50 },
      cut: { coreEpoch: EPOCH, commitSeq: CUT },
      entered: ["event:test:1@2"],
      left: ["event:test:1@1"],
    });
    expect(cell(run({ set: eventSet(corrected) })).explanation.lateRecorded).toBeNull();
  });

  test("a baseline after the cut, or of another scope, is refused", () => {
    const set = eventSet(corrected);
    const refused = explainLate(select(set, CUT), select(set, 50));
    expect(!refused.ok && refused.error.code).toBe("baseline_mismatch");
    const other = explainLate(
      select(eventSet(corrected, { adapterRelease: "adapter:test:v9" }), 50),
      select(set, CUT),
    );
    expect(!other.ok && other.error.code).toBe("baseline_mismatch");
  });

  test("recordedAt plays no part: commit order decides", () => {
    const state = run({
      set: eventSet([
        debit("event:test:1", "1000", "2026-03-15", {
          supersededBy: "event:test:1@2",
          recordedAt: "2026-03-30T00:00:00.000Z",
        }),
        debit("event:test:1", "1200", "2026-03-15", {
          revision: 2,
          commit: 20,
          recordedAt: "2026-03-01T00:00:00.000Z",
        }),
      ]),
    });
    expect(cell(state).gaps).not.toContain("revision_chain_inconsistent");
    expect(text(cell(state).reconstructed)).toBe("8800");
  });

  test("a successor committed before its predecessor makes the chain inconsistent", () => {
    const state = run({
      set: eventSet([
        debit("event:test:1", "1000", "2026-03-15", { supersededBy: "event:test:1@2", commit: 30 }),
        debit("event:test:1", "1200", "2026-03-15", { revision: 2, commit: 20 }),
      ]),
    });
    expect(cell(state).gaps).toContain("revision_chain_inconsistent");
    expect(cell(state).needsReview).toBe(true);
  });

  test("a revision without a history position is knowledge_unlogged, and so is its event", () => {
    const state = run({
      set: eventSet([
        debit("event:test:1", "1000", "2026-03-15", { supersededBy: "event:test:1@2" }),
        debit("event:test:1", "1200", "2026-03-15", { revision: 2, commit: null }),
      ]),
    });
    const jpy = cell(state);
    expect(disposition(state, "event:test:1@1#0")).toBe("knowledge_unlogged");
    expect(disposition(state, "event:test:1@2#0")).toBe("knowledge_unlogged");
    expect(reason(jpy.reconstructed)).toBe("knowledge_unlogged");
    expect(jpy.needsReview).toBe(false);
  });

  test("an account correction moves the movement; the old revision never revives", () => {
    const set = eventSet([
      debit("event:test:1", "1000", "2026-03-15", { supersededBy: "event:test:1@2" }),
      rev({ revision: 2, commit: 20, legs: [leg({ accountId: B, quantity: q("JPY", "1000") })] }),
    ]);
    const state = run({
      set,
      request: { accountIds: [A, B] },
      start: side(START_DATE, [balance(), balance({ ref: "balance:test:b", accountId: B })]),
      end: side(END_DATE, [
        endBalance("10000"),
        endBalance("9000", { ref: "balance:test:b-end", accountId: B }),
      ]),
    });
    expect(text(cell(state, A).reconstructed)).toBe("10000");
    expect(cell(state, A).ignored.superseded_at_knowledge_time).toBe(1);
    expect(text(cell(state, B).reconstructed)).toBe("9000");
    const before = run({ set, request: { knowledgeCut: { coreEpoch: EPOCH, commitSeq: 15 } } });
    expect(text(cell(before).reconstructed)).toBe("9000");
  });

  test("a date correction out of the range is outside it; the old date never revives", () => {
    const state = run({
      set: eventSet([
        debit("event:test:1", "1000", "2026-03-15", { supersededBy: "event:test:1@2" }),
        debit("event:test:1", "1000", "2026-04-10", { revision: 2, commit: 20 }),
      ]),
    });
    expect(disposition(state, "event:test:1@1#0")).toBe("superseded_at_knowledge_time");
    expect(disposition(state, "event:test:1@2#0")).toBe("outside_range");
    expect(text(cell(state).reconstructed)).toBe("10000");
  });

  test("a dateless withdrawal still supersedes the acceptance it withdraws", () => {
    const state = run({
      set: eventSet([
        debit("event:test:1", "1000", "2026-03-15", {
          revision: 2,
          supersededBy: "event:test:1@3",
        }),
        rev({
          revision: 3,
          state: "unknown",
          unknownReason: "conflicting_evidence",
          times: [],
          commit: 20,
        }),
      ]),
    });
    expect(disposition(state, "event:test:1@2#0")).toBe("superseded_at_knowledge_time");
    expect(text(cell(state).reconstructed)).toBe("10000");
  });

  test("a settlement accepted at revision 2 and withdrawn at 3, before and after the withdrawal", () => {
    const set = eventSet([
      debit("event:test:1", "3000", "2026-03-15", { revision: 2, supersededBy: "event:test:1@3" }),
      rev({ revision: 3, state: "unknown", unknownReason: "conflicting_evidence", commit: 60 }),
    ]);
    const before = run({ set, request: { knowledgeCut: { coreEpoch: EPOCH, commitSeq: 50 } } });
    expect(disposition(before, "event:test:1@2#0")).toBe("applied");
    expect(text(cell(before).reconstructed)).toBe("7000");
    const after = run({ set, baselineCut: 50 });
    expect(disposition(after, "event:test:1@2#0")).toBe("superseded_at_knowledge_time");
    expect(disposition(after, "event:test:1@3")).toBe("state_no_effect");
    expect(text(cell(after).reconstructed)).toBe("10000");
    expect(text(cell(after).explanation.lateRecorded!.total)).toBe("3000");
  });

  test("a cross-event merge counts once, and its split restores the posted event", () => {
    const pending = (fields: RevisionFields) =>
      rev({
        eventId: "event:test:pending",
        kind: "purchase",
        legs: [leg({ quantity: q("JPY", "500") })],
        ...fields,
      });
    const posted = (fields: RevisionFields) =>
      rev({
        eventId: "event:test:posted",
        kind: "purchase",
        legs: [leg({ quantity: q("JPY", "500") })],
        ...fields,
      });
    const merged = [
      pending({ state: "authorized", supersededBy: "event:test:pending@2" }),
      posted({ state: "captured", commit: 11, supersededBy: "event:test:pending@2" }),
      pending({ revision: 2, state: "captured", commit: 20 }),
    ];
    const beforeMerge = run({
      set: eventSet(merged),
      request: { knowledgeCut: { coreEpoch: EPOCH, commitSeq: 15 } },
    });
    expect(cell(beforeMerge).applied.count).toBe(1);
    expect(cell(beforeMerge).pending.count).toBe(1);
    const afterMerge = cell(run({ set: eventSet(merged) }));
    expect(afterMerge.applied.refs).toEqual(["event:test:pending@2#0"]);
    expect(afterMerge.pending.count).toBe(0);
    expect(text(afterMerge.reconstructed)).toBe("9500");
    const split = [
      ...merged.slice(0, 2),
      pending({
        revision: 2,
        state: "captured",
        commit: 20,
        supersededBy: "event:test:pending@3",
      }),
      pending({
        revision: 3,
        state: "unknown",
        unknownReason: "conflicting_evidence",
        legs: [],
        commit: 30,
      }),
      posted({ revision: 2, state: "captured", commit: 30 }),
    ];
    const afterSplit = cell(run({ set: eventSet(split) }));
    expect(afterSplit.applied.refs).toEqual(["event:test:posted@2#0"]);
    expect(text(afterSplit.reconstructed)).toBe("9500");
  });

  test("two live revisions or a cycle make the chain inconsistent, never summed", () => {
    const twoLive = run({
      set: eventSet([
        debit("event:test:1", "1000", "2026-03-15"),
        debit("event:test:1", "1000", "2026-03-15", { revision: 2 }),
      ]),
    });
    expect(cell(twoLive).gaps).toContain("revision_chain_inconsistent");
    expect(cell(twoLive).applied.count).toBe(0);
    expect(cell(twoLive).reconstructed.value.status).toBe("missing");
    const cycleSet = eventSet([
      debit("event:test:1", "1000", "2026-03-15", { supersededBy: "event:test:2@1" }),
      debit("event:test:2", "1000", "2026-03-15", { supersededBy: "event:test:1@1" }),
    ]);
    expect(cell(run({ set: cycleSet })).gaps).toContain("revision_chain_inconsistent");
    expect(select(cycleSet, CUT).inconsistentEvents).toEqual(["event:test:1", "event:test:2"]);
  });

  test("an input resolved by the adapter is only checked for one revision per event", () => {
    const resolved = eventSet(
      [
        debit("event:test:1", "1000", "2026-03-15", {
          revision: 2,
          supersededBy: "event:test:1@9",
        }),
      ],
      { resolution: "resolved-at-cut" },
    );
    expect(text(cell(run({ set: resolved })).reconstructed)).toBe("9000");
    const twice = eventSet(
      [
        debit("event:test:1", "1000", "2026-03-15"),
        debit("event:test:1", "1000", "2026-03-15", { revision: 2 }),
      ],
      { resolution: "resolved-at-cut" },
    );
    expect(cell(run({ set: twice })).gaps).toContain("revision_chain_inconsistent");
  });

  test("a later inconsistency does not reach an earlier cut", () => {
    const set = eventSet([
      debit("event:test:1", "1000", "2026-03-15"),
      debit("event:test:1", "1000", "2026-03-15", { revision: 2, commit: 150 }),
    ]);
    expect(cell(run({ set })).applied.count).toBe(1);
    expect(
      cell(run({ set, request: { knowledgeCut: { coreEpoch: EPOCH, commitSeq: 200 } } })).gaps,
    ).toContain("revision_chain_inconsistent");
  });

  test("the selector resolves before it filters and reports every revision", () => {
    const selection = select(
      eventSet([
        debit("event:test:1", "1000", "2026-03-15", { supersededBy: "event:test:1@2" }),
        debit("event:test:1", "1000", "2026-09-15", { revision: 2, commit: 20 }),
      ]),
      CUT,
    );
    expect(
      selection.revisions.map((row) => [row.revision.revision, row.status, row.supersededAtCutBy]),
    ).toEqual([
      [1, "superseded_at_cut", "event:test:1@2"],
      [2, "active", null],
    ]);
  });
});

describe("claims", () => {
  test("two active events holding one (book, key) are both marked conflicts", () => {
    const claim = { book: "cash-movement" as const, key: "movement:test:k" };
    const state = run({
      set: eventSet([
        debit("event:test:1", "1000", "2026-03-15", { claims: [claim] }),
        debit("event:test:2", "1000", "2026-03-16", { claims: [claim] }),
      ]),
    });
    const jpy = cell(state);
    expect(jpy.gaps).toContain("duplicate_claim");
    expect(jpy.needsReview).toBe(true);
    expect(jpy.reconstructed.value.status).toBe("missing");
    expect(
      state.dispositions.filter((row) => row.conflict === "duplicate_claim").map((row) => row.ref),
    ).toEqual(["event:test:1@1#0", "event:test:2@1#0"]);
  });

  test("one key in two books, or one cited evidence id, is not a duplicate", () => {
    const state = run({
      set: eventSet([
        debit("event:test:1", "1000", "2026-03-15", {
          claims: [{ book: "cash-movement", key: "k" }],
          evidenceIds: ["transaction:test:1"],
        }),
        debit("event:test:2", "1000", "2026-03-16", {
          claims: [{ book: "card-usage", key: "k" }],
          evidenceIds: ["transaction:test:1"],
        }),
      ]),
    });
    expect(cell(state).gaps).not.toContain("duplicate_claim");
    expect(text(cell(state).reconstructed)).toBe("8000");
  });

  test("a holder that was superseded by the cut is no longer a holder", () => {
    const claim = { book: "cash-movement" as const, key: "movement:test:k" };
    const state = run({
      set: eventSet([
        debit("event:test:1", "1000", "2026-03-15", {
          claims: [claim],
          supersededBy: "event:test:1@2",
        }),
        rev({ revision: 2, state: "unknown", unknownReason: "conflicting_evidence", commit: 20 }),
        debit("event:test:2", "1000", "2026-03-16", { claims: [claim], commit: 30 }),
      ]),
    });
    expect(cell(state).gaps).not.toContain("duplicate_claim");
    expect(text(cell(state).reconstructed)).toBe("9000");
  });
});

describe("time placement", () => {
  test("a capture at 16:00Z is the next Tokyo day: an event on that day is a boundary", () => {
    const start = side("2026-03-11", [balance({ capturedAt: "2026-03-10T16:00:00.000Z" })]);
    const state = run({
      set: eventSet([
        debit("event:test:1", "100", "2026-03-11"),
        debit("event:test:2", "200", "2026-03-10"),
      ]),
      start,
      request: { startDate: "2026-03-11" },
    });
    const jpy = cell(state);
    expect(disposition(state, "event:test:1@1#0")).toBe("boundary_same_day");
    expect(disposition(state, "event:test:2@1#0")).toBe("outside_range");
    expect(jpy.boundary.atStart).toBe(1);
    expect(text(jpy.reconstructed)).toBe("10000");
  });

  test("an unknown, missing or other-role time is never guessed", () => {
    const state = run({
      set: eventSet([
        rev({
          times: [{ role: "posting", time: { kind: "unknown", reasonCode: "test" } }],
          legs: [leg({ quantity: q("JPY", "1") })],
        }),
        rev({ eventId: "event:test:2", times: [], legs: [leg({ quantity: q("JPY", "1") })] }),
        rev({
          eventId: "event:test:3",
          times: [on("2026-03-15", "usage")],
          legs: [leg({ quantity: q("JPY", "1") })],
        }),
      ]),
    });
    const jpy = cell(state);
    expect(jpy.gaps).toContain("event_time_unknown");
    expect(jpy.unknown.count).toBe(3);
    expect(reason(jpy.reconstructed)).toBe("event_time_unknown");
  });

  test("boundary legs make the comparison a candidate, never reconciled", () => {
    const set = eventSet([debit("event:test:1", "400", END_DATE)]);
    const included = cell(run({ set, end: side(END_DATE, [endBalance("9600")]) }));
    expect(included.boundary.atEnd).toBe(1);
    expect(included.explanation.status).toBe("consistent_with_boundary_inclusion");
    expect(text(included.reconstructed)).toBe("10000");
    const excluded = cell(run({ set }));
    expect(excluded.explanation.status).toBe("consistent_with_boundary_exclusion");
    const neither = cell(run({ set, end: side(END_DATE, [endBalance("9000")]) }));
    expect(neither.explanation.status).toBe("difference_unexplained");
    expect(text(neither.explanation.remainder)).toBe("-1000");
  });
});

describe("explanation", () => {
  test("an account without a reported container is unavailable", () => {
    const state = run({
      set: eventSet([rev({ legs: [leg({ accountId: B, quantity: q("JPY", "10") })] })]),
      request: { accountIds: [B] },
      start: side(START_DATE, [], { accountsWithoutContainer: [B] }),
      end: side(END_DATE, [], { accountsWithoutContainer: [B] }),
    });
    const row = cell(state, B);
    expect(row.explanation.status).toBe("unavailable");
    expect(row.explanation.reasonCode).toBe("no_reported_container");
    expect(row.gaps).toContain("no_start_snapshot");
    expect(row.applied.count).toBe(1);
  });

  test("a missing or inexact end is not comparable", () => {
    const missing = cell(run({ set: eventSet([]), end: side(END_DATE, []) }));
    expect(missing.explanation.reasonCode).toBe("reported_end_missing");
    expect(missing.explanation.remainder.value.status).toBe("missing");
    const inexact = cell(
      run({
        set: eventSet([]),
        end: side(END_DATE, [
          endBalance("0", { quantity: absentQuantity("JPY", "conflict", "test") }),
        ]),
      }),
    );
    expect(inexact.explanation.reasonCode).toBe("reported_end_not_exact");
  });

  test("an unexplained difference is shown exactly and never absorbed", () => {
    const jpy = cell(run({ set: eventSet([]), end: side(END_DATE, [endBalance("10000.5")]) }));
    expect(jpy.explanation.status).toBe("difference_unexplained");
    expect(text(jpy.explanation.remainder)).toBe("0.5");
    expect(text(jpy.reconstructed)).toBe("10000");
  });

  test("nothing is totalled across accounts", () => {
    const state = run({
      set: eventSet([]),
      request: { accountIds: [A, B] },
      start: side(START_DATE, [balance(), balance({ ref: "balance:test:b", accountId: B })]),
    });
    expect(state.netWorth).toBe("not-computed");
    expect(state.cells).toHaveLength(2);
    expect(Object.keys(state)).not.toContain("total");
  });
});

describe("instruments and bases", () => {
  const position = (
    fields: Partial<ReconstructionReportedPosition>,
  ): ReconstructionReportedPosition => ({
    ref: "position:test:start",
    accountId: A,
    instrumentId: ALPHA,
    quantity: q(ALPHA, "1.00000001"),
    snapshotRef: "artifact:test:start",
    capturedAt: START_CAPTURE,
    tradeDateLeadDays: 0,
    ...fields,
  });
  const ended = (quantity: string, fields: Partial<ReconstructionReportedPosition> = {}) =>
    side(END_DATE, [], {
      positions: [
        position({
          ref: "position:test:end",
          quantity: q(ALPHA, quantity),
          snapshotRef: "artifact:test:end",
          capturedAt: END_CAPTURE,
          ...fields,
        }),
      ],
    });
  const bought = (eventId: string, date: string, quantity: string) =>
    rev({
      eventId,
      kind: "trade",
      state: "executed",
      times: [on(date, "trade")],
      legs: [leg({ role: "increase", basis: "trade-date", quantity: q(ALPHA, quantity) })],
    });

  test("an instrument quantity folds at eight decimal places on the trade-date basis", () => {
    const state = run({
      set: eventSet([
        rev({
          kind: "transfer",
          state: "credited",
          times: [on("2026-03-15", "trade")],
          legs: [leg({ role: "increase", basis: "trade-date", quantity: q(ALPHA, "0.00000001") })],
        }),
      ]),
      request: { basis: "trade-date" },
      start: side(START_DATE, [], { positions: [position({})] }),
      end: ended("1.00000002"),
    });
    const alpha = cell(state, A, ALPHA);
    expect(alpha.measure).toBe("position");
    expect(text(alpha.reconstructed)).toBe("1.00000002");
    expect(alpha.explanation.status).toBe("reconciled");
    expect(text(alpha.explanation.remainder)).toBe("0");
  });

  test("a holding whose container's basis is not known is never compared", () => {
    for (const [atStart, atEnd] of [
      [null, 0],
      [0, null],
    ] as const) {
      const alpha = cell(
        run({
          set: eventSet([bought("event:test:1", "2026-03-15", "3")]),
          request: { basis: "trade-date" },
          start: side(START_DATE, [], {
            positions: [position({ quantity: q(ALPHA, "10"), tradeDateLeadDays: atStart })],
          }),
          end: ended("13", { tradeDateLeadDays: atEnd }),
        }),
        A,
        ALPHA,
      );
      expect(text(alpha.reconstructed)).toBe("13");
      expect(alpha.explanation.reasonCode).toBe("snapshot_basis_unknown");
      expect(alpha.explanation.remainder.value.status).toBe("missing");
    }
  });

  test("a split leaves an unexplained difference, never an adjustment", () => {
    const alpha = cell(
      run({
        set: eventSet([]),
        request: { basis: "trade-date" },
        start: side(START_DATE, [], { positions: [position({ quantity: q(ALPHA, "10") })] }),
        end: ended("50"),
      }),
      A,
      ALPHA,
    );
    expect(alpha.explanation.status).toBe("difference_unexplained");
    expect(text(alpha.explanation.remainder)).toBe("40");
  });

  test("a holding shown up to N days before its trade date makes those days a boundary", () => {
    const at = (lead: number, end: string, ...dates: string[]) => {
      const state = run({
        set: eventSet(dates.map((date, index) => bought(`event:test:${index}`, date, "3"))),
        request: { basis: "trade-date" },
        start: side(START_DATE, [], {
          positions: [position({ quantity: q(ALPHA, "10"), tradeDateLeadDays: lead })],
        }),
        end: ended(end, { tradeDateLeadDays: lead }),
      });
      return {
        dispositions: dates.map((_, index) => disposition(state, `event:test:${index}@1#0`)),
        explanation: cell(state, A, ALPHA).explanation,
      };
    };
    const after = (date: string, days: number) =>
      new Date(Date.parse(`${date}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
    // The end already holds a trade dated after it: outside without a lead, a candidate with one.
    const listedLater = after(END_DATE, 3);
    expect(at(0, "13", listedLater).explanation.status).toBe("difference_unexplained");
    const led = at(7, "13", listedLater);
    expect(led.dispositions).toEqual(["boundary_same_day"]);
    expect(led.explanation.status).toBe("consistent_with_boundary_inclusion");
    // The lead's last day is inside it, the next is not, at either end.
    expect(
      at(
        7,
        "10",
        after(START_DATE, 7),
        after(START_DATE, 8),
        after(END_DATE, 7),
        after(END_DATE, 8),
      ).dispositions,
    ).toEqual(["boundary_same_day", "applied", "boundary_same_day", "outside_range"]);
  });

  test("a lead only moves trades: the cash basis places by the posting day alone", () => {
    const state = run({
      set: eventSet([debit("event:test:1", "100", "2026-03-03")]),
      start: side(START_DATE, [balance()], {
        positions: [position({ quantity: q(ALPHA, "10"), tradeDateLeadDays: 7 })],
      }),
    });
    expect(disposition(state, "event:test:1@1#0")).toBe("applied");
  });

  test("a trade movement and its settlement correspondence are never both applied", () => {
    const set = eventSet([
      rev({
        kind: "transfer",
        state: "credited",
        times: [on("2026-03-13", "trade"), on("2026-03-15", "settlement")],
        legs: [
          leg({ role: "increase", basis: "trade-date", quantity: q(ALPHA, "3") }),
          leg({
            legIndex: 1,
            effect: "correspondence",
            role: "increase",
            ofLegIndex: 0,
            basis: "settlement-date",
            quantity: q(ALPHA, "3"),
          }),
        ],
      }),
    ]);
    const start = side(START_DATE, [], { positions: [position({ quantity: q(ALPHA, "10") })] });
    const trade = cell(run({ set, start, request: { basis: "trade-date" } }), A, ALPHA);
    expect(trade.applied.count).toBe(1);
    expect(text(trade.reconstructed)).toBe("13");
    const settlement = cell(run({ set, start, request: { basis: "settlement-date" } }), A, ALPHA);
    expect(settlement.applied.count).toBe(0);
    expect(settlement.ignored.correspondence_link).toBe(1);
    expect(text(settlement.reconstructed)).toBe("10");
    const cash = run({ set, start });
    expect(cash.dispositions.every((row) => row.disposition === "other_basis")).toBe(true);
  });

  test("an unidentified instrument is never matched to a leg", () => {
    const state = run({
      set: eventSet([]),
      start: side(START_DATE, [balance()], {
        positions: [position({ instrumentId: null, quantity: q("unit:test:unknown", "5") })],
      }),
    });
    const row = state.cells.find((item) => item.unidentifiedRef === "position:test:start")!;
    expect(row.gaps).toContain("instrument_not_identified");
    expect(row.reconstructed.value.status).toBe("missing");
    // Two dates that resolve to one capture list the holding once.
    const unknown = side(START_DATE, [], {
      positions: [position({ instrumentId: null, quantity: q("unit:test:unknown", "5") })],
    });
    const both = run({
      set: eventSet([]),
      request: { basis: "trade-date" },
      start: unknown,
      end: { ...unknown, date: END_DATE },
    });
    expect(both.cells.filter((item) => item.unidentifiedRef !== null)).toHaveLength(1);
  });

  test("the history has to reach as far as the lead of the end capture", () => {
    const gapsWith = (lead: number, to: string) =>
      cell(
        run({
          set: eventSet([], {
            historyCoverage: [
              { accountId: A, from: "2026-01-01", to, status: "complete", reasonCode: null },
            ],
          }),
          request: { basis: "trade-date" },
          start: side(START_DATE, [], {
            positions: [position({ quantity: q(ALPHA, "10"), tradeDateLeadDays: lead })],
          }),
          end: ended("13", { tradeDateLeadDays: lead }),
        }),
        A,
        ALPHA,
      ).gaps;
    const later = new Date(Date.parse(`${END_DATE}T00:00:00Z`) + 7 * 86_400_000)
      .toISOString()
      .slice(0, 10);
    expect(gapsWith(0, END_DATE)).not.toContain("history_coverage_unknown");
    expect(gapsWith(7, END_DATE)).toContain("history_coverage_unknown");
    expect(gapsWith(7, later)).not.toContain("history_coverage_unknown");
  });
});

describe("refusals, determinism and the manifest", () => {
  test("an input over the budget is refused, never cut", () => {
    const revisions = Array.from({ length: RECONSTRUCTION_BUDGET.revisions + 1 }, (_, index) =>
      rev({ eventId: `event:test:${index}` }),
    );
    const refused = selectKnowledge(eventSet(revisions), { coreEpoch: EPOCH, commitSeq: CUT });
    expect(!refused.ok && refused.error.code).toBe("event_budget_exceeded");
  });

  test("unknown keys, another policy and a tampered selection are refused", () => {
    const withExtra = { ...eventSet([]), extra: 1 } as unknown as ProvisionalAdoptedEventSet;
    expect(selectKnowledge(withExtra, { coreEpoch: EPOCH, commitSeq: CUT }).ok).toBe(false);
    const legExtra = eventSet([
      rev({
        legs: [{ ...leg({ quantity: q("JPY", "1") }), note: "x" } as unknown as ProvisionalLeg],
      }),
    ]);
    expect(selectKnowledge(legExtra, { coreEpoch: EPOCH, commitSeq: CUT }).ok).toBe(false);
    const cutExtra = selectKnowledge(eventSet([]), {
      coreEpoch: EPOCH,
      commitSeq: CUT,
      at: 1,
    } as never);
    expect(!cutExtra.ok && cutExtra.error.code).toBe("invalid_knowledge_cut");
    const selection = select(eventSet([debit("event:test:1", "1", "2026-03-15")]), CUT);
    const base = {
      request: request(),
      policy: RECONSTRUCTION_FOLD_V2,
      start: side(START_DATE, [balance()]),
      end: side(END_DATE, [endBalance("10000")]),
      selection,
      baseline: null,
    };
    const changedPolicy = structuredClone(RECONSTRUCTION_FOLD_V2);
    (changedPolicy.stateEffects.purchase as Record<string, string>).authorized = "applied";
    const policyRefusal = reconstructState({ ...base, policy: changedPolicy });
    expect(!policyRefusal.ok && policyRefusal.error.code).toBe("invalid_policy");
    const tampered = structuredClone(selection);
    tampered.revisions[0]!.status = "superseded_at_cut";
    const tamperRefusal = reconstructState({ ...base, selection: tampered });
    expect(!tamperRefusal.ok && tamperRefusal.error.code).toBe("selection_mismatch");
    const otherCut = reconstructState({
      ...base,
      request: request({ knowledgeCut: { coreEpoch: EPOCH, commitSeq: CUT + 1 } }),
    });
    expect(!otherCut.ok && otherCut.error.code).toBe("selection_mismatch");
    const requestExtra = reconstructState({
      ...base,
      request: { ...request(), netWorth: true } as unknown as ReconstructionRequest,
    });
    expect(!requestExtra.ok && requestExtra.error.code).toBe("invalid_request");
    const wrongDate = reconstructState({ ...base, start: side("2026-03-02", [balance()]) });
    expect(!wrongDate.ok && wrongDate.error.code).toBe("invalid_start_snapshot");
  });

  test("any input order gives the same output and context id", async () => {
    const revisions = [
      debit("event:test:1", "1000", "2026-03-15", { supersededBy: "event:test:1@2" }),
      debit("event:test:1", "1200", "2026-03-15", { revision: 2, commit: 60 }),
      debit("event:test:2", "300", "2026-03-20"),
      rev({
        eventId: "event:test:3",
        kind: "purchase",
        state: "authorized",
        legs: [leg({ quantity: q("JPY", "50") })],
      }),
    ];
    const balances = [balance(), balance({ ref: "balance:test:b", accountId: B })];
    const first = run({
      set: eventSet(revisions),
      request: { accountIds: [A, B] },
      start: side(START_DATE, balances),
      baselineCut: 50,
    });
    const second = run({
      set: eventSet([...revisions].reverse(), {
        familyCoverage: [...eventSet([]).familyCoverage].reverse(),
        historyCoverage: [...eventSet([]).historyCoverage].reverse(),
      }),
      request: { accountIds: [B, A] },
      start: side(START_DATE, [...balances].reverse()),
      baselineCut: 50,
    });
    expect(canonicalJson(second)).toBe(canonicalJson(first));
    const contextId = await canonicalDigest(first.manifest);
    expect(await canonicalDigest(second.manifest)).toBe(contextId);
    expect(await sha256Hex(canonicalReconstructionManifest(first.manifest))).toBe(contextId);
    expect(first.manifest).toMatchObject({
      schemaVersion: "reconstructed-state-v1",
      engineRelease: "reconstruction-engine-v4",
      inputContract: "provisional-adopted-events-v1",
      policies: ["reconstruction-fold-v2"],
      accountIds: [A, B],
      knowledgeCut: { coreEpoch: EPOCH, commitSeq: CUT },
      baselineCut: { coreEpoch: EPOCH, commitSeq: 50 },
      eventSetVersion: "set:test:1",
      identityRelease: "identity:test:1",
      evidenceAliasRelease: "alias:test:1",
      coverageRelease: "coverage:test:1",
      fxReferenceRef: null,
      startContextId: `context:test:${START_DATE}`,
    });
    const later = run({
      set: eventSet(revisions),
      request: { knowledgeCut: { coreEpoch: EPOCH, commitSeq: CUT + 1 } },
    });
    expect(await canonicalDigest(later.manifest)).not.toBe(contextId);
  });
});

describe("history epochs and exported names", () => {
  test("a cut names its epoch; a commit of another epoch cannot be placed", () => {
    const bare = selectKnowledge(eventSet([]), { commitSeq: CUT } as never);
    expect(!bare.ok && bare.error.code).toBe("invalid_knowledge_cut");
    const restored = rev({ legs: [leg({ quantity: q("JPY", "100") })] });
    restored.commitRef = { coreEpoch: "epoch:test:2", commitSeq: 5 };
    const state = run({ set: eventSet([restored]) });
    expect(disposition(state, "event:test:1@1#0")).toBe("knowledge_unlogged");
    expect(reason(cell(state).reconstructed)).toBe("knowledge_unlogged");
    const other = selectKnowledge(eventSet([]), { coreEpoch: "epoch:test:2", commitSeq: 200 });
    const late = explainLate(ok(other).selection, select(eventSet([]), CUT));
    expect(!late.ok && late.error.code).toBe("baseline_mismatch");
  });

  test("no runtime name collides with the common contract's", async () => {
    const exported = Object.keys(await import("../src/reconstruction.ts"));
    for (const name of ["BOOKS", "LEG_EFFECTS", "EVENT_TIME_ROLES", "CLAIM_BOOKS"])
      expect(exported).not.toContain(name);
  });
});

describe("signs", () => {
  test("a negative movement is never negated twice: its sign is unknown", () => {
    const state = run({ set: eventSet([rev({ legs: [leg({ quantity: q("JPY", "-100") })] })]) });
    const jpy = cell(state);
    expect(disposition(state, "event:test:1@1#0")).toBe("unknown_effect");
    expect(jpy.gaps).toContain("leg_sign_unknown");
    expect(reason(jpy.reconstructed)).toBe("leg_sign_unknown");
  });

  test("a negative breakdown is refused the same way; zero is a value", () => {
    const state = run({
      set: eventSet([
        rev({
          legs: [
            leg({ quantity: q("JPY", "0") }),
            leg({
              legIndex: 1,
              effect: "breakdown",
              role: "fee",
              ofLegIndex: 0,
              quantity: q("JPY", "-1"),
            }),
          ],
        }),
      ]),
    });
    expect(disposition(state, "event:test:1@1#0")).toBe("applied");
    expect(disposition(state, "event:test:1@1#1")).toBe("unknown_effect");
    expect(cell(state).gaps).toContain("leg_sign_unknown");
  });
});

describe("placement before holds", () => {
  test("an own transfer dated after the window is outside it, not held", () => {
    const state = run({
      set: eventSet([
        rev({
          kind: "transfer",
          times: [on("2026-04-20")],
          legs: [
            leg({ quantity: q("JPY", "100") }),
            leg({ legIndex: 1, accountId: B, role: "increase", quantity: q("JPY", "100") }),
          ],
        }),
      ]),
      request: { accountIds: [A, B] },
      start: side(START_DATE, [balance(), balance({ ref: "balance:test:b", accountId: B })]),
      end: side(END_DATE, [
        endBalance("10000"),
        endBalance("10000", { ref: "balance:test:b-end", accountId: B }),
      ]),
    });
    for (const accountId of [A, B]) {
      expect(cell(state, accountId).gaps).toEqual([]);
      expect(cell(state, accountId).explanation.status).toBe("reconciled");
    }
    expect(disposition(state, "event:test:1@1#0")).toBe("outside_range");
  });

  test("an unmapped state dated before the window is outside it", () => {
    const state = run({
      set: eventSet([
        rev({
          kind: "charge",
          state: "issued",
          times: [on("2025-01-01")],
          legs: [leg({ quantity: q("JPY", "1") })],
        }),
      ]),
    });
    expect(disposition(state, "event:test:1@1#0")).toBe("outside_range");
    expect(cell(state).partition).toBe("complete");
  });

  test("a movement no account resolves, dated before the window, blocks nothing", () => {
    const state = run({
      set: eventSet([
        rev({
          times: [on("2025-01-01")],
          legs: [leg({ accountId: null, quantity: q("JPY", "1") })],
        }),
      ]),
    });
    expect(cell(state).gaps).toEqual([]);
    expect(disposition(state, "event:test:1@1#0")).toBe("outside_range");
  });

  test("chain, knowledge and adapter blocks do not depend on the date", () => {
    const flagged = run({
      set: eventSet([debit("event:test:1", "1", "2025-01-01", { flags: ["writer_unsupported"] })]),
    });
    expect(cell(flagged).gaps).toContain("writer_unsupported");
    const unlogged = run({
      set: eventSet([debit("event:test:1", "1", "2025-01-01", { commit: null })]),
    });
    expect(cell(unlogged).gaps).toContain("knowledge_unlogged");
  });
});

describe("every unknown effect names a gap", () => {
  test("an unmapped state and an unknown basis are leg_effect_unknown", () => {
    const unmapped = cell(
      run({
        set: eventSet([
          rev({ kind: "charge", state: "issued", legs: [leg({ quantity: q("JPY", "10") })] }),
        ]),
      }),
    );
    expect(unmapped.gaps).toEqual(["leg_effect_unknown"]);
    expect(reason(unmapped.reconstructed)).toBe("leg_effect_unknown");
    const unknownBasis = cell(
      run({ set: eventSet([rev({ legs: [leg({ basis: "unknown", quantity: q("JPY", "1") })] })]) }),
    );
    expect(unknownBasis.gaps).toEqual(["leg_effect_unknown"]);
  });
});

describe("adapter flags reach the cells their chain touched", () => {
  test("a flagged withdrawal without legs blocks the cell of the movement it withdrew", () => {
    const state = run({
      set: eventSet([
        debit("event:test:1", "100", "2026-03-15", { supersededBy: "event:test:1@2" }),
        rev({
          revision: 2,
          state: "unknown",
          unknownReason: "conflicting_evidence",
          times: [],
          commit: 20,
          flags: ["identity_changed"],
        }),
      ]),
    });
    const jpy = cell(state);
    expect(jpy.gaps).toContain("identity_changed");
    expect(jpy.needsReview).toBe(true);
    expect(jpy.explanation.status).not.toBe("reconciled");
  });

  test("a flagged correction marks the old account's cell too, opening it if needed", () => {
    const state = run({
      set: eventSet([
        rev({ legs: [leg({ quantity: q("USD", "5") })], supersededBy: "event:test:1@2" }),
        rev({
          revision: 2,
          commit: 20,
          legs: [leg({ accountId: B, quantity: q("USD", "5") })],
          flags: ["alias_conflict"],
        }),
      ]),
      request: { accountIds: [A, B] },
      start: side(START_DATE, [balance(), balance({ ref: "balance:test:b", accountId: B })]),
    });
    expect(cell(state, A, "USD").gaps).toContain("alias_conflict");
    expect(cell(state, B, "USD").gaps).toContain("alias_conflict");
    expect(cell(state, A, "JPY").needsReview).toBe(false);
  });

  test("a flagged leg no account resolves gives every cell of its unit the flag", () => {
    const state = run({
      set: eventSet([
        rev({
          legs: [leg({ accountId: null, quantity: q("JPY", "1") })],
          flags: ["claim_conflict"],
        }),
      ]),
    });
    expect(cell(state).gaps).toContain("claim_conflict");
    expect(cell(state).needsReview).toBe(true);
    expect(disposition(state, "event:test:1@1#0")).toBe("claim_conflict");
  });
});

describe("the manifest pins coverage", () => {
  test("different coverage rows give a different context id; their order does not", async () => {
    const complete = run({ set: eventSet([]) });
    const none = run({ set: eventSet([], { historyCoverage: [] }) });
    expect(cell(complete).partition).not.toBe(cell(none).partition);
    expect(await canonicalDigest(complete.manifest)).not.toBe(await canonicalDigest(none.manifest));
    const reordered = run({
      set: eventSet([], {
        familyCoverage: [
          { accountId: B, families: ["b", "a"], status: "evented" },
          { accountId: A, families: ["bank-transactions"], status: "evented" },
        ],
      }),
    });
    const ordered = run({
      set: eventSet([], {
        familyCoverage: [
          { accountId: A, families: ["bank-transactions"], status: "evented" },
          { accountId: B, families: ["a", "b"], status: "evented" },
        ],
      }),
    });
    expect(await canonicalDigest(reordered.manifest)).toBe(await canonicalDigest(ordered.manifest));
  });
});

describe("the policy constant", () => {
  test("is deeply frozen, and a mutated copy is refused", () => {
    const effects = RECONSTRUCTION_FOLD_V2.stateEffects.purchase as Record<string, string>;
    let threw = false;
    try {
      effects.authorized = "applied";
    } catch {
      threw = true;
    } finally {
      if (effects.authorized !== "pending-apart") effects.authorized = "pending-apart";
    }
    expect(threw).toBe(true);
    expect(Object.isFrozen(RECONSTRUCTION_FOLD_V2.bases.cash)).toBe(true);
    // The type refuses the assignment too; the closure is never called.
    const typed = () => {
      // @ts-expect-error every level of the policy is read-only
      RECONSTRUCTION_FOLD_V2.bases.cash.timeRole = "usage";
    };
    expect(typeof typed).toBe("function");
    const copy = structuredClone(RECONSTRUCTION_FOLD_V2) as {
      bases: { cash: { timeRole: string } };
    };
    copy.bases.cash.timeRole = "usage";
    const refused = reconstructState({
      request: request(),
      policy: copy as never,
      start: side(START_DATE, [balance()]),
      end: side(END_DATE, [endBalance("10000")]),
      selection: select(eventSet([]), CUT),
      baseline: null,
    });
    expect(!refused.ok && refused.error.code).toBe("invalid_policy");
  });
});

describe("a baseline is of the same set", () => {
  test("full chains of another set version are refused as a baseline", () => {
    const first = eventSet([debit("event:test:1", "1", "2026-03-15")], {
      setVersion: "set:test:1",
    });
    const second = eventSet([debit("event:test:2", "1", "2026-03-15")], {
      setVersion: "set:test:2",
    });
    const late = explainLate(select(first, 50), select(second, CUT));
    expect(!late.ok && late.error.code).toBe("baseline_mismatch");
    const refused = reconstructState({
      request: request(),
      policy: RECONSTRUCTION_FOLD_V2,
      start: side(START_DATE, [balance()]),
      end: side(END_DATE, [endBalance("10000")]),
      selection: select(second, CUT),
      baseline: select(first, 50),
    });
    expect(!refused.ok && refused.error.code).toBe("baseline_mismatch");
  });

  test("sets the adapter resolved at each cut may carry their own versions", () => {
    const at = (version: string, commit: number) =>
      eventSet([debit("event:test:1", "1", "2026-03-15", { commit })], {
        resolution: "resolved-at-cut",
        setVersion: version,
      });
    expect(
      explainLate(select(at("set:test:50", 10), 50), select(at("set:test:100", 10), CUT)).ok,
    ).toBe(true);
  });
});

describe("time placement as documented", () => {
  const atInstant = (value: string) =>
    rev({
      times: [
        {
          role: "posting",
          time: { kind: "instant", value, zone: "Asia/Tokyo", basis: "provider" },
        },
      ],
      legs: [leg({ quantity: q("JPY", "100") })],
    });

  test("an event instant is ordered against a capture instant exactly", () => {
    const after = run({ set: eventSet([atInstant("2026-03-01T05:00:00Z")]) });
    expect(disposition(after, "event:test:1@1#0")).toBe("applied");
    const before = run({ set: eventSet([atInstant("2026-03-01T02:00:00Z")]) });
    expect(disposition(before, "event:test:1@1#0")).toBe("outside_range");
    const equal = run({ set: eventSet([atInstant(START_CAPTURE)]) });
    expect(disposition(equal, "event:test:1@1#0")).toBe("boundary_same_day");
  });

  test("a date in another zone, or a period over a capture's day, is not placed", () => {
    const utc = run({
      set: eventSet([
        rev({
          times: [
            {
              role: "posting",
              time: { kind: "local-date", value: "2026-03-15", zone: "UTC", basis: "provider" },
            },
          ],
          legs: [leg({ quantity: q("JPY", "100") })],
        }),
      ]),
    });
    expect(cell(utc).gaps).toContain("event_time_unknown");
    const period = run({
      set: eventSet([
        rev({
          times: [
            {
              role: "posting",
              time: {
                kind: "period",
                start: "2026-02-25",
                end: "2026-03-05",
                endExclusive: false,
                zone: "Asia/Tokyo",
                granularity: "day",
              },
            },
          ],
          legs: [leg({ quantity: q("JPY", "100") })],
        }),
      ]),
    });
    expect(cell(period).gaps).toContain("event_time_unknown");
  });

  test("a card account produces no cell on the cash basis", () => {
    const state = run({
      set: eventSet([
        rev({
          kind: "purchase",
          state: "captured",
          times: [on("2026-03-15", "usage")],
          legs: [
            leg({ accountId: CARD, basis: "purchase-recognition", quantity: q("JPY", "800") }),
          ],
        }),
      ]),
      request: { accountIds: [CARD] },
      start: side(START_DATE, [], { accountsWithoutContainer: [CARD] }),
      end: side(END_DATE, [], { accountsWithoutContainer: [CARD] }),
    });
    expect(state.cells).toHaveLength(0);
    expect(state.accounts[0]).toMatchObject({
      startContainer: false,
      endContainer: false,
      cells: 0,
    });
    expect(disposition(state, "event:test:1@1#0")).toBe("other_basis");
  });
});

describe("refusals and comparisons the first round left untested", () => {
  const base = () => ({
    request: request(),
    policy: RECONSTRUCTION_FOLD_V2,
    start: side(START_DATE, [balance()]),
    end: side(END_DATE, [endBalance("10000")]),
    selection: select(eventSet([]), CUT),
    baseline: null,
  });

  test("too many legs, reported rows or coverage rows are refused with a budget code", () => {
    const legs = Array.from({ length: 400 }, (_, index) =>
      rev({
        eventId: `event:test:${index}`,
        legs: Array.from({ length: 51 }, (_, legIndex) =>
          leg({ legIndex, quantity: q("JPY", "1") }),
        ),
      }),
    );
    const tooManyLegs = selectKnowledge(eventSet(legs), { coreEpoch: EPOCH, commitSeq: CUT });
    expect(!tooManyLegs.ok && tooManyLegs.error.code).toBe("event_budget_exceeded");
    const rows = Array.from({ length: RECONSTRUCTION_BUDGET.reportedRows + 1 }, (_, index) =>
      balance({ ref: `balance:test:${index}` }),
    );
    const tooManyRows = reconstructState({ ...base(), end: side(END_DATE, rows) });
    expect(!tooManyRows.ok && tooManyRows.error.code).toBe("reported_budget_exceeded");
    const history = Array.from({ length: RECONSTRUCTION_BUDGET.coverageRows + 1 }, () => ({
      accountId: A,
      from: "2026-01-01",
      to: "2026-04-30",
      status: "complete" as const,
      reasonCode: null,
    }));
    const tooMuchCoverage = selectKnowledge(eventSet([], { historyCoverage: history }), {
      coreEpoch: EPOCH,
      commitSeq: CUT,
    });
    expect(!tooMuchCoverage.ok && tooMuchCoverage.error.code).toBe("coverage_budget_exceeded");
  });

  test("an end of another date or with an unknown key is invalid_end_reported", () => {
    const wrongDate = reconstructState({ ...base(), end: side("2026-03-30", [endBalance("1")]) });
    expect(!wrongDate.ok && wrongDate.error.code).toBe("invalid_end_reported");
    const extra = reconstructState({
      ...base(),
      end: { ...side(END_DATE, []), total: 1 } as unknown as EndReported,
    });
    expect(!extra.ok && extra.error.code).toBe("invalid_end_reported");
  });

  test("a supersession pointing to a revision the input lacks is inconsistent", () => {
    const state = run({
      set: eventSet([debit("event:test:1", "1", "2026-03-15", { supersededBy: "event:test:1@7" })]),
    });
    expect(cell(state).gaps).toContain("revision_chain_inconsistent");
  });

  test("an end captured before the start, or under another metric, is not comparable", () => {
    const inverted = cell(
      run({
        set: eventSet([]),
        start: side(START_DATE, [balance({ capturedAt: "2026-03-01T05:00:00.000Z" })]),
        end: side(END_DATE, [endBalance("10000", { capturedAt: "2026-03-01T04:00:00.000Z" })]),
      }),
    );
    expect(inverted.explanation.reasonCode).toBe("snapshot_basis_unknown");
    expect(inverted.window.to).toEqual({ kind: "end-of-date", date: END_DATE });
    const metric = cell(
      run({
        set: eventSet([]),
        end: side(END_DATE, [endBalance("10000", { metricId: "bank.other" })]),
      }),
    );
    expect(metric.explanation.reasonCode).toBe("snapshot_basis_unknown");
  });

  test("the start capture read again as the end is not a comparison", () => {
    const same = cell(run({ set: eventSet([]), end: side(END_DATE, [balance()]) }));
    expect(same.explanation.status).toBe("not_comparable");
    expect(same.explanation.reasonCode).toBe("same_capture_as_start");
    // Another list of the same run is still that run.
    const other = balance({
      ref: "balance:test:list",
      snapshotRef: "artifact:test:list",
      providerMetric: "top_list",
    });
    const list = cell(run({ set: eventSet([]), end: side(END_DATE, [other]) }));
    expect(list.explanation.reasonCode).toBe("same_capture_as_start");
  });

  test("two positions of one instrument at the start are ambiguous", () => {
    const position = (ref: string): ReconstructionReportedPosition => ({
      ref,
      accountId: A,
      instrumentId: ALPHA,
      quantity: q(ALPHA, "1"),
      snapshotRef: "artifact:test:start",
      capturedAt: START_CAPTURE,
      tradeDateLeadDays: 0,
    });
    const state = run({
      set: eventSet([]),
      start: side(START_DATE, [], {
        positions: [position("position:test:1"), position("position:test:2")],
      }),
    });
    expect(reason(cell(state, A, ALPHA).reconstructed)).toBe("start_ambiguous_positions");
  });

  test("a stale end capture leaves later events outside its window", () => {
    const state = run({
      set: eventSet([debit("event:test:1", "100", "2026-03-28")]),
      end: side(END_DATE, [endBalance("10000", { capturedAt: "2026-03-20T03:00:00.000Z" })]),
    });
    expect(disposition(state, "event:test:1@1#0")).toBe("outside_range");
    expect(cell(state).explanation.status).toBe("reconciled");
  });

  test("every leg and every legless revision has exactly one record", () => {
    const state = run({
      set: eventSet([
        debit("event:test:1", "1000", "2026-03-15", { supersededBy: "event:test:1@2" }),
        rev({ revision: 2, state: "unknown", unknownReason: "conflicting_evidence", commit: 20 }),
        debit("event:test:2", "50", "2026-03-16"),
        rev({ eventId: "event:test:3", legs: [leg({ accountId: null, quantity: q("JPY", "1") })] }),
        rev({ eventId: "event:test:4", legs: [leg({ accountId: B, quantity: q("JPY", "1") })] }),
        rev({ eventId: "event:test:5", legs: [leg({ accountId: A, quantity: q("EUR", "1") })] }),
      ]),
    });
    const refs = state.dispositions.map((row) => row.ref);
    expect(new Set(refs).size).toBe(refs.length);
    expect([...refs].sort()).toEqual(
      [
        "event:test:1@1#0",
        "event:test:1@1#1",
        "event:test:1@2",
        "event:test:2@1#0",
        "event:test:2@1#1",
        "event:test:3@1#0",
        "event:test:4@1#0",
        "event:test:5@1#0",
      ].sort(),
    );
  });
});

describe("second review", () => {
  test("a flag never reaches through a revision committed after the cut", () => {
    const state = run({
      set: eventSet([
        rev({
          eventId: "event:test:x",
          commit: 150,
          supersededBy: "event:test:y@1",
          legs: [leg({ quantity: q("JPY", "100") })],
        }),
        rev({
          eventId: "event:test:y",
          commit: 10,
          flags: ["identity_changed"],
          legs: [leg({ accountId: B, quantity: q("JPY", "100") })],
        }),
      ]),
      request: { accountIds: [A, B] },
      start: side(START_DATE, [balance(), balance({ ref: "balance:test:b", accountId: B })]),
      end: side(END_DATE, [
        endBalance("10000"),
        endBalance("10000", { ref: "balance:test:b-end", accountId: B }),
      ]),
    });
    expect(cell(state, A).gaps).not.toContain("identity_changed");
    expect(cell(state, A).needsReview).toBe(false);
    expect(cell(state, B).gaps).toContain("identity_changed");
  });

  test("a canceled purchase with a negative breakdown has no effect", () => {
    const state = run({
      set: eventSet([
        rev({
          kind: "purchase",
          state: "canceled",
          legs: [
            leg({ quantity: q("JPY", "101") }),
            leg({
              legIndex: 1,
              effect: "breakdown",
              role: "fee",
              ofLegIndex: 0,
              quantity: q("JPY", "-1"),
            }),
          ],
        }),
      ]),
    });
    expect(disposition(state, "event:test:1@1#1")).toBe("state_no_effect");
    expect(cell(state).gaps).toEqual([]);
  });
});

describe("the validated fold and late explanation together", () => {
  const compositionInput = () => {
    const set = eventSet([
      debit("event:test:late", "1", "2026-03-15", { supersededBy: "event:test:late@2" }),
      debit("event:test:late", "2", "2026-02-15", { revision: 2, commit: 60 }),
      debit("event:test:other", "3", "2026-03-20"),
    ]);
    return {
      request: request(),
      policy: RECONSTRUCTION_FOLD_V2,
      start: side(START_DATE, [balance()]),
      end: side(END_DATE, [endBalance("9997")]),
      selection: select(set, CUT),
      baseline: select(set, 50),
    };
  };

  test("keeps the whole-scope late diff, including a correction outside the cell window", async () => {
    const input = compositionInput();
    const combined = ok(reconstructStateWithLate(input));
    expect(combined.late).toEqual({
      baselineCut: { coreEpoch: EPOCH, commitSeq: 50 },
      cut: { coreEpoch: EPOCH, commitSeq: CUT },
      entered: ["event:test:late@2"],
      left: ["event:test:late@1"],
    });
    expect(combined.late).toEqual(ok(explainLate(input.baseline, input.selection)).late);
    expect(reconstructState(input)).toEqual({ ok: true, state: combined.state });
    expect(Object.keys(reconstructState(input)).sort()).toEqual(["ok", "state"]);
    const reordered = structuredClone(input);
    reordered.selection.revisions.reverse();
    reordered.baseline.revisions.reverse();
    // Selection itself has a canonical row order: a caller cannot reorder it.
    const refused = reconstructStateWithLate(reordered);
    expect(refused.ok).toBe(false);
    if (!refused.ok) expect(reconstructState(reordered)).toEqual(refused);
    const noBaseline = ok(reconstructStateWithLate({ ...input, baseline: null }));
    expect(noBaseline.late).toBeNull();
    expect(await canonicalDigest(noBaseline.state.manifest)).toBe(
      await canonicalDigest(ok(reconstructState({ ...input, baseline: null })).state.manifest),
    );
  });

  test("keeps reconstruction's first refusal and standalone late's distinct selection order", () => {
    const input = compositionInput();
    const badSelection = { ...input.selection, revisions: null } as never;
    const badBaseline = { ...input.baseline, contract: "other" } as never;
    const variants: {
      value: ReconstructionInput;
      code: ReconstructionError["code"];
      refs: string[];
    }[] = [
      {
        value: {
          ...input,
          request: {} as never,
          policy: {} as never,
          selection: badSelection,
          baseline: badBaseline,
        },
        code: "invalid_request",
        refs: ["request"],
      },
      {
        value: { ...input, policy: {} as never, start: {} as never, selection: badSelection },
        code: "invalid_policy",
        refs: ["policy"],
      },
      {
        value: { ...input, start: {} as never, end: {} as never, selection: badSelection },
        code: "invalid_start_snapshot",
        refs: ["$"],
      },
      {
        value: { ...input, end: {} as never, selection: badSelection },
        code: "invalid_end_reported",
        refs: ["$"],
      },
      {
        value: { ...input, selection: badSelection, baseline: badBaseline },
        code: "selection_mismatch",
        refs: ["selection"],
      },
      {
        value: {
          ...input,
          request: request({ knowledgeCut: { coreEpoch: EPOCH, commitSeq: 101 } }),
          baseline: badBaseline,
        },
        code: "selection_mismatch",
        refs: ["selection.knowledgeCut"],
      },
    ];
    for (const { value, code, refs } of variants) {
      const expected = { ok: false as const, error: { code, refs } };
      expect(reconstructStateWithLate(value)).toEqual(expected);
      expect(reconstructState(value)).toEqual(expected);
    }
    const currentProblem = reconstructStateWithLate({
      ...input,
      selection: badSelection,
      baseline: badBaseline,
    });
    expect(currentProblem).toEqual({
      ok: false,
      error: { code: "selection_mismatch", refs: ["selection"] },
    });
    const baselineProblem = reconstructStateWithLate({ ...input, baseline: badBaseline });
    expect(baselineProblem.ok).toBe(false);
    if (!baselineProblem.ok) expect(baselineProblem.error.code).toBe("baseline_mismatch");
    expect(explainLate(badBaseline, badSelection)).toEqual(
      explainLate(badBaseline, input.selection),
    );
    expect(explainLate(badBaseline, badSelection)).not.toEqual(currentProblem);
  });

  test("each public call revalidates a previously valid selection after mutation", () => {
    const input = compositionInput();
    expect(reconstructStateWithLate(input).ok).toBe(true);
    expect(reconstructState(input).ok).toBe(true);
    expect(explainLate(input.baseline, input.selection).ok).toBe(true);
    input.selection.revisions[0]!.status = "recorded_after_cut";
    expect(reconstructStateWithLate(input)).toEqual({
      ok: false,
      error: { code: "selection_mismatch", refs: ["selection"] },
    });
    expect(reconstructState(input)).toEqual({
      ok: false,
      error: { code: "selection_mismatch", refs: ["selection"] },
    });
    expect(explainLate(input.baseline, input.selection)).toEqual({
      ok: false,
      error: { code: "selection_mismatch", refs: ["selection"] },
    });
    const fresh = compositionInput();
    expect(reconstructStateWithLate(fresh).ok).toBe(true);
    fresh.baseline.revisions[0]!.status = "recorded_after_cut";
    expect(reconstructStateWithLate(fresh)).toEqual({
      ok: false,
      error: { code: "baseline_mismatch", refs: ["selection"] },
    });
  });
});
