// Parser contract v2 (design review D01, PR-07): every snapshot-dataset parser
// emits typed issues and one container coverage claim, and its observations
// and warning strings are byte-identical to the pre-change parser output
// frozen in fixtures/coverage-contract/expected.json.
import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  coverageClaimViolations,
  validCoverageClaim,
  validParseIssue,
  type AbsenceMeaning,
  type Completeness,
  type CoverageFailureCause,
  type ParseIssueCode,
} from "../../domain/src/coverage.ts";
import { containerScopeKey, COVERAGE_POLICY_VERSION } from "../src/parsers/coverage.ts";
import { PARSERS } from "../src/parsers/registry.ts";
import { SNAPSHOT_DATASETS } from "../src/snapshot-query.ts";
import type { Observation } from "../src/types.ts";
import { CONTRACT_PARSERS } from "./coverage-contract-cases.ts";
import { FIXTURES_ROOT } from "./fixture-root.ts";

type Frozen = { observations: Observation[]; warnings: string[] } | { error: true };
// Historical expected.json remains byte-for-byte frozen. New source coverage
// expectations live separately and cannot change the historical fixture hash.
// A later file adds cases to a parser an earlier file already names; it never
// replaces them, and a case frozen twice is an error.
const FROZEN: Record<string, Record<string, Frozen>> = {};
for (const file of [
  "expected.json",
  "d-point-expected.json",
  "epos-expected.json",
  "smart-ex-expected.json",
  "sumishin-sbi-bank-expected.json",
  "mufg-card-expected.json",
  "sony-realised-gains-expected.json",
  "recruit-point-expected.json",
  "jmb-expected.json",
  "merpay-expected.json",
  "mercari-expected.json",
  "moppy-expected.json",
  "ponta-expected.json",
  "wester-expected.json",
  "yodobashi-expected.json",
  "st-george-expected.json",
  "prestia-bank-expected.json",
  "sbi-shinsei-exchange-rate-expected.json",
  "sbi-shinsei-observed-shapes-expected.json",
  "smbc-foreign-ordinary-expected.json",
  "myjcb-jpoint-history-expected.json",
  "sbi-income-expected.json",
  "vpass-credit-expected.json",
  "vpass-benefit-expected.json",
  "moneyforward-detail-expected.json",
]) {
  const frozen = JSON.parse(
    readFileSync(join(FIXTURES_ROOT, "coverage-contract", file), "utf8"),
  ) as Record<string, Record<string, Frozen>>;
  for (const [parser, byCase] of Object.entries(frozen))
    for (const [name, entry] of Object.entries(byCase)) {
      if (FROZEN[parser]?.[name] !== undefined) throw new Error(`${file}: ${parser}/${name} twice`);
      (FROZEN[parser] ??= {})[name] = entry;
    }
}

/**
 * A release after its cases were frozen, as a closed change of the frozen
 * output: the comparison below applies it to the frozen observations and then
 * still compares byte for byte, so anything the release changed beyond it
 * fails. The frozen files keep the bytes of the earlier release. A delta is
 * keyed by `name@version`, so a later release of the same parser compares
 * with the frozen bytes until it declares its own.
 *
 * - `sbi-shinsei-top-balances-and-activity` 0.1.3 (ADR 0018, 2026-10-09): its
 *   cases were frozen under 0.1.2 (`complete-rows` in the historical
 *   expected.json, `window-end-not-stated` in the observed-shapes file). 0.1.3
 *   adds `_kogane.identityOrigin: "provider-id"` to every transaction row,
 *   right after `amountSignSource`, and changes nothing else.
 * - `vpass-credit-snapshot` 1.1.0 (ADR 0120, 2026-11-20): its cases were frozen
 *   under 1.0.x. 1.1.0 adds `_kogane.cardName` (the file's card name, here the
 *   fixture's "Synthetic card") last in `_kogane` of every observation, and
 *   changes nothing else.
 * - `sony-bank-gross-balance` 1.1.0 (issue 1601, 2026-12-01): its case was
 *   frozen under 1.0.x. 1.1.0 drops `amountMinor`, `amountText` and
 *   `amountScale` from an asset row whose `assetAcqRsltFlg` is "0" and adds
 *   `_kogane.amountUnknownReason` last in its `extra`; every other row and
 *   both totals are unchanged.
 */
const RELEASE_DELTAS: Record<string, (frozen: Observation[]) => Observation[]> = {
  "sbi-shinsei-top-balances-and-activity@0.1.4": (frozen) =>
    frozen.map((observation) => {
      if (observation.kind !== "transaction") return observation;
      const kogane = observation.extra["_kogane"] as Record<string, unknown>;
      expect(Object.keys(kogane)).toContain("amountSignSource");
      expect(Object.keys(kogane)).not.toContain("identityOrigin");
      const withOrigin = Object.fromEntries(
        Object.entries(kogane).flatMap(([key, value]) =>
          key === "amountSignSource"
            ? [
                [key, value],
                ["identityOrigin", "provider-id"],
              ]
            : [[key, value]],
        ),
      );
      return { ...observation, extra: { ...observation.extra, _kogane: withOrigin } };
    }),
  "vpass-credit-snapshot@1.1.0": (frozen) =>
    frozen.map((observation) => {
      const kogane = observation.extra["_kogane"] as Record<string, unknown>;
      expect(Object.keys(kogane)).not.toContain("cardName");
      return {
        ...observation,
        extra: { ...observation.extra, _kogane: { ...kogane, cardName: "Synthetic card" } },
      };
    }),
  "sony-bank-gross-balance@1.1.0": (frozen) =>
    frozen.map((observation) => {
      if (observation.kind !== "balance" || observation.extra["assetAcqRsltFlg"] !== "0")
        return observation;
      expect(observation.metric).toBe("gross_asset_balance");
      expect(observation.extra).not.toHaveProperty("_kogane");
      const { amountMinor, amountText, amountScale, ...rest } = observation;
      expect([amountMinor, amountText, amountScale]).toEqual([0, "0", 0]);
      return {
        ...rest,
        extra: {
          ...observation.extra,
          _kogane: { amountUnknownReason: "sony_gross_asset_acquisition_flag_unconfirmed" },
        },
      };
    }),
};

/**
 * Cases frozen as successful parses that a later release refuses, keyed like
 * a delta. The frozen bytes stay; the case must now throw and has no claim.
 *
 * - `sbi-vc-position-summary` 0.3.0 (issue 1601, 2026-12-01): a non-empty
 *   summary is unobserved, so every case with a position is refused.
 */
const RELEASE_REFUSALS: Record<string, { cases: readonly string[]; error: string }> = {
  "sbi-vc-position-summary@0.3.0": {
    cases: ["complete-rows", "unknown-fields", "non-string-field"],
    error: "a non-empty position summary is unobserved",
  },
};
/** The refusal a release declares for this case, if it declares one. */
const releaseRefusal = (
  parser: { name: string; version: string },
  name: string,
): string | undefined => {
  const refusal = RELEASE_REFUSALS[`${parser.name}@${parser.version}`];
  return refusal?.cases.includes(name) ? refusal.error : undefined;
};

interface Expectation {
  mode?: "window";
  completeness: Completeness;
  observed: number;
  expected?: number | null;
  absence: AbsenceMeaning;
  failureCause?: CoverageFailureCause | null;
  codes: ParseIssueCode[];
}
const complete = (observed: number, codes: ParseIssueCode[] = []): Expectation => ({
  completeness: "complete",
  observed,
  absence: observed === 0 ? "complete-empty" : "not-applicable",
  failureCause: null,
  codes,
});
const partial = (
  observed: number,
  failureCause: CoverageFailureCause,
  codes: ParseIssueCode[],
): Expectation => ({
  completeness: "partial",
  observed,
  absence: observed === 0 ? "not-observed" : "not-applicable",
  failureCause,
  codes,
});

/** What each case must claim. A throwing case has no claim and no entry here. */
const CLAIMS: Record<string, Record<string, Expectation>> = {
  "d-point-balance": { "with-preview": complete(3), "without-preview": complete(3) },
  "mercari-sales-history": {
    "short-year": {
      mode: "window",
      completeness: "unknown",
      observed: 2,
      absence: "not-applicable",
      codes: [],
    },
    "first-page": {
      mode: "window",
      completeness: "unknown",
      observed: 20,
      absence: "not-applicable",
      codes: [],
    },
  },
  "d-point-history": {
    "window-rows": {
      mode: "window",
      completeness: "unknown",
      observed: 4,
      absence: "not-applicable",
      codes: [],
    },
    "explicit-empty": {
      mode: "window",
      completeness: "unknown",
      observed: 0,
      absence: "unknown",
      codes: [],
    },
  },
  "smart-ex-points-balance": {
    "both-parts": { ...complete(3), expected: 3 },
    "nothing-limited": { ...complete(3), expected: 3 },
  },
  "smart-ex-points-history": {
    "window-rows": {
      mode: "window",
      completeness: "unknown",
      observed: 4,
      absence: "not-applicable",
      codes: [],
    },
    "explicit-empty": {
      mode: "window",
      completeness: "unknown",
      observed: 0,
      absence: "unknown",
      codes: [],
    },
  },
  "smart-ex-usage-history": {
    "window-rows": {
      mode: "window",
      completeness: "unknown",
      observed: 4,
      absence: "not-applicable",
      codes: [],
    },
    "explicit-empty": {
      mode: "window",
      completeness: "unknown",
      observed: 0,
      absence: "unknown",
      codes: [],
    },
  },
  "sumishin-sbi-bank-balance": { "main-yen": { ...complete(1), expected: 1 } },
  "sumishin-sbi-bank-activity": {
    "complete-rows": { ...complete(3), expected: 3 },
    "explicit-empty": { ...complete(0), expected: 0 },
  },
  "epos-monthly-usage": { "complete-rows": complete(3), "explicit-empty": complete(0) },
  "epos-payments": { "complete-rows": complete(2) },
  "mufg-card-billing-overview": { "complete-rows": complete(3) },
  "mufg-card-confirmed-usage": { "complete-rows": complete(2) },
  "mufg-card-unconfirmed-usage": { "complete-rows": complete(2) },
  "epos-payment-history": { "complete-rows": complete(2) },
  "epos-points": { "complete-rows": complete(1) },
  "epos-prepaid-balance": { "complete-rows": complete(1) },
  "sony-bank-realised-gains": { "annual-summary": { ...complete(2), expected: 2 } },
  "myjcb-jpoint-history": { "complete-rows": { ...complete(12), expected: 12 } },
  "sbi-income-payments": { "complete-payments": { ...complete(15), expected: 15 } },
  "sbi-realised-gains": { "complete-sales": { ...complete(4), expected: 4 } },
  "vpass-credit-snapshot": {
    "authori-visible": complete(12),
    "authori-hidden": complete(0),
    "revo-exact": complete(2),
  },
  "vpass-benefit-progress": {
    "amount-so-far": { ...complete(1), expected: 1 },
    "no-benefit": { ...complete(0), expected: 0 },
  },
  "moneyforward-detail-balances": {
    "complete-rows": { ...complete(1, ["row_unreadable", "row_unreadable"]), expected: 1 },
  },
  "sbi-foreign-cash-balances": {
    "complete-empty": complete(0),
    "complete-rows": complete(2),
    "unreadable-container": partial(0, "container_unreadable", [
      "container_unreadable",
      "container_unreadable",
    ]),
    "partial-empty": partial(0, "container_unreadable", ["container_unreadable"]),
    "unknown-fields": complete(1, ["unknown_fields_preserved"]),
    "minor-units": complete(1, ["exact_decimal_without_minor_units"]),
    "unreadable-field": partial(1, "row_unreadable", ["row_unreadable"]),
  },
  "sbi-foreign-cash-positions": {
    "complete-empty": complete(0),
    "complete-rows": complete(3),
    "minor-units": complete(2, ["exact_decimal_without_minor_units"]),
    "unreadable-row": partial(1, "row_unreadable", ["row_unreadable"]),
    "unreadable-quantity": partial(1, "row_unreadable", ["row_unreadable"]),
    "missing-code": partial(1, "row_unreadable", ["row_unreadable"]),
    "missing-currency": partial(1, "row_unreadable", ["row_unreadable"]),
  },
  "sbi-domestic-cash-positions": {
    "complete-empty": { ...complete(0), expected: 0 },
    "complete-rows": complete(7, ["exact_decimal_without_minor_units"]),
  },
  "sbi-account-assets-current": {
    "complete-empty": complete(0),
    "complete-rows": complete(24),
  },
  // 0.3.0 refuses the frozen cases with a position (RELEASE_REFUSALS).
  "sbi-vc-position-summary": {
    "complete-empty": complete(0),
  },
  "sbi-vc-cash-balances": {
    "complete-empty": complete(0),
    "complete-rows": complete(6),
    "unknown-fields": complete(3, ["unknown_fields_preserved"]),
  },
  "sbi-vc-account-margin": {
    "complete-empty": complete(0),
    "complete-rows": complete(6),
    "unknown-fields": complete(6, ["unknown_fields_preserved"]),
  },
  "sbi-shinsei-top-balances-and-activity": {
    "complete-empty": complete(0),
    "complete-rows": complete(7),
    // 0.1.2: the stored captures' window, whose end the provider does not state.
    "window-end-not-stated": complete(13),
  },
  "sbi-shinsei-yen-deposit-account": {
    "complete-empty": complete(0),
    "complete-rows": complete(2),
  },
  "sbi-shinsei-exchange-rate": {
    "complete-rows": { ...complete(6), expected: 6 },
    "unreadable-rate": { ...partial(2, "row_unreadable", ["row_unreadable"]), expected: 3 },
    // 1.0.1: the unrecognised time is an `info` field issue and the skipped JPY
    // row an `info` issue of impact none, so the board stays complete.
    "observed-board": {
      ...complete(198, ["row_unreadable", "unknown_fields_preserved"]),
      expected: 198,
    },
  },
  "sony-bank-gross-balance": { "complete-rows": { ...complete(17), expected: 17 } },
  "smbc-direct-balance": { "complete-rows": { ...complete(1), expected: 1 } },
  "smbc-foreign-ordinary-balance": { "complete-rows": { ...complete(1), expected: 1 } },
  "recruit-point-balances": { "complete-rows": { ...complete(6), expected: 6 } },
  "jal-mileage-bank-miles-balance": { "valid-miles": { ...complete(1), expected: 1 } },
  "jal-mileage-bank-miles-activity": {
    "other-signs": {
      mode: "window",
      completeness: "unknown",
      observed: 2,
      absence: "not-applicable",
      codes: [],
    },
    "window-rows": {
      mode: "window",
      completeness: "unknown",
      observed: 3,
      absence: "not-applicable",
      codes: [],
    },
    "explicit-empty": {
      mode: "window",
      completeness: "unknown",
      observed: 0,
      absence: "unknown",
      codes: [],
    },
  },
  "merpay-points-balance": { reconciled: { ...complete(1), expected: 1 } },
  "moppy-balance": { "held-and-pending": { ...complete(2), expected: 2 } },
  "ponta-balance": { "dated-total": { ...complete(1), expected: 1 } },
  "wester-points-balance": { "dated-split": { ...complete(3), expected: 3 } },
  "wester-points-history": {
    "window-rows": {
      mode: "window",
      completeness: "unknown",
      observed: 3,
      absence: "not-applicable",
      codes: [],
    },
    "explicit-empty": {
      mode: "window",
      completeness: "unknown",
      observed: 0,
      absence: "unknown",
      codes: [],
    },
  },
  "yodobashi-balance": { "dated-total": { ...complete(1), expected: 1 } },
  "st-george-balances": { "complete-rows": { ...complete(2), expected: 2 } },
  "prestia-bank-balances": {
    "complete-rows": complete(12, [
      "row_unreadable",
      "row_unreadable",
      "row_unreadable",
      "row_unreadable",
    ]),
  },
};

describe("coverage contract registry", () => {
  test("every snapshot-dataset parser has contract cases, a frozen expectation and a claim table", () => {
    const covered = new Set(CONTRACT_PARSERS.map(({ parser }) => parser.name));
    for (const [name] of SNAPSHOT_DATASETS) {
      expect(covered.has(name), name).toBe(true);
      expect(Object.keys(FROZEN[name] ?? {}).length, name).toBeGreaterThan(0);
      expect(Object.keys(CLAIMS[name] ?? {}).length, name).toBeGreaterThan(0);
    }
    for (const { parser } of CONTRACT_PARSERS)
      expect(PARSERS.filter((candidate) => candidate === parser)).toHaveLength(1);
  });

  test("every release delta names a deployed parser release with contract cases", () => {
    const deployed = CONTRACT_PARSERS.map(({ parser }) => `${parser.name}@${parser.version}`);
    for (const key of Object.keys(RELEASE_DELTAS)) expect(deployed).toContain(key);
    for (const key of Object.keys(RELEASE_REFUSALS)) expect(deployed).toContain(key);
  });

  test("every release refusal names a case frozen as a successful parse", () => {
    for (const { parser, cases } of CONTRACT_PARSERS) {
      const refused = RELEASE_REFUSALS[`${parser.name}@${parser.version}`]?.cases ?? [];
      for (const name of refused) {
        expect(
          cases.some((entry) => entry.name === name),
          `${parser.name}/${name}`,
        ).toBe(true);
        const frozen = FROZEN[parser.name]?.[name];
        expect(frozen !== undefined && !("error" in frozen), `${parser.name}/${name}`).toBe(true);
      }
    }
  });

  test("a throwing case has no claim and every non-throwing case has one", () => {
    for (const { parser, cases } of CONTRACT_PARSERS)
      for (const entry of cases) {
        const frozen = FROZEN[parser.name]?.[entry.name];
        expect(frozen, `${parser.name}/${entry.name}`).toBeDefined();
        const throws = "error" in frozen! || releaseRefusal(parser, entry.name) !== undefined;
        expect(throws ? "throws" : "claims", `${parser.name}/${entry.name}`).toBe(
          CLAIMS[parser.name]?.[entry.name] ? "claims" : "throws",
        );
      }
  });
});

for (const { parser, cases } of CONTRACT_PARSERS) {
  describe(parser.name, () => {
    for (const entry of cases) {
      const frozen = FROZEN[parser.name]![entry.name]!;
      const claim = CLAIMS[parser.name]?.[entry.name];
      test(entry.name, () => {
        const refusal = releaseRefusal(parser, entry.name);
        if (refusal !== undefined) {
          // The release's own refusal, not some other failure of the case.
          expect(() => parser.parse(entry.bytes, entry.artifact)).toThrow(refusal);
          return;
        }
        if ("error" in frozen) {
          expect(() => parser.parse(entry.bytes, entry.artifact)).toThrow();
          return;
        }
        const result = parser.parse(entry.bytes, entry.artifact);
        // Observations and warning text are exactly what the pre-change parser
        // produced, with only a later release's declared change applied.
        const delta =
          RELEASE_DELTAS[`${parser.name}@${parser.version}`] ??
          ((observations: Observation[]) => observations);
        expect(JSON.stringify(result.observations)).toBe(
          JSON.stringify(delta(frozen.observations)),
        );
        expect(result.warnings).toEqual(frozen.warnings);
        // Determinism extends to the new fields.
        expect(parser.parse(entry.bytes, entry.artifact)).toEqual(result);

        const issues = result.issues ?? [];
        for (const issue of issues) expect(validParseIssue(issue), issue.message).toBe(true);
        // Every warning is also a typed issue; a typed issue may exist without a warning.
        for (const warning of frozen.warnings)
          expect(
            issues.some((issue) => issue.message === warning),
            warning,
          ).toBe(true);
        expect(issues.map((issue) => issue.code).sort()).toEqual([...claim!.codes].sort());

        expect(result.coverage).toHaveLength(1);
        const coverage = result.coverage![0]!;
        expect(validCoverageClaim(coverage)).toBe(true);
        expect(coverageClaimViolations(coverage)).toEqual([]);
        expect(coverage).toMatchObject({
          claimId:
            (claim!.mode === "window" ? "window:" : "container:") +
            containerScopeKey(entry.artifact),
          scopeKey: containerScopeKey(entry.artifact),
          mode: claim!.mode ?? "complete-container",
          completeness: claim!.completeness,
          membershipComplete: claim!.completeness === "complete",
          observedCount: claim!.observed,
          expectedCount: claim!.expected ?? null,
          policyVersion: COVERAGE_POLICY_VERSION,
          failureCause: claim!.failureCause ?? null,
          absenceMeaning: claim!.absence,
        });
        expect(coverage.observedCount).toBe(result.observations.length);
        expect(coverage.evidenceRefs.length).toBeGreaterThan(0);
        // Evidence references are locators and page markers, never provider values.
        if (parser.name === "moneyforward-detail-balances")
          expect(coverage.evidenceRefs).toEqual(["html:section.accounts-form"]);
        else if (parser.name === "prestia-bank-balances")
          expect(coverage.evidenceRefs).toEqual([
            "html:form[name=ACKZDSP]",
            "html:section=balance-summary",
          ]);
        else
          for (const ref of coverage.evidenceRefs) expect(ref).toMatch(/^(json:\$|mts-shift-jis:)/);
      });
    }
  });
}

describe("scope keys", () => {
  test("bind the claim to source, dataset and Layer A unit without free text", () => {
    const base = {
      id: 1,
      sourceId: "synthetic-source",
      runStatus: "success" as const,
      runFailureCount: 0,
      dataset: "positions",
      url: null,
      mime: "application/json",
      fetchedAt: "2026-09-07T00:00:00.000Z",
      sha256: "0".repeat(64),
    };
    expect(containerScopeKey(base)).toBe("synthetic-source/positions");
    expect(containerScopeKey({ ...base, fetchUnitKey: "card-a" })).toBe(
      "synthetic-source/positions/unit=card-a",
    );
    expect(containerScopeKey({ ...base, fetchUnitKey: null })).toBe("synthetic-source/positions");
  });
});
