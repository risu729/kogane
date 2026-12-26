import { readFileSync } from "node:fs";
import { readTerminal } from "../../../packages/collection/src/index";
import { scheduledResult } from "../../../packages/collection/src/schedule-result";
import { describe, expect, setSystemTime, spyOn, test } from "bun:test";
import { collectSonyBank } from "../src/sony-bank";
import { failure, SonyBankDiagnostics } from "../src/diagnostics";
import { alarmCollection, runSharedCollection, type ReadWindow } from "../src/worker";
import { FakeR2Bucket } from "../../../packages/collection/test/fake-bucket";
import { artifactDataset } from "../../../packages/application/src/collection/descriptors";

const runId = "123e4567-e89b-42d3-a456-426614174000";
const privateValue = "synthetic-private-financial-value";
function csvBytes(currency: string, count: number): Uint8Array<ArrayBuffer> {
  const header =
    "取引日,摘要,参考情報,通貨,預入額,引出額,差引残高" + (currency === "JPY" ? "" : ",為替レート");
  return new TextEncoder().encode(
    header +
      "\r\n" +
      Array.from(
        { length: count },
        () =>
          '2099/01/01,"synthetic, reference\ncontinued",,' +
          currency +
          ",1,,1" +
          (currency === "JPY" ? "" : ",1"),
      ).join("\r\n") +
      "\r\n",
  );
}

const HISTORY_PATH = "/custom-web00/eaba/cust-web/ordinary-deposit-transaction-histories";
const HISTORY_PAGER_PATH =
  "/custom-web00/eaba/cust-web/ordinary-deposit-transaction-histories-pager";

function walletMonth(value: string, selected: boolean): string {
  return `<option value="${value}"${selected ? ' selected="selected"' : ""}>${value}</option>`;
}

function provider(
  total: number,
  csvStatus = 200,
  invalidHistory = false,
  shape?: {
    currencyTotals?: Readonly<Record<string, number>>;
    secondPage?: "changed-total" | "short";
    csvBody?: Uint8Array<ArrayBuffer>;
    csvMediaType?: string;
    retainedOnlyShortCsv?: boolean;
    /** The WALLET month options of the n-th statement page, first page 0. */
    walletOptions?: (page: number) => string;
  },
) {
  const csvCurrencies: string[] = [];
  let walletPages = 0;
  const requests: string[] = [];
  const historyRequests: { path: string; body: Record<string, unknown> }[] = [];
  const historyPages: { currency: string; countCnt: number; rows: number }[] = [];
  const fetcher = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const path = new URL(String(input)).pathname;
    requests.push(path);
    if (path.endsWith("/input/"))
      return new Response("", { headers: { "set-cookie": `FSID=${privateValue}` } });
    if (path.endsWith("revision.json")) return new Response("1");
    if (path.endsWith("csrf-token/get"))
      return Response.json({}, { headers: { "bff-csrf": privateValue } });
    if (path.endsWith("to-customers/login"))
      return Response.json({ accountInfo: [{ privateValue }] });
    if (path.endsWith("gross-balance/acq")) return Response.json({ privateValue });
    if (path.includes("ordinary-deposit-transaction-histories")) {
      const body = JSON.parse(String(init?.body));
      historyRequests.push({ path, body });
      const currency = body.currencyCd || body.currencyCdInq;
      const declared = shape?.currencyTotals?.[currency] ?? (currency === "JPY" ? total : 0);
      if (path.endsWith("csv/load")) {
        csvCurrencies.push(currency);
        if (csvStatus === 0) throw new Error(privateValue);
        return csvStatus === 200
          ? new Response(
              shape?.csvBody ??
                csvBytes(
                  currency,
                  shape?.retainedOnlyShortCsv && body.inquiryStrtdtCat === undefined
                    ? declared - 1
                    : declared,
                ),
              {
                headers: { "content-type": shape?.csvMediaType ?? "text/csv" },
              },
            )
          : Response.json({ errors: [{ code: privateValue }] }, { status: csvStatus });
      }
      const start = Number(body.acquisitionStrtCnt);
      const secondPage = currency === "JPY" && start > 1 ? shape?.secondPage : undefined;
      let count = declared;
      let rows = Math.min(3, Math.max(0, declared - start + 1));
      if (secondPage === "changed-total") {
        count = declared + 1;
        rows = Math.min(3, Math.max(0, count - start + 1));
      } else if (secondPage === "short") {
        rows = 0;
      }
      const countCnt = invalidHistory ? -1 : count;
      historyPages.push({ currency, countCnt, rows });
      return Response.json({
        countCnt,
        transactionHistInfo: Array.from({ length: rows }, () => ({ privateValue })),
      });
    }
    if (path.endsWith("debit-sso/login-usage-dtl-inq"))
      return Response.json({ debitSsoBinDat: privateValue });
    if (path.endsWith("vcfb02001"))
      return new Response(
        `<form name="tisdcform" action="/statement;jsessionid=${privateValue}"><input name="r01" value="${privateValue}"><input name="cc" value="${privateValue}"></form>`,
      );
    if (path.startsWith("/statement"))
      return new Response(
        `<form name="nablarch_form3"><select name="W131301.referenceDate"><option disabled="disabled">Choose</option>${(shape?.walletOptions ?? (() => walletMonth("20260930", true)))(walletPages++)}</select><input type="hidden" name="session" value="${privateValue}"></form><script>var actions={"nablarch_form3_2":{"action":"/statement/2"}};</script>`,
      );
    throw new Error(`unexpected request ${privateValue}`);
  };
  return { fetcher, csvCurrencies, requests, historyPages, historyRequests };
}

function collect(mock: ReturnType<typeof provider>) {
  return collectSonyBank({
    credential: { branchNum: "001", accountNum: "1234567", loginPwd: privateValue },
    from: "2026-09-01",
    to: "2026-09-05",
    runId,
    fetcher: mock.fetcher,
  });
}

async function capture<T>(task: () => Promise<T>, throwing = false) {
  const records: Record<string, unknown>[] = [];
  const logger = (value: unknown) => {
    if (throwing) throw new Error(privateValue);
    records.push(JSON.parse(String(value)));
  };
  const spies = [
    spyOn(console, "log").mockImplementation(logger),
    spyOn(console, "error").mockImplementation(logger),
  ];
  try {
    return { value: await task(), records };
  } finally {
    spies.forEach((spy) => spy.mockRestore());
  }
}

/** The collector manifest a terminal lists, read back from the bucket. */
function storedManifest(
  data: FakeR2Bucket,
  terminal: { artifacts: { artifactKey: string; storageRef: { key: string } }[] },
) {
  const entry = terminal.artifacts.find((artifact) => artifact.artifactKey === "manifest.json");
  if (entry === undefined) throw new Error("manifest missing");
  return JSON.parse(new TextDecoder().decode(data.entries.get(entry.storageRef.key)!.bytes));
}

/** The core run's terminal: the one that names the run the result reports. */
function coreTerminal(data: FakeR2Bucket, terminalKey: string) {
  return JSON.parse(new TextDecoder().decode(data.entries.get(terminalKey)!.bytes));
}

async function expectSecondPageRefused(secondPage: "changed-total" | "short") {
  const mock = provider(4, 200, false, { secondPage });
  const { value, records } = await capture(async () => {
    try {
      await collect(mock);
    } catch (error) {
      return failure("collect", error);
    }
    throw new Error("expected failure");
  });
  expect(value.errorType).toBe("SonyBankError");
  expect(value.diagnostics?.reason).toBe(
    secondPage === "short"
      ? "history_pagination_length_mismatch"
      : "history_pagination_total_changed",
  );
  expect(value.diagnostics?.stage).toBe("history");
  expect(mock.csvCurrencies).toEqual([]);
  expect(
    mock.requests.filter((path) => path.includes("ordinary-deposit-transaction-histories")),
  ).toEqual([HISTORY_PATH, HISTORY_PAGER_PATH]);
  expect(
    mock.requests.some(
      (path) =>
        path.includes("debit-sso") || path.includes("vcfb") || path.startsWith("/statement"),
    ),
  ).toBe(false);
  expect(mock.requests).toHaveLength(9);
  expect(records).toContainEqual(
    expect.objectContaining({
      phase: "collection",
      providerOperation: "EABA0600S1fE10",
      outcome: "completed",
      currency: "JPY",
      page: 1,
      rowCount: 3,
      transactionCount: 4,
    }),
  );
  expect(
    records.some(
      (record) => record.providerOperation === "EABA0600S1fE12" || record.stage === "history-csv",
    ),
  ).toBe(false);
  expect(
    records.some(
      (record) =>
        record.providerOperation === "EABA0600S1fE11" &&
        record.phase === "collection" &&
        record.outcome === "completed",
    ),
  ).toBe(false);
  expect(JSON.stringify(records)).not.toContain(privateValue);
  expect(JSON.stringify(value)).not.toContain(privateValue);
  expect(JSON.stringify(records)).not.toContain("1234567");
  return mock;
}

describe("Sony history CSV follows the official empty-history guard", () => {
  test("zero JPY preserves official JSON and WALLET while skipping all empty CSVs", async () => {
    const mock = provider(0);
    const { value, records } = await capture(() => collect(mock));
    expect(mock.csvCurrencies).toEqual([]);
    expect(value.transactionCount).toBe(0);
    expect(value.artifacts.some((artifact) => artifact.dataset === "yen-history-csv")).toBe(false);
    expect(
      JSON.parse(
        String(
          value.artifacts.find((artifact) => artifact.dataset === "yen-history-page-0001")?.body,
        ),
      ),
    ).toEqual({ countCnt: 0, transactionHistInfo: [] });
    expect(value.artifacts.some((artifact) => artifact.dataset === "wallet-history-202609")).toBe(
      true,
    );
    expect(records).toContainEqual(
      expect.objectContaining({
        runId,
        stage: "history-csv",
        currency: "JPY",
        outcome: "skipped",
        reason: "zero_transactions",
        transactionCount: 0,
      }),
    );
    expect(records.every((record) => record.runId === runId)).toBe(true);
    expect(JSON.stringify(records)).not.toContain(privateValue);
    expect(JSON.stringify(records)).not.toContain("1234567");
    expect(JSON.stringify(records)).not.toContain("https://");
  });

  test("positive JPY retains exact CSV bytes and logs validated page counts", async () => {
    const mock = provider(4);
    const { value, records } = await capture(() => collect(mock));
    expect(mock.csvCurrencies).toEqual(["JPY"]);
    expect(value.transactionCount).toBe(4);
    expect(
      new Uint8Array(
        value.artifacts.find((artifact) => artifact.dataset === "yen-history-csv")!
          .body as ArrayBuffer,
      ),
    ).toEqual(csvBytes("JPY", 4));
    expect(records).toContainEqual(
      expect.objectContaining({
        providerOperation: "EABA0600S1fE11",
        currency: "JPY",
        page: 2,
        rowCount: 1,
        transactionCount: 4,
      }),
    );
    expect(records).toContainEqual(
      expect.objectContaining({
        phase: "request",
        providerOperation: "EABA0600S1fE12",
        currency: "JPY",
        httpStatus: 200,
        durationMs: expect.any(Number),
      }),
    );
    expect(JSON.stringify(records)).not.toContain(privateValue);
  });

  test("positive-history CSV 500 remains a failure and records count before the failed request", async () => {
    const { value, records } = await capture(async () => {
      try {
        await collect(provider(1, 500));
      } catch (error) {
        return failure("collect", error);
      }
      throw new Error("expected failure");
    });
    expect(value.diagnostics).toMatchObject({
      stage: "history-csv",
      currency: "JPY",
      httpStatus: 500,
    });
    const validated = records.findIndex(
      (record) => record.stage === "history" && record.transactionCount === 1,
    );
    const failed = records.findIndex(
      (record) => record.stage === "history-csv" && record.httpStatus === 500,
    );
    expect(validated).toBeGreaterThanOrEqual(0);
    expect(failed).toBeGreaterThan(validated);
    expect(JSON.stringify(records)).not.toContain(privateValue);
  });

  test("malformed zero-history metadata fails rather than silently skipping CSV", async () => {
    const mock = provider(0, 200, true);
    const { value } = await capture(async () => {
      try {
        await collect(mock);
      } catch (error) {
        return failure("collect", error);
      }
      throw new Error("expected failure");
    });
    expect(value.diagnostics?.stage).toBe("history");
    expect(mock.csvCurrencies).toEqual([]);
  });

  test("a second page that changes the total refuses before CSV and stops within two pages", async () => {
    const mock = await expectSecondPageRefused("changed-total");
    expect(mock.historyPages).toEqual([
      { currency: "JPY", countCnt: 4, rows: 3 },
      { currency: "JPY", countCnt: 5, rows: 2 },
    ]);
  });

  test("a short second page refuses before CSV and stops within two pages", async () => {
    const mock = await expectSecondPageRefused("short");
    expect(mock.historyPages).toEqual([
      { currency: "JPY", countCnt: 4, rows: 3 },
      { currency: "JPY", countCnt: 4, rows: 0 },
    ]);
  });

  test("empty JPY with one positive foreign currency requests only that CSV and keeps its bytes", async () => {
    const mock = provider(0, 200, false, { currencyTotals: { USD: 4 } });
    const { value, records } = await capture(() => collect(mock));
    expect(mock.csvCurrencies).toEqual(["USD"]);
    expect(mock.requests.filter((path) => path.endsWith("csv/load"))).toHaveLength(1);
    expect(mock.historyPages.filter((page) => page.currency === "JPY")).toEqual([
      { currency: "JPY", countCnt: 0, rows: 0 },
    ]);
    expect(mock.historyPages.filter((page) => page.currency === "USD")).toEqual([
      { currency: "USD", countCnt: 4, rows: 3 },
      { currency: "USD", countCnt: 4, rows: 1 },
    ]);
    expect(mock.historyPages.filter((page) => page.currency === "EUR")).toEqual([
      { currency: "EUR", countCnt: 0, rows: 0 },
    ]);
    const pagesByCurrency = new Map<string, number>();
    for (const page of mock.historyPages)
      pagesByCurrency.set(page.currency, (pagesByCurrency.get(page.currency) ?? 0) + 1);
    expect(pagesByCurrency.get("JPY")).toBe(1);
    expect(pagesByCurrency.get("USD")).toBe(2);
    expect([...pagesByCurrency.values()].every((count) => count <= 2)).toBe(true);
    expect(value.transactionCount).toBe(0);
    expect(value.artifacts.some((artifact) => artifact.dataset === "yen-history-csv")).toBe(false);
    expect(
      value.artifacts
        .filter((artifact) => artifact.dataset.endsWith("-csv"))
        .map((artifact) => artifact.dataset),
    ).toEqual(["foreign-history-usd-csv"]);
    expect(
      new Uint8Array(
        value.artifacts.find((artifact) => artifact.dataset === "foreign-history-usd-csv")!
          .body as ArrayBuffer,
      ),
    ).toEqual(csvBytes("USD", 4));
    expect(
      JSON.parse(
        String(
          value.artifacts.find((artifact) => artifact.dataset === "yen-history-page-0001")?.body,
        ),
      ),
    ).toEqual({ countCnt: 0, transactionHistInfo: [] });
    const summary = JSON.parse(
      String(value.artifacts.find((artifact) => artifact.dataset === "collection-summary")?.body),
    );
    expect(summary.transactionCount).toBe(0);
    expect(summary.foreignTransactionCount).toBe(4);
    expect(records).toContainEqual(
      expect.objectContaining({
        stage: "history-csv",
        currency: "JPY",
        outcome: "skipped",
        reason: "zero_transactions",
        transactionCount: 0,
      }),
    );
    expect(records).toContainEqual(
      expect.objectContaining({
        stage: "history-csv",
        currency: "EUR",
        outcome: "skipped",
        reason: "zero_transactions",
        transactionCount: 0,
      }),
    );
    expect(records).toContainEqual(
      expect.objectContaining({
        providerOperation: "EABA0600S1fE11",
        currency: "USD",
        page: 2,
        rowCount: 1,
        transactionCount: 4,
      }),
    );
    expect(records).toContainEqual(
      expect.objectContaining({
        phase: "request",
        providerOperation: "EABA0600S1fE12",
        currency: "USD",
        httpStatus: 200,
        durationMs: expect.any(Number),
      }),
    );
    expect(
      records.some(
        (record) =>
          record.phase === "request" &&
          record.providerOperation === "EABA0600S1fE12" &&
          record.currency !== "USD",
      ),
    ).toBe(false);
    expect(value.artifacts.some((artifact) => artifact.dataset === "wallet-history-202609")).toBe(
      true,
    );
    expect(JSON.stringify(records)).not.toContain(privateValue);
    expect(JSON.stringify(records)).not.toContain("1234567");
    expect(JSON.stringify(records)).not.toContain("https://");
  });

  test("throwing loggers cannot change successful collection or real CSV failure", async () => {
    expect((await capture(() => collect(provider(0)), true)).value.transactionCount).toBe(0);
    const { value } = await capture(async () => {
      try {
        await collect(provider(1, 503));
      } catch (error) {
        return failure("collect", error);
      }
      throw new Error("expected failure");
    }, true);
    expect(value.diagnostics?.httpStatus).toBe(503);
  });

  test("progress allowlist drops forged identifiers, invalid counts and throwing getters", async () => {
    const { records } = await capture(async () => {
      const diagnostics = new SonyBankDiagnostics(privateValue);
      diagnostics.record(privateValue, "failed", {
        currency: privateValue,
        reason: privateValue,
        page: Infinity,
        httpStatus: 999,
      });
      diagnostics.record("history", "completed", {
        get transactionCount(): number {
          throw new Error(privateValue);
        },
      });
    });
    expect(records).toEqual([
      { event: "sony-bank-progress", phase: "collection", stage: "collect", outcome: "failed" },
    ]);
  });
});

describe("Sony CSV completeness reaches the shared terminal", () => {
  for (const [name, total, csvStatus, body, code] of [
    ["missing response body", 2, 200, new Uint8Array(), "history_csv_missing_with_transactions"],
    ["short CSV", 2, 200, csvBytes("JPY", 1), "history_csv_count_mismatch"],
    ["long CSV", 2, 200, csvBytes("JPY", 3), "history_csv_count_mismatch"],
    ["HTTP failure", 2, 500, undefined, "history_csv_missing_with_transactions"],
    ["network failure", 2, 0, undefined, "history_csv_missing_with_transactions"],
    ["invalid CSV", 2, 200, new TextEncoder().encode("bad header\nrow"), "history_csv_invalid"],
    ["complete CSV", 2, 200, undefined, undefined],
    ["zero rows without CSV", 0, 200, undefined, undefined],
  ] as const) {
    test(name, async () => {
      const mock = provider(
        total,
        csvStatus,
        false,
        body === undefined ? undefined : { csvBody: body },
      );
      const data = new FakeR2Bucket();
      const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(
        Object.assign(mock.fetcher, { preconnect: () => undefined }),
      );
      try {
        const { value, records } = await capture(() =>
          runSharedCollection(
            {
              DATA: data,
              COLLECTOR_SCHEMA_VERSION: "sony-bank-worker-poc-v2",
              SONY_BANK_CREDENTIAL_JSON: JSON.stringify({
                branchNum: "123",
                accountNum: "1234567",
                loginPwd: privateValue,
              }),
            } as unknown as Env,
            { range: "all", from: "2099-01-01", to: "2099-01-02" },
          ),
        );
        // A refused month-window CSV stops the core at `monthly-history`; the
        // balance read before it is kept, so the run is `partial`, never a
        // success, and still carries the closed CSV reason (ADR 0092; ADR 0099
        // amendment 2026-11-18).
        expect(value.status).toBe("partial");
        const terminal = JSON.parse(
          new TextDecoder().decode(data.entries.get(value.terminalKey)!.bytes),
        );
        expect(terminal.providerOutcome).toBe(code === undefined ? "success" : "partial");
        expect(terminal.coverageStatus).toBe(code === undefined ? "complete" : "partial");
        expect(terminal.safeErrorCode).toBe(code);
        expect(terminal.units[0].safeErrorCode).toBe(code);
        expect(terminal.reports[0].safeErrorCode).toBe(code);
        if (code !== undefined) {
          expect(
            terminal.artifacts.map((entry: { artifactKey: string }) => entry.artifactKey).sort(),
          ).toEqual(["gross-balance.json", "manifest.json"]);
          const manifest = storedManifest(data, terminal);
          expect(manifest.coreSteps).toEqual({
            completed: ["login", "gross-balance"],
            failed: "monthly-history",
            notAttempted: ["retained-history", "wallet"],
          });
          expect(manifest.transactionCount).toBeNull();
          expect(manifest.failures).toHaveLength(1);
          expect(manifest.failures[0].operation).toBe("monthly-history");
          expect(manifest.failures[0].message).toContain(`reason=${code}`);
          expect(value.transactionCount).toBeNull();
        }
        expect(JSON.stringify(records)).not.toContain(privateValue);
      } finally {
        fetchSpy.mockRestore();
      }
    });
  }
  test("foreign currency short CSV refuses without a JSON fallback", async () => {
    const { value } = await capture(async () => {
      try {
        await collect(
          provider(0, 200, false, { currencyTotals: { USD: 2 }, csvBody: csvBytes("USD", 1) }),
        );
      } catch (error) {
        return failure("collect", error);
      }
      throw new Error("expected failure");
    });
    expect(value.diagnostics).toMatchObject({
      currency: "USD",
      reason: "history_csv_count_mismatch",
    });
  });
});

test("CSV completeness supports the observed Shift JIS export without modifying bytes", async () => {
  const body = new Uint8Array(
    Buffer.from(
      "juaI+JP6LJNFl3YsjlGNbI/ulfEsksqJ3SyXYZP8inosiPiPb4p6LI23iPiOY42CCjIwMjYvMDkvMDEsk72WvJP8i+AsjYeQrINmgVuDXixKUFksMTAwMCwsMjUwMAoyMDI2LzA5LzAyLJO9lryPb4vgLI2HkKyDZoFbg14sSlBZLCw1MDAsMjAwMAo=",
      "base64",
    ),
  );
  for (const csvMediaType of [
    "text/csv",
    "text/csv; charset=Shift_JIS",
    "application/octet-stream;charset=utf-8",
  ]) {
    const { value } = await capture(() =>
      collect(provider(2, 200, false, { csvBody: body, csvMediaType })),
    );
    expect(
      new Uint8Array(
        value.artifacts.find((artifact) => artifact.dataset === "yen-history-csv")!
          .body as ArrayBuffer,
      ),
    ).toEqual(body);
  }
});

describe("scheduled retained history", () => {
  test("one session keeps the monthly requests and exhausts every currency without a guessed start", async () => {
    const currencies = [
      "JPY",
      "USD",
      "EUR",
      "GBP",
      "AUD",
      "NZD",
      "CAD",
      "CHF",
      "HKD",
      "ZAR",
      "SEK",
    ];
    const mock = provider(4, 200, false, {
      currencyTotals: Object.fromEntries(currencies.map((c) => [c, 4])),
    });
    const { value } = await capture(() =>
      collectSonyBank({
        credential: { branchNum: "001", accountNum: "1234567", loginPwd: privateValue },
        from: "2099-04-01",
        to: "2099-04-02",
        fetcher: mock.fetcher,
        includeRetainedHistory: true,
      }),
    );
    expect(mock.requests.filter((path) => path.endsWith("to-customers/login"))).toHaveLength(1);
    for (const currency of currencies) {
      const requests = mock.historyRequests.filter(
        ({ body }) => (body.currencyCd || body.currencyCdInq) === currency,
      );
      expect(requests).toHaveLength(6);
      const monthly = requests.filter(({ body }) => body.inquiryStrtdtCat !== undefined);
      expect(monthly).toHaveLength(3);
      expect(
        monthly.every(
          ({ body }) => body.inquiryStrtdtCat === "2099-04-01" && body.sortSelect === "00001",
        ),
      ).toBe(true);
      const retained = requests.filter(({ body }) => body.inquiryStrtdtCat === undefined);
      expect(retained.map(({ path }) => path)).toEqual([
        HISTORY_PATH,
        HISTORY_PAGER_PATH,
        "/custom-web00/eaba/ordinary-deposit-transaction-histories/csv/load",
      ]);
      expect(
        retained.every(
          ({ body }) => body.inquiryEnddtCat === "2099-04-02" && body.sortSelect === "00002",
        ),
      ).toBe(true);
      expect(retained[1]!.body).not.toHaveProperty("currencyCdInq");
      expect(retained[1]!.body.acquisitionStrtCnt).toBe(4);
      expect(retained[2]!.body).not.toHaveProperty("acquisitionStrtCnt");
    }
    const names = value.artifacts.map((a) => a.filename);
    expect(names).toContain("monthly-yen-history.csv");
    expect(names).toContain("yen-history.csv");
    expect(names).toContain("foreign-history-sek.csv");
    expect(new Set(names).size).toBe(names.length);
  });

  test("a short retained CSV cannot be hidden by a complete monthly CSV", async () => {
    const mock = provider(4, 200, false, { retainedOnlyShortCsv: true });
    const data = new FakeR2Bucket();
    const originalFetch = globalThis.fetch;
    globalThis.fetch = mock.fetcher as typeof fetch;
    try {
      const { value } = await capture(() =>
        runSharedCollection(
          {
            COLLECTOR_SCHEMA_VERSION: "sony-bank-worker-poc-v2",
            SONY_BANK_CREDENTIAL_JSON: JSON.stringify({
              branchNum: "001",
              accountNum: "1234567",
              loginPwd: privateValue,
            }),
            DATA: data,
          } as unknown as Env,
          { range: "all", from: "2099-04-01", to: "2099-04-02" },
        ),
      );
      // The retained step stopped the run: the balance and the complete
      // month window stay, under their `monthly-` names, and no canonical
      // history name (the parser input) is written (ADR 0099 amendment
      // 2026-11-18).
      expect(value.status).toBe("partial");
      expect(value.transactionCount).toBeNull();
      const terminal = coreTerminal(data, value.terminalKey);
      expect(terminal.providerOutcome).toBe("partial");
      expect(terminal.coverageStatus).toBe("partial");
      expect(terminal.safeErrorCode).toBe("history_csv_count_mismatch");
      expect(terminal.units).toEqual([
        expect.objectContaining({
          unitKey: "account",
          coverageStatus: "partial",
          safeErrorCode: "history_csv_count_mismatch",
        }),
      ]);
      expect(terminal.requestedScope).toMatchObject({
        scopeKind: "full_snapshot",
        startValue: null,
        endValue: "2099-04-02",
      });
      const keys: string[] = terminal.artifacts.map(
        (entry: { artifactKey: string }) => entry.artifactKey,
      );
      expect(keys).toContain("gross-balance.json");
      expect(keys).toContain("monthly-yen-history.csv");
      expect(keys).toContain("monthly-yen-history-page-0001.json");
      expect(keys).toContain("manifest.json");
      expect(
        keys.filter(
          (key) =>
            key !== "gross-balance.json" && key !== "manifest.json" && !key.startsWith("monthly-"),
        ),
      ).toEqual([]);
      expect(terminal.ranges.map((range: { rangeKey: string }) => range.rangeKey)).toEqual([
        "request-window",
      ]);
      const manifest = storedManifest(data, terminal);
      expect(manifest.coreSteps).toEqual({
        completed: ["login", "gross-balance", "monthly-history"],
        failed: "retained-history",
        notAttempted: ["wallet"],
      });
      expect(manifest.transactionCount).toBeNull();
      expect(manifest.failures.map((entry: { operation: string }) => entry.operation)).toEqual([
        "retained-history",
      ]);
      // No supplement runs after a core failure.
      expect(value.runIds).toEqual([value.runId]);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

describe("how far back a run reads (ADR 0158)", () => {
  async function run(at: string, requested: boolean) {
    const mock = provider(4);
    const data = new FakeR2Bucket();
    const originalFetch = globalThis.fetch;
    globalThis.fetch = mock.fetcher as typeof fetch;
    setSystemTime(new Date(at));
    try {
      const { value } = await capture(() =>
        alarmCollection(
          {
            COLLECTOR_SCHEMA_VERSION: "sony-bank-worker-poc-v2",
            SONY_BANK_CREDENTIAL_JSON: JSON.stringify({
              branchNum: "001",
              accountNum: "1234567",
              loginPwd: privateValue,
            }),
            DATA: data,
          } as unknown as Env,
          "0 21 * * *",
          Date.parse(at),
          requested,
        ),
      );
      const read = await readTerminal(data, "sony-bank", value.runIds[0]!);
      if (read.outcome !== "found") throw new Error("terminal missing");
      const terminal = read.manifest;
      return {
        starts: [...new Set(mock.historyRequests.map(({ body }) => body.inquiryStrtdtCat))],
        terminal,
        keys: terminal.artifacts.map((entry) => entry.artifactKey),
      };
    } finally {
      setSystemTime();
      globalThis.fetch = originalFetch;
    }
  }

  test("a daily run requests one closed window and says so", async () => {
    // 2027-01-05T06:00+09:00.
    const { starts, terminal, keys } = await run("2027-01-04T21:00:00Z", false);
    expect(starts).toEqual(["2026-12-01"]);
    expect(terminal.providerOutcome).toBe("success");
    expect(terminal.requestedScope).toMatchObject({
      scopeKind: "date_range",
      startValue: "2026-12-01",
      endValue: "2027-01-04",
    });
    expect(terminal.ranges).toContainEqual(
      expect.objectContaining({
        rangeKey: "request-window",
        startValue: "2026-12-01",
        endValue: "2027-01-04",
      }),
    );
    expect(keys).toContain("yen-history.csv");
    expect(keys.filter((key) => key.startsWith("monthly-"))).toEqual([]);
  });

  test("a requested run also requests all retained history", async () => {
    const { starts, terminal, keys } = await run("2027-01-04T21:00:00Z", true);
    expect(starts).toEqual(["2027-01-01", undefined]);
    expect(terminal.requestedScope).toMatchObject({
      scopeKind: "full_snapshot",
      startValue: null,
      endValue: "2027-01-04",
    });
    expect(keys).toContain("yen-history.csv");
    expect(keys).toContain("monthly-yen-history.csv");
  });
});

describe("a core failure keeps the steps that finished (ADR 0099 amendment 2026-11-18)", () => {
  const env = (data: FakeR2Bucket) =>
    ({
      COLLECTOR_SCHEMA_VERSION: "sony-bank-worker-poc-v3",
      SONY_BANK_CREDENTIAL_JSON: JSON.stringify({
        branchNum: "001",
        accountNum: "1234567",
        loginPwd: privateValue,
      }),
      DATA: data,
    }) as unknown as Env;
  async function run(
    failingPath: string | null,
    walletOptions?: (page: number) => string,
    read: ReadWindow = { range: "all", from: "2099-04-01", to: "2099-04-02" },
  ) {
    const mock = provider(2, 200, false, {
      currencyTotals: { JPY: 2, USD: 1 },
      ...(walletOptions && { walletOptions }),
    });
    const data = new FakeR2Bucket();
    const originalFetch = globalThis.fetch;
    // The collector waits 10.25 s between WALLET months; no other wait here.
    const originalSetTimeout = globalThis.setTimeout;
    globalThis.setTimeout = ((callback: () => void) =>
      originalSetTimeout(callback, 0)) as unknown as typeof setTimeout;
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) =>
      failingPath !== null && new URL(String(input)).pathname.endsWith(failingPath)
        ? Response.json({ errors: [{ code: privateValue }] }, { status: 500 })
        : mock.fetcher(input, init)) as typeof fetch;
    try {
      const { value, records } = await capture(() => runSharedCollection(env(data), read));
      expect(JSON.stringify(records)).not.toContain(privateValue);
      return { value, records, data, mock };
    } finally {
      globalThis.fetch = originalFetch;
      globalThis.setTimeout = originalSetTimeout;
    }
  }

  test("a later WALLET page must select the requested month of the first page's menu", async () => {
    const september = (selected: boolean) => walletMonth("20260930", selected);
    const august = (selected: boolean) => walletMonth("20260831", selected);
    const first = september(true) + august(false);
    const pages = (second: string) => (page: number) => (page === 0 ? first : second);
    const good = await run(null, pages(september(false) + august(true)));
    const complete = coreTerminal(good.data, good.value.terminalKey);
    expect(complete.safeErrorCode).toBeUndefined();
    expect(
      complete.ranges.find((range: { rangeKey: string }) => range.rangeKey === "wallet-months"),
    ).toMatchObject({ startValue: "2026-08", endValue: "2026-09" });
    for (const second of [
      first,
      // August is selected each time, but the menu is not the first page's.
      august(true),
      walletMonth("20260929", false) + august(true),
      september(false) + august(true) + walletMonth("20260731", false),
    ]) {
      const { value, data } = await run(null, pages(second));
      expect(value.status).toBe("partial");
      expect(coreTerminal(data, value.terminalKey).safeErrorCode).toBe("core_wallet_failed");
    }
  });

  test("a selected placeholder retains prior steps without claiming a WALLET month", async () => {
    const { value, data, mock } = await run(
      null,
      () => '<option selected value="">Choose</option>' + walletMonth("20260930", false),
    );
    const terminal = coreTerminal(data, value.terminalKey);
    expect(value.status).toBe("partial");
    expect(terminal.safeErrorCode).toBe("core_wallet_failed");
    expect(terminal.ranges.map((range: { rangeKey: string }) => range.rangeKey)).toEqual([
      "request-window",
    ]);
    expect(storedManifest(data, terminal).coreSteps).toMatchObject({
      completed: ["login", "gross-balance", "monthly-history", "retained-history"],
      failed: "wallet",
    });
    const keys: string[] = terminal.artifacts.map(
      (entry: { artifactKey: string }) => entry.artifactKey,
    );
    expect(keys).toContain("gross-balance.json");
    expect(keys).toContain("yen-history-page-0001.json");
    expect(keys.some((key) => key.startsWith("wallet-history-"))).toBe(false);
    expect(mock.requests.filter((path) => path.startsWith("/statement"))).toHaveLength(1);
  });

  test("a daily run stopped at WALLET keeps its one window under the canonical names", async () => {
    const { value, data } = await run("debit-sso/login-usage-dtl-inq", undefined, {
      range: "recent",
      from: "2099-03-01",
      to: "2099-04-02",
    });
    expect(value.status).toBe("partial");
    expect(value.transactionCount).toBe(2);
    const terminal = coreTerminal(data, value.terminalKey);
    expect(terminal.safeErrorCode).toBe("core_wallet_failed");
    expect(terminal.requestedScope).toMatchObject({
      scopeKind: "date_range",
      startValue: "2099-03-01",
    });
    expect(storedManifest(data, terminal).coreSteps).toEqual({
      completed: ["login", "gross-balance", "monthly-history"],
      failed: "wallet",
      notAttempted: [],
    });
    const keys: string[] = terminal.artifacts.map(
      (entry: { artifactKey: string }) => entry.artifactKey,
    );
    expect(keys).toContain("yen-history.csv");
    expect(keys.some((key) => key.startsWith("monthly-"))).toBe(false);
  });

  test("a WALLET failure keeps the balance and both validated history ranges as a partial run", async () => {
    const { value, records, data } = await run("debit-sso/login-usage-dtl-inq");
    expect(value.status).toBe("partial");
    // The canonical (retained) yen total is known once that step finished.
    expect(value.transactionCount).toBe(2);
    expect(scheduledResult(value)).toEqual({
      status: "completed",
      runIds: [value.runId],
      failureCode: null,
    });
    const terminal = coreTerminal(data, value.terminalKey);
    expect(terminal).toMatchObject({
      providerOutcome: "partial",
      coverageStatus: "partial",
      safeErrorCode: "core_wallet_failed",
      requestedScope: { scopeKind: "full_snapshot", startValue: null, endValue: "2099-04-02" },
    });
    expect(terminal.units).toEqual([
      expect.objectContaining({
        unitKey: "account",
        coverageStatus: "partial",
        safeErrorCode: "core_wallet_failed",
      }),
    ]);
    expect(terminal.reports).toEqual([
      expect.objectContaining({
        reportRef: "terminal",
        outcome: "partial",
        safeErrorCode: "core_wallet_failed",
      }),
      // The stored overall balance still answers; the fixture's has no product rows.
      expect.objectContaining({ reportRef: "usage-check.other-products", outcome: "failed" }),
    ]);
    // No WALLET month, so no `wallet-months` coverage range and no summary.
    expect(terminal.ranges.map((range: { rangeKey: string }) => range.rangeKey)).toEqual([
      "request-window",
    ]);
    const keys: string[] = terminal.artifacts.map(
      (entry: { artifactKey: string }) => entry.artifactKey,
    );
    for (const key of [
      "gross-balance.json",
      "yen-history-page-0001.json",
      "yen-history.csv",
      "foreign-history-usd.csv",
      "monthly-yen-history.csv",
      "monthly-foreign-history-usd.csv",
      "manifest.json",
    ])
      expect(keys).toContain(key);
    expect(keys.some((key) => key.startsWith("wallet-history-"))).toBe(false);
    expect(keys).not.toContain("collection-summary.json");
    const manifest = storedManifest(data, terminal);
    expect(manifest.status).toBe("partial");
    expect(manifest.transactionCount).toBe(2);
    expect(manifest.coreSteps).toEqual({
      completed: ["login", "gross-balance", "monthly-history", "retained-history"],
      failed: "wallet",
      notAttempted: [],
    });
    expect(manifest.failures).toEqual([
      expect.objectContaining({ operation: "wallet", errorType: "SonyBankError" }),
    ]);
    expect(records).toContainEqual(
      expect.objectContaining({
        event: "sony-bank-collection-failure",
        operation: "wallet",
        runId: value.runId,
      }),
    );
  });

  test("a balance failure has kept nothing, so the run stays failed with no artifact", async () => {
    const { value, data, mock } = await run("gross-balance/acq");
    expect(value.status).toBe("failed");
    expect(value.transactionCount).toBeNull();
    expect(scheduledResult(value).status).toBe("failed");
    const terminal = coreTerminal(data, value.terminalKey);
    expect(terminal).toMatchObject({
      providerOutcome: "failed",
      coverageStatus: "unknown",
      safeErrorCode: "collector_failed",
    });
    expect(terminal.artifacts).toEqual([]);
    expect(mock.historyRequests).toEqual([]);
  });
});

describe("a stop after each core step keeps exactly the real artifact names (ADR 0099 amendment 2026-11-18)", () => {
  // Every currency the collector walks, several pages in some and no
  // transaction (so no CSV) in one: the full set of names a real run stores.
  const totals: Record<string, number> = {
    JPY: 7,
    USD: 4,
    EUR: 1,
    GBP: 1,
    AUD: 1,
    NZD: 1,
    CAD: 1,
    CHF: 1,
    HKD: 1,
    ZAR: 0,
    SEK: 5,
  };
  const pageCount = (total: number) => Math.max(1, Math.ceil(total / 3));
  const canonical = Object.entries(totals).flatMap(([currency, total]) => {
    const stem = currency === "JPY" ? "yen-history" : `foreign-history-${currency.toLowerCase()}`;
    return [
      ...Array.from(
        { length: pageCount(total) },
        (_, index) => `${stem}-page-${String(index + 1).padStart(4, "0")}.json`,
      ),
      ...(total > 0 ? [`${stem}.csv`] : []),
    ];
  });
  const monthly = canonical.map((name) => `monthly-${name}`);
  const steps = ["login", "gross-balance", "monthly-history", "retained-history", "wallet"];
  const env = (data: FakeR2Bucket) =>
    ({
      COLLECTOR_SCHEMA_VERSION: "sony-bank-worker-poc-v3",
      SONY_BANK_CREDENTIAL_JSON: JSON.stringify({
        branchNum: "001",
        accountNum: "1234567",
        loginPwd: privateValue,
      }),
      DATA: data,
    }) as unknown as Env;
  // The last currency's CSV in one range, so every earlier request of the
  // step has already succeeded when the step throws.
  const lastCsv = (retained: boolean) => (path: string, body: Record<string, unknown>) =>
    path.endsWith("csv/load") &&
    body.currencyCd === "SEK" &&
    (body.inquiryStrtdtCat === undefined) === retained;
  const cases: readonly {
    step: string;
    fails: (path: string, body: Record<string, unknown>) => boolean;
    status: "failed" | "partial";
    keys: readonly string[];
  }[] = [
    {
      step: "login",
      fails: (path) => path.endsWith("to-customers/login"),
      status: "failed",
      keys: [],
    },
    {
      step: "gross-balance",
      fails: (path) => path.endsWith("gross-balance/acq"),
      status: "failed",
      keys: [],
    },
    {
      step: "monthly-history",
      fails: lastCsv(false),
      status: "partial",
      keys: ["gross-balance.json"],
    },
    {
      step: "retained-history",
      fails: lastCsv(true),
      status: "partial",
      keys: ["gross-balance.json", ...monthly],
    },
    {
      step: "wallet",
      fails: (path) => path.endsWith("debit-sso/login-usage-dtl-inq"),
      status: "partial",
      keys: ["gross-balance.json", ...canonical, ...monthly],
    },
  ];

  for (const entry of cases) {
    test(`a stop at ${entry.step} is persisted with its finished steps' files`, async () => {
      const mock = provider(0, 200, false, { currencyTotals: totals });
      const data = new FakeR2Bucket();
      const originalFetch = globalThis.fetch;
      globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
        const path = new URL(String(input)).pathname;
        const body = typeof init?.body === "string" ? JSON.parse(init.body) : {};
        return entry.fails(path, body)
          ? Response.json({ errors: [{ code: privateValue }] }, { status: 500 })
          : mock.fetcher(input, init);
      }) as typeof fetch;
      try {
        const { value, records } = await capture(() =>
          runSharedCollection(env(data), { range: "all", from: "2099-04-01", to: "2099-04-02" }),
        );
        expect(JSON.stringify(records)).not.toContain(privateValue);
        // The plan was accepted: the run's terminal is written.
        expect(value.persistence).toBe("persisted");
        expect(value.status).toBe(entry.status);
        const terminal = coreTerminal(data, value.terminalKey);
        const keys: string[] = terminal.artifacts.map(
          (artifact: { artifactKey: string }) => artifact.artifactKey,
        );
        expect(keys.filter((key) => key !== "manifest.json").sort()).toEqual(
          [...entry.keys].sort(),
        );
        if (entry.status === "failed") return;
        const manifest = storedManifest(data, terminal);
        const stopped = steps.indexOf(entry.step);
        expect(manifest.coreSteps).toEqual({
          completed: steps.slice(0, stopped),
          failed: entry.step,
          notAttempted: steps.slice(stopped + 1),
        });
        // Each kept canonical name is the dataset the Processor derives for
        // it; no `monthly-*` name selects a dataset.
        const datasets = manifest.artifacts.map((item: { dataset: string }) => item.dataset);
        for (const artifact of terminal.artifacts as {
          artifactKey: string;
          role: string;
          mediaType: string;
        }[]) {
          if (artifact.artifactKey === "manifest.json") continue;
          const dataset = artifactDataset("sony-bank", artifact);
          if (artifact.artifactKey.startsWith("monthly-")) expect(dataset).toBeNull();
          else expect(datasets).toContain(dataset);
        }
      } finally {
        globalThis.fetch = originalFetch;
      }
    });
  }

  test("a refused stopped-run plan logs its closed code and fails the occurrence", async () => {
    const mock = provider(0, 200, false, { currencyTotals: totals });
    const data = new FakeR2Bucket();
    const originalFetch = globalThis.fetch;
    // The balance carries a field central safety refuses, and WALLET stops the core.
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const path = new URL(String(input)).pathname;
      if (path.endsWith("gross-balance/acq")) return Response.json({ csrf: privateValue });
      if (path.endsWith("debit-sso/login-usage-dtl-inq"))
        return Response.json({ errors: [{ code: privateValue }] }, { status: 500 });
      return mock.fetcher(input, init);
    }) as typeof fetch;
    try {
      const { value, records } = await capture(() => alarmCollection(env(data), "cron", 0));
      expect(value).toEqual({ status: "failed", runIds: [], failureCode: "collection_failed" });
      expect(records).toContainEqual(
        expect.objectContaining({
          event: "sony-bank-shared-persistence-refused",
          status: "partial",
          reason: "artifact_secret_field_present",
        }),
      );
      expect(JSON.stringify(records)).not.toContain(privateValue);
      expect([...data.entries.keys()].some((key) => key.endsWith("/terminal.json"))).toBe(false);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

const realised = JSON.parse(
  readFileSync(
    new URL(
      "../../../tests/fixtures/observation-pipeline/sony-bank-parser-boundaries/realised-gains.json",
      import.meta.url,
    ),
    "utf8",
  ),
);
const realisedCsv =
  "お取り引き日,商品,契約番号,明細番号,通貨,摘要,入金額,出金額,残高,適用レート,取引円換算額,特約レート,為替差損益,平均購入レート,利息円貨額\n2099/01/01,普通,synthetic-contract,synthetic-detail,USD,synthetic,10,,3,2,20,,-123,4,7\n";
type DocumentPage = {
  extractionAgrCnt: number;
  returnCnt: number;
  deliveryDocInfo: unknown[];
};
function supplementProvider(
  options: {
    csvShort?: boolean;
    documentTotal?: number;
    badPdf?: boolean;
    extraDocuments?: unknown[];
    /** Changes one answered page of the document list, by its 1-based first row. */
    alterPage?: (startCnt: number, page: DocumentPage) => DocumentPage;
  } = {},
) {
  const core = provider(0);
  const requests: { path: string; body: Record<string, unknown>; event: unknown }[] = [];
  return {
    requests,
    fetcher: async (input: string | URL | Request, init?: RequestInit) => {
      const path = new URL(String(input)).pathname;
      if (!path.includes("/eada/") && !path.includes("/dbba/")) return core.fetcher(input, init);
      const body = JSON.parse(String(init?.body));
      const event = JSON.parse(
        new Headers(init?.headers).get("FBaaS-Request-Biz-Hd-Common") ?? "{}",
      );
      requests.push({ path, body, event });
      if (path.endsWith("/e10")) return Response.json(realised);
      if (path.endsWith("/download"))
        return new Response(options.csvShort ? realisedCsv.split("\n")[0] + "\n" : realisedCsv, {
          headers: { "content-type": "application/octet-stream" },
        });
      if (path.endsWith("/cust")) {
        const all = [
          {
            deliveryDocTyp: "20",
            currencyNm: "synthetic",
            acquisitionDt: "2099-01-01",
            deliveryDocItem: "001",
            contractDttm: "2099-01-01",
            depositAmt: "123",
            browseTyp: "0",
            deliveryDocNum: 1,
          },
          ...(options.extraDocuments ?? []),
        ];
        const start = Number(body.startCnt);
        const rows = all.slice(start - 1, start - 1 + Number(body.maxCnt));
        const page: DocumentPage = {
          extractionAgrCnt: options.documentTotal ?? all.length,
          returnCnt: rows.length,
          deliveryDocInfo: rows,
        };
        return Response.json({
          errors: [],
          responseBizCommon: { bizResult: "0", exceptionRsn: [] },
          ...(options.alterPage?.(start, page) ?? page),
          currencyMst: [],
        });
      }
      if (path.endsWith("pdf-download"))
        return new Response(options.badPdf ? "not pdf" : "%PDF-synthetic");
      throw new Error("unexpected synthetic route");
    },
  };
}
test("every document must be valid and unique before the first PDF request", async () => {
  for (const last of [
    { deliveryDocTyp: "20", deliveryDocNum: 1 },
    { deliveryDocTyp: "20", deliveryDocNum: -1 },
    { deliveryDocTyp: "20", deliveryDocNum: 2.5 },
    { deliveryDocTyp: "20", deliveryDocNum: Number.MAX_SAFE_INTEGER + 1 },
    { deliveryDocTyp: "20", deliveryDocNum: "3" },
    { deliveryDocTyp: "99", deliveryDocNum: 3 },
    null,
    { deliveryDocTyp: "20", deliveryDocNum: 3 },
  ]) {
    const mock = supplementProvider({
      extraDocuments: [{ deliveryDocTyp: "20", deliveryDocNum: 8 }, last],
    });
    const { value } = await capture(() =>
      collectSonyBank({
        credential: { branchNum: "001", accountNum: "1234567", loginPwd: privateValue },
        from: "2099-04-01",
        to: "2099-04-02",
        runId,
        fetcher: mock.fetcher,
        includeSupplementaryData: true,
      }),
    );
    const valid = last?.deliveryDocTyp === "20" && last.deliveryDocNum === 3;
    const downloads = mock.requests.filter((request) => request.path.endsWith("/pdf-download"));
    expect(downloads.map((request) => request.body["deliveryDocNum"])).toEqual(
      valid ? [1, 8, 3] : [],
    );
    const documents = value.supplements.find((item) => item.kind === "documents")!;
    expect(documents.failures.map((item) => item.diagnostics?.reason)).toEqual(
      valid ? [] : ["document_list_invalid"],
    );
    expect(documents.artifacts.map((item) => item.filename)).toEqual(
      valid
        ? [
            "delivered-documents.json",
            "delivered-document-0001.pdf",
            "delivered-document-0002.pdf",
            "delivered-document-0003.pdf",
          ]
        : ["delivered-documents.json"],
    );
    expect(value.supplements.find((item) => item.kind === "realised-gains")?.failures).toEqual([]);
  }
});

const twentyThree = Array.from({ length: 22 }, (_, index) => ({
  deliveryDocTyp: "20",
  deliveryDocNum: index + 2,
}));
async function documentSupplement(options: Parameters<typeof supplementProvider>[0]) {
  const mock = supplementProvider(options);
  const { value } = await capture(() =>
    collectSonyBank({
      credential: { branchNum: "001", accountNum: "1234567", loginPwd: privateValue },
      from: "2099-04-01",
      to: "2099-04-02",
      runId,
      fetcher: mock.fetcher,
      includeSupplementaryData: true,
    }),
  );
  const lists = mock.requests.filter((request) => request.path.endsWith("/cust"));
  const downloads = mock.requests.filter((request) => request.path.endsWith("/pdf-download"));
  return {
    lists,
    downloads,
    documents: value.supplements.find((item) => item.kind === "documents")!,
  };
}

test("reads every page of the document list the way the page does", async () => {
  const { lists, downloads, documents } = await documentSupplement({
    extraDocuments: twentyThree,
  });
  expect(lists.map((request) => [request.body.startCnt, request.body.maxCnt])).toEqual([
    [1, 10],
    [11, 10],
    [21, 10],
  ]);
  expect(lists.map((request) => (request.event as { eventId: string }).eventId)).toEqual([
    "DBBA1800S1fE11",
    "DBBA1800S1fE13",
    "DBBA1800S1fE13",
  ]);
  expect(downloads.map((request) => request.body.deliveryDocNum)).toEqual(
    Array.from({ length: 23 }, (_, index) => index + 1),
  );
  expect(documents.failures).toEqual([]);
  expect(documents.window).toEqual({ from: "2001-12-24", to: "2099-04-02" });
  expect(
    documents.artifacts
      .filter((item) => item.dataset === "delivered-documents")
      .map((item) => item.filename),
  ).toEqual([
    "delivered-documents.json",
    "delivered-documents-0002.json",
    "delivered-documents-0003.json",
  ]);
});

for (const [name, alter] of [
  ["a changed total", (page: DocumentPage) => ({ ...page, extractionAgrCnt: 24 })],
  [
    "a short page",
    (page: DocumentPage) => ({
      ...page,
      returnCnt: 9,
      deliveryDocInfo: page.deliveryDocInfo.slice(1),
    }),
  ],
  ["an empty page", (page: DocumentPage) => ({ ...page, returnCnt: 0, deliveryDocInfo: [] })],
  ["a wrong returned count", (page: DocumentPage) => ({ ...page, returnCnt: 9 })],
] as const) {
  test(`stops at a second document page with ${name}, before any PDF`, async () => {
    const { lists, downloads, documents } = await documentSupplement({
      extraDocuments: twentyThree,
      alterPage: (start, page) => (start === 11 ? alter(page) : page),
    });
    expect(lists).toHaveLength(2);
    expect(downloads).toEqual([]);
    expect(documents.failures.map((item) => item.diagnostics?.reason)).toEqual([
      "document_list_incomplete",
    ]);
  });
}

test.each([
  [100, 10, 100, []],
  [101, 1, 0, ["document_list_incomplete"]],
] as const)(
  "a list of %d documents is read up to the collector's bound",
  async (total, pages, pdfs, reasons) => {
    const { lists, downloads, documents } = await documentSupplement({
      extraDocuments: Array.from({ length: total - 1 }, (_, index) => ({
        deliveryDocTyp: "20",
        deliveryDocNum: index + 2,
      })),
    });
    expect(lists).toHaveLength(pages);
    expect(downloads).toHaveLength(pdfs);
    expect(documents.failures.map((item) => item.diagnostics?.reason)).toEqual([...reasons]);
  },
);

test("a second page that repeats the first is refused before any PDF", async () => {
  const { downloads, documents } = await documentSupplement({
    extraDocuments: twentyThree.slice(0, 19),
    alterPage: (start, page) =>
      start === 11
        ? {
            ...page,
            deliveryDocInfo: [{ deliveryDocTyp: "20", deliveryDocNum: 1 }, ...twentyThree].slice(
              0,
              10,
            ),
          }
        : page,
  });
  expect(downloads).toEqual([]);
  expect(documents.failures.map((item) => item.diagnostics?.reason)).toEqual([
    "document_list_invalid",
  ]);
});

for (const options of [{}, { csvShort: true }, { documentTotal: 11 }, { badPdf: true }]) {
  test(`supplemental scheduled runs isolate core, preserve all terminal IDs and fail closed ${JSON.stringify(options)}`, async () => {
    const mock = supplementProvider(options);
    const bucket = new FakeR2Bucket();
    const originalFetch = globalThis.fetch;
    globalThis.fetch = mock.fetcher as typeof fetch;
    try {
      const { value, records } = await capture(() =>
        runSharedCollection(
          {
            DATA: bucket,
            COLLECTOR_SCHEMA_VERSION: "sony-bank-worker-poc-v3",
            SONY_BANK_CREDENTIAL_JSON: JSON.stringify({
              branchNum: "001",
              accountNum: "1234567",
              loginPwd: privateValue,
            }),
          } as unknown as Env,
          { range: "all", from: "2099-04-01", to: "2099-04-02" },
        ),
      );
      const supplementFailed = Boolean(options.csvShort || options.documentTotal || options.badPdf);
      expect(value.status).toBe(supplementFailed ? "partial" : "success");
      expect(value.runIds).toHaveLength(3);
      expect(scheduledResult(value)).toEqual({
        status: "completed",
        runIds: value.runIds,
        failureCode: null,
      });
      const terminals = await Promise.all(
        value.runIds.map((id) => readTerminal(bucket, "sony-bank", id)),
      );
      if (terminals.some((result) => result.outcome !== "found"))
        throw new Error("missing synthetic terminal");
      const manifests = terminals.map((result) => {
        if (result.outcome !== "found") throw new Error("missing");
        return result.manifest;
      });
      // Every run of the session, the core run and both supplements, names
      // the session as its acquisition session and its attempt.
      for (const manifest of manifests) {
        expect(manifest?.acquisitionSessionRef).toBe(value.runId);
        expect(manifest?.attemptId).toBe(value.runId);
      }
      expect(manifests[0]?.providerOutcome).toBe("success");
      expect(manifests[0]?.artifacts.some((a) => a.artifactKey === "gross-balance.json")).toBe(
        true,
      );
      expect(manifests[1]?.providerOutcome).toBe(options.csvShort ? "partial" : "success");
      expect(
        manifests[1]?.artifacts.filter((a) => a.artifactKey.match(/^realised-gains-\d{4}\.json$/u)),
      ).toHaveLength(options.csvShort ? 0 : 2);
      const documentsFailed = Boolean(options.documentTotal || options.badPdf);
      expect(manifests[2]?.providerOutcome).toBe(documentsFailed ? "partial" : "success");
      expect(manifests[2]?.coverageStatus).toBe(documentsFailed ? "partial" : "complete");
      if (!documentsFailed) {
        expect(manifests[2]?.units.length).toBeGreaterThan(1);
        expect(manifests[2]?.units.every((unit) => unit.coverageStatus === "complete")).toBe(true);
      }
      expect(manifests[2]?.safeErrorCode).toBe(
        options.documentTotal
          ? "document_list_incomplete"
          : options.badPdf
            ? "document_pdf_invalid"
            : undefined,
      );
      expect(manifests[2]?.artifacts.filter((a) => a.mediaType === "application/pdf")).toHaveLength(
        options.documentTotal || options.badPdf ? 0 : 1,
      );
      expect(mock.requests.find((r) => r.path.endsWith("/download"))?.event).toEqual({
        screenId: "EADA110AS1f",
        eventId: "EADA110AS1fE12",
      });
      expect(mock.requests.find((r) => r.path.endsWith("/cust"))?.body).toMatchObject({
        productTyp: "01",
        browseTyp: "0",
        searchStartDt: "2001-12-24",
        searchEndDt: "2099-04-02",
        maxCnt: 10,
        startCnt: 1,
      });
      expect(JSON.stringify(records)).not.toContain("synthetic-contract");
      expect(JSON.stringify(records)).not.toContain("depositAmt");
      expect(JSON.stringify(records)).not.toContain(privateValue);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
}

test("a missing supplemental terminal reports failure with every independently persisted run ID", async () => {
  const mock = supplementProvider();
  const bucket = new FakeR2Bucket();
  const originalPut = bucket.put.bind(bucket);
  let terminalPuts = 0;
  bucket.put = async (key, body, options) => {
    if (key.startsWith("runs/") && key.endsWith("terminal.json") && ++terminalPuts === 2)
      throw new Error("synthetic write fault");
    return originalPut(key, body, options);
  };
  const originalFetch = globalThis.fetch;
  globalThis.fetch = mock.fetcher as typeof fetch;
  try {
    const { value } = await capture(() =>
      alarmCollection(
        {
          DATA: bucket,
          COLLECTOR_SCHEMA_VERSION: "sony-bank-worker-poc-v3",
          SONY_BANK_CREDENTIAL_JSON: JSON.stringify({
            branchNum: "001",
            accountNum: "1234567",
            loginPwd: privateValue,
          }),
        } as unknown as Env,
        "0 21 * * *",
        0,
      ),
    );
    expect(value.status).toBe("failed");
    expect(value.failureCode).toBe("collection_failed");
    expect(value.runIds).toHaveLength(2);
    for (const id of value.runIds)
      expect((await readTerminal(bucket, "sony-bank", id)).outcome).toBe("found");
    expect(
      [...bucket.entries.keys()].filter(
        (key) => key.startsWith("runs/") && key.endsWith("terminal.json"),
      ),
    ).toHaveLength(2);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

describe("Sony CSV refusal diagnostics retain only closed branches and counts", () => {
  const header = "取引日,摘要,参考情報,通貨,預入額,引出額,差引残高\n";
  for (const [name, csvBody, csvMediaType, csvFailure, shape] of [
    ["charset", csvBytes("JPY", 1), "text/csv;charset=latin1", "charset", {}],
    ["decode", new Uint8Array([0x81]), "application/octet-stream;charset=utf-8", "decode", {}],
    [
      "header",
      new TextEncoder().encode("synthetic-private-financial-value,a,b,c,d,e,f\n"),
      "text/csv",
      "header",
      {
        csvExpectedColumnCount: 7,
        csvHeaderColumnCount: 7,
        csvMinColumnCount: 7,
        csvMaxColumnCount: 7,
        csvInvalidRowCount: 0,
      },
    ],
    [
      "columns",
      new TextEncoder().encode(header + "synthetic-private-financial-value,short\n"),
      "text/csv",
      "columns",
      {
        csvExpectedColumnCount: 7,
        csvHeaderColumnCount: 7,
        csvMinColumnCount: 2,
        csvMaxColumnCount: 7,
        csvInvalidRowCount: 1,
      },
    ],
  ] as const)
    test(name, async () => {
      const { value, records } = await capture(async () => {
        try {
          await collect(provider(1, 200, false, { csvBody, csvMediaType }));
        } catch (error) {
          return failure("collect", error);
        }
        throw new Error("expected refusal");
      });
      expect(value.diagnostics).toMatchObject({
        reason: "history_csv_invalid",
        csvFailure,
        ...shape,
      });
      expect(records).toContainEqual(
        expect.objectContaining({ stage: "history-csv", outcome: "failed", csvFailure, ...shape }),
      );
      expect(JSON.stringify({ value, records })).not.toContain(privateValue);
    });
});
