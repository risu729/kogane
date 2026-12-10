// ADR 0135: the bank page's responses, failed requests and navigations are
// `collector-trace` lines through the bundled emitter; a registered value
// never appears in one.
import { EventEmitter } from "node:events";
import assert from "node:assert/strict";
import test from "node:test";
import { createTrace } from "./collector-trace.mjs";
import { observePage } from "./page-trace.mjs";

function capture() {
  const lines = [];
  const push = (line) => lines.push(JSON.parse(line));
  return {
    lines,
    trace: createTrace("sbi-shinsei", "00000000-0000-4000-8000-000000000001", {
      sink: { log: push, warn: push },
    }),
  };
}

const request = (resourceType, method = "GET") => ({
  resourceType: () => resourceType,
  method: () => method,
});

test("document, XHR and fetch responses, failures and main-frame navigations are lines", () => {
  const { lines, trace } = capture();
  trace.secret("fixtureAuthToken");
  const page = new EventEmitter();
  const main = { url: () => "https://bank.example.test/SFC/index.html?mode=1" };
  page.mainFrame = () => main;
  observePage(page, trace);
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
  assert.deepEqual(
    lines.map(({ kind, method, path, status, netError }) => ({
      kind,
      method,
      path,
      status,
      netError,
    })),
    [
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
    ],
  );
  assert.ok(!JSON.stringify(lines).includes("fixtureAuthToken"));
});

test("a listener never throws into the page", () => {
  const { trace } = capture();
  const page = new EventEmitter();
  page.mainFrame = () => {
    throw new Error("detached");
  };
  observePage(page, trace);
  const broken = () => {
    throw new Error("closed");
  };
  page.emit("response", { request: broken, url: broken });
  page.emit("requestfailed", { resourceType: broken, url: broken, failure: broken });
  page.emit("framenavigated", {});
});
