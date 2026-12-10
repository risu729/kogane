// ADR 0135: a browser page's responses, failed requests and navigations are
// `collector-trace` lines; a registered value never appears in one.
import { EventEmitter } from "node:events";
import { expect, test } from "bun:test";
import { observePage } from "../src/page";
import { createTrace } from "../src/trace";

function capture() {
  const lines: Array<Record<string, unknown>> = [];
  const push = (line: string) => lines.push(JSON.parse(line) as Record<string, unknown>);
  return {
    lines,
    trace: createTrace("sbi-shinsei", "00000000-0000-4000-8000-000000000001", {
      sink: { log: push, warn: push },
    }),
  };
}

const request = (resourceType: string, method = "GET") => ({
  resourceType: () => resourceType,
  method: () => method,
});

test("document, XHR and fetch responses, failures and main-frame navigations are lines", () => {
  const { lines, trace } = capture();
  trace.secret("fixtureAuthToken");
  const page = new EventEmitter() as EventEmitter & { mainFrame(): unknown };
  const main = { url: () => "https://bank.example.test/SFC/index.html?mode=1" };
  page.mainFrame = () => main;
  observePage(page as never, trace);
  page.emit("response", {
    request: () => request("xhr", "POST"),
    url: () => "https://bank.example.test/SFC/app/login_auth_request_url",
    status: () => 200,
    headers: () => ({ "content-type": "application/json", authorization: "fixtureAuthToken" }),
  });
  page.emit("response", {
    request: () => request("image"),
    url: () => "https://bank.example.test/logo.png",
    status: () => 200,
    headers: () => ({}),
  });
  page.emit("response", {
    request: () => request("document"),
    url: () => "https://bank.example.test/SFC/fixtureAuthToken/next",
    status: () => 503,
    headers: () => ({}),
  });
  // A cancelled document load and a failed asset are not lines.
  page.emit("requestfailed", {
    resourceType: () => "document",
    url: () => "https://bank.example.test/old.html",
    failure: () => ({ errorText: "net::ERR_ABORTED" }),
  });
  page.emit("requestfailed", {
    resourceType: () => "script",
    url: () => "https://tags.example.test/app.js",
    failure: () => ({ errorText: "net::ERR_TUNNEL_CONNECTION_FAILED" }),
  });
  // An in-page read its timeout cancelled is.
  page.emit("requestfailed", {
    resourceType: () => "fetch",
    url: () => "https://bank.example.test/SFC/app/history",
    failure: () => ({ errorText: "net::ERR_ABORTED" }),
  });
  page.emit("framenavigated", main);
  page.emit("framenavigated", { url: () => "https://ads.example.test/frame" });
  expect(
    lines.map(({ kind, method, path, status, netError }) => ({
      kind,
      method,
      path,
      status,
      netError,
    })),
  ).toEqual([
    {
      kind: "http",
      method: "POST",
      path: "/SFC/app/login_auth_request_url",
      status: 200,
      netError: undefined,
    },
    { kind: "http", method: "GET", path: "/SFC/*/next", status: 503, netError: undefined },
    {
      kind: "http",
      method: undefined,
      path: "/SFC/app/history",
      status: undefined,
      netError: "net::ERR_ABORTED",
    },
    {
      kind: "page",
      method: undefined,
      path: "/SFC/index.html",
      status: undefined,
      netError: undefined,
    },
  ]);
  expect(JSON.stringify(lines)).not.toContain("fixtureAuthToken");
});

test("a listener never throws into the page", () => {
  const { trace } = capture();
  const page = new EventEmitter() as EventEmitter & { mainFrame(): unknown };
  page.mainFrame = () => {
    throw new Error("detached");
  };
  observePage(page as never, trace);
  const broken = () => {
    throw new Error("closed");
  };
  page.emit("response", { request: broken, url: broken });
  page.emit("requestfailed", { resourceType: broken, url: broken, failure: broken });
  page.emit("framenavigated", {});
});

test("with hosts, another host's requests are not lines but its navigation is", () => {
  const { lines, trace } = capture();
  const page = new EventEmitter() as EventEmitter & { mainFrame(): unknown };
  const main = { url: () => "https://elsewhere.example.test/landing" };
  page.mainFrame = () => main;
  observePage(page as never, trace, { hosts: new Set(["bank.example.test"]) });
  page.emit("requestfailed", {
    resourceType: () => "xhr",
    url: () => "https://telemetry.example.test/wup",
    failure: () => ({ errorText: "net::ERR_TUNNEL_CONNECTION_FAILED" }),
  });
  page.emit("response", {
    request: () => request("fetch"),
    url: () => "https://telemetry.example.test/collect",
    status: () => 200,
    headers: () => ({}),
  });
  page.emit("response", {
    request: () => request("xhr"),
    url: () => "https://bank.example.test/api/balance",
    status: () => 200,
    headers: () => ({}),
  });
  page.emit("framenavigated", main);
  expect(lines.map(({ kind, host }) => ({ kind, host }))).toEqual([
    { kind: "http", host: "bank.example.test" },
    { kind: "page", host: "elsewhere.example.test" },
  ]);
});
