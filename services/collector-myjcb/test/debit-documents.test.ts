import { expect, spyOn, test } from "bun:test";
import { collectDebit, debitDocumentFilename, debitDocumentOffers } from "../src/debit";
import type { ReadResponse } from "../src/client";
import { myJcbRunPlan } from "../src/shared-collection";
import { StopConditionError } from "../src/types";
import { validateMyJcbDebitExport } from "../../../packages/domain/src/myjcb-debit-export";
import { MYJCB_DEBIT_HEADERS } from "../../../packages/domain/src/myjcb-debit-page";
import { artifactDataset } from "../../../packages/application/src/collection/descriptors";
import { debitExportBytes } from "../../../packages/parsers/test/myjcb-document-fixture";

const CSV = debitExportBytes("csv");
const PDF = debitExportBytes("pdf");

const row = ["本人", "2030/02/04", "架空店舗", "1,200", "", "000001"];
const table = `<table><tr>${MYJCB_DEBIT_HEADERS.ordinary.map((s) => `<th>${s}</th>`).join("")}</tr><tr>${row.map((s) => `<td>${s}</td>`).join("")}</tr></table>`;
const offers = (sequence: number) =>
  `<a href="debitDetailCsv.html?seq=${sequence}">CSV</a><a href="/iss-pc/member/debit/details/debitDetailPdf.html?seq=${sequence}">PDF</a>`;
const page = (sequence: string, extra = "") =>
  `<select name="seq"><option value="${sequence}" selected>2030年1月16日～2030年2月15日分</option></select><div class="pc-disp">${table}</div>${extra}`;
const response = (body: Uint8Array | string, contentType = "text/html; charset=utf-8") =>
  ({
    url: new URL("https://my.jcb.co.jp/"),
    status: 200,
    contentType,
    body: (typeof body === "string" ? new TextEncoder().encode(body) : Uint8Array.from(body))
      .buffer,
  }) satisfies ReadResponse;

function debitClient(
  file: (operation: string) => ReadResponse | Promise<ReadResponse>,
  offered = "14",
) {
  const calls: string[] = [];
  return {
    calls,
    client: {
      async get(
        operation: string,
        query?: URLSearchParams,
        options?: { maxResponseBytes: number },
      ) {
        calls.push(`${operation}:${query?.get("seq") ?? ""}`);
        if (operation === "debit-menu")
          return response(
            '<a href="/iss-pc/member/debit/details/debitDetail.html?seq=0">最新</a><select name="seq"><option value="13">過去</option><option value="14">過去</option></select>',
          );
        if (operation === "debit-detail") {
          const sequence = query!.get("seq")!;
          return response(page(sequence, sequence === offered ? offers(Number(offered)) : ""));
        }
        if (options === undefined) throw new Error("export read without a bound");
        return file(operation);
      },
    } as never,
  };
}

test("only an exact offer for the page's own period is a debit file offer", () => {
  expect(debitDocumentOffers(offers(14), 14)).toEqual(["csv", "pdf"]);
  expect(debitDocumentOffers(offers(14), 13)).toEqual([]);
  for (const href of [
    "debitDetailCsv.html?seq=14&x=1",
    "debitDetailCsv.html?seq=14#top",
    "https://example.com/iss-pc/member/debit/details/debitDetailCsv.html?seq=14",
    "/iss-pc/member/debit/od_details/debitDetailCsv.html?seq=14",
    "debitDetailCsv.html?seq=15",
    "debitDetailCsv.html",
  ])
    expect(debitDocumentOffers(`<a href="${href}">CSV</a>`, 14)).toEqual([]);
  // Empty periods offer nothing, so nothing is requested.
  expect(debitDocumentOffers(page("1"), 1)).toEqual([]);
});

test("the offered debit files are kept byte for byte on the connection unit with no dataset", async () => {
  const { client, calls } = debitClient((operation) =>
    operation === "debit-csv"
      ? response(CSV, "text/csv;charset=Windows-31j")
      : response(PDF, "application/pdf"),
  );
  const result = await collectDebit(client);
  expect(calls).toEqual([
    "debit-menu:",
    "debit-detail:0",
    "debit-detail:13",
    "debit-detail:14",
    "debit-csv:14",
    "debit-pdf:14",
  ]);
  // Files are not periods: the count stays the pages read.
  expect(result.periodCount).toBe(3);
  expect(result.unreadMonths).toEqual([]);
  const files = result.artifacts.filter(
    (a) => a.dataset.startsWith("debit-") && !a.filename.endsWith(".html"),
  );
  expect(files.map((a) => [a.dataset, a.filename, a.mediaType])).toEqual([
    ["debit-csv", "debit-document-14.csv", "text/csv; charset=windows-31j"],
    ["debit-pdf", "debit-document-14.pdf", "application/pdf"],
  ]);
  const plan = await myJcbRunPlan({
    schemaVersion: "1",
    runId: "synthetic-run",
    startedAt: "2030-03-01T00:00:00Z",
    completedAt: "2030-03-01T00:00:00Z",
    status: "success",
    trigger: "scheduled",
    failures: [],
    connections: [
      {
        summary: {
          connectionId: "root--kyoto-jcb-debit",
          bootstrapMode: "session",
          status: "success",
          cardCount: 1,
          periodCount: result.periodCount,
          artifactCount: result.artifacts.length,
        },
        artifacts: result.artifacts,
      },
    ],
  });
  for (const [kind, bytes, mediaType] of [
    ["csv", CSV, "text/csv"],
    ["pdf", PDF, "application/pdf"],
  ] as const) {
    const artifact = plan.artifacts.find(
      (a) => a.artifactKey === `root--kyoto-jcb-debit/debit-document-14.${kind}`,
    )!;
    expect(artifact.role).toBe("provider_export");
    expect(artifact.mediaType).toBe(mediaType);
    expect(artifact.unitKey).toBe("root--kyoto-jcb-debit");
    if (artifact.body.kind !== "bytes") throw new Error("missing bytes");
    expect([...artifact.body.bytes]).toEqual([...bytes]);
    // No parser reads it: the registration table names no dataset for the key.
    expect(artifactDataset("myjcb", artifact)).toBeNull();
  }
});

test("a debit file that is refused, fails or exceeds the budget is logged and never fails the period", async () => {
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  try {
    const refused = debitClient((operation) =>
      operation === "debit-csv"
        ? response(PDF, "text/csv;charset=Windows-31j")
        : Promise.reject(
            Object.assign(new StopConditionError("MyJCB debit-pdf returned HTTP 500"), {
              httpStatus: 500,
            }),
          ),
    );
    const result = await collectDebit(refused.client);
    expect(result.stop).toBeUndefined();
    expect(result.periodCount).toBe(3);
    expect(result.artifacts.some((a) => a.filename.startsWith("debit-document-"))).toBe(false);
    const events = warn.mock.calls.map((call) => JSON.parse(String(call[0])));
    expect(events).toEqual([
      {
        event: "myjcb-debit-document-skipped",
        sequence: 14,
        kind: "csv",
        code: "myjcb_statement_export_unsupported",
      },
      {
        event: "myjcb-debit-document-skipped",
        sequence: 14,
        kind: "pdf",
        code: "myjcb_statement_export_unavailable",
      },
    ]);

    warn.mockClear();
    const spent = debitClient(() => {
      throw new Error("no file may be requested without budget");
    });
    const empty = await collectDebit(spent.client, { remainingBytes: 0 });
    expect(spent.calls.some((call) => call.startsWith("debit-csv"))).toBe(false);
    expect(empty.artifacts.some((a) => a.filename.startsWith("debit-document-"))).toBe(false);
    expect(warn.mock.calls.map((call) => JSON.parse(String(call[0])).code)).toEqual([
      "myjcb_statement_export_budget_exhausted",
      "myjcb_statement_export_budget_exhausted",
    ]);

    // The shared run budget is spent by what was kept.
    const budget = { remainingBytes: CSV.byteLength + PDF.byteLength + 1 };
    const kept = debitClient((operation) =>
      operation === "debit-csv"
        ? response(CSV, "text/csv;charset=Windows-31j")
        : response(PDF, "application/pdf"),
    );
    await collectDebit(kept.client, budget);
    expect(budget.remainingBytes).toBe(1);
  } finally {
    warn.mockRestore();
  }
});

test("session denial on a debit file stops the debit reads and keeps what was read", async () => {
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  try {
    for (const status of [302, 401, 403, 429]) {
      warn.mockClear();
      const denied = debitClient(
        () =>
          Promise.reject(
            Object.assign(new StopConditionError(`MyJCB debit-csv stopped at HTTP ${status}`), {
              httpStatus: status,
            }),
          ),
        "13",
      );
      const result = await collectDebit(denied.client);
      // Neither the sibling PDF nor the next period is requested.
      expect(denied.calls).toEqual([
        "debit-menu:",
        "debit-detail:0",
        "debit-detail:13",
        "debit-csv:13",
      ]);
      expect(result.stop).toEqual({ code: "debit", position: 13, capturedMonthCount: 2 });
      expect(result.periodCount).toBe(2);
      expect(result.artifacts.map((a) => a.filename)).toEqual([
        "debit-menu.html",
        "debit-detail-00.html",
        "debit-detail-13.html",
      ]);
      expect(warn.mock.calls.map((call) => JSON.parse(String(call[0])))).toEqual([
        {
          event: "myjcb-debit-document-skipped",
          sequence: 13,
          kind: "csv",
          code: "myjcb_statement_export_unavailable",
        },
      ]);
    }
  } finally {
    warn.mockRestore();
  }
});

test("the debit file envelope is the observed one only", () => {
  expect(() => validateMyJcbDebitExport("csv", CSV)).not.toThrow();
  expect(() => validateMyJcbDebitExport("pdf", PDF)).not.toThrow();
  const text = new TextDecoder("shift_jis").decode(CSV);
  for (const changed of [
    // The section line names the paid section.
    CSV.slice(CSV.indexOf(0x0a) + 1),
    // A UTF-8 file is not the observed CP932 file.
    new TextEncoder().encode(text),
    new TextEncoder().encode(""),
  ])
    expect(() => validateMyJcbDebitExport("csv", changed)).toThrow();
  expect(() =>
    validateMyJcbDebitExport("pdf", new TextEncoder().encode("<html></html>")),
  ).toThrow();
  expect(() => validateMyJcbDebitExport("pdf", PDF.slice(0, 20))).toThrow();
  expect(debitDocumentFilename(0, "pdf")).toBe("debit-document-00.pdf");
  expect(() => debitDocumentFilename(15, "csv")).toThrow();
});

test("the run plan refuses a debit file whose metadata or bytes disagree", async () => {
  const plan = (artifact: Record<string, unknown>) =>
    myJcbRunPlan({
      schemaVersion: "1",
      runId: "synthetic-run",
      startedAt: "2030-03-01T00:00:00Z",
      completedAt: "2030-03-01T00:00:00Z",
      status: "success",
      trigger: "scheduled",
      failures: [],
      connections: [
        {
          summary: {
            connectionId: "synthetic",
            bootstrapMode: "session",
            status: "success",
            cardCount: 1,
            periodCount: 1,
            artifactCount: 1,
          },
          artifacts: [
            {
              dataset: "debit-csv",
              filename: "debit-document-14.csv",
              body: CSV.slice().buffer,
              mediaType: "text/csv; charset=windows-31j",
              statementState: "debit",
              ...artifact,
            } as never,
          ],
        },
      ],
    });
  await expect(plan({})).resolves.toBeDefined();
  for (const change of [
    { filename: "debit-document-15.csv" },
    { filename: "debit-document-14.pdf" },
    { mediaType: "text/csv" },
    { statementState: "confirmed" },
    { period: "2030-01" },
    { body: PDF.slice().buffer },
  ])
    await expect(plan(change)).rejects.toThrow();
});
