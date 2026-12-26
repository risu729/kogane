import { afterEach, describe, expect, mock, spyOn, test } from "bun:test";
import { FakeR2Bucket } from "../../../packages/collection/test/fake-bucket";
import type { CollectionManifest } from "../src/model";
import { parseTerminalManifest } from "../../../packages/collection/src/index";
import {
  CONTAINER_RUN_HEADER,
  type ContainerRun,
} from "../../../packages/collection/src/container-run";
import {
  FakeContainer,
  fakeContainerState,
  leaseLostBy,
} from "../../../packages/collection/test/fake-container";
import { LOGIN_BINDINGS } from "./login-fixture";

let container: {
  beginRun(run?: ContainerRun): Promise<void>;
  fetch(request: Request): Promise<Response>;
  endRun(runId?: string): Promise<{ destroyed: boolean }>;
};
/** The container that collected before. It only stands aside. */
let previous = { standAside: async (_run?: ContainerRun): Promise<void> => undefined };
mock.module("@cloudflare/containers", () => ({
  Container: FakeContainer,
  getContainer: () => previous,
}));
const { alarmCollection, GlobalPassCollectorContainer, relayOutcome, runCollection } =
  await import("../src/worker");
const spies: ReturnType<typeof spyOn>[] = [];
afterEach(() => {
  previous = { standAside: async () => undefined };
  for (const spy of spies.splice(0)) spy.mockRestore();
});

function fixtureHtml(): string {
  return (
    "<!DOCTYPE html><html><head></head><body><h1>ご利用明細</h1>" +
    '<input type="hidden" name="cc" value="01006">' +
    '<input type="hidden" name="engUseFlg" value="0">' +
    '<input type="hidden" name="nablarch_needs_hidden_encryption" value="1">' +
    ["private-state1", "private-state2", "private-state3", ""]
      .map((value) => `<input type="hidden" name="nablarch_hidden" value="${value}">`)
      .join("") +
    '<input type="hidden" name="nablarch_submit" value="1">'.repeat(4) +
    "<form></form>".repeat(5) +
    "</body></html>"
  );
}
const metadata = {
  type: "metadata",
  availableMonths: ["2099-02", "2099-01"],
  selectedMonths: ["2099-02", "2099-01"],
  browserVersion: "synthetic",
};
const artifact = { type: "artifact", month: "2099-02", page: 1, pageCount: 1, html: fixtureHtml() };

test("stored diagnostics separate rolling run coverage from incomplete acquisition", async () => {
  const result = await run([metadata, artifact]);
  const stored = result.logs
    .map((line) => JSON.parse(line))
    .find((r) => r.event === "globalpass-collection-stored");
  expect(stored).toMatchObject({
    status: "partial",
    coverageStatus: "partial",
    unitCoverageStatus: "partial",
    coverageReason: "rolling-window",
  });
});

async function run(
  records: unknown[],
  options: {
    httpStatus?: number;
    teardownError?: boolean;
    loggerThrows?: boolean;
    startError?: unknown;
  } = {},
) {
  const logs: string[] = [];
  for (const level of ["log", "warn", "error"] as const) {
    spies.push(
      spyOn(console, level).mockImplementation((line) => {
        if (options.loggerThrows) throw new Error("logger unavailable");
        logs.push(String(line));
      }),
    );
  }
  let destroyed = 0;
  let sentBody: Record<string, string> = {};
  let manifest: CollectionManifest | undefined;
  const data = new FakeR2Bucket();
  container = {
    async beginRun() {
      if (Object.hasOwn(options, "startError")) throw options.startError;
    },
    async fetch(request) {
      sentBody = await request.json();
      return new Response(records.map((record) => JSON.stringify(record)).join("\n") + "\n", {
        status: options.httpStatus ?? 200,
      });
    },
    async endRun() {
      destroyed++;
      if (options.teardownError) throw new Error("private-teardown");
      return { destroyed: true };
    },
  };
  const env = {
    ...LOGIN_BINDINGS,
    RELAY_TOKEN: "private-relay-token",
    RELAY_PUBLIC_URL: "wss://relay.test/tcp?network=tamia",
    COLLECTOR_CONTAINER: {},
    COLLECTOR: { getByName: () => container },
    DATA: data,
  };
  const response = await runCollection(env as unknown as Env, "daily");
  const result = response;
  const saved = data.entries.get(String(result.manifestKey));
  if (saved) manifest = JSON.parse(new TextDecoder().decode(saved.bytes));
  return {
    response,
    result,
    manifest,
    logs,
    destroyed,
    sentBody,
    stored: new Map([...data.entries].map(([key, entry]) => [key, entry.bytes])),
  };
}

test("the scheduled day or a request decides which months the container walks", async () => {
  spies.push(spyOn(console, "log").mockImplementation(() => undefined));
  const months = ["2099-03", "2099-02", "2099-01"];
  const ordinary = Date.parse("2099-03-19T18:17:00Z");
  const fifteenth = Date.parse("2099-03-14T18:17:00Z");
  for (const [scheduledTime, requested, mode, selected] of [
    [ordinary, undefined, "daily", months.slice(0, 2)],
    [fifteenth, undefined, "backfill", months],
    [ordinary, true, "backfill", months],
  ] as const) {
    let sentMode: unknown;
    container = {
      async beginRun() {},
      async fetch(request) {
        sentMode = ((await request.json()) as { mode?: unknown }).mode;
        const records = [
          { ...metadata, availableMonths: months, selectedMonths: selected },
          ...selected.map((month) => ({ ...artifact, month })),
          { type: "logout", failed: false },
        ];
        return new Response(records.map((record) => JSON.stringify(record)).join("\n") + "\n");
      },
      async endRun() {
        return { destroyed: true };
      },
    };
    const data = new FakeR2Bucket();
    const env = {
      ...LOGIN_BINDINGS,
      RELAY_TOKEN: "private-relay-token",
      RELAY_PUBLIC_URL: "wss://relay.test/tcp?network=tamia",
      COLLECTOR_CONTAINER: {},
      COLLECTOR: { getByName: () => container },
      DATA: data,
    } as unknown as Env;
    const result = await alarmCollection(env, "17 18 * * *", scheduledTime, requested);
    expect(result.status).toBe("completed");
    expect(sentMode).toBe(mode);
    const terminal = [...data.entries].find(([key]) => key.endsWith("/terminal.json"))!;
    const manifest = parseTerminalManifest(JSON.parse(new TextDecoder().decode(terminal[1].bytes)));
    expect(manifest.providerOutcome).toBe("success");
    expect(manifest.artifacts.map((entry) => entry.artifactKey)).toEqual([
      ...selected.map((month) => `activity-${month}.html`).reverse(),
      "manifest.json",
    ]);
  }
});

describe("GLOBAL PASS diagnostics preserve the current collection contract", () => {
  test("complete data and a failed logout publish successful complete units with a durable flag", async () => {
    const r = await run([
      metadata,
      artifact,
      { ...artifact, month: "2099-01" },
      { type: "logout", failed: true },
    ]);
    expect(r.manifest).toMatchObject({
      status: "success",
      captureComplete: true,
      logoutFailed: true,
      failures: [],
    });
    if (!r.result.shared) throw new Error("missing shared publication");
    const bytes = r.stored.get(r.result.shared.terminalKey)!;
    const terminal = parseTerminalManifest(JSON.parse(new TextDecoder().decode(bytes)));
    expect(terminal.providerOutcome).toBe("success");
    expect(terminal.coverageStatus).toBe("partial");
    expect(terminal.units[0]?.coverageStatus).toBe("complete");
    expect(terminal.reports).toContainEqual({
      reportRef: "logout",
      reportKind: "logout",
      scope: "run",
      outcome: "failed",
      safeErrorCode: "logout_failed",
    });
    expect(terminal.artifacts.filter((a) => a.unitKey === "account")).toHaveLength(2);
    expect(
      r.logs
        .map((line) => JSON.parse(line))
        .find((record) => record.event === "globalpass-collection-stored"),
    ).toMatchObject({ status: "success", logoutFailed: true });
  });
  test("logout flags cannot disguise incomplete collection or admit later artifacts", async () => {
    for (const records of [
      [metadata, artifact, { type: "logout", failed: true }],
      [
        metadata,
        artifact,
        { ...artifact, month: "2099-01" },
        { type: "logout", failed: true },
        artifact,
      ],
      [
        metadata,
        artifact,
        { ...artifact, month: "2099-01" },
        { type: "logout", failed: "private-value" },
      ],
    ]) {
      const r = await run(records);
      expect(r.manifest?.status).toBe("partial");
      expect(r.manifest?.failures.map((failure) => failure.errorCode)).toContain(
        "container_contract_invalid",
      );
    }
  });
  test("retains sanitized partial evidence with a completed shared terminal", async () => {
    const r = await run([
      metadata,
      artifact,
      {
        type: "error",
        operation: "browser-collection",
        errorType: "Error",
        errorCode: "browser_collection_failed",
      },
    ]);
    expect(r.response.status).not.toBe("success");
    expect(r.manifest?.schemaVersion).toBe("globalpass-browser-poc-v3");
    expect(r.manifest?.status).toBe("partial");
    expect(r.manifest?.artifacts).toHaveLength(1);
    expect(r.manifest?.failures.map((f) => f.errorCode)).toEqual([
      "browser_collection_failed",
      "selected_month_missing",
    ]);
    expect(r.result).not.toHaveProperty("central");
    expect(new TextDecoder().decode([...r.stored.values()][0] as Uint8Array)).not.toContain(
      "private-state",
    );
    // The internal relay, which needs no token.
    expect(r.sentBody.relayUrl).toBe(`ws://relay.internal/tcp?runId=${r.manifest!.runId}`);
    expect(r.sentBody).not.toHaveProperty("relayToken");
    expect(r.logs.join("\n")).not.toContain("private-");
    expect(r.destroyed).toBe(1);
  });
  test("HTTP failure is logged inside request stage and still stores a failed manifest", async () => {
    const r = await run([], { httpStatus: 503 });
    expect(r.manifest?.status).toBe("failed");
    expect(r.manifest?.artifacts).toHaveLength(0);
    expect(r.manifest?.failures[0]?.errorCode).toBe("browser_collection_failed");
    const events = r.logs.map((line) => JSON.parse(line));
    expect(
      events.some(
        (e) => e.stage === "container-request" && e.outcome === "failed" && e.httpStatus === 503,
      ),
    ).toBe(true);
    expect(events.some((e) => e.stage === "container-request" && e.outcome === "success")).toBe(
      false,
    );
    expect(r.destroyed).toBe(1);
  });
  test("rejects duplicate metadata without losing the first artifact", async () => {
    const r = await run([metadata, artifact, metadata]);
    expect(r.manifest?.status).toBe("partial");
    expect(r.manifest?.artifacts).toHaveLength(1);
    expect(r.manifest?.failures[0]?.errorCode).toBe("container_contract_invalid");
  });
  test("throwing loggers and failed teardown cannot change successful capture", async () => {
    const r = await run([metadata, artifact, { ...artifact, month: "2099-01" }], {
      loggerThrows: true,
      teardownError: true,
    });
    expect(r.response.status).toBe("success");
    expect(r.manifest?.status).toBe("success");
    expect(r.manifest?.captureComplete).toBe(true);
    expect(r.manifest?.paginationStatus).toBe("pages_walked");
    expect(r.destroyed).toBe(1);
  });
  test("throwing loggers preserve an original collection failure and one teardown", async () => {
    const r = await run([], { httpStatus: 503, loggerThrows: true });
    expect(r.response.status).not.toBe("success");
    expect(r.manifest?.status).toBe("failed");
    expect(r.manifest?.artifacts).toHaveLength(0);
    expect(r.manifest?.failures[0]?.errorCode).toBe("browser_collection_failed");
    expect(r.destroyed).toBe(1);
    expect([...r.stored.keys()].filter((key) => key.endsWith("/terminal.json"))).toHaveLength(1);
  });
});

describe("GLOBAL PASS relay outcome", () => {
  test.each([
    [{ failure: undefined, peerClosed: true, readEnded: true, opened: true }, "peer-closed"],
    [
      {
        failure: { side: "read" as const, afterPeerClosed: true },
        peerClosed: true,
        readEnded: false,
        opened: true,
      },
      "peer-closed",
    ],
    [{ failure: undefined, peerClosed: false, readEnded: true, opened: true }, "upstream-closed"],
    [
      {
        failure: { side: "read" as const, afterPeerClosed: false },
        peerClosed: false,
        readEnded: false,
        opened: false,
      },
      "upstream-connect-failed",
    ],
    [
      {
        failure: { side: "read" as const, afterPeerClosed: false },
        peerClosed: true,
        readEnded: false,
        opened: true,
      },
      "upstream-read-failed",
    ],
    [
      {
        failure: { side: "write" as const, afterPeerClosed: false },
        peerClosed: false,
        readEnded: true,
        opened: true,
      },
      "upstream-write-failed",
    ],
  ] as const)("%j ends as %s", (input, outcome) => {
    expect(relayOutcome(input)).toBe(outcome);
  });
});

describe("GLOBAL PASS container failure codes", () => {
  test("a challenge timeout reaches the manifest, the terminal and the log as closed codes", async () => {
    const r = await run([
      {
        type: "error",
        operation: "browser-collection",
        errorType: "TimeoutError",
        errorCode: "globalpass_challenge_timeout",
        stage: "challenge",
        challengeAttempts: 3,
        lastHttpStatus: 401,
      },
    ]);
    expect(r.manifest?.status).toBe("failed");
    expect(r.manifest?.failures[0]).toEqual({
      operation: "browser-collection",
      errorType: "TimeoutError",
      errorCode: "globalpass_challenge_timeout",
      stage: "challenge",
      challengeAttempts: 3,
      lastHttpStatus: 401,
    });
    expect(r.result.shared?.outcome).toBeDefined();
    const terminalKey = [...r.stored.keys()].find((key) => key.endsWith("/terminal.json"));
    const terminal = JSON.parse(new TextDecoder().decode(r.stored.get(terminalKey!)!));
    expect(JSON.stringify(terminal)).toContain('"safeErrorCode":"globalpass_challenge_timeout"');
    const events = r.logs.map((line) => JSON.parse(line));
    expect(
      events.find((e) => e.stage === "browser-collection" && e.outcome === "failed"),
    ).toMatchObject({
      category: "challenge",
      errorType: "TimeoutError",
      code: "globalpass_challenge_timeout",
    });
    const terminalLine = events.find((e) => e.stage === "terminal");
    expect(terminalLine).toMatchObject({ outcome: "failed" });
    expect(terminalLine).not.toHaveProperty("errorType");
    expect(terminalLine).not.toHaveProperty("category");
  });
  test("a container error name outside the closed set is stored as UnknownError", async () => {
    const r = await run([
      {
        type: "error",
        operation: "browser-collection",
        errorType: "PrivateProviderName",
        errorCode: "globalpass_login_rejected",
        stage: "login-submit",
      },
    ]);
    expect(r.manifest?.failures[0]).toMatchObject({
      errorType: "UnknownError",
      errorCode: "globalpass_login_rejected",
    });
    expect(JSON.stringify(r.manifest) + r.logs.join("\n")).not.toContain("Private");
  });
  test.each([
    ["a custom name", Object.assign(new Error("private-message"), { name: "PrivateProviderName" })],
    ["a non-Error value", "private-provider-text"],
    [
      "a throwing name getter",
      Object.defineProperty(new Error("private-message"), "name", {
        get() {
          throw new Error("private-getter");
        },
      }),
    ],
  ])("a Worker-side failure with %s is stored as UnknownError", async (_label, startError) => {
    const r = await run([], { startError });
    expect(r.manifest?.failures[0]).toMatchObject({
      operation: "browser-collection",
      errorType: "UnknownError",
      errorCode: "browser_collection_failed",
    });
    expect(JSON.stringify(r.manifest) + r.logs.join("\n")).not.toMatch(/private|Private/u);
  });
  test("a code outside the closed list is a contract failure, not a stored code", async () => {
    const r = await run([
      {
        type: "error",
        operation: "browser-collection",
        errorType: "Error",
        errorCode: "private-provider-text",
      },
    ]);
    expect(r.manifest?.failures[0]?.errorCode).toBe("container_contract_invalid");
    expect(JSON.stringify(r.manifest)).not.toContain("private-");
  });
  test.each([
    { stage: "private-stage" },
    { challengeAttempts: 11 },
    { challengeAttempts: 1.5 },
    { lastHttpStatus: 200 },
    { lastHttpStatus: "401" },
    { extra: true },
  ])("an error record with %j is refused", async (field) => {
    const r = await run([
      {
        type: "error",
        operation: "browser-collection",
        errorType: "Error",
        errorCode: "globalpass_login_rejected",
        ...field,
      },
    ]);
    expect(r.manifest?.failures[0]?.errorCode).toBe("container_contract_invalid");
  });
});

// Each of the sanitizer's four refusals, driven through the Worker from the
// container stream. The pages carry `private-` markers where a provider value
// would be; none may reach a log line, the manifest or DATA.
const refusals: Array<{ code: string; expectation: string; html: () => string }> = [
  {
    code: "globalpass_html_contract_invalid",
    expectation: "credential_field",
    html: () =>
      fixtureHtml().replace(
        "</body>",
        '<input type="password" id="password" value="private-password-field"></body>',
      ),
  },
  {
    code: "globalpass_html_redaction_failed",
    expectation: "redaction_count_mismatch",
    // A `nablarch_hidden` input without `type="hidden"`: redacted, but not
    // counted by the shape, so the counts disagree.
    html: () =>
      fixtureHtml().replace(
        "</body>",
        '<input name="nablarch_hidden" value="private-untyped-state"></body>',
      ),
  },
  {
    code: "globalpass_html_shape_unreviewed",
    expectation: "variant_unmatched",
    html: () => fixtureHtml().replace('<input type="hidden" name="nablarch_submit" value="1">', ""),
  },
  {
    code: "globalpass_html_utf8_invalid",
    expectation: "utf8_invalid",
    html: () => fixtureHtml().replace("</body>", "\ud800</body>"),
  },
];

describe("GLOBAL PASS sanitizer refusals carry their closed code", () => {
  for (const refusal of refusals) {
    test(refusal.code, async () => {
      const r = await run([
        metadata,
        { type: "artifact", month: "2099-02", page: 1, pageCount: 1, html: refusal.html() },
        { ...artifact, month: "2099-01" },
      ]);
      expect(r.manifest?.status).toBe("partial");
      expect(r.manifest?.artifacts.map((a) => a.month)).toEqual(["2099-01"]);
      expect(r.manifest?.failures).toEqual([
        {
          operation: "sanitization",
          errorType: "GlobalPassSanitizerError",
          errorCode: refusal.code as CollectionManifest["failures"][number]["errorCode"],
          artifactKey: "activity-2099-02.html",
          expectationCode:
            refusal.expectation as CollectionManifest["failures"][number]["expectationCode"],
        },
      ]);
      const events = r.logs.map((line) => JSON.parse(line) as Record<string, unknown>);
      const failed = events.filter((e) => e.stage === "artifact-write" && e.outcome === "failed");
      expect(failed).toHaveLength(1);
      expect(failed[0]).toMatchObject({
        event: "collector-diagnostic",
        source: "prestia-globalpass",
        category: "response",
        errorType: "GlobalPassSanitizerError",
        code: refusal.code,
        shape: { expectation: refusal.expectation, summarized: true },
      });
      // The run's terminal carries the code as its safe error code.
      const stored = [...r.stored.values()].map((bytes) => new TextDecoder().decode(bytes));
      const terminal = stored.find((body) => body.includes('"safeErrorCode"'));
      expect(terminal).toContain(`"safeErrorCode":"${refusal.code}"`);
      // Nothing of the refused page leaves: no marker, no password field, no
      // page heading, anywhere in the logs, the manifest or DATA.
      for (const text of [r.logs.join("\n"), JSON.stringify(r.manifest), ...stored]) {
        expect(text).not.toContain("private-");
        expect(text).not.toContain('type="password"');
      }
      expect([r.logs.join("\n"), JSON.stringify(r.manifest)].join("\n")).not.toContain(
        "ご利用明細",
      );
    });
  }
});

// Synthetic pages in the observed Nablarch pager shape (2026-10-04): two
// identical pagers per page, an enabled link is `a.nablarch_nextSubmit` /
// `a.nablarch_prevSubmit` posting to the activity path, a disabled one is
// text; two `table.tableStyle4` per statement block. Counts are placeholders.
type Language = "en" | "ja";
function pagerHtml(total: number, index: number, count: number, language: Language): string {
  const labels =
    language === "en"
      ? {
          found: `Found ${total} Result`,
          page: `[${index}/${count}page]`,
          back: "Back",
          next: "Next",
        }
      : {
          found: `検索結果 ${total}件`,
          page: `[${index}/${count}ページ]`,
          back: "前へ",
          next: "次へ",
        };
  const link = (kind: "prev" | "next", label: string, enabled: boolean) =>
    enabled
      ? `<a class="nablarch_${kind}Submit" name="${kind}Submit" href="/p/statementInquiry/RW1313010201" onclick="return window.nablarch_submit(event, this);" tabindex="0">${label}</a>`
      : label;
  return (
    '<div class="nablarch_paging">' +
    `<div class="resultCountHeader">${labels.found}</div>` +
    `<div class="nablarch_currentPageNumber">${labels.page}</div>` +
    `<div class="nablarch_prevSubmit">${link("prev", labels.back, index > 1)}</div>` +
    `<div class="nablarch_nextSubmit">${link("next", labels.next, index < count)}</div>` +
    "</div>"
  );
}
function pagedHtml(
  total: number,
  index: number,
  count: number,
  blocks: number,
  language: Language = "en",
): string {
  const pager = pagerHtml(total, index, count, language);
  const block =
    '<table class="tableStyle4"><tr><td>SYNTHETIC</td></tr></table>' +
    '<table class="tableStyle4"><tr><td>SYNTHETIC</td></tr></table>';
  return fixtureHtml().replace("</body>", `${pager}${block.repeat(blocks)}${pager}</body>`);
}
function pageRecord(
  month: string,
  page: number,
  pageCount: number,
  html: string,
): Record<string, unknown> {
  return { type: "artifact", month, page, pageCount, html };
}
const emptyMonth = (month: string) => pageRecord(month, 1, 1, fixtureHtml());
function events(r: { logs: string[] }, name: string): Record<string, unknown>[] {
  return r.logs
    .map((line) => JSON.parse(line) as Record<string, unknown>)
    .filter((e) => e.event === name);
}

describe("GLOBAL PASS months are walked page by page", () => {
  for (const language of ["en", "ja"] as const) {
    test(`a two-page month walked whole is success, one artifact per page (${language})`, async () => {
      const r = await run([
        metadata,
        pageRecord("2099-02", 1, 2, pagedHtml(16, 1, 2, 10, language)),
        pageRecord("2099-02", 2, 2, pagedHtml(16, 2, 2, 6, language)),
        emptyMonth("2099-01"),
      ]);
      expect(r.response.status).toBe("success");
      expect(r.manifest?.status).toBe("success");
      expect(r.manifest?.failures).toEqual([]);
      const terminal = [...r.stored.values()]
        .map((bytes) => new TextDecoder().decode(bytes))
        .find((body) => body.includes('"units"'));
      // Each manifest entry names its page's content-addressed object, the
      // one the terminal stores under the page's file name.
      const named = new Map(
        (
          JSON.parse(terminal!) as {
            artifacts: { artifactKey: string; storageRef: { key: string } }[];
          }
        ).artifacts.map((entry) => [entry.storageRef.key, entry.artifactKey]),
      );
      expect(r.manifest?.artifacts.map((a) => [a.month, a.page, named.get(a.key)])).toEqual([
        ["2099-02", 1, "activity-2099-02.html"],
        ["2099-02", 2, "activity-2099-02-p2.html"],
        ["2099-01", 1, "activity-2099-01.html"],
      ]);
      expect(terminal).toContain('"coverageStatus":"complete"');
      expect(terminal).toContain('"artifactKey":"activity-2099-02-p2.html"');
      expect(events(r, "globalpass-activity-pages")).toEqual([
        {
          event: "globalpass-activity-pages",
          runId: r.manifest!.runId,
          monthIndex: 0,
          page: 1,
          walkPageCount: 2,
          statedTotal: 16,
          pageIndex: 1,
          pageCount: 2,
          statementBlocks: 10,
        },
        {
          event: "globalpass-activity-pages",
          runId: r.manifest!.runId,
          monthIndex: 0,
          page: 2,
          walkPageCount: 2,
          statedTotal: 16,
          pageIndex: 2,
          pageCount: 2,
          statementBlocks: 6,
        },
        {
          event: "globalpass-activity-pages",
          runId: r.manifest!.runId,
          monthIndex: 1,
          page: 1,
          walkPageCount: 1,
          statedTotal: null,
          pageIndex: null,
          pageCount: null,
          statementBlocks: 0,
        },
      ]);
      expect(events(r, "globalpass-activity-coverage")).toEqual([
        {
          event: "globalpass-activity-coverage",
          runId: r.manifest!.runId,
          monthIndex: 0,
          pagesCaptured: 2,
          walkPageCount: 2,
        },
        {
          event: "globalpass-activity-coverage",
          runId: r.manifest!.runId,
          monthIndex: 1,
          pagesCaptured: 1,
          walkPageCount: 1,
        },
      ]);
      // The log lines name a month by its position only, and carry no page text.
      // The run id is a random UUID whose groups can read `2099-`: it is
      // replaced, so a page date is found only where a line really carries it.
      const logs = r.logs.join("\n").replaceAll(r.manifest!.runId, "<run>");
      expect(logs).not.toContain("2099-");
      expect(logs).not.toContain("SYNTHETIC");
      expect(logs).not.toContain("Found");
      expect(logs).not.toContain("検索結果");
    });
  }

  test("a [1/1page] month and an empty month are both whole", async () => {
    const r = await run([
      metadata,
      pageRecord("2099-02", 1, 1, pagedHtml(7, 1, 1, 7)),
      emptyMonth("2099-01"),
    ]);
    expect(r.manifest?.status).toBe("success");
    expect(r.manifest?.failures).toEqual([]);
  });

  const failureOf = (code: string): CollectionManifest["failures"] => [
    {
      operation: "pagination",
      errorType: "PaginationError",
      errorCode: code as CollectionManifest["failures"][number]["errorCode"],
      artifactKey: "activity-2099-02.html",
    },
  ];

  test("an orphan pager control keeps both captures but prevents a complete unit", async () => {
    const broken = fixtureHtml().replace(
      "</body>",
      '<span class="nablarch_nextSubmit">SYNTHETIC</span></body>',
    );
    const r = await run([metadata, pageRecord("2099-02", 1, 1, broken), emptyMonth("2099-01")]);
    expect(r.manifest?.artifacts).toHaveLength(2);
    expect(r.manifest?.failures).toEqual(failureOf("activity_pager_unreadable"));
    expect(r.manifest?.status).toBe("partial");
    expect(r.logs.join("\n")).not.toContain("SYNTHETIC");
  });

  test("pages the container did not send (a stop) leave the month unwalked", async () => {
    const r = await run([
      metadata,
      pageRecord("2099-02", 1, 2, pagedHtml(16, 1, 2, 10)),
      {
        type: "error",
        operation: "browser-collection",
        errorType: "Error",
        errorCode: "browser_collection_failed",
      },
    ]);
    expect(r.manifest?.status).toBe("partial");
    expect(r.manifest?.artifacts.map((a) => a.page)).toEqual([1]);
    expect(r.manifest?.failures.map((f) => f.errorCode)).toEqual([
      "browser_collection_failed",
      "activity_pages_unwalked",
      "selected_month_missing",
    ]);
  });

  test("a month stating more pages than the cap is sent capped and is unwalked", async () => {
    const records = [1, 2, 3, 4, 5].map((page) =>
      pageRecord("2099-02", page, 7, pagedHtml(70, page, 7, 10)),
    );
    const r = await run([metadata, ...records, emptyMonth("2099-01")]);
    expect(r.manifest?.artifacts).toHaveLength(6);
    expect(r.manifest?.failures).toEqual(failureOf("activity_pages_unwalked"));
    expect(r.manifest?.status).toBe("partial");
  });

  test("a total that differs between pages is unreadable", async () => {
    const r = await run([
      metadata,
      pageRecord("2099-02", 1, 2, pagedHtml(16, 1, 2, 10)),
      pageRecord("2099-02", 2, 2, pagedHtml(17, 2, 2, 7)),
      emptyMonth("2099-01"),
    ]);
    expect(r.manifest?.artifacts).toHaveLength(3);
    expect(r.manifest?.failures).toEqual(failureOf("activity_pager_unreadable"));
    expect(r.manifest?.status).toBe("partial");
  });

  test("blocks that do not add up to the total are a mismatch", async () => {
    const r = await run([
      metadata,
      pageRecord("2099-02", 1, 2, pagedHtml(16, 1, 2, 10)),
      pageRecord("2099-02", 2, 2, pagedHtml(16, 2, 2, 5)),
      emptyMonth("2099-01"),
    ]);
    expect(r.manifest?.failures).toEqual(failureOf("activity_total_mismatch"));
    expect(r.manifest?.status).toBe("partial");
    const terminal = [...r.stored.values()]
      .map((bytes) => new TextDecoder().decode(bytes))
      .find((body) => body.includes('"units"'));
    expect(terminal).toContain('"safeErrorCode":"activity_total_mismatch"');
  });

  test("a page whose pager names another page than its walk position is unreadable", async () => {
    // Next did not advance: the container sent page 1's state as page 2.
    const r = await run([
      metadata,
      pageRecord("2099-02", 1, 2, pagedHtml(16, 1, 2, 10)),
      pageRecord("2099-02", 2, 2, pagedHtml(16, 1, 2, 10)),
      emptyMonth("2099-01"),
    ]);
    expect(r.manifest?.failures).toEqual(failureOf("activity_pager_unreadable"));
  });

  test("a refused page leaves its month's other pages stored and the month undecided", async () => {
    const r = await run([
      metadata,
      pageRecord("2099-02", 1, 2, pagedHtml(16, 1, 2, 10)),
      pageRecord(
        "2099-02",
        2,
        2,
        pagedHtml(16, 2, 2, 6).replace(
          '<input type="hidden" name="nablarch_submit" value="1">',
          "",
        ),
      ),
      emptyMonth("2099-01"),
    ]);
    expect(r.manifest?.artifacts.map((a) => [a.month, a.page])).toEqual([
      ["2099-02", 1],
      ["2099-01", 1],
    ]);
    expect(r.manifest?.failures.map((f) => [f.operation, f.errorCode, f.artifactKey])).toEqual([
      ["sanitization", "globalpass_html_shape_unreviewed", "activity-2099-02-p2.html"],
    ]);
    expect(r.manifest?.status).toBe("partial");
  });

  const contractCases: Array<[string, Record<string, unknown>[]]> = [
    [
      "page 2 before page 1",
      [
        pageRecord("2099-02", 2, 2, pagedHtml(16, 2, 2, 6)),
        pageRecord("2099-02", 1, 2, pagedHtml(16, 1, 2, 10)),
      ],
    ],
    [
      "a skipped page",
      [
        pageRecord("2099-02", 1, 3, pagedHtml(26, 1, 3, 10)),
        pageRecord("2099-02", 3, 3, pagedHtml(26, 3, 3, 6)),
      ],
    ],
    [
      "a repeated page",
      [
        pageRecord("2099-02", 1, 2, pagedHtml(16, 1, 2, 10)),
        pageRecord("2099-02", 1, 2, pagedHtml(16, 1, 2, 10)),
      ],
    ],
    [
      "a page count that changes within the month",
      [
        pageRecord("2099-02", 1, 2, pagedHtml(16, 1, 2, 10)),
        pageRecord("2099-02", 2, 3, pagedHtml(16, 2, 2, 6)),
      ],
    ],
    [
      "a page beyond the page count",
      [
        pageRecord("2099-02", 1, 1, pagedHtml(7, 1, 1, 7)),
        pageRecord("2099-02", 2, 1, pagedHtml(7, 1, 1, 7)),
      ],
    ],
    [
      "the next month before the last page",
      [pageRecord("2099-02", 1, 2, pagedHtml(16, 1, 2, 10)), emptyMonth("2099-01")],
    ],
    [
      "page 2 of another month",
      [
        pageRecord("2099-02", 1, 2, pagedHtml(16, 1, 2, 10)),
        pageRecord("2099-01", 2, 2, pagedHtml(16, 2, 2, 6)),
      ],
    ],
    ["a page number beyond the cap", [pageRecord("2099-02", 6, 7, pagedHtml(70, 6, 7, 10))]],
    ["a page number of zero", [pageRecord("2099-02", 0, 1, fixtureHtml())]],
    ["a record without its page", [{ type: "artifact", month: "2099-02", html: fixtureHtml() }]],
  ];
  for (const [name, records] of contractCases) {
    test(`out-of-order page records break the contract: ${name}`, async () => {
      const r = await run([metadata, ...records]);
      expect(r.manifest?.failures.map((f) => f.errorCode)).toContain("container_contract_invalid");
      expect(r.manifest?.status).not.toBe("success");
    });
  }

  test("a stream that ends before the month's last page breaks the contract", async () => {
    const r = await run([
      metadata,
      emptyMonth("2099-02"),
      pageRecord("2099-01", 1, 2, pagedHtml(16, 1, 2, 10)),
    ]);
    expect(r.manifest?.failures.map((f) => f.errorCode)).toEqual([
      "container_contract_invalid",
      "activity_pages_unwalked",
    ]);
    expect(r.manifest?.artifacts).toHaveLength(2);
  });
});

describe("GLOBAL PASS refusal shape is counts and closed codes only", () => {
  // A synthetic page shaped like a statement table, with merchant names,
  // amounts, dates and a card-like number where a provider's values would be.
  const merchant = "SYNTHETIC MERCHANT KOGANEYA";
  const tokens = [merchant, "KOGANEYA", "12,345", "98765", "2099/01/15", "4980-1234-5678-9012"];
  const refusedPage = () =>
    fixtureHtml()
      .replace("<h1>ご利用明細</h1>", "<title>ご利用明細</title><h1>ご利用明細</h1>")
      .replace(
        "</body>",
        '<table class="private-table-class"><tr><th>日付</th><th>店名</th><th>金額</th></tr>' +
          `<tr><td>2099/01/15</td><td>${merchant}</td><td>12,345</td></tr>` +
          `<tr><td data-ref="98765">4980-1234-5678-9012</td><td>x</td><td>y</td></tr></table>` +
          '<script>var session = "private-script";</script></body>',
      );

  test("the logged shape says which expectation failed and carries no page text", async () => {
    const r = await run([
      metadata,
      { type: "artifact", month: "2099-02", page: 1, pageCount: 1, html: refusedPage() },
      { ...artifact, month: "2099-01" },
    ]);
    const failed = r.logs
      .map((line) => JSON.parse(line) as Record<string, unknown>)
      .filter((e) => e.stage === "artifact-write" && e.outcome === "failed");
    expect(failed).toHaveLength(1);
    expect(failed[0]).toMatchObject({
      code: "globalpass_html_contract_invalid",
      shape: {
        expectation: "forbidden_token",
        phase: "input",
        summarized: true,
        elements: { table: 1, tr: 3, th: 3, td: 6, form: 5, script: 1, a: 0, title: 1 },
        contract: {
          forms: 5,
          staticActionForms: 0,
          hiddenInputs: 11,
          hiddenUnlisted: 0,
          nablarchHidden: 4,
          nablarchHiddenNonempty: 3,
          nablarchSubmit: 4,
          referenceDate: 0,
        },
        landmarks: {
          doctype: true,
          activityHeading: true,
          title: true,
          activityHeadingInTitle: true,
          loginForm: false,
          passwordField: false,
          monthSelect: false,
          sentinel: false,
        },
        forbiddenTokens: { session: 1, token: 0, turnstile: 0 },
      },
    });
    expect(r.manifest?.failures[0]).toMatchObject({ expectationCode: "forbidden_token" });
    const serialized = [r.logs.join("\n"), JSON.stringify(r.manifest)].join("\n");
    for (const token of [...tokens, "private-", "ご利用明細", "日付", "var "]) {
      expect(serialized).not.toContain(token);
    }
    // No run of 12 characters of the refused page appears in the logged shape.
    const shapeJson = JSON.stringify(failed[0]!.shape);
    const input = refusedPage();
    for (let index = 0; index + 12 <= input.length; index++) {
      expect(shapeJson).not.toContain(input.slice(index, index + 12));
    }
    // Every string in the logged shape is a closed code of at most 32 characters.
    const strings: string[] = [];
    const walk = (value: unknown): void => {
      if (typeof value === "string") strings.push(value);
      else if (value && typeof value === "object") Object.values(value).forEach(walk);
    };
    walk(failed[0]!.shape);
    expect(strings.length).toBeGreaterThan(0);
    for (const value of strings) expect(value).toMatch(/^[a-z0-9_]{1,32}$/u);
  });
});

describe("the container belongs to the run that holds the lease", () => {
  test("a run starts, requests and ends the container under its own id", async () => {
    const calls: unknown[] = [];
    container = {
      beginRun: async (run) => void calls.push(["begin", run]),
      fetch: async (request) => {
        calls.push(["fetch", request.headers.get(CONTAINER_RUN_HEADER)]);
        return new Response("", { status: 503 });
      },
      endRun: async (runId) => {
        calls.push(["end", runId]);
        return { destroyed: true };
      },
    };
    const before = Date.now();
    const { runId } = await collect({});
    const { startedAt } = (calls[0] as [string, ContainerRun])[1];
    expect(Date.parse(startedAt)).toBeGreaterThanOrEqual(before);
    expect(calls).toEqual([
      ["begin", { runId, startedAt }],
      ["fetch", runId],
      ["end", runId],
    ]);
  });

  test("a run that loses its lease ends its container while the request still waits", async () => {
    const lease = leaseLostBy();
    spies.push(lease.spy);
    let drop: (error: Error) => void = () => undefined;
    let ended = 0;
    container = {
      beginRun: async () => undefined,
      fetch: () => {
        const answer = new Promise<Response>((_, reject) => (drop = reject));
        lease.beat();
        return answer;
      },
      endRun: async () => {
        ended += 1;
        drop(new Error("synthetic connection loss"));
        return { destroyed: ended === 1 };
      },
    };
    await expect(collect({ SCHEDULE_DB: lease.database })).rejects.toThrow("collection_lease_lost");
    expect(ended).toBeGreaterThan(0);
  });

  test("the object refuses a run that another one replaced and keeps its container", async () => {
    for (const level of ["log", "warn"] as const)
      spies.push(spyOn(console, level).mockImplementation(() => undefined));
    const state = fakeContainerState();
    const object = new GlobalPassCollectorContainer(state as never, {} as never);
    const request = (runId: string) =>
      object.fetch(
        new Request("http://container/collect", { headers: { [CONTAINER_RUN_HEADER]: runId } }),
      );
    await object.beginRun({ runId: "a", startedAt: "2026-01-01T00:00:01.000Z" });
    expect((await request("a")).status).toBe(200);
    await object.beginRun({ runId: "b", startedAt: "2026-01-01T00:00:02.000Z" });
    expect((await request("a")).status).toBe(409);
    expect(await object.endRun("a")).toEqual({ destroyed: false });
    expect((await request("b")).status).toBe(200);
    expect(await object.endRun("b")).toEqual({ destroyed: true });
    expect(state.container.running).toBe(false);
  });
});

describe("the container that collected before never has a browser beside this one", () => {
  test("it is stopped for the run before this container starts", async () => {
    const calls: unknown[] = [];
    container = {
      beginRun: async (run) => void calls.push(["begin", run]),
      fetch: async () => new Response(null, { status: 503 }),
      endRun: async () => ({ destroyed: true }),
    };
    previous = { standAside: async (run) => void calls.push(["stand-aside", run]) };
    const named: unknown[] = [];
    await collect({
      COLLECTOR: {
        getByName: (...name: unknown[]) => {
          named.push(name);
          return container;
        },
      },
    });
    const [first, second] = calls as [unknown[], unknown[]];
    expect(first[0]).toBe("stand-aside");
    expect(second).toEqual(["begin", first[1]]);
    // The end takes a stub of its own, of the same object.
    const object = ["prestia-globalpass", { locationHint: "apac-ne" }];
    expect(named).toEqual([object, object]);
  });
  test("a login that cannot be read starts no container and is stored with its code", async () => {
    const calls: string[] = [];
    container = {
      beginRun: async () => void calls.push("begin"),
      fetch: async () => {
        calls.push("fetch");
        return new Response(null, { status: 503 });
      },
      endRun: async () => ({ destroyed: false }),
    };
    previous = { standAside: async () => void calls.push("stand-aside") };
    const saved = { username: "private-user", password: "private-password", fields: {} };
    const vault = (logins: unknown) => ({ login: async () => ({ status: "ok", logins }) });
    for (const [changed, errorCode] of [
      [{ IDENTITY: { getToken: async () => "another-token" } }, "login-refused"],
      [{ LOGIN: vault([saved, { ...saved, username: "private-other" }]) }, "login-several"],
      [{ LOGIN: vault([{ ...saved, password: null }]) }, "login-missing"],
    ] as const) {
      const logs: string[] = [];
      const result = await collect(changed, logs);
      expect(result.status).toBe("failed");
      expect(result.failures).toEqual([
        { operation: "login-read", errorType: "LoginReadFailure", errorCode },
      ]);
      expect(logs.map((line) => JSON.parse(line))).toContainEqual({
        event: "globalpass-login-read-failed",
        runId: result.runId,
        errorCode,
      });
      expect(logs.join("\n")).not.toMatch(/private/u);
    }
    expect(calls).toEqual([]);
  });
  test("a container that cannot be stopped fails the run before any login", async () => {
    let started = 0;
    let requested = 0;
    container = {
      beginRun: async () => void (started += 1),
      fetch: async () => {
        requested += 1;
        return new Response(null, { status: 503 });
      },
      endRun: async () => ({ destroyed: false }),
    };
    previous = {
      standAside: async () => {
        throw new Error("synthetic stuck container");
      },
    };
    const result = await collect({});
    expect(result.status).toBe("failed");
    expect([started, requested]).toEqual([0, 0]);
  });
});

async function collect(extra: object, logs: string[] = []) {
  for (const level of ["log", "warn", "error"] as const)
    spies.push(spyOn(console, level).mockImplementation((line) => void logs.push(String(line))));
  return runCollection(
    {
      ...LOGIN_BINDINGS,
      RELAY_TOKEN: "private-relay-token",
      RELAY_PUBLIC_URL: "wss://relay.test/tcp?network=tamia",
      COLLECTOR_CONTAINER: {},
      COLLECTOR: { getByName: () => container },
      DATA: new FakeR2Bucket(),
      ...extra,
    } as unknown as Env,
    "daily",
  );
}
