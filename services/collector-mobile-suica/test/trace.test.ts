// ADR 0135: the browser login's steps are traced waits whose failed line says
// where the page was, failed requests and main-frame navigations are lines,
// and the history walk's requests go through the run's transport.
import { EventEmitter } from "node:events";
import { expect, test } from "bun:test";
import { createTrace, type TraceSink } from "../../../packages/collector-diagnostics/src/trace";
import { observePage, tracedStep } from "../src/browser-bootstrap";
import { collectMobileSuica } from "../src/mobile-suica";
import { syntheticSession } from "./history-fixture";

function capture() {
  const lines: Array<Record<string, unknown>> = [];
  const sink: TraceSink = {
    log: (line) => lines.push(JSON.parse(line) as Record<string, unknown>),
    warn: (line) => lines.push(JSON.parse(line) as Record<string, unknown>),
  };
  return {
    lines,
    trace: createTrace("mobile-suica", "00000000-0000-4000-8000-000000000001", { sink }),
  };
}

test("a failed login step names the page it stopped on, without the login ID", async () => {
  const { lines, trace } = capture();
  trace.secret("fixture-user");
  const step = tracedStep((_stage, operation) => operation(), trace, {
    page: {
      url: () => "https://id.example.test/idcs/contents/login?token=xyzzy#x",
      title: async () => "fixture-user さんのログイン",
    },
  });
  await expect(
    step("login-return", async () => {
      throw new Error("Waiting failed: 45000ms exceeded for fixture-user");
    }),
  ).rejects.toThrow("45000ms");
  expect(lines.at(-1)).toMatchObject({
    op: "login-return",
    kind: "wait",
    outcome: "failed",
    page: {
      host: "id.example.test",
      path: "/idcs/contents/login",
      title: "<secret> さんのログイン",
    },
  });
  expect(JSON.stringify(lines)).not.toContain("fixture-user");
  // The query value uses letters outside hex: every line carries a random
  // six-hex-digit invocation ID, which once contained "abc" (2d9abc).
  expect(JSON.stringify(lines)).not.toContain("xyzzy");
});

test("failed requests and main-frame navigations become lines; other frames do not", () => {
  const { lines, trace } = capture();
  const page = new EventEmitter() as EventEmitter & { mainFrame(): unknown };
  const main = { url: () => "https://www.example.test/ka/lg/Top.aspx?pguid=private" };
  page.mainFrame = () => main;
  observePage(page as never, trace);
  page.emit("requestfailed", {
    url: () => "https://cdn.example.test/app.js?v=1",
    failure: () => ({ errorText: "net::ERR_CONNECTION_RESET" }),
  });
  // A load the next navigation cancelled is not a failure.
  page.emit("requestfailed", {
    url: () => "https://cdn.example.test/old.js",
    failure: () => ({ errorText: "net::ERR_ABORTED" }),
  });
  page.emit("framenavigated", main);
  page.emit("framenavigated", { url: () => "https://ads.example.test/frame" });
  expect(lines).toEqual([
    expect.objectContaining({
      kind: "http",
      host: "cdn.example.test",
      path: "/app.js",
      netError: "net::ERR_CONNECTION_RESET",
    }),
    expect.objectContaining({ kind: "page", host: "www.example.test", path: "/ka/lg/Top.aspx" }),
  ]);
  expect(JSON.stringify(lines)).not.toContain("private");
});

test("history requests go through the given transport", async () => {
  const { lines, trace } = capture();
  await expect(
    collectMobileSuica({
      session: syntheticSession,
      asOfDateJst: "2026-08-30",
      fetcher: trace.fetch(async () => new Response("busy", { status: 503 })),
    }),
  ).rejects.toThrow();
  expect(lines[0]).toMatchObject({
    kind: "http",
    method: "POST",
    host: "www.mobilesuica.com",
    path: "/iq/ir/SuicaDisp.aspx",
    status: 503,
  });
});
