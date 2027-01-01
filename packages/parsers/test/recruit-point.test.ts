import { describe, expect, test } from "vitest";
import type { ArtifactMeta } from "../src/types.ts";
import { recruitPointBalances } from "../src/parsers/recruit-point.ts";
import { PARSERS } from "../src/parsers/registry.ts";
import { recruitBalancesFixture } from "./recruit-point-fixture.ts";

const artifact: ArtifactMeta = {
  id: 1,
  sourceId: "recruit-point",
  dataset: "balances",
  artifactKey: "balances.json",
  fetchUnitKey: "balances",
  mime: "application/json",
  url: null,
  runStatus: "success",
  runFailureCount: 0,
  fetchedAt: "2099-07-12T00:00:00.000Z",
  sha256: "a".repeat(64),
};
const bytes = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));
const parse = (value: unknown) => recruitPointBalances.parse(bytes(value), artifact);

describe("one desktop Recruit Point balance inquiry", () => {
  test("only the six distinct reward balances survive the cross-checks", () => {
    const result = parse(recruitBalancesFixture());
    expect(PARSERS.filter((parser) => parser.accepts(artifact))).toEqual([recruitPointBalances]);
    expect(
      result.observations.map((row) => [
        row.sourceAccount,
        row.kind === "balance" ? row.amountText : null,
      ]),
    ).toEqual([
      ["recruit-point:member:common", "1000"],
      ["recruit-point:member:limited:jalan", "180"],
      ["recruit-point:member:limited:hot-pepper-gourmet", "130"],
      ["recruit-point:member:limited:hot-pepper-beauty", "0"],
      ["recruit-point:member:limited:oisix", "70"],
      ["recruit-point:member:limited:jalan-golf", "0"],
    ]);
    for (const row of result.observations) {
      expect(row).toMatchObject({
        kind: "balance",
        observedAt: artifact.fetchedAt,
        instrument: "RECRUIT_POINT",
        amountScale: 0,
      });
      expect(row).not.toHaveProperty("amountMinor");
      expect(row).not.toHaveProperty("asOf");
    }
    expect(result.observations[0]?.extra).toEqual({ _kogane: { displayedExpiry: "2099-12-31" } });
    expect(result.observations[1]?.extra).toEqual({
      _kogane: { site: "jalan", earliestExpiry: "2099-08-24", expiringPoints: null },
    });
    expect(result.observations[3]?.extra).toEqual({
      _kogane: { site: "hot-pepper-beauty", earliestExpiry: null, expiringPoints: null },
    });
    expect(result.coverage).toHaveLength(1);
    expect(result.coverage?.[0]).toMatchObject({
      scopeKey: "recruit-point/balances/unit=balances",
      expectedCount: 6,
      observedCount: 6,
      membershipComplete: true,
    });
  });

  test("a different site order changes the locator and preserves the site", () => {
    const view = recruitBalancesFixture();
    view.sites.reverse();
    expect(parse(view).observations[5]).toMatchObject({
      sourceAccount: "recruit-point:member:limited:jalan",
      amountText: "180",
      rawLocator: "json:$.sites[4]",
    });
  });

  test("a date reads the same with and without leading zeros", () => {
    const view = recruitBalancesFixture();
    view.common.expiry = "（2100/2/1まで）";
    view.sites[0]!.earliestExpiry = "2099/8/4";
    const { observations } = parse(view);
    expect(observations[0]?.extra).toEqual({ _kogane: { displayedExpiry: "2100-02-01" } });
    expect(observations[1]?.extra).toMatchObject({ _kogane: { earliestExpiry: "2099-08-04" } });
  });

  test("even above the safe integer range both subtotals must match exactly", () => {
    const view = recruitBalancesFixture();
    view.sites[0]!.points = "9,007,199,254,740,993";
    view.limited.points = "9007199254741193";
    view.total.points = "9007199254742193";
    expect(parse(view).observations[1]).toMatchObject({ amountText: "9007199254740993" });
    view.total.points = "9007199254742192";
    expect(() => parse(view)).toThrow("recruit_point_balance_unsupported");
    view.limited.points = "9007199254741192";
    expect(() => parse(view)).toThrow("recruit_point_balance_unsupported");
  });

  test("explicit zero rows with no dates cannot disappear when the subtotal is zero", () => {
    const view = recruitBalancesFixture();
    view.total.points = view.common.points;
    view.limited.points = "0";
    for (const row of view.sites)
      Object.assign(row, { points: "0", earliestExpiry: "", noPoint: true });
    expect(parse(view).observations).toHaveLength(6);
    view.sites.pop();
    expect(() => parse(view)).toThrow("recruit_point_balance_unsupported");
  });

  test("reject an unrecognized or ambiguous page in its entirety", () => {
    const view = recruitBalancesFixture();
    const [positive, other, empty] = view.sites;
    const withSite = (idx: number, patch: object) => ({
      ...view,
      sites: view.sites.map((row, i) => (i === idx ? { ...row, ...patch } : row)),
    });
    const withCommon = (patch: object) => ({ ...view, common: { ...view.common, ...patch } });
    for (const candidate of [
      null,
      { ...view, member: "synthetic-rejected" },
      { ...view, total: { ...view.total, label: "合計ポイント" } },
      { ...view, limited: { ...view.limited, points: "381" } },
      { ...view, total: { ...view.total, points: "1,381" } },
      { ...view, sites: [...view.sites, empty] },
      { ...view, headers: [...view.headers].reverse() },
      { ...view, headers: view.headers.slice(0, 4) },
      withSite(0, { site: other!.site }),
      withSite(0, { site: "constructor" }),
      withSite(0, { site: "synthetic-rejected" }),
      withSite(0, { usable: positive!.points }),
      withSite(0, { noPoint: true }),
      withSite(0, { noPoint: undefined }),
      withSite(0, { earliestExpiry: "" }),
      withSite(0, { earliestExpiry: "2099/02/29" }),
      withSite(0, { earliestExpiry: "2099-02-28" }),
      withSite(0, { earliestExpiry: "2099/2/29" }),
      withSite(0, { earliestExpiry: "2099/0/1" }),
      withSite(0, { earliestExpiry: "2099/008/24" }),
      withSite(2, { noPoint: false }),
      withSite(2, { earliestExpiry: "2099/02/28" }),
      withCommon({ label: "Ponta" }),
      withCommon({ expiry: "2099/12/31" }),
      withCommon({ expiry: "（2099/04/31まで）" }),
      ...["", 1000, "1,00,0", "-1000", "1,000.0", "01000", "1e3", "1000pt", "1".repeat(4097)].map(
        (points) => withCommon({ points }),
      ),
    ]) {
      expect(() => parse(candidate)).toThrow("recruit_point_balance_unsupported");
    }
  });

  test("admit only a complete, successful, one-unit current balance view", () => {
    const payload = bytes(recruitBalancesFixture());
    for (const fields of [{ sourceId: "myjcb" }, { dataset: "history" }, { mime: "text/html" }]) {
      expect(recruitPointBalances.accepts({ ...artifact, ...fields })).toBe(false);
    }
    const invalid: Partial<ArtifactMeta>[] = [
      { sourceId: "myjcb" },
      { dataset: "history" },
      { mime: "text/html" },
      { artifactKey: "site.json" },
      { fetchUnitKey: "other" },
      { url: "https://example.invalid/" },
      { period: "2099-07" },
      { statementState: "settled" },
      { runFailureCount: 1 },
      { runStatus: "partial", unitScopeEligibility: "unit-independent-v1" },
      { runStatus: "failed" },
    ];
    for (const fields of invalid) {
      expect(() => recruitPointBalances.parse(payload, { ...artifact, ...fields })).toThrow(
        "recruit_point_unit_ineligible",
      );
    }
    expect(() => recruitPointBalances.parse(new Uint8Array(16385), artifact)).toThrow(
      "recruit_point_unit_ineligible",
    );
    for (const malformed of [
      new Uint8Array([0xff]),
      new TextEncoder().encode("synthetic-rejected"),
    ]) {
      expect(() => recruitPointBalances.parse(malformed, artifact)).toThrow(
        "recruit_point_json_invalid",
      );
    }
  });
});
