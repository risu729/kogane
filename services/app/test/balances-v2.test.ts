// The v2 balance read model over HTTP (review D10/D11, addendum A07).
//
// What is proved here: a fixed snapshot pages without duplicates or gaps even
// while new evidence is published between pages, a cursor is bound to its
// query and its snapshot, the compatibility route returns exactly what the
// current `/api/balances` returns, the 5,000 candidate bound and its 413 are
// unchanged, and no response ever carries a completed net worth.
//
// Every value is synthetic. No real account number, name or balance appears.
import { env } from "cloudflare:test";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import worker from "../src/worker";
import { publishParse, seedRegistry, seedRun } from "./fixtures";
import { runBalanceProjection } from "../../processor/src/balance-projection-job";
import { projectionPageSql } from "../../../packages/read-model/src/index";
import { validApiResponse } from "../../../packages/observation-shared/src/api-validation";

let keys: Awaited<ReturnType<typeof generateKeyPair>>;
let issuer: string;
let jwks: { keys: unknown[] };
let sequence = 0;

beforeAll(async () => {
  await seedRegistry();
  keys = await generateKeyPair("RS256", { extractable: true });
  jwks = {
    keys: [{ ...(await exportJWK(keys.publicKey)), kid: "fixture", alg: "RS256", use: "sig" }],
  };
});
beforeEach(() => {
  issuer = `https://balances-v2-test-${++sequence}.cloudflareaccess.com`;
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    if (String(input) !== `${issuer}/cdn-cgi/access/certs`)
      throw new Error("Unexpected external request in synthetic test");
    return Response.json(jwks);
  });
});
afterEach(() => vi.restoreAllMocks());

async function token() {
  return new SignJWT({ type: "app" })
    .setProtectedHeader({ alg: "RS256", kid: "fixture" })
    .setIssuer(issuer)
    .setAudience("fixture-audience")
    .setSubject("synthetic-user")
    .setIssuedAt()
    .setExpirationTime("5m")
    .sign(keys.privateKey);
}

/** `read: false` drops the READ binding. `retired` is the old App env name. */
async function call(path: string, options: { read?: boolean; retired?: string } = {}) {
  const { READ: _read, ...withoutRead } = env;
  return worker.fetch(
    new Request(`https://fixture.test${path}`, {
      headers: { "cf-access-jwt-assertion": await token() },
    }),
    {
      ...(options.read === false ? withoutRead : env),
      ACCESS_ISSUER: issuer,
      ACCESS_AUDIENCE: "fixture-audience",
      ...(options.retired === undefined ? {} : { BALANCE_PROJECTION_ENABLED: options.retired }),
    } as Env,
  );
}

async function build() {
  return runBalanceProjection({ ...env, BALANCE_PROJECTION_ENABLED: "1" } as never, {
    writeBudget: 20_000,
  });
}

async function parseRun(artifactId: number, parser: string, version = "1"): Promise<number> {
  const row = await env.DB.prepare(
    `INSERT INTO parse_runs (fetch_artifact_id,parser_name,parser_version,parsed_at,status,warnings_json)
     VALUES (?,?,?,'2026-09-07T00:00:00Z','ok','[]') RETURNING id`,
  )
    .bind(artifactId, parser, version)
    .first<{ id: number }>();
  await publishParse(row!.id);
  return row!.id;
}

/** `count` synthetic balances on one account, one distinct metric each. */
async function seedBalances(parseId: number, account: string, count: number, prefix: string) {
  await env.DB.prepare(
    `INSERT INTO balance_observations
       (parse_run_id,source_account,metric,instrument,amount_minor,as_of,raw_locator,extra_json)
     WITH RECURSIVE n(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM n WHERE x<?2)
     SELECT ?1,?3,printf('${prefix}-%05d',x),'JPY',x,'2026-09-07',?3||CAST(x AS TEXT),'{}' FROM n`,
  )
    .bind(parseId, count, account)
    .run();
}

interface LatestPage {
  schemaVersion: string;
  items: {
    observationId: number;
    row: { id: number; metric: string };
    quantity: { normalized: { status: string }; sourceRepresentation: Record<string, unknown> };
    metric: { metricId: string; aggregationRule: string };
    adoption: { state: string; reasonCode: string | null; evidenceCount: number };
    temporal: { role: string; time: { kind: string } };
    freshness: { state: string; reasonCode: string | null };
  }[];
  page: { limit: number; hasMore: boolean; nextCursor: string | null; snapshotId: string };
  dataCoverage: { completeness: string; stale: boolean; reasons: string[] };
  subtotals: { liabilitiesCoverage: string; knownAssetsSubtotal: unknown };
}

describe("v2 balance read model", () => {
  it("advertises the v2 routes only once a snapshot exists, and reports rebuilding otherwise", async () => {
    // Before any build: the capability is off and the routes report rebuilding.
    const before = (await (await call("/api/meta")).json()) as {
      capabilities: {
        balancesV2: boolean;
        balancesV2Pagination: string;
        paginationVersion: string;
      };
    };
    expect(before.capabilities.balancesV2).toBe(false);
    expect(before.capabilities.balancesV2Pagination).toBe("none");
    expect((await call("/api/v2/balances/latest")).status).toBe(503);
    expect((await call("/api/v2/balances/latest", { retired: "0" })).status).toBe(503);

    const run = await seedRun({ count: 1, source: "other-test" });
    const parse = await parseRun(run.artifacts[0].id, "v2-fixture");
    await seedBalances(parse, "v2-account", 3, "m");
    expect((await build()).status).toBe("complete");

    const after = (await (await call("/api/meta")).json()) as typeof before;
    expect(after.capabilities).toMatchObject({
      balancesV2: true,
      balancesV2Pagination: "keyset-v2",
      // The v1 routes keep their own pagination contract.
      paginationVersion: "offset-v1",
    });
    // The retired App env name does not hide a published snapshot.
    const retired = (await (await call("/api/meta", { retired: "0" })).json()) as typeof before;
    expect(retired.capabilities.balancesV2).toBe(true);
    expect((await call("/api/v2/balances/latest", { retired: "0" })).status).toBe(200);
    // Without the READ binding the v2 route is not this deployment's route.
    expect((await call("/api/v2/balances/latest", { read: false })).status).toBe(404);
  });

  it("returns typed quantities, measures, adoption and time, and never a net worth", async () => {
    const response = await call("/api/v2/balances/latest?detail=full");
    expect(response.status).toBe(200);
    const body = (await response.json()) as LatestPage;
    expect(validApiResponse("/api/v2/balances/latest", body)).toBe(true);
    expect(body.schemaVersion).toBe("snapshot-page-v1");
    const item = body.items[0]!;
    expect(item.row.id).toBe(item.observationId);
    expect(item.quantity.normalized.status).toBe("exact");
    expect(Object.keys(item.quantity.sourceRepresentation).sort()).toEqual([
      "amountText",
      "legacyMinorUnitExponent",
      "legacyMinorUnits",
    ]);
    // An unknown provider column stays an unknown, non-additive measure.
    expect(item.metric).toMatchObject({ metricId: "unknown", aggregationRule: "non-additive" });
    expect(item.adoption.evidenceCount).toBe(1);
    expect(item.temporal).toEqual({
      role: "effective",
      time: { kind: "local-date", value: "2026-09-07", zone: null, basis: "provider" },
    });
    expect(item.freshness).toEqual({ state: "current", reasonCode: null });
    // Assets only, with liability coverage stated as unknown; never a total.
    expect(body.subtotals.liabilitiesCoverage).toBe("unknown");
    expect(JSON.stringify(body)).not.toContain("netWorth");
    expect(Object.hasOwn(body, "netWorth")).toBe(false);
  });

  it("pages 1,003 rows on a fixed snapshot with no duplicates or gaps while new evidence lands", async () => {
    const run = await seedRun({ count: 1, source: "other-test" });
    const parse = await parseRun(run.artifacts[0].id, "v2-paging-fixture");
    await seedBalances(parse, "v2-paging-account", 1003, "page");
    expect((await build()).status).toBe("complete");

    const base = "/api/v2/balances/latest?account=v2-paging-account&limit=500";
    const seen: number[] = [];
    let cursor: string | null = null;
    let snapshotId: string | null = null;
    for (let page = 0; page < 4; page += 1) {
      const suffix: string = cursor === null ? "" : `&cursor=${encodeURIComponent(cursor)}`;
      const body = (await (await call(`${base}${suffix}`)).json()) as LatestPage;
      expect(validApiResponse("/api/v2/balances/latest", body)).toBe(true);
      snapshotId ??= body.page.snapshotId;
      // Every page of the walk is the same fixed snapshot.
      expect(body.page.snapshotId).toBe(snapshotId);
      seen.push(...body.items.map((item) => item.observationId));
      cursor = body.page.nextCursor;
      if (page === 0) {
        // New evidence is published and a new snapshot is built between two
        // pages; the walk in progress must not see it.
        const later = await seedRun({ count: 1, source: "other-test" });
        const laterParse = await parseRun(later.artifacts[0].id, "v2-paging-later");
        await seedBalances(laterParse, "v2-paging-later-account", 5, "later");
        expect((await build()).status).toBe("complete");
      }
      if (cursor === null) break;
    }
    expect(cursor).toBeNull();
    expect(seen).toHaveLength(1003);
    expect(new Set(seen).size).toBe(1003);
    // Independent expected set: the ids of exactly those 1,003 observations.
    const expected = await env.DB.prepare(
      "SELECT id FROM balance_observations WHERE source_account='v2-paging-account' ORDER BY id",
    ).all<{ id: number }>();
    expect([...seen].sort((a, b) => a - b)).toEqual(expected.results.map((row) => row.id));
  });

  it("pages 5,002 history rows by keyset without duplicates or gaps", async () => {
    // History is larger than the latest list on purpose: one reparse of the
    // same 2,501 measures leaves 5,002 recorded observations and 2,501
    // current ones, which is exactly the split the two routes serve.
    const run = await seedRun({ count: 1, source: "other-test" });
    const first = await parseRun(run.artifacts[0].id, "v2-history-fixture");
    await seedBalances(first, "v2-history-account", 2501, "hist");
    const second = await parseRun(run.artifacts[0].id, "v2-history-fixture", "2");
    await env.DB.prepare("UPDATE parse_runs SET superseded_by_parse_run_id=?2 WHERE id=?1")
      .bind(first, second)
      .run();
    await seedBalances(second, "v2-history-account", 2501, "hist");
    expect((await build()).status).toBe("complete");
    const base = "/api/v2/balances/history?account=v2-history-account&limit=500";
    const seen: number[] = [];
    let cursor: string | null = null;
    for (let page = 0; page < 12; page += 1) {
      const suffix: string = cursor === null ? "" : `&cursor=${encodeURIComponent(cursor)}`;
      const body = (await (await call(`${base}${suffix}`)).json()) as {
        items: { observationId: number }[];
        page: { nextCursor: string | null; snapshotId: string };
      };
      expect(validApiResponse("/api/v2/balances/history", body)).toBe(true);
      seen.push(...body.items.map((item) => item.observationId));
      cursor = body.page.nextCursor;
      if (cursor === null) break;
    }
    expect(seen).toHaveLength(5002);
    expect(new Set(seen).size).toBe(5002);
    // The latest list of the same account is the current half only.
    const latest = (await (
      await call("/api/v2/balances/latest?account=v2-history-account&limit=500")
    ).json()) as LatestPage;
    expect(latest.page.hasMore).toBe(true);
    // The oversized run leaves the financial views so the remaining checks
    // read a store the projection can rebuild quickly.
    await env.DB.prepare(
      "INSERT INTO fetch_run_annotations VALUES (?, 'exclude_from_financial_views', 'synthetic-fixture', 0)",
    )
      .bind(run.id)
      .run();
    expect((await build()).status).toBe("complete");
  }, 180_000);

  it("keeps the 5,000 candidate bound and its 413 on the v1 list", async () => {
    const run = await seedRun({ count: 1, source: "other-test" });
    const parse = await parseRun(run.artifacts[0].id, "v2-oversized-fixture");
    await seedBalances(parse, "v2-oversized-account", 5002, "over");
    // The projection refuses to build rather than projecting a partial set.
    // v1 still answers 413 with the retired name set and with READ unbound.
    expect((await build()).status).toBe("refused");
    for (const retired of ["0", "1", "true"])
      expect((await call("/api/balances", { retired })).status).toBe(413);
    expect((await call("/api/balances", { read: false })).status).toBe(413);
    await env.DB.prepare(
      "INSERT INTO fetch_run_annotations VALUES (?, 'exclude_from_financial_views', 'synthetic-fixture', 0)",
    )
      .bind(run.id)
      .run();
    expect((await build()).status).toBe("complete");
  }, 180_000);

  it("continues a cursor at another offered page size, from where its page ended (ADR 0119)", async () => {
    // The page size is not part of the query: a cursor read at 50 continues
    // at 100 and at 200, and the pages join into exactly the list one wider
    // page reads, with no row repeated or skipped, on the same snapshot.
    const ids = (page: LatestPage) => page.items.map((item) => item.observationId);
    const whole = (await (await call("/api/v2/balances/latest?limit=500")).json()) as LatestPage;
    expect(whole.items.length).toBeGreaterThan(350);
    const first = (await (await call("/api/v2/balances/latest?limit=50")).json()) as LatestPage;
    expect(first.page.snapshotId).toBe(whole.page.snapshotId);
    const second = await call(
      `/api/v2/balances/latest?limit=100&cursor=${encodeURIComponent(first.page.nextCursor!)}`,
    );
    expect(second.status).toBe(200);
    const secondPage = (await second.json()) as LatestPage;
    expect(validApiResponse("/api/v2/balances/latest", secondPage)).toBe(true);
    expect(secondPage.page.limit).toBe(100);
    expect(secondPage.page.snapshotId).toBe(whole.page.snapshotId);
    // The next cursor is minted at the size asked now, and is itself
    // continued at another size.
    const third = (await (
      await call(
        `/api/v2/balances/latest?limit=200&cursor=${encodeURIComponent(secondPage.page.nextCursor!)}`,
      )
    ).json()) as LatestPage;
    expect(third.page.limit).toBe(200);
    expect([...ids(first), ...ids(secondPage), ...ids(third)]).toEqual(ids(whole).slice(0, 350));

    // The same on history, whose cursor is a sort key and an id.
    type HistoryPage = { items: { observationId: number }[]; page: { nextCursor: string } };
    const history = async (query: string) =>
      (await (await call(`/api/v2/balances/history?${query}`)).json()) as HistoryPage;
    const historyIds = (page: HistoryPage) => page.items.map((item) => item.observationId);
    const wholeHistory = await history("limit=200");
    const narrow = await history("limit=50");
    const wide = await history(`limit=100&cursor=${encodeURIComponent(narrow.page.nextCursor)}`);
    expect([...historyIds(narrow), ...historyIds(wide)]).toEqual(
      historyIds(wholeHistory).slice(0, 150),
    );

    // A changed filter is still another query, whatever the page size.
    const filtered = await call(
      `/api/v2/balances/latest?limit=100&source=other-test&cursor=${encodeURIComponent(first.page.nextCursor!)}`,
    );
    expect(filtered.status).toBe(400);
    expect(await filtered.json()).toMatchObject({ error: "cursor_mismatch" });
    // So is another identity read mode: the cursor was read in the default.
    const otherMode = await call(
      `/api/v2/balances/latest?limit=100&identityRead=as-recorded&cursor=${encodeURIComponent(first.page.nextCursor!)}`,
    );
    expect(otherMode.status).toBe(400);
    expect(await otherMode.json()).toMatchObject({ error: "cursor_mismatch" });
  });

  it("refuses a cursor from another query and an expired snapshot", async () => {
    const first = (await (await call("/api/v2/balances/latest?limit=50")).json()) as LatestPage;
    expect(first.page.nextCursor).not.toBeNull();
    const cursor = encodeURIComponent(first.page.nextCursor!);
    // A different filter set is a different query: the cursor is refused, not
    // reinterpreted against the new filter.
    const mismatch = await call(
      `/api/v2/balances/latest?limit=50&source=other-test&cursor=${cursor}`,
    );
    expect(mismatch.status).toBe(400);
    expect(await mismatch.json()).toMatchObject({ error: "cursor_mismatch" });
    // Another route is another query too: a latest cursor does not page history.
    const otherRoute = await call(`/api/v2/balances/history?limit=50&cursor=${cursor}`);
    expect(otherRoute.status).toBe(400);
    expect(await otherRoute.json()).toMatchObject({ error: "cursor_mismatch" });
    // A malformed cursor is refused before any read.
    const malformed = await call("/api/v2/balances/latest?cursor=not-a-cursor");
    expect(malformed.status).toBe(400);
    expect(await malformed.json()).toMatchObject({ error: "invalid_cursor" });
    // A page size is one of the offered sizes as written, not whatever
    // Number() reads as one.
    for (const limit of ["0x32", "5e1", "50.0", "+50", "%2050"]) {
      const odd = await call(`/api/v2/balances/latest?limit=${limit}`);
      expect(odd.status).toBe(400);
      expect(await odd.json()).toMatchObject({ error: "invalid_limit" });
    }

    // The snapshot the cursor names is retired and dropped: the reader is
    // told the context expired, never moved silently to a newer list.
    await env.READ.prepare(
      "UPDATE balance_read_snapshots SET status='retired' WHERE snapshot_id=?1",
    )
      .bind(first.page.snapshotId)
      .run();
    await env.READ.prepare("DELETE FROM current_balance_projection WHERE snapshot_id=?1")
      .bind(first.page.snapshotId)
      .run();
    const expired = await call(`/api/v2/balances/latest?limit=50&cursor=${cursor}`);
    expect(expired.status).toBe(410);
    expect(await expired.json()).toMatchObject({ error: "context_expired" });
  });

  it("shows a scope nobody re-observed as stale, with the failure alongside", async () => {
    const run = await seedRun({ count: 1, source: "other-test", dataset: "stale-fixture" });
    const parse = await parseRun(run.artifacts[0].id, "v2-stale-fixture");
    await seedBalances(parse, "v2-stale-account", 1, "stale");
    // A later published attempt over the same dataset failed to fetch, so it
    // observed nothing new: the previous row is kept and marked stale rather
    // than disappearing (SC15).
    const later = await seedRun({ count: 1, source: "other-test", dataset: "stale-fixture" });
    const laterParse = await parseRun(later.artifacts[0].id, "v2-stale-fixture", "2");
    await env.DB.prepare(
      `INSERT INTO parse_coverage_claims
         (parse_run_id,claim_id,scope_key,mode,completeness,membership_complete,observed_count,
          expected_count,evidence_refs_json,policy_version,failure_cause,absence_meaning,
          parent_run_status,parent_run_failure_count)
       VALUES (?1,'cov:stale','other-test/stale-fixture','complete-container','unknown',0,0,NULL,
          '[]','coverage-v1','fetch_failed','not-observed','success',0)`,
    )
      .bind(laterParse)
      .run();
    expect((await build()).status).toBe("complete");
    const body = (await (
      await call("/api/v2/balances/latest?account=v2-stale-account&detail=full")
    ).json()) as LatestPage;
    expect(body.items).toHaveLength(1);
    expect(body.items[0]!.adoption.state).toBe("stale");
    expect(body.items[0]!.freshness).toEqual({ state: "stale", reasonCode: "no_new_observation" });
    expect(body.dataCoverage.stale).toBe(true);
    expect(body.dataCoverage.completeness).toBe("partial");
    expect(body.dataCoverage.reasons).toContain("stale:no_new_observation");
  });

  it("subtotals one account holding several units once in each unit", async () => {
    // An exchange account reports its cash per asset under one subject scope.
    // The subtotal is a figure per unit, so that account is not "reported
    // twice"; the same subject twice in one unit still is (INV06, covered by
    // packages/application/test/query.test.ts).
    await env.DB.batch([
      env.DB.prepare(
        "INSERT OR IGNORE INTO producer_sources (producer_id,source_id) VALUES ('evidence-test','sbi-vc-trade')",
      ),
      env.DB.prepare(
        "INSERT OR IGNORE INTO ingest_client_routes (ingest_client_id,producer_id,source_id) VALUES ('evidence-test','evidence-test','sbi-vc-trade')",
      ),
    ]);
    const run = await seedRun({ count: 1, source: "sbi-vc-trade", dataset: "cash-balances" });
    const parse = await parseRun(run.artifacts[0].id, "sbi-vc-cash-balances");
    await env.DB.prepare(
      `INSERT INTO balance_observations
         (parse_run_id,source_account,metric,instrument,amount_minor,amount_text,as_of,raw_locator,extra_json)
       VALUES (?1,'sbi-vc-trade:main','cash_balance','JPY','1200','1200','2026-09-07','json:$[0]','{}'),
              (?1,'sbi-vc-trade:main','cash_balance','BTC',NULL,'0.5','2026-09-07','json:$[1]','{}')`,
    )
      .bind(parse)
      .run();
    expect((await build()).status).toBe("complete");
    const body = (await (
      await call("/api/v2/balances/latest?account=sbi-vc-trade:main&detail=full")
    ).json()) as LatestPage & {
      subtotals: { reasonCode: string | null; knownAssetsSubtotal: unknown };
    };
    expect(body.items.map((item) => [item.metric.metricId, item.adoption.state])).toEqual([
      ["exchange.cash-balance", "adopted"],
      ["exchange.cash-balance", "adopted"],
    ]);
    expect(body.subtotals.reasonCode).toBeNull();
    expect(body.subtotals.knownAssetsSubtotal).toEqual([
      { unitRef: "BTC", coefficient: "5", scale: 1, adoptedCount: 1 },
      { unitRef: "JPY", coefficient: "1200", scale: 0, adoptedCount: 1 },
    ]);
  });

  it("filters latest by the registry metric or the provider's name, and refuses a registry id on history", async () => {
    // A v2 answer names the registry metric (`exchange.cash-balance`) as each
    // row's `metric` and the provider's name (`cash_balance`) as
    // `providerMetric`; a filter by the name the answer shows finds the row.
    await env.DB.batch([
      env.DB.prepare(
        "INSERT OR IGNORE INTO producer_sources (producer_id,source_id) VALUES ('evidence-test','sbi-vc-trade')",
      ),
      env.DB.prepare(
        "INSERT OR IGNORE INTO ingest_client_routes (ingest_client_id,producer_id,source_id) VALUES ('evidence-test','evidence-test','sbi-vc-trade')",
      ),
    ]);
    const run = await seedRun({ count: 1, source: "sbi-vc-trade", dataset: "cash-balances" });
    const parse = await parseRun(run.artifacts[0].id, "sbi-vc-cash-balances");
    await env.DB.prepare(
      `INSERT INTO balance_observations
         (parse_run_id,source_account,metric,instrument,amount_minor,amount_text,as_of,raw_locator,extra_json)
       VALUES (?1,'sbi-vc-trade:metric-filter','cash_balance','JPY','700','700','2026-09-07','json:$[0]','{}'),
              (?1,'sbi-vc-trade:metric-filter','synthetic_other','JPY','5','5','2026-09-07','json:$[1]','{}')`,
    )
      .bind(parse)
      .run();
    expect((await build()).status).toBe("complete");
    const latest = async (metric: string) => {
      const response = await call(
        `/api/v2/balances/latest?account=sbi-vc-trade:metric-filter&metric=${metric}&detail=full`,
      );
      expect(response.status).toBe(200);
      const body = (await response.json()) as LatestPage & {
        subtotals: { knownAssetsSubtotal: unknown };
      };
      return {
        rows: body.items.map((item) => [item.row.metric, item.metric.metricId]),
        subtotal: body.subtotals.knownAssetsSubtotal,
      };
    };
    const registry = await latest("exchange.cash-balance");
    expect(registry.rows).toEqual([["cash_balance", "exchange.cash-balance"]]);
    expect(registry.subtotal).toEqual([
      { unitRef: "JPY", coefficient: "700", scale: 0, adoptedCount: 1 },
    ]);
    // The provider's name still selects the same row, and the subtotal agrees.
    expect(await latest("cash_balance")).toEqual(registry);
    expect((await latest("synthetic_other")).rows).toEqual([["synthetic_other", "unknown"]]);
    expect((await latest("unknown")).rows).toEqual([["synthetic_other", "unknown"]]);
    expect((await latest("deposit.balance")).rows).toEqual([]);

    // A history row stores the provider's name alone and its registry metric
    // is resolved after the page is read: a registry id there would match
    // nothing, so it is refused rather than answered as an empty list.
    for (const metric of ["exchange.cash-balance", "unknown"]) {
      const refused = await call(
        `/api/v2/balances/history?account=sbi-vc-trade:metric-filter&metric=${metric}`,
      );
      expect(refused.status).toBe(400);
      expect(await refused.json()).toMatchObject({ error: "invalid_metric", refs: ["metric"] });
    }
    const history = (await (
      await call(
        "/api/v2/balances/history?account=sbi-vc-trade:metric-filter&metric=cash_balance&detail=full",
      )
    ).json()) as { items: { row: { metric: string } }[] };
    expect(history.items.map((item) => item.row.metric)).toEqual(["cash_balance"]);
  });

  it("states the decimal-v1 basis each observation's value rests on, never a blanket agreement", async () => {
    // `basis` is how the observation's own representations normalized
    // (docs/normalized-decimals.md): both valid and equal is `agreement`, one
    // valid representation alone is `minor_units` or `decimal_text`. A
    // currency with no known exponent has no valid minor-unit reading.
    const run = await seedRun({ count: 1, source: "other-test", dataset: "basis-fixture" });
    const parse = await parseRun(run.artifacts[0].id, "v2-basis-fixture");
    await env.DB.prepare(
      `INSERT INTO balance_observations
         (parse_run_id,source_account,metric,instrument,amount_minor,amount_text,as_of,raw_locator,extra_json)
       VALUES (?1,'v2-basis-account','basis-a','JPY','1200',NULL,'2026-09-07','basis:a','{}'),
              (?1,'v2-basis-account','basis-b','JPY',NULL,'1300','2026-09-07','basis:b','{}'),
              (?1,'v2-basis-account','basis-c','JPY','1400','1400','2026-09-07','basis:c','{}'),
              (?1,'v2-basis-account','basis-d','XTS','1500','15.00','2026-09-07','basis:d','{}'),
              (?1,'v2-basis-account','basis-e','USD','1500','15.00','2026-09-07','basis:e','{}'),
              (?1,'v2-basis-account','basis-f','JPY',NULL,'n/a','2026-09-07','basis:f','{}')`,
    )
      .bind(parse)
      .run();
    expect((await build()).status).toBe("complete");
    const expected = {
      "basis-a": "minor_units",
      "basis-b": "decimal_text",
      "basis-c": "agreement",
      "basis-d": "decimal_text",
      // Both representations of 15.00 agree. The stored value drops the
      // trailing zeros, and so does the projected one, so the page serves it.
      "basis-e": "agreement",
      // Neither representation is valid: not exact, so no basis.
      "basis-f": "none",
    };
    type BasisItem = {
      row: { metric: string; normalized: Record<string, unknown> };
      quantity: { normalized: Record<string, unknown> };
    };
    const bases = (items: BasisItem[]) =>
      Object.fromEntries(
        items.map((item) => {
          // The quantity and the evidence row of one item never disagree.
          expect(item.quantity.normalized).toEqual(item.row.normalized);
          return [item.row.metric, item.quantity.normalized.basis];
        }),
      );
    const latest = (await (
      await call("/api/v2/balances/latest?account=v2-basis-account&detail=full")
    ).json()) as { items: BasisItem[] };
    expect(validApiResponse("/api/v2/balances/latest", latest)).toBe(true);
    expect(bases(latest.items)).toEqual(expected);
    const history = (await (
      await call("/api/v2/balances/history?account=v2-basis-account&detail=full")
    ).json()) as { items: BasisItem[] };
    expect(validApiResponse("/api/v2/balances/history", history)).toBe(true);
    expect(bases(history.items)).toEqual(expected);
    const quantity = (metric: string) =>
      latest.items.find((item) => item.row.metric === metric)?.quantity.normalized;
    expect(quantity("basis-e")).toMatchObject({ status: "exact", coefficient: "15", scale: 0 });
    expect(quantity("basis-f")).toMatchObject({ status: "unparsed", coefficient: null });
  });

  it("refuses a latest page whose projected value is not its observation's stored value", async () => {
    // The projection stores the value but not its basis, so the route reads
    // the basis from the observation's stored decimal. A projected value that
    // differs from that row is refused, never labelled with a basis recorded
    // for another value. Only a damaged snapshot can get here, so this
    // synthetic store lifts the sealed-row guard for the length of the test
    // and puts it back afterwards.
    const run = await seedRun({ count: 1, source: "other-test", dataset: "mismatch-fixture" });
    const parse = await parseRun(run.artifacts[0].id, "v2-mismatch-fixture");
    await env.DB.prepare(
      `INSERT INTO balance_observations
         (parse_run_id,source_account,metric,instrument,amount_minor,amount_text,as_of,raw_locator,extra_json)
       VALUES (?1,'v2-mismatch-account','mismatch-a','JPY','1600','1600','2026-09-07','mismatch:a','{}')`,
    )
      .bind(parse)
      .run();
    expect((await build()).status).toBe("complete");
    const path = "/api/v2/balances/latest?account=v2-mismatch-account";
    expect((await call(path)).status).toBe(200);
    const guard = await env.READ.prepare(
      "SELECT sql FROM sqlite_master WHERE type='trigger' AND name='current_balance_projection_sealed_no_update'",
    ).first<{ sql: string }>();
    expect(guard).not.toBeNull();
    await env.READ.prepare("DROP TRIGGER current_balance_projection_sealed_no_update").run();
    const damage = (coefficient: string) =>
      env.READ.prepare(
        "UPDATE current_balance_projection SET quantity_coefficient=?1 WHERE metric='mismatch-a'",
      )
        .bind(coefficient)
        .run();
    try {
      await damage("1601");
      // The Worker answers any unreadable store this way (docs/agent-api.md);
      // the exception text and the value never reach the client.
      const refused = await call(path);
      expect(refused.status).toBe(503);
      const text = await refused.text();
      expect(JSON.parse(text)).toMatchObject({ error: "catalogue_read_failed" });
      expect(text).not.toContain("projection_decimal_mismatch");
      expect(text).not.toContain("1601");
    } finally {
      await damage("1600");
      await env.READ.prepare(guard!.sql).run();
    }
    expect((await call(path)).status).toBe(200);
  });

  it("serves the v1 list from the projection with exactly the rows it serves today", async () => {
    const run = await seedRun({ count: 1, source: "other-test", dataset: "parity-fixture" });
    const parse = await parseRun(run.artifacts[0].id, "v2-parity-fixture");
    await seedBalances(parse, "v2-parity-account", 40, "parity");
    expect((await build()).status).toBe("complete");
    const base = "/api/balances?source=other-test&account=v2-parity-account&detail=full";
    const legacy = (await (await call(base, { read: false })).json()) as {
      latest: unknown[];
    };
    const viaProjection = (await (await call(base, { retired: "0" })).json()) as typeof legacy;
    expect(viaProjection.latest).toEqual(legacy.latest);
    // Independently of the comparison: the expected set is the 40 rows.
    expect(legacy.latest).toHaveLength(40);
    expect(validApiResponse("/api/balances", viaProjection)).toBe(true);
  });

  it("reads a page through the projection order index, not a re-grouping scan", async () => {
    const query = projectionPageSql("a".repeat(64), { account: "v2-parity-account" }, 100, -1);
    const plan = await env.READ.prepare(`EXPLAIN QUERY PLAN ${query.sql}`)
      .bind(...query.args)
      .all<{ detail: string }>();
    const detail = plan.results.map((row) => row.detail).join(" | ");
    expect(detail).toContain("current_balance_projection_order");
    // A page is a keyed range scan: no re-ranking, no grouping, no temporary
    // sort of the whole candidate set on every request.
    expect(detail).not.toContain("SCAN current_balance_projection");
    expect(detail).not.toMatch(/USE TEMP B-TREE FOR ORDER BY/u);
  });
});
