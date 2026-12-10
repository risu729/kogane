// ADR 0135: the browser login's failed requests and main-frame navigations
// are lines, every read request is an `http` line under its stage's
// operation, and no cookie value (the stored session's or one a response
// sets) ever appears in a line.
import { EventEmitter } from "node:events";
import { afterEach, expect, spyOn, test } from "bun:test";
import { createTrace, type TraceSink } from "../../../packages/collector-diagnostics/src/trace";
import { collectConnection } from "../src/collector";
import { observePage } from "../src/login-protection";

function capture() {
  const lines: Array<Record<string, unknown>> = [];
  const sink: TraceSink = {
    log: (line) => lines.push(JSON.parse(line) as Record<string, unknown>),
    warn: (line) => lines.push(JSON.parse(line) as Record<string, unknown>),
  };
  return {
    lines,
    trace: createTrace("myjcb", "00000000-0000-4000-8000-000000000001", { sink }),
  };
}

const spies: Array<{ mockRestore(): void }> = [];
afterEach(() => {
  for (const spy of spies.splice(0)) spy.mockRestore();
});

test("failed requests and main-frame navigations become lines; other frames do not", () => {
  const { lines, trace } = capture();
  const page = new EventEmitter() as EventEmitter & { mainFrame(): unknown };
  const main = { url: () => "https://my.example.test/iss-pc/member/mypage/mypage.html?id=private" };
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
    expect.objectContaining({
      kind: "page",
      host: "my.example.test",
      path: "/iss-pc/member/mypage/mypage.html",
    }),
  ]);
  expect(JSON.stringify(lines)).not.toContain("private");
});

test("each read request is a line under its stage, and no cookie value reaches one", async () => {
  const { lines, trace } = capture();
  const stored = "fixtureStoredCookieValue";
  const issued = "fixtureIssuedCookieValue";
  const reissued = "fixtureReissuedCookieValue";
  spies.push(
    spyOn(globalThis, "fetch").mockImplementation((async (input: unknown) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.pathname.endsWith("/mypage.html")) {
        return new Response(
          '<html><body><a href="/iss-pc/member/details_inquiry/detailMenu.html?link_id=fixture">明細</a><a href="#">ログアウト</a></body></html>',
          {
            headers: {
              "content-type": "text/html; charset=utf-8",
              "set-cookie": `fixture=${issued}; Path=/; Secure`,
            },
          },
        );
      }
      // The menu sets a new cookie and bounces to a path that carries it and
      // the stored one, in the same response.
      return new Response(null, {
        status: 302,
        headers: {
          "set-cookie": `fixture=${reissued}; Path=/; Secure`,
          location: `/iss-pc/${reissued}/${stored}/login.html?next=${stored}`,
        },
      });
    }) as unknown as typeof fetch),
  );
  await expect(
    collectConnection({
      browserBinding: {} as never,
      credential: {
        connectionId: "fixture",
        bootstrapMode: "session",
        userAgent: "fixture-agent",
        cookies: [{ name: "stored", value: stored }],
      },
      trace,
    }),
  ).rejects.toMatchObject({ code: "collect-credit-menu" });
  const http = lines.filter((line) => line["kind"] === "http");
  expect(http).toEqual([
    expect.objectContaining({
      op: "login",
      path: "/iss-pc/member/mypage/mypage.html",
      status: 200,
    }),
    expect.objectContaining({
      op: "collect-credit",
      path: "/iss-pc/member/details_inquiry/detailMenu.html",
      queryKeys: ["link_id"],
      status: 302,
      location: expect.objectContaining({ path: expect.stringContaining("login.html") }),
    }),
  ]);
  const text = JSON.stringify(lines);
  expect(text).not.toContain(stored);
  expect(text).not.toContain(issued);
  expect(text).not.toContain(reissued);
});
