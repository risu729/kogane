import { expect, test } from "bun:test";
import { validApiResponse } from "../src/api-validation.ts";
import { validRewardBucketKind } from "../src/reward-contract.ts";

test("unclassified holding quantities remain valid without claiming consumability or qualification", () => {
  const quantity = {
    unitRef: "points:synthetic",
    value: {
      status: "exact",
      value: { coefficient: "12345", scale: 2 },
      normalizationVersion: "decimal-v1",
    },
  };
  const bucket = {
    bucketRef: "bucket:synthetic",
    kind: "unclassified",
    restrictionRefs: [],
    unitRef: quantity.unitRef,
    quantity,
    observedExpiry: null,
    observedAt: {
      kind: "instant",
      value: "2026-01-01T00:00:00.000Z",
      zone: "UTC",
      basis: "collector",
    },
    sourceFactRefs: ["balance:11"],
  };
  const row = {
    programId: "program:synthetic",
    programRef: "synthetic",
    institutionRef: "institution:synthetic",
    sourceId: "source:synthetic",
    holdingRef: "holding:synthetic",
    holdingKind: "reward-points",
    unitRef: quantity.unitRef,
    termsEvidenceRefs: [],
    consumable: {
      unitRef: quantity.unitRef,
      value: { status: "missing", reasonCode: "bucket_kind_unclassified" },
    },
    byKind: [{ kind: "unclassified", quantity, bucketRefs: [bucket.bucketRef] }],
    excluded: [
      { bucketRef: bucket.bucketRef, kind: "unclassified", reasonCode: "bucket_kind_unclassified" },
    ],
    buckets: [bucket],
    qualificationMeasures: [],
    membership: [],
    valueModel: {
      netAssetEligible: false,
      cashLikeRedemptionEstimate: null,
      reasonCode: "offer_missing",
    },
  };
  const response = { rows: [row], coverage: { limit: 1, truncated: false, nextOffset: null } };
  expect(validApiResponse("/api/v2/rewards/holdings", response)).toBe(true);
  for (const state of ["current", "stale", "unavailable"]) {
    const pointHistoryCoverage = {
      state,
      reasonCode: state === "current" ? null : "history_not_current",
      observedAt: state === "unavailable" ? null : "2026-01-01T00:00:00.000Z",
      sourceFactRefs: state === "unavailable" ? [] : ["balance:12"],
    };
    expect(
      validApiResponse("/api/v2/rewards/holdings", {
        ...response,
        rows: [{ ...row, pointHistoryCoverage }],
      }),
    ).toBe(true);
    expect(
      validApiResponse("/api/v2/rewards/holdings", {
        ...response,
        rows: [
          { ...row, pointHistoryCoverage: { ...pointHistoryCoverage, state: "future-status" } },
        ],
      }),
    ).toBe(false);
    // The breakdown is current exactly when it names no reason (INV05): a
    // current one with a reason, or a stale or unavailable one without.
    expect(
      validApiResponse("/api/v2/rewards/holdings", {
        ...response,
        rows: [
          {
            ...row,
            pointHistoryCoverage: {
              ...pointHistoryCoverage,
              reasonCode: state === "current" ? "history_not_current" : null,
            },
          },
        ],
      }),
    ).toBe(false);
  }
  for (const kind of ["future-provider-enum", "", null]) {
    expect(validRewardBucketKind(kind)).toBe(false);
    expect(
      validApiResponse("/api/v2/rewards/holdings", {
        ...response,
        rows: [{ ...row, buckets: [{ ...bucket, kind }] }],
      }),
    ).toBe(false);
    expect(
      validApiResponse("/api/v2/rewards/holdings", {
        ...response,
        rows: [{ ...row, byKind: [{ ...row.byKind[0], kind }] }],
      }),
    ).toBe(false);
    expect(
      validApiResponse("/api/v2/rewards/holdings", {
        ...response,
        rows: [{ ...row, excluded: [{ ...row.excluded[0], kind }] }],
      }),
    ).toBe(false);
  }
  expect(validRewardBucketKind("unclassified")).toBe(true);

  // ADR 0128 (S1b): a holdings page counts holdings, and its `next` and
  // `paging` say what its deprecated coverage says.
  const following = {
    rows: [row],
    coverage: { limit: 50, truncated: true, nextOffset: 51 },
    next: { arguments: { offset: 51 } },
    paging: { limit: 50, returned: 1, hasMore: true, stoppedBy: "walk" },
  };
  expect(validApiResponse("/api/v2/rewards/holdings", following)).toBe(true);
  const last = {
    rows: [row],
    coverage: { limit: 50, truncated: false, nextOffset: null },
    next: null,
    paging: { limit: 50, returned: 1, hasMore: false, stoppedBy: null },
  };
  expect(validApiResponse("/api/v2/rewards/holdings", last)).toBe(true);
  for (const broken of [
    // Another position than coverage's.
    { ...following, next: { arguments: { offset: 52 } } },
    // Rows counted in buckets, not holdings.
    { ...following, paging: { ...following.paging, returned: 2 } },
    // A page size other than coverage's.
    { ...following, paging: { ...following.paging, limit: 200 } },
    // A continuation on a page coverage says is the last.
    { ...last, next: { arguments: { offset: 1 } } },
    // `next` without `paging`.
    { rows: last.rows, coverage: last.coverage, next: null },
  ])
    expect(validApiResponse("/api/v2/rewards/holdings", broken)).toBe(false);
});
