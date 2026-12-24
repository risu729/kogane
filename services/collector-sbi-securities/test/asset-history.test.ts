import { afterEach, expect, mock, setSystemTime, test } from "bun:test";
import { readFileSync } from "node:fs";
import { collectMainSiteArtifacts, fetchAssetHistory } from "../src/main-site";
import type { MailboxWalk } from "../src/mailbox";
import { safeFailureCode, sbiRunPlan } from "../src/shared-run";
import type { Artifact } from "../src/types";
import { assetHistoryError } from "../../../packages/parsers/src/parsers/sbi-asset-history-schema";
import { assetHistoryArtifacts, assetHistoryInventoryComplete } from "../src/asset-history";
import { pagedIncomeBundle } from "../../../packages/parsers/test/fixtures/sbi-income.ts";

const fixture = JSON.parse(
  readFileSync(
    new URL(
      "../../../tests/fixtures/observation-pipeline/sbi-parser-boundaries/account-assets-history.json",
      import.meta.url,
    ),
    "utf8",
  ),
) as unknown;
const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
  setSystemTime();
});

test("the observed all-period request has no guessed window, body or CSRF header", async () => {
  const fetchMock = mock(async (input: RequestInfo | URL, init?: RequestInit) => {
    expect(String(input)).toBe("https://site.invalid/account/api/assets/valuations");
    expect(init?.body).toBeUndefined();
    const headers = new Headers(init?.headers);
    expect(headers.has("x-csrf-token")).toBe(false);
    expect(headers.get("referer")).toBe("https://site.invalid/account/assets");
    expect(headers.get("cookie")).toBe("synthetic=fixture");
    return Response.json(fixture);
  });
  globalThis.fetch = fetchMock as unknown as typeof fetch;
  expect(
    await fetchAssetHistory({
      assetsUrl: "https://site.invalid/account/assets",
      cookies: [
        {
          name: "synthetic",
          value: "fixture",
          domain: "site.invalid",
          path: "/",
          hostOnly: true,
          secure: true,
        },
      ],
    }),
  ).toEqual(fixture);
  expect(fetchMock).toHaveBeenCalledTimes(1);
});

test("unknown payload fields fail before storage and retain only a closed safe code", async () => {
  globalThis.fetch = mock(async () =>
    Response.json({ leakedToken: "synthetic" }),
  ) as unknown as typeof fetch;
  await expect(
    fetchAssetHistory({ assetsUrl: "https://site.invalid/account/assets", cookies: [] }),
  ).rejects.toThrow("sbi_asset_history_schema");
  expect(
    safeFailureCode(
      assetHistoryError("sbi_asset_history_schema", {
        cause: new Error("synthetic-private-message"),
      }),
    ),
  ).toBe("sbi_asset_history_schema");
});

for (const kind of [
  "valid",
  "precision",
  "duplicate",
  "escaped-duplicate",
  "nested-duplicate",
  "malformed-exponent",
  "malformed-decimal",
] as const)
  test(`capture preserves eligible raw only; case=${kind}`, async () => {
    const original = JSON.stringify(fixture);
    const historyText = {
      valid: original,
      precision: original.replace('"profitLoss":10', '"profitLoss":0.99999999999999999'),
      duplicate: '{"balances":{"accessToken":"SYNTHETIC_SENTINEL"},' + original.slice(1),
      "escaped-duplicate":
        '{"balanc\\u0065s":{"accessToken":"SYNTHETIC_SENTINEL"},' + original.slice(1),
      "nested-duplicate": original.replace(
        '"valuation":10',
        '"valuation":{"accessToken":"SYNTHETIC_SENTINEL"},"valuation":10',
      ),
      "malformed-exponent": original.replace('"profitLoss":10', '"profitLoss":10e0e0'),
      "malformed-decimal": original.replace('"profitLoss":10', '"profitLoss":10.0.0'),
    }[kind];
    const inexact = kind === "precision";
    const unsafe = kind !== "valid" && !inexact;
    const codes: string[] = [];
    const header = Buffer.alloc(70, " ");
    header.write("F1132", 34);
    header.write("000000", 45);
    const responses = [
      new Response(Buffer.concat([header, Buffer.from("SYNTHETIC_LINK")])),
      new Response('<form action="/switch"><input name="synthetic" value="fixture"></form>'),
      new Response(null, { status: 302, headers: { location: "https://site.invalid/sso" } }),
      new Response(null, { status: 302, headers: { location: "/account/assets" } }),
      new Response("<html></html>"),
      Response.json({}),
      new Response(historyText),
      new Response(Buffer.concat([header, Buffer.from("SYNTHETIC_LINK")])),
      new Response("synthetic failure", { status: 503 }),
    ];
    const fetchMock = mock(async (input: RequestInfo | URL) => {
      if (/\/account\/api\/assets\/(?:dividends|profit-loss)/u.test(String(input)))
        return new Response("synthetic income sibling failure", { status: 503 });
      const response = responses.shift();
      if (response === undefined) throw new Error("unexpected synthetic request");
      return response;
    });
    globalThis.fetch = fetchMock as unknown as typeof fetch;
    const retained: Artifact[] = [];
    await expect(
      collectMainSiteArtifacts({
        onIncomeHistoryError: () => {},
        session: {
          sessionId: "synthetic",
          branchCode: "001",
          accountNumber: "1234567",
          accountHash: "synthetic",
          mtsBaseUrl: "https://mts.invalid",
        },
        mainSiteBaseUrl: "https://main.invalid",
        onArtifact: (a) => retained.push(a),
        onAssetHistoryError: (error) => codes.push(safeFailureCode(error)),
      }),
    ).rejects.toThrow("sbi_cash_history_fetch_failed");
    expect(retained.map((a) => a.dataset)).toEqual(
      unsafe
        ? ["account-assets-current"]
        : inexact
          ? ["account-assets-current", "account-assets-history-source"]
          : [
              "account-assets-current",
              "account-assets-history-source",
              "account-assets-history-inventory",
              "account-assets-history",
            ],
    );
    expect(codes).toEqual(
      unsafe ? ["sbi_asset_history_schema"] : inexact ? ["sbi_asset_history_money"] : [],
    );
    if (!unsafe) expect(retained[1]!.bytes).toEqual(new TextEncoder().encode(historyText));
    const plan = await sbiRunPlan({
      runId: "weekly-synthetic-partial",
      producerVersion: "synthetic-v1",
      attemptId: "attempt-weekly",
      startedAt: "2099-01-10T01:00:00Z",
      completedAt: "2099-01-10T01:01:00Z",
      scope: "domestic",
      status: "partial",
      artifacts: retained,
      failures: [
        ...codes.map((code) => ({ scope: "domestic" as const, code })),
        { scope: "domestic", code: "provider_http_failed" },
      ],
    });
    expect(plan.run.providerOutcome).toBe("partial");
    expect(plan.run.units[0]?.coverageStatus).toBe("partial");
    expect(plan.run.safeErrorCode).toBe(codes[0] ?? "provider_http_failed");
    expect(plan.artifacts.some((a) => a.artifactKey === "account-assets-history-2099.json")).toBe(
      kind === "valid",
    );
    expect(responses).toHaveLength(0);
  });

test("year shards keep exact source bytes and an exhaustive hash inventory; missing or altered shards stay partial", async () => {
  const body = structuredClone(fixture);
  const bytes = new TextEncoder().encode(JSON.stringify(body, null, 2));
  const source: Artifact = {
    artifactKey: "account-assets-history-source.json",
    dataset: "account-assets-history-source",
    mediaType: "application/json",
    role: "provider_response",
    body,
    bytes,
  };
  const derived = await assetHistoryArtifacts({
    body,
    bytes,
    capturedAt: "2020-01-01T00:00:00.000Z",
  });
  const artifacts = [source, ...derived];
  expect(await assetHistoryInventoryComplete(artifacts)).toBe(true);
  expect(await assetHistoryInventoryComplete([source, derived[0]!])).toBe(false);
  const corrupted = structuredClone(artifacts);
  corrupted[2]!.body = {};
  expect(await assetHistoryInventoryComplete(corrupted)).toBe(false);
  const plan = await sbiRunPlan({
    runId: "weekly-inventory",
    producerVersion: "synthetic-v1",
    attemptId: "attempt-inventory",
    startedAt: "2020-01-01T00:00:00Z",
    completedAt: "2020-01-01T00:01:00Z",
    scope: "domestic",
    status: "success",
    artifacts,
    failures: [],
  });
  const raw = plan.artifacts.find((a) => a.artifactKey === source.artifactKey)!;
  expect(raw.role).toBe("provider_response");
  expect(raw.body).toEqual({ kind: "bytes", bytes });
  expect(plan.run.transformations.map((t) => t.inputArtifactKeys)).toEqual([
    [source.artifactKey!],
    [source.artifactKey!, "account-assets-history-inventory.json"],
  ]);
  const partial = await sbiRunPlan({
    runId: "weekly-inventory-missing",
    producerVersion: "synthetic-v1",
    attemptId: "attempt-missing",
    startedAt: "2020-01-01T00:00:00Z",
    completedAt: "2020-01-01T00:01:00Z",
    scope: "domestic",
    status: "success",
    artifacts: [source, derived[0]!],
    failures: [],
  });
  expect(partial.run.providerOutcome).toBe("partial");
  expect(partial.run.safeErrorCode).toBe("sbi_asset_history_shard_inventory");
  expect(partial.run.units.find((unit) => unit.unitKey === "weekly-assets")!.coverageStatus).toBe(
    "partial",
  );
  expect(partial.run.units.find((unit) => unit.unitKey === "domestic")!.coverageStatus).toBe(
    "complete",
  );
});

test("supplement transport failures retain their cash and income kinds through main-site callbacks", async () => {
  const header = Buffer.alloc(70, " ");
  header.write("F1132", 34);
  header.write("000000", 45);
  const responses = [
    new Response(Buffer.concat([header, Buffer.from("SYNTHETIC_LINK")])),
    new Response('<form action="/switch"><input name="synthetic" value="fixture"></form>'),
    new Response(null, { status: 302, headers: { location: "https://site.invalid/sso" } }),
    new Response(null, { status: 302, headers: { location: "/account/assets" } }),
    new Response("<html></html>"),
    Response.json({}),
  ];
  globalThis.fetch = mock(
    async () => responses.shift() ?? new Response(null, { status: 503 }),
  ) as unknown as typeof fetch;
  const failures: string[] = [];
  const result = await collectMainSiteArtifacts({
    session: {
      sessionId: "synthetic",
      branchCode: "001",
      accountNumber: "1234567",
      accountHash: "synthetic",
      mtsBaseUrl: "https://mts.invalid",
    },
    mainSiteBaseUrl: "https://main.invalid",
    from: "2026-01-01",
    to: "2026-01-01",
    onAssetHistoryError: () => failures.push("weekly"),
    onIncomeHistoryError: (_, kind) => failures.push(`income-${kind}`),
    onCashHistoryError: (_, kind) => failures.push(`cash-${kind}`),
    onHistoryError: () => failures.push("core-history"),
    // The worker persists financial evidence before executing this separate archive.
    deferMailbox: () => {},
  });
  expect(result.map((artifact) => artifact.dataset)).toEqual(["account-assets-current"]);
  expect(failures).toEqual([
    "weekly",
    "income-income",
    "income-gains",
    "cash-yen",
    "cash-foreign",
    "core-history",
  ]);
});

test("the main-site walk sends the next row offset and seals a dividend history over 30 rows", async () => {
  const header = Buffer.alloc(70, " ");
  header.write("F1132", 34);
  header.write("000000", 45);
  const signIn = [
    new Response(Buffer.concat([header, Buffer.from("SYNTHETIC_LINK")])),
    new Response('<form action="/switch"><input name="synthetic" value="fixture"></form>'),
    new Response(null, { status: 302, headers: { location: "https://site.invalid/sso" } }),
    new Response(null, { status: 302, headers: { location: "/account/assets" } }),
    new Response("<html></html>"),
    Response.json({}),
  ];
  const bundle = pagedIncomeBundle();
  setSystemTime(new Date(`${bundle.requestedRange.to}T00:00:00Z`));
  const pages: Record<string, string> = { "1": bundle.rowsText, "31": bundle.nextRowsTexts![0]! };
  const offsets: (string | null)[] = [];
  globalThis.fetch = mock(async (input: RequestInfo | URL) => {
    const next = signIn.shift();
    if (next !== undefined) return next;
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.pathname === "/account/api/assets/dividends/category/summary")
      return new Response(bundle.summaryText);
    if (url.pathname !== "/account/api/assets/dividends")
      return new Response(null, { status: 503 });
    const offset = url.searchParams.get("offset");
    offsets.push(offset);
    return new Response(pages[offset ?? ""] ?? null);
  }) as unknown as typeof fetch;
  const failures: string[] = [];
  const result = await collectMainSiteArtifacts({
    session: {
      sessionId: "synthetic",
      branchCode: "001",
      accountNumber: "1234567",
      accountHash: "synthetic",
      mtsBaseUrl: "https://mts.invalid",
    },
    mainSiteBaseUrl: "https://main.invalid",
    from: "2026-01-01",
    to: "2026-01-01",
    onAssetHistoryError: () => {},
    onIncomeHistoryError: (_, kind) => failures.push(kind),
    onCashHistoryError: () => {},
    onHistoryError: () => {},
    deferMailbox: () => {},
  });
  expect(offsets).toEqual(["1", "31"]);
  expect(failures).toEqual(["gains"]);
  expect(result.find((artifact) => artifact.dataset === "income-payments")?.body).toMatchObject({
    schemaVersion: bundle.schemaVersion,
    nextRowsTexts: bundle.nextRowsTexts,
  });
});

test("the deferred mailbox signs in to the classic site and opens the report link on its host", async () => {
  const header = Buffer.alloc(70, " ");
  header.write("F1132", 34);
  header.write("000000", 45);
  let etGateCalls = 0;
  const mailbox: Array<{ url: string; cookie: string | null }> = [];
  globalThis.fetch = mock(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.origin === "https://mts.invalid")
      return new Response(Buffer.concat([header, Buffer.from("SYNTHETIC_LINK")]));
    if (url.origin === "https://main.invalid" && url.pathname === "/ETGate/") {
      etGateCalls += 1;
      // The first sign-in is the assets session; later ones are classic sign-ins.
      return etGateCalls === 1
        ? new Response('<form action="/switch"><input name="synthetic" value="fixture"></form>')
        : new Response(null, {
            status: 302,
            headers: { location: "https://site2.sbisec.co.jp/ETGate/" },
          });
    }
    if (url.href === "https://main.invalid/switch")
      return new Response(null, { status: 302, headers: { location: "https://site.invalid/sso" } });
    if (url.href === "https://site.invalid/sso")
      return new Response(null, { status: 302, headers: { location: "/account/assets" } });
    if (url.href === "https://site.invalid/account/assets")
      return new Response("<html></html>", {
        headers: { "set-cookie": "assets=synthetic-other; Path=/; Secure" },
      });
    if (url.pathname === "/account/api/assets/valuations/current") return Response.json({});
    if (url.href === "https://site2.sbisec.co.jp/ETGate/")
      return new Response("<html></html>", {
        headers: { "set-cookie": "classic=synthetic; Domain=sbisec.co.jp; Path=/; Secure" },
      });
    if (url.searchParams.get("sw_page") === "Edeliv") {
      mailbox.push({ url: url.href, cookie: new Headers(init?.headers).get("cookie") });
      return new Response(null, { status: 503 });
    }
    return new Response(null, { status: 503 });
  }) as unknown as typeof fetch;
  let collect: ((walk: MailboxWalk) => Promise<void>) | undefined;
  const mailboxErrors: string[] = [];
  await collectMainSiteArtifacts({
    session: {
      sessionId: "synthetic",
      branchCode: "001",
      accountNumber: "1234567",
      accountHash: "synthetic",
      mtsBaseUrl: "https://mts.invalid",
    },
    mainSiteBaseUrl: "https://main.invalid",
    from: "2026-01-01",
    to: "2026-01-01",
    onAssetHistoryError: () => {},
    onIncomeHistoryError: () => {},
    onCashHistoryError: () => {},
    onHistoryError: () => {},
    onMailboxError: (error) => mailboxErrors.push(error.code),
    mailboxDeadline: Date.now() + 60_000,
    deferMailbox: (run) => {
      collect = run;
    },
  });
  const before = etGateCalls;
  await collect!({ since: null, startIdentity: null });
  expect(etGateCalls).toBe(before + 1);
  expect(mailbox).toEqual([
    {
      url: "https://site2.sbisec.co.jp/ETGate/?_ControlID=WPLETsmR001Control&_DataStoreID=DSWPLETsmR001Control&sw_page=Edeliv&cat1=home&cat2=none&getFlg=on",
      cookie: "classic=synthetic",
    },
  ]);
  expect(mailboxErrors).toEqual(["sbi_mailbox_transport_failed"]);
});
