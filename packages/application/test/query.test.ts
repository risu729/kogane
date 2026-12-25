import { describe, expect, test } from "bun:test";
import { validFinancialResult } from "../../domain/src/result.ts";
import { contextIdOf, openContext } from "../src/context/open.ts";
import { executeQuery, type QueryData } from "../src/query/execute.ts";
import { encodeCursor } from "../src/query/cursor.ts";
import { ERROR_STATUS } from "../src/errors.ts";
import { financialQueryPaging } from "../src/query/query-paging.ts";
import { parseQueryRequest, querySpecDigest, type QueryRequest } from "../src/query/spec.ts";
import { CONTEXT_INPUTS, grant, HOSTILE_DESCRIPTION, OVERVIEW, reader } from "./fixture.ts";
import type { Overview } from "../../../packages/observation-shared/src/api-contract.ts";
import type { Grant } from "../src/grants.ts";
import type { HoldingsProjection } from "../src/query/execute.ts";
import {
  type BalanceSnapshotRow,
  type ProjectionCoverageRow,
  SNAPSHOT_REFUSALS,
  type SnapshotRefusal,
  type SubtotalRow,
} from "../../read-model/src/index";

const anyData = (value: unknown): value is QueryData => value !== null && typeof value === "object";

function request(overrides: Partial<QueryRequest> = {}): QueryRequest {
  return { intent: "coverage", filters: {}, cursor: null, limit: null, ...overrides };
}

async function run(
  grantValue: Grant,
  body: QueryRequest,
  rows = reader(),
  projection?: HoldingsProjection,
) {
  const opened = await openContext(grantValue, CONTEXT_INPUTS, { query: body });
  return executeQuery({
    grant: grantValue,
    opened,
    request: body,
    reader: rows,
    ...(projection === undefined ? {} : { projection }),
    overview: OVERVIEW,
  });
}

/**
 * A stand-in for A07's sealed projection. Only what `holdings` uses is
 * implemented: the servable snapshot (or its refusal) and the two snapshot
 * queries. A refused snapshot's rows throw if read, so the test proves the
 * refusal is answered before anything is summed.
 */
function projectionStub(options: {
  snapshot?: boolean;
  behind?: boolean;
  refusal?: SnapshotRefusal;
  rows?: SubtotalRow[];
  coverage?: ProjectionCoverageRow[];
  oversized?: boolean;
}): HoldingsProjection {
  const snapshot = {
    snapshot_id: "a".repeat(64),
    created_at: "2026-09-12T00:00:00Z",
    row_count: options.rows?.length ?? 0,
    input_manifest_json: "{}",
    projection_release: "balance-projection-v1",
  } as BalanceSnapshotRow;
  const refused = options.refusal;
  const guard = () => {
    if (refused !== undefined) throw new Error("a refused snapshot must not be read");
  };
  return {
    servable: async () =>
      refused !== undefined
        ? { refusal: refused }
        : options.snapshot === false
          ? null
          : { snapshot, behind: options.behind ?? false },
    reader: {
      coverage: async () => {
        guard();
        return options.coverage ?? [];
      },
      summableQuantities: async () => {
        guard();
        return options.oversized === true ? null : (options.rows ?? []);
      },
    },
  };
}

/** One synthetic fixture-a activity line; tests vary its id and external id. */
const TRANSACTION_SHAPE = {
  id: 1000,
  source_id: "fixture-a",
  source_account: "account-a",
  as_of: "2026-09-20",
  amount_minor: "100",
  amount_text: "1.00",
  currency: "XTS",
  description: "synthetic line",
  counterparty: null,
  external_id: "ext-1000",
  status: null,
  parser: "fixture-parser@1",
};

function adopted(overrides: Partial<SubtotalRow> = {}): SubtotalRow {
  return {
    unit_ref: "JPY",
    subject_scope_key: "source_account:synthetic:a",
    source_id: "fixture-a",
    source_account: "fixture-a:main",
    metric_id: "deposit.balance",
    quantity_coefficient: "60000",
    quantity_scale: 0,
    ...overrides,
  };
}

describe("query spec validation", () => {
  test("an unknown key is unsupported semantics, not a silently dropped filter", () => {
    const outcome = parseQueryRequest({ intent: "coverage", sql: "SELECT 1" });
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) expect(outcome.code).toBe("unsupported_semantics");
  });

  test("a filter the intent does not accept is refused by name", () => {
    const outcome = parseQueryRequest({ intent: "coverage", filters: { q: "x" } });
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.code).toBe("unsupported_semantics");
      expect(outcome.refs).toEqual(["filter:q"]);
    }
  });

  test("an intent with no adopted semantics is refused rather than approximated", () => {
    for (const intent of ["net-worth", "performance", "income"]) {
      const outcome = parseQueryRequest({ intent });
      expect(outcome.ok).toBe(false);
      if (!outcome.ok) expect(outcome.code).toBe("unsupported_semantics");
    }
  });

  test("an activity date range is calendar days in order, as the v1 route reads it", () => {
    const activity = (filters: Record<string, string>) =>
      parseQueryRequest({ intent: "activity", filters });
    expect(activity({ from: "2024-02-29", to: "2024-03-01" })).toMatchObject({ ok: true });
    expect(activity({ from: "2026-01-01", to: "2026-01-01" })).toMatchObject({ ok: true });
    for (const day of ["2026-02-29", "2026-02-30", "2026-04-31", "2026-13-01", "2026-00-10"]) {
      expect(activity({ from: day })).toEqual({
        ok: false,
        code: "invalid_query",
        refs: ["filter:from"],
      });
      expect(activity({ to: day })).toEqual({
        ok: false,
        code: "invalid_query",
        refs: ["filter:to"],
      });
    }
    expect(activity({ from: "2026-12-31", to: "2026-01-01" })).toEqual({
      ok: false,
      code: "invalid_query",
      refs: ["filter:from", "filter:to"],
    });
  });

  test("a malformed value of a known key is invalid_query naming that key, never dropped", () => {
    const refused = (body: unknown, ref: string) => {
      const outcome = parseQueryRequest(body);
      expect(outcome).toEqual({ ok: false, code: "invalid_query", refs: [ref] });
    };
    expect(parseQueryRequest(null)).toEqual({ ok: false, code: "invalid_query", refs: [] });
    refused({ intent: 7 }, "intent");
    refused({ intent: "activity", filters: [] }, "filters");
    for (const value of ["", "x".repeat(513), "a\u0000b", "a\u007fb", 1])
      refused({ intent: "activity", filters: { source: value } }, "filter:source");
    for (const value of ["2026-9-01", "2026-09-01T00:00:00Z", "yesterday"])
      refused({ intent: "activity", filters: { from: value } }, "filter:from");
    refused({ intent: "activity", filters: { to: "2026/09/30" } }, "filter:to");
    refused({ intent: "reported-state", filters: { measure: "net-worth" } }, "filter:measure");
    for (const cursor of [1, "c".repeat(2049)]) refused({ intent: "coverage", cursor }, "cursor");
    // The largest limit is one row under the read cap (MAX_QUERY_LIMIT, issue #1628).
    for (const limit of [0, 1000, 1001, 1.5, "10", Number.NaN])
      refused({ intent: "coverage", limit }, "limit");
  });

  test("an accepted request keeps exactly the filters it was given, with defaults made explicit", () => {
    expect(parseQueryRequest({ intent: "coverage" })).toEqual({
      ok: true,
      value: { intent: "coverage", filters: {}, cursor: null, limit: null },
    });
    expect(
      parseQueryRequest({
        intent: "activity",
        filters: { source: "fixture-a", from: "2026-09-01", to: "2026-09-30", q: "x".repeat(512) },
        cursor: "c".repeat(2048),
        limit: 999,
      }),
    ).toEqual({
      ok: true,
      value: {
        intent: "activity",
        filters: { source: "fixture-a", from: "2026-09-01", to: "2026-09-30", q: "x".repeat(512) },
        cursor: "c".repeat(2048),
        limit: 999,
      },
    });
    expect(
      parseQueryRequest({ intent: "reported-state", filters: { measure: "summaries" }, limit: 1 }),
    ).toMatchObject({ ok: true, value: { filters: { measure: "summaries" }, limit: 1 } });
  });

  test("no request can carry a URL, SQL or an ordering", () => {
    for (const body of [
      { intent: "activity", url: "https://provider.invalid" },
      { intent: "activity", orderBy: "id" },
      { intent: "activity", filters: { table: "parse_runs" } },
    ])
      expect(parseQueryRequest(body).ok).toBe(false);
  });
});

describe("contexts are re-derivable digests", () => {
  test("the id is the digest of its own manifest", async () => {
    const opened = await openContext(grant(), CONTEXT_INPUTS);
    expect(opened.context.contextId).toBe(await contextIdOf(opened.context));
    expect(opened.context.contextId).toMatch(/^ctx_[0-9a-f]{64}$/u);
  });

  test("a changed input yields a different context id", async () => {
    const a = await openContext(grant(), CONTEXT_INPUTS);
    const b = await openContext(grant(), {
      ...CONTEXT_INPUTS,
      publicationHighWater: "published-parse-runs@43",
    });
    expect(a.context.contextId).not.toBe(b.context.contextId);
  });

  test("defaults the server chose are reported, not applied silently", async () => {
    const opened = await openContext(grant(), CONTEXT_INPUTS);
    const keys = opened.unresolvedInputs.map((entry) => entry.key).sort();
    expect(keys).toEqual([
      "effectiveTime",
      "identityRead",
      "intent",
      "knowledgeCutoff",
      "valuation",
    ]);
    expect(opened.unresolvedInputs.find((entry) => entry.key === "valuation")?.reasonCode).toBe(
      "no_valuation_policy_adopted",
    );
  });
});

describe("coverage inside the granted scope", () => {
  test("the shared summary is a valid FinancialResult", async () => {
    const outcome = await run(grant(), request());
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(validFinancialResult(outcome.result, anyData)).toBe(true);
    const data = outcome.result.data as {
      sourceCount: number;
      artifactCount: number;
      collectionRunCount: number;
    };
    expect(data).toMatchObject({ sourceCount: 3, artifactCount: 3, collectionRunCount: 2 });
    expect(outcome.result.coverage.gaps).toEqual([
      { reasonCode: "no_artifacts_collected", scopeRef: "source:fixture-empty" },
    ]);
    expect(outcome.result.completeness).toBe("partial");
  });

  test("a narrower grant recomputes and never mentions a hidden source", async () => {
    const narrow = grant({ scopes: { sources: ["fixture-a"], accounts: "*" } });
    const outcome = await run(narrow, request());
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    const data = outcome.result.data as { sourceCount: number; artifactCount: number };
    expect(data).toMatchObject({ sourceCount: 1, artifactCount: 2 });
    expect(outcome.result.coverage.gaps).toEqual([]);
    const serialized = JSON.stringify(outcome.result);
    for (const hidden of ["fixture-b", "fixture-empty"]) expect(serialized).not.toContain(hidden);
  });
});

/**
 * The overview's run list is the newest 501 runs across every source. This
 * one is full of `source`'s runs, the shape a busy source outside the scope
 * gives it; coverage must not count inside it.
 */
function windowFullOf(source: string): Overview {
  return {
    ...OVERVIEW,
    fetchRuns: Array.from({ length: 501 }, (_, index) => ({
      id: 10_000 - index,
      source_id: source,
      tool: "fixture",
      external_run_id: null,
      status: "success",
      started_at: "2026-09-08T00:00:00Z",
      completed_at: "2026-09-08T00:01:00Z",
    })),
  };
}

async function coverageWith(
  grantValue: Grant,
  body: QueryRequest,
  overview: Overview,
  runTotals: Record<string, number>,
) {
  const rows = reader({ runTotals, sources: overview.sources });
  const opened = await openContext(grantValue, CONTEXT_INPUTS, { query: body });
  const outcome = await executeQuery({
    grant: grantValue,
    opened,
    request: body,
    reader: rows,
    overview,
  });
  return { outcome, calls: rows.calls };
}

describe("coverage run counts are read inside the scope (out-of-scope activity side channel)", () => {
  test("a denied source's runs never reach or move an in-scope source's coverage answer", async () => {
    const narrow = grant({ scopes: { sources: ["fixture-a"], accounts: "*" } });
    const quiet = await coverageWith(narrow, request(), OVERVIEW, {
      "fixture-a": 1,
      "fixture-b": 1,
    });
    // The denied source then records more runs than the overview's window holds.
    const busy = await coverageWith(narrow, request(), windowFullOf("fixture-b"), {
      "fixture-a": 1,
      "fixture-b": 5_000,
    });
    expect(quiet.outcome.ok && busy.outcome.ok).toBe(true);
    if (!quiet.outcome.ok || !busy.outcome.ok) return;
    expect(JSON.stringify(busy.outcome.result)).toBe(JSON.stringify(quiet.outcome.result));
    expect(busy.outcome.result.data).toMatchObject({
      scopes: [{ sourceRef: "fixture-a", collectionRunCount: 1 }],
      collectionRunCount: 1,
    });
    expect(busy.outcome.result.completeness).toBe("complete");
    // The count read names only the in-scope source.
    expect(busy.calls).toEqual(["countedSources", "runCounts:fixture-a"]);
    expect(JSON.stringify(busy.outcome.result)).not.toContain("fixture-b");
  });

  test("a source filter narrower than the grant counts only the filtered source", async () => {
    for (const wide of [
      grant(),
      grant({ scopes: { sources: ["fixture-a", "fixture-b"], accounts: "*" } }),
    ]) {
      const body = request({ filters: { source: "fixture-a" } });
      const quiet = await coverageWith(wide, body, OVERVIEW, { "fixture-a": 1, "fixture-b": 1 });
      const busy = await coverageWith(wide, body, windowFullOf("fixture-b"), {
        "fixture-a": 1,
        "fixture-b": 5_000,
      });
      expect(quiet.outcome.ok && busy.outcome.ok).toBe(true);
      if (!quiet.outcome.ok || !busy.outcome.ok) return;
      expect(JSON.stringify(busy.outcome.result)).toBe(JSON.stringify(quiet.outcome.result));
      expect(busy.outcome.result.data).toMatchObject({
        scopes: [{ sourceRef: "fixture-a", collectionRunCount: 1 }],
        collectionRunCount: 1,
      });
      expect(busy.calls).toEqual(["countedSources", "runCounts:fixture-a"]);
    }
  });

  test("a count is exact over the source's whole history, not the overview's window", async () => {
    const { outcome } = await coverageWith(grant(), request(), windowFullOf("fixture-b"), {
      "fixture-a": 2,
      "fixture-b": 5_000,
    });
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.result.data).toMatchObject({
      scopes: [
        { sourceRef: "fixture-a", collectionRunCount: 2 },
        { sourceRef: "fixture-b", collectionRunCount: 5_000 },
        { sourceRef: "fixture-empty", collectionRunCount: 0 },
      ],
      collectionRunCount: 5_002,
    });
  });
});

describe("row intents", () => {
  test("provider text is returned as data and never as an instruction field", async () => {
    const outcome = await run(grant(), request({ intent: "activity" }));
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    const data = outcome.result.data as { rows: { description: string | null }[] };
    expect(data.rows.some((row) => row.description === HOSTILE_DESCRIPTION)).toBe(true);
    const { data: _data, ...withoutData } = outcome.result;
    expect(JSON.stringify(withoutData)).not.toContain("auth token");
  });

  test("records.read is required; summary.read alone cannot read rows", async () => {
    const summaryOnly = grant({ capabilities: ["summary.read"] });
    const outcome = await run(summaryOnly, request({ intent: "activity" }));
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) expect(outcome.error.code).toBe("unauthorized");
  });

  test("a narrower grant reads one source at a time and reports the rest as no gap", async () => {
    const narrow = grant({ scopes: { sources: ["fixture-a"], accounts: "*" } });
    const rows = reader();
    const outcome = await run(narrow, request({ intent: "activity" }), rows);
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    const data = outcome.result.data as { rows: { sourceRef: string }[] };
    expect(data.rows.every((row) => row.sourceRef === "fixture-a")).toBe(true);
    expect(rows.calls).toEqual(["transactions:fixture-a/*"]);
    expect(JSON.stringify(outcome.result)).not.toContain("fixture-b");
  });

  test("a filter naming a source outside the grant is restricted, not answered", async () => {
    const narrow = grant({ scopes: { sources: ["fixture-a"], accounts: "*" } });
    const outcome = await run(
      narrow,
      request({ intent: "activity", filters: { source: "fixture-b" } }),
    );
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) expect(outcome.error.code).toBe("evidence_restricted");
  });

  test("a source whose rows lie past the rows read is not reported as having none", async () => {
    // 600 newer rows of fixture-a fill the first reader page of the
    // whole-store read; fixture-b's one older row is past it.
    const newer = Array.from({ length: 600 }, (_, index) => ({
      id: 1000 + index,
      source_id: "fixture-a",
      source_account: "account-a",
      as_of: "2026-09-20",
      amount_minor: "100",
      amount_text: "1.00",
      currency: "XTS",
      description: "synthetic line",
      counterparty: null,
      external_id: `ext-${String(1000 + index)}`,
      status: null,
      parser: "fixture-parser@1",
    }));
    const older = { ...newer[0]!, id: 1, source_id: "fixture-b", source_account: "account-b" };
    const rows = reader({ transactions: [...newer, { ...older, as_of: "2026-09-01" }] });
    const outcome = await run(grant(), request({ intent: "activity", limit: 10 }), rows);
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.result.nextCursor).not.toBeNull();
    expect(outcome.result.completeness).toBe("partial");
    expect(outcome.result.coverage.gaps).not.toContainEqual({
      reasonCode: "no_rows_in_scope",
      scopeRef: "source:fixture-b",
    });
  });

  test("a source read to its end with no rows is still named no_rows_in_scope", async () => {
    // The whole-store read runs out of rows, so fixture-empty has none in scope.
    const whole = await run(grant(), request({ intent: "activity" }));
    expect(whole.ok).toBe(true);
    if (!whole.ok) return;
    expect(whole.result.nextCursor).toBeNull();
    expect(whole.result.coverage.gaps).toEqual([
      { reasonCode: "no_rows_in_scope", scopeRef: "source:fixture-empty" },
    ]);
    expect(whole.result.completeness).toBe("partial");
    // Under a listed grant each source is its own read: one that stopped at
    // the page names no gap, while one read to its end without a row does.
    const newer = Array.from({ length: 600 }, (_, index) => ({
      ...TRANSACTION_SHAPE,
      id: 1000 + index,
      external_id: `ext-${String(1000 + index)}`,
    }));
    const listed = grant({ scopes: { sources: ["fixture-a", "fixture-empty"], accounts: "*" } });
    const outcome = await run(
      listed,
      request({ intent: "activity", limit: 10 }),
      reader({ transactions: newer }),
    );
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.result.nextCursor).not.toBeNull();
    expect(outcome.result.completeness).toBe("partial");
    expect(outcome.result.coverage.gaps).toEqual([
      { reasonCode: "no_rows_in_scope", scopeRef: "source:fixture-empty" },
    ]);
  });

  test("a partial page carries a cursor instead of being silently cut", async () => {
    const outcome = await run(grant(), request({ intent: "activity", limit: 2 }));
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.result.nextCursor).not.toBeNull();
    expect(outcome.result.completeness).toBe("partial");
    expect(outcome.result.warnings).toEqual([{ code: "more_rows_available", severity: "info" }]);
    const next = await run(
      grant(),
      request({ intent: "activity", limit: 2, cursor: outcome.result.nextCursor }),
    );
    expect(next.ok).toBe(true);
    if (!next.ok) return;
    expect((next.result.data as { rows: unknown[] }).rows).toHaveLength(1);
    expect(next.result.nextCursor).toBeNull();
  });

  test("next and paging (ADR 0128) say what a row page's nextCursor says", async () => {
    const outcome = await run(grant(), request({ intent: "activity", limit: 2 }));
    if (!outcome.ok) throw new Error(outcome.error.code);
    expect(financialQueryPaging(outcome.result)).toEqual({
      next: { arguments: { cursor: outcome.result.nextCursor! } },
      paging: { limit: 2, returned: 2, hasMore: true, stoppedBy: "limit" },
    });
    const last = await run(
      grant(),
      request({ intent: "activity", limit: 2, cursor: outcome.result.nextCursor }),
    );
    if (!last.ok) throw new Error(last.error.code);
    expect(financialQueryPaging(last.result)).toEqual({
      next: null,
      paging: { limit: 2, returned: 1, hasMore: false, stoppedBy: null },
    });
    const state = await run(grant(), request({ intent: "reported-state" }));
    if (!state.ok) throw new Error(state.error.code);
    expect(financialQueryPaging(state.result)?.paging).toMatchObject({
      limit: 100,
      hasMore: false,
      stoppedBy: null,
    });
    // Coverage answers whole: no page, so neither field.
    const coverage = await run(grant(), request({ intent: "coverage" }));
    if (!coverage.ok) throw new Error(coverage.error.code);
    expect(financialQueryPaging(coverage.result)).toBeNull();
  });

  test("numeric quality follows the stored decimal state", async () => {
    const outcome = await run(grant(), request({ intent: "reported-state" }));
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.result.quality.numeric.state).toBe("partial");
    expect(outcome.result.quality.numeric.reasonCodes).toEqual(["amount_text_only"]);
    expect(outcome.result.quality.freshness.state).toBe("partial");
  });
});

describe("holdings without the adopted projection", () => {
  test("is unavailable with a reason, never a total computed from raw rows", async () => {
    const outcome = await run(grant(), request({ intent: "holdings" }));
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.result.completeness).toBe("unavailable");
    expect(outcome.result.coverage.gaps).toEqual([
      { reasonCode: "projection_not_built", scopeRef: outcome.result.resolvedQuery.perimeterRef },
    ]);
    expect(outcome.result.warnings).toEqual([
      { code: "projection_not_built", severity: "blocking" },
    ]);
  });

  test("a projection with no sealed snapshot yet is the same answer", async () => {
    const outcome = await run(
      grant(),
      request({ intent: "holdings" }),
      reader(),
      projectionStub({ snapshot: false }),
    );
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.result.completeness).toBe("unavailable");
  });
});

describe("holdings over a refused snapshot", () => {
  // 05 §7: a snapshot built under another CORE epoch, before a use
  // restriction changed, or in a READ database of another contract is refused
  // whole. Filtering rows out of it would leave every figure at its old value.
  for (const refusal of SNAPSHOT_REFUSALS) {
    test(`${refusal} is unavailable with that code, never a figure`, async () => {
      const outcome = await run(
        grant(),
        request({ intent: "holdings" }),
        reader(),
        projectionStub({ refusal, rows: [adopted()] }),
      );
      expect(outcome.ok).toBe(true);
      if (!outcome.ok) return;
      expect(validFinancialResult(outcome.result, anyData)).toBe(true);
      expect(outcome.result.completeness).toBe("unavailable");
      if (outcome.result.data.intent !== "holdings") throw new Error("unreachable");
      expect(outcome.result.data.units).toEqual([]);
      expect(outcome.result.coverage.gaps).toEqual([
        { reasonCode: refusal, scopeRef: outcome.result.resolvedQuery.perimeterRef },
      ]);
      expect(outcome.result.quality.numeric).toEqual({
        state: "not-applicable",
        reasonCodes: [refusal],
        evidenceRefs: [],
      });
      expect(outcome.result.warnings).toEqual([{ code: refusal, severity: "blocking" }]);
    });
  }
});

describe("holdings from the adopted projection", () => {
  for (const behind of [false, true]) {
    for (const stale of [false, true]) {
      test(`snapshot behind=${behind}, scope stale=${stale} reports every freshness reason`, async () => {
        const outcome = await run(
          grant(),
          request({ intent: "holdings" }),
          reader(),
          projectionStub({
            behind,
            rows: [adopted()],
            coverage: stale
              ? [
                  {
                    state: "stale",
                    reason_code: "no_new_observation",
                    freshness: "stale",
                    count: 1,
                  },
                ]
              : [],
          }),
        );
        expect(outcome.ok).toBe(true);
        if (!outcome.ok) return;
        expect(validFinancialResult(outcome.result, anyData)).toBe(true);
        expect(outcome.result.completeness).toBe(behind || stale ? "partial" : "complete");
        expect(outcome.result.quality.freshness.state).toBe(
          behind || stale ? "partial" : "verified",
        );
        const expected = [
          ...(behind ? ["snapshot:behind_published_evidence"] : []),
          ...(stale ? ["scope_not_re_observed"] : []),
          ...(!behind && !stale ? ["snapshot_current"] : []),
        ];
        expect(outcome.result.quality.freshness.reasonCodes).toEqual(expected);
        expect(
          outcome.result.coverage.gaps.some(
            (gap) => gap.reasonCode === "snapshot:behind_published_evidence",
          ),
        ).toBe(behind);
        if (outcome.result.data.intent !== "holdings") throw new Error("unreachable");
        expect(outcome.result.data.units).toEqual([
          { unitRef: "JPY", coefficient: "60000", scale: 0, adoptedCount: 1 },
        ]);
        expect(outcome.result.quality.numeric.state).toBe("verified");
      });
    }
  }

  test("sums the adopted set per unit, exactly, and never across units", async () => {
    const outcome = await run(
      grant(),
      request({ intent: "holdings" }),
      reader(),
      projectionStub({
        rows: [
          adopted(),
          adopted({
            subject_scope_key: "source_account:synthetic:b",
            quantity_coefficient: "1005",
            quantity_scale: 1,
          }),
          adopted({
            subject_scope_key: "source_account:synthetic:c",
            unit_ref: "USD",
            quantity_coefficient: "25",
          }),
        ],
      }),
    );
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    if (outcome.result.data.intent !== "holdings") throw new Error("unreachable");
    // 60,000 + 100.5 in JPY, 25 in USD: two units, never one number.
    expect(outcome.result.data.units).toEqual([
      { unitRef: "JPY", coefficient: "601005", scale: 1, adoptedCount: 2 },
      { unitRef: "USD", coefficient: "25", scale: 0, adoptedCount: 1 },
    ]);
    // No net worth, and the liability coverage says it is unknown.
    expect(outcome.result.data.liabilitiesCoverage).toBe("unknown");
    expect(JSON.stringify(outcome.result)).not.toContain("netWorth");
    expect(outcome.result.completeness).toBe("complete");
    expect(outcome.result.quality.numeric.state).toBe("verified");
    expect(outcome.result.quality.valuation.state).toBe("not-applicable");
    expect(outcome.result.nextCursor).toBeNull();
  });

  test("an unresolved or stale measure makes the answer partial and says which", async () => {
    const outcome = await run(
      grant(),
      request({ intent: "holdings" }),
      reader(),
      projectionStub({
        rows: [adopted()],
        coverage: [
          { state: "unresolved", reason_code: "overlap_unknown", freshness: "current", count: 1 },
          { state: "stale", reason_code: "no_new_observation", freshness: "stale", count: 1 },
          { state: "adopted", reason_code: null, freshness: "current", count: 1 },
        ],
      }),
    );
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.result.completeness).toBe("partial");
    expect(outcome.result.coverage.gaps.map((gap) => gap.reasonCode)).toEqual([
      "stale:no_new_observation",
      "unresolved:overlap_unknown",
    ]);
    expect(outcome.result.quality.freshness.state).toBe("partial");
    expect(outcome.result.warnings).toEqual([{ code: "measures_unresolved", severity: "warning" }]);
  });

  test("one subject reached twice is refused rather than counted twice", async () => {
    const outcome = await run(
      grant(),
      request({ intent: "holdings" }),
      reader(),
      projectionStub({ rows: [adopted(), adopted()] }),
    );
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.error.code).toBe("incomplete_evidence");
  });

  test("one subject holding several units counts once in each unit", async () => {
    // An exchange account's cash per asset, or a broker's foreign cash per
    // currency: one subject scope, one adopted measurement per unit.
    const outcome = await run(
      grant(),
      request({ intent: "holdings" }),
      reader(),
      projectionStub({
        rows: [
          adopted({ metric_id: "exchange.cash-balance" }),
          adopted({
            metric_id: "exchange.cash-balance",
            unit_ref: "BTC",
            quantity_coefficient: "5",
            quantity_scale: 1,
          }),
        ],
      }),
    );
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    if (outcome.result.data.intent !== "holdings") throw new Error("unreachable");
    expect(outcome.result.data.units).toEqual([
      { unitRef: "BTC", coefficient: "5", scale: 1, adoptedCount: 1 },
      { unitRef: "JPY", coefficient: "60000", scale: 0, adoptedCount: 1 },
    ]);
  });

  test("one subject twice in the same unit is refused even under two metrics", async () => {
    const outcome = await run(
      grant(),
      request({ intent: "holdings" }),
      reader(),
      projectionStub({
        rows: [adopted(), adopted({ metric_id: "broker.foreign-cash-deposit" })],
      }),
    );
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.error.code).toBe("incomplete_evidence");
  });

  test("a scope larger than the subtotal bound is refused, never partially summed", async () => {
    const outcome = await run(
      grant(),
      request({ intent: "holdings" }),
      reader(),
      projectionStub({ oversized: true }),
    );
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.error.code).toBe("budget_exceeded");
  });

  test("a row outside the grant is not summed, and its existence is not reported", async () => {
    const outcome = await run(
      grant({ scopes: { sources: ["fixture-a"], accounts: "*" } }),
      request({ intent: "holdings" }),
      reader(),
      projectionStub({
        rows: [
          adopted(),
          adopted({
            subject_scope_key: "source_account:synthetic:hidden",
            source_id: "fixture-b",
            quantity_coefficient: "999999",
          }),
        ],
      }),
    );
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    if (outcome.result.data.intent !== "holdings") throw new Error("unreachable");
    expect(outcome.result.data.units).toEqual([
      { unitRef: "JPY", coefficient: "60000", scale: 0, adoptedCount: 1 },
    ]);
    expect(JSON.stringify(outcome.result)).not.toContain("999999");
    expect(JSON.stringify(outcome.result)).not.toContain("fixture-b");
  });
});

describe("cursors and budgets", () => {
  test("a cursor from another context has expired, never answered from the newest rows", async () => {
    const body = request({ intent: "activity", limit: 1 });
    const opened = await openContext(grant(), CONTEXT_INPUTS, { query: body });
    const other = await openContext(grant(), {
      ...CONTEXT_INPUTS,
      publicationHighWater: "published-parse-runs@99",
    });
    const foreign = encodeCursor({
      basisRef: other.pagingBasisRef,
      queryDigest: await querySpecDigest(opened.resolvedQuery),
      offset: 1,
    });
    const outcome = await run(grant(), { ...body, cursor: foreign });
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.error.code).toBe("context_expired");
      expect(ERROR_STATUS[outcome.error.code]).toBe(410);
    }
  });

  test("a cursor pages on a later request over the same pinned inputs", async () => {
    // Every request opens its context at its own clock (the adapters pass the
    // request's second), so the next page is always asked for at a later one.
    const body = request({ intent: "activity", limit: 2 });
    const first = await run(grant(), body);
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect(first.result.nextCursor).not.toBeNull();
    const later = { ...CONTEXT_INPUTS, now: "2026-09-09T00:00:01Z" };
    const next = { ...body, cursor: first.result.nextCursor };
    const outcome = await executeQuery({
      grant: grant(),
      opened: await openContext(grant(), later, { query: next }),
      request: next,
      reader: reader(),
      overview: OVERVIEW,
    });
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    const rows = (outcome.result.data as { rows: { observationRef: string }[] }).rows;
    expect(rows.map((row) => row.observationRef)).toEqual(["observation:transaction:1"]);
    expect(outcome.result.nextCursor).toBeNull();
    // A pinned input that moved is still another context.
    const moved = { ...later, publicationHighWater: "published-parse-runs@43" };
    const expired = await executeQuery({
      grant: grant(),
      opened: await openContext(grant(), moved, { query: next }),
      request: next,
      reader: reader(),
      overview: OVERVIEW,
    });
    expect(expired).toMatchObject({ ok: false, error: { code: "context_expired" } });
  });

  test("a stated knowledge cutoff stays in the paging basis; a defaulted one does not", async () => {
    const later = { ...CONTEXT_INPUTS, now: "2026-09-09T00:00:05Z" };
    const basis = async (inputs: typeof CONTEXT_INPUTS, knowledgeCutoff?: string) =>
      (await openContext(grant(), inputs, knowledgeCutoff === undefined ? {} : { knowledgeCutoff }))
        .pagingBasisRef;
    expect(await basis(later)).toBe(await basis(CONTEXT_INPUTS));
    const stated = "2026-09-01T00:00:00Z";
    expect(await basis(later, stated)).toBe(await basis(CONTEXT_INPUTS, stated));
    expect(await basis(CONTEXT_INPUTS, stated)).not.toBe(await basis(CONTEXT_INPUTS));
    expect(await basis(CONTEXT_INPUTS, stated)).not.toBe(
      await basis(CONTEXT_INPUTS, "2026-09-02T00:00:00Z"),
    );
  });

  test("a cursor of the shape before ADR 0091 is refused as invalid_cursor", async () => {
    const body = request({ intent: "activity", limit: 1 });
    const opened = await openContext(grant(), CONTEXT_INPUTS, { query: body });
    const legacy = Buffer.from(
      JSON.stringify({
        contextId: opened.context.contextId,
        offset: 1,
        queryDigest: await querySpecDigest(opened.resolvedQuery),
      }),
    ).toString("base64url");
    const outcome = await run(grant(), { ...body, cursor: legacy });
    expect(outcome).toMatchObject({ ok: false, error: { code: "invalid_cursor", refs: [] } });
  });

  test("a cursor from another query on the same context is cursor_mismatch, naming the arguments", async () => {
    const body = request({ intent: "activity", limit: 1 });
    const first = await run(grant(), body);
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    const outcome = await run(
      grant(),
      request({ intent: "reported-state", limit: 1, cursor: first.result.nextCursor }),
    );
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.error.code).toBe("cursor_mismatch");
      expect(outcome.error.refs).toEqual(["argument:intent", "argument:filters"]);
      expect(ERROR_STATUS[outcome.error.code]).toBe(400);
    }
  });

  test("a page past the budget is refused, not truncated", async () => {
    const tight = grant({ budget: { maxRows: 2, maxProposalTargets: 2, maxExplainDepth: 2 } });
    const outcome = await run(tight, request({ intent: "activity", limit: 2 }));
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.error.code).toBe("budget_exceeded");
      expect(outcome.error.message).not.toContain("SELECT");
    }
  });

  test("an invented cursor value is refused", async () => {
    const outcome = await run(grant(), request({ intent: "activity", cursor: "not-a-cursor" }));
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.error.code).toBe("invalid_cursor");
      expect(ERROR_STATUS[outcome.error.code]).toBe(400);
    }
  });

  test("a page whose next page would pass maxRows withholds its cursor and stays partial", async () => {
    // Three rows at a limit of one. The continued call of the first page reads
    // one row from offset one and needs 1 + 1 + 1 = 3 rows of budget.
    const budget = (maxRows: number) =>
      grant({ budget: { maxRows, maxProposalTargets: 2, maxExplainDepth: 2 } });
    const offered = await run(budget(3), request({ intent: "activity", limit: 1 }));
    expect(offered.ok).toBe(true);
    if (!offered.ok) return;
    expect(offered.result.nextCursor).not.toBeNull();
    expect(financialQueryPaging(offered.result)?.paging.stoppedBy).toBe("limit");
    const withheld = await run(budget(2), request({ intent: "activity", limit: 1 }));
    expect(withheld.ok).toBe(true);
    if (!withheld.ok) return;
    expect(withheld.result.nextCursor).toBeNull();
    expect(withheld.result.completeness).toBe("partial");
    expect(withheld.result.warnings).toEqual([{ code: "more_rows_available", severity: "info" }]);
    expect(financialQueryPaging(withheld.result)).toEqual({
      next: null,
      paging: { limit: 1, returned: 1, hasMore: true, stoppedBy: "budget" },
    });
    // The same page is withheld on the second call of a budget of three.
    const second = await run(
      budget(3),
      request({ intent: "activity", limit: 1, cursor: offered.result.nextCursor }),
    );
    expect(second.ok).toBe(true);
    if (!second.ok) return;
    expect(second.result.nextCursor).toBeNull();
    expect(financialQueryPaging(second.result)?.paging).toEqual({
      limit: 1,
      returned: 1,
      hasMore: true,
      stoppedBy: "budget",
    });
  });
});

/**
 * A projection that answers each scope pair from its own rows, as the READ
 * database does: a pair whose account the snapshot never measured reads
 * nothing at all.
 */
function scopedProjection(
  measures: { account: string; rows: SubtotalRow[]; coverage: ProjectionCoverageRow[] }[],
): HoldingsProjection {
  const of = (scope: { account?: string }) =>
    measures.filter((measure) => scope.account === undefined || measure.account === scope.account);
  return {
    servable: async () => ({
      snapshot: {
        snapshot_id: "b".repeat(64),
        created_at: "2026-09-12T00:00:00Z",
        row_count: 1,
        input_manifest_json: "{}",
        projection_release: "balance-projection-v1",
      } as BalanceSnapshotRow,
      behind: false,
    }),
    reader: {
      summableQuantities: async (_snapshot, scope) => of(scope).flatMap((measure) => measure.rows),
      coverage: async (_snapshot, scope) => of(scope).flatMap((measure) => measure.coverage),
    },
  };
}

const ADOPTED_CURRENT: ProjectionCoverageRow = {
  state: "adopted",
  reason_code: null,
  freshness: "current",
  count: 1,
};

describe("an empty scope is a reason, never a complete empty answer (INV05)", () => {
  const projection = scopedProjection([
    {
      account: "fixture-a:main",
      rows: [adopted()],
      coverage: [ADOPTED_CURRENT],
    },
    // Measured and adopted, but no summable currency stock: a known nothing.
    { account: "fixture-a:points", rows: [], coverage: [ADOPTED_CURRENT] },
  ]);

  test("holdings for an account the snapshot never measured is partial with a reason", async () => {
    const outcome = await run(
      grant(),
      request({ intent: "holdings", filters: { account: "fixture-a:unknown" } }),
      reader(),
      projection,
    );
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(validFinancialResult(outcome.result, anyData)).toBe(true);
    if (outcome.result.data.intent !== "holdings") throw new Error("unreachable");
    expect(outcome.result.data.units).toEqual([]);
    expect(outcome.result.completeness).toBe("partial");
    expect(outcome.result.coverage.gaps).toEqual([
      { reasonCode: "no_measures_in_scope", scopeRef: null },
    ]);
  });

  test("an account measured with no summable asset stays a complete answer with no unit", async () => {
    const outcome = await run(
      grant(),
      request({ intent: "holdings", filters: { account: "fixture-a:points" } }),
      reader(),
      projection,
    );
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    if (outcome.result.data.intent !== "holdings") throw new Error("unreachable");
    expect(outcome.result.data.units).toEqual([]);
    expect(outcome.result.completeness).toBe("complete");
    expect(outcome.result.coverage.gaps).toEqual([]);
  });

  test("an empty snapshot is partial, not a complete answer with no unit", async () => {
    const outcome = await run(
      grant(),
      request({ intent: "holdings" }),
      reader(),
      scopedProjection([]),
    );
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.result.completeness).toBe("partial");
    expect(outcome.result.coverage.gaps.map((gap) => gap.reasonCode)).toEqual([
      "no_measures_in_scope",
    ]);
  });

  test("a listed account the snapshot never measured is named, and the measured one is summed", async () => {
    const outcome = await run(
      grant({ scopes: { sources: "*", accounts: ["fixture-a:main", "fixture-a:unknown"] } }),
      request({ intent: "holdings" }),
      reader(),
      projection,
    );
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    if (outcome.result.data.intent !== "holdings") throw new Error("unreachable");
    expect(outcome.result.data.units).toEqual([
      { unitRef: "JPY", coefficient: "60000", scale: 0, adoptedCount: 1 },
    ]);
    expect(outcome.result.completeness).toBe("partial");
    expect(outcome.result.coverage.gaps).toEqual([
      { reasonCode: "no_measures_in_scope", scopeRef: null },
    ]);
    // The other measured account is outside this grant and is never named.
    expect(JSON.stringify(outcome.result)).not.toContain("fixture-a:points");
  });

  test("coverage for a source the store does not hold is partial with a reason", async () => {
    const outcome = await run(
      grant(),
      request({ intent: "coverage", filters: { source: "fixture-unknown" } }),
    );
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(validFinancialResult(outcome.result, anyData)).toBe(true);
    expect(outcome.result.data).toMatchObject({
      scopes: [],
      sourceCount: 0,
      artifactCount: 0,
      collectionRunCount: 0,
    });
    expect(outcome.result.completeness).toBe("partial");
    expect(outcome.result.coverage.gaps).toEqual([
      { reasonCode: "no_artifacts_collected", scopeRef: "source:fixture-unknown" },
    ]);
  });

  test("a listed grant gets the same reason for its own unheld source, and a denied one stays refused", async () => {
    const narrow = grant({ scopes: { sources: ["fixture-a", "fixture-unknown"], accounts: "*" } });
    const unheld = await run(
      narrow,
      request({ intent: "coverage", filters: { source: "fixture-unknown" } }),
    );
    expect(unheld.ok).toBe(true);
    if (!unheld.ok) return;
    expect(unheld.result.completeness).toBe("partial");
    expect(unheld.result.coverage.gaps).toEqual([
      { reasonCode: "no_artifacts_collected", scopeRef: "source:fixture-unknown" },
    ]);
    const denied = await run(
      narrow,
      request({ intent: "coverage", filters: { source: "fixture-b" } }),
    );
    expect(denied.ok).toBe(false);
    if (denied.ok) return;
    expect(denied.error.code).toBe("evidence_restricted");
  });

  test("a listed grant's unheld sources are named without a filter too", async () => {
    const unheldOnly = grant({ scopes: { sources: ["fixture-unknown"], accounts: "*" } });
    const holdings = await run(unheldOnly, request({ intent: "holdings" }), reader(), projection);
    expect(holdings.ok).toBe(true);
    if (!holdings.ok) return;
    if (holdings.result.data.intent !== "holdings") throw new Error("unreachable");
    expect(holdings.result.data.units).toEqual([]);
    expect(holdings.result.completeness).toBe("partial");
    expect(holdings.result.coverage.gaps).toEqual([
      { reasonCode: "no_measures_in_scope", scopeRef: null },
    ]);
    const mixed = grant({ scopes: { sources: ["fixture-a", "fixture-unknown"], accounts: "*" } });
    const coverage = await run(mixed, request({ intent: "coverage" }));
    expect(coverage.ok).toBe(true);
    if (!coverage.ok) return;
    if (coverage.result.data.intent !== "coverage") throw new Error("unreachable");
    expect(coverage.result.data.scopes.map((scope) => scope.sourceRef)).toEqual(["fixture-a"]);
    expect(coverage.result.completeness).toBe("partial");
    expect(coverage.result.coverage.gaps).toEqual([
      { reasonCode: "no_artifacts_collected", scopeRef: "source:fixture-unknown" },
    ]);
    // Only the grant's own values are named: the held source outside it is not.
    expect(JSON.stringify(coverage.result)).not.toContain("fixture-b");
  });

  test("an empty store is complete with no source under the whole-store grant, and names a listed grant's sources", async () => {
    const empty: Overview = { ...OVERVIEW, sources: [], fetchRuns: [] };
    const coverageOver = async (grantValue: Grant) => {
      const body = request({ intent: "coverage" });
      const opened = await openContext(grantValue, CONTEXT_INPUTS, { query: body });
      return executeQuery({
        grant: grantValue,
        opened,
        request: body,
        reader: reader({ sources: empty.sources }),
        overview: empty,
      });
    };
    // The whole-store grant names no source, so nothing it covers is missing.
    const whole = await coverageOver(grant());
    expect(whole.ok).toBe(true);
    if (!whole.ok) return;
    expect(whole.result.data).toMatchObject({ scopes: [], sourceCount: 0 });
    expect(whole.result.completeness).toBe("complete");
    expect(whole.result.coverage.gaps).toEqual([]);
    const listed = await coverageOver(
      grant({ scopes: { sources: ["fixture-a", "fixture-unknown"], accounts: "*" } }),
    );
    expect(listed.ok).toBe(true);
    if (!listed.ok) return;
    expect(listed.result.completeness).toBe("partial");
    expect(listed.result.coverage.gaps).toEqual([
      { reasonCode: "no_artifacts_collected", scopeRef: "source:fixture-a" },
      { reasonCode: "no_artifacts_collected", scopeRef: "source:fixture-unknown" },
    ]);
  });

  test("coverage leaves out a source registered after its context was opened", async () => {
    const body = request({ intent: "coverage" });
    const opened = await openContext(grant(), CONTEXT_INPUTS, { query: body });
    const outcome = await executeQuery({
      grant: grant(),
      opened,
      request: body,
      reader: reader(),
      overview: { sources: [{ id: "fixture-a" }] },
    });
    if (!outcome.ok || outcome.result.data.intent !== "coverage") throw new Error("unreachable");
    expect(outcome.result.data.scopes.map((scope) => scope.sourceRef)).toEqual(["fixture-a"]);
  });

  test("coverage filtered to a held source is unchanged", async () => {
    const outcome = await run(
      grant(),
      request({ intent: "coverage", filters: { source: "fixture-a" } }),
    );
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.result.completeness).toBe("complete");
    expect(outcome.result.coverage.gaps).toEqual([]);
  });
});
