import { describe, expect, test } from "bun:test";
import { createDiagnostics } from "../src/index";
import { MAX_TEXT_LENGTH, redactText, redactUrl } from "../src/redact";
import { createTrace, readPageContext, type TraceSink } from "../src/trace";
import { traceText } from "./trace-text";

const runId = "00000000-0000-4000-8000-000000000001";

function sink() {
  const lines: Array<{ level: "log" | "warn"; record: Record<string, unknown> }> = [];
  const target: TraceSink = {
    log: (line) => lines.push({ level: "log", record: JSON.parse(line) }),
    warn: (line) => lines.push({ level: "warn", record: JSON.parse(line) }),
  };
  return { lines, target };
}

function clock(...times: number[]) {
  let index = 0;
  return () => times[Math.min(index++, times.length - 1)] ?? 0;
}

describe("redactUrl", () => {
  test("keeps host, path and query key names, drops values, credentials and fragment", () => {
    expect(
      redactUrl(
        "https://user:hunter22@Direct3.example.co.jp/ib/web/AIFDDT1meisai.smbc?token=abc123SECRET&page=2#frag",
      ),
    ).toEqual({
      host: "direct3.example.co.jp",
      path: "/ib/web/AIFDDT1meisai.smbc",
      queryKeys: ["token", "page"],
    });
  });

  test("masks numbers, tokens, session segments and encoded text in the path", () => {
    expect(redactUrl("https://bank.example/cards/4980123412341234/detail")?.path).toBe(
      "/cards/**34/detail",
    );
    expect(redactUrl("https://bank.example/cards/4980-1234-1234-5678/detail")?.path).toBe(
      "/cards/**78/detail",
    );
    expect(redactUrl("https://bank.example/app;jsessionid=AB12CD34EF56/top.do")?.path).toBe(
      "/app/top.do",
    );
    expect(redactUrl("https://bank.example/(S(x1y2z3w4v5u6t7s8))/SuicaDisp.aspx")?.path).toBe(
      "//SuicaDisp.aspx",
    );
    expect(redactUrl("https://bank.example/s/aGVsbG8gd29ybGQ1MjM0NTY3/view")?.path).toBe(
      "/s/*/view",
    );
    expect(redactUrl("https://bank.example/member/%E5%B1%B1%E7%94%B0/top")?.path).toBe(
      "/member/*/top",
    );
    expect(redactUrl("https://bank.example/u/someone@example.com/top")?.path).toBe("/u/*/top");
  });

  test("keeps provider screen names and drops segments and keys holding a secret", () => {
    expect(
      redactUrl(
        "https://web1.example.jp/servlet/LOGBNK0000000B.do?SyntheticPw123=1&acct1234567=2&page=3",
        undefined,
        ["SyntheticPw123"],
      ),
    ).toEqual({
      host: "web1.example.jp",
      path: "/servlet/LOGBNK0000000B.do",
      queryKeys: ["page"],
    });
    expect(redactUrl("https://bank.example/u/pw1234/top", undefined, ["pw1234"])?.path).toBe(
      "/u/*/top",
    );
    expect(redactUrl("https://bank.example/s/deadbeef12345678/view")?.path).toBe("/s/*/view");
    expect(redactUrl("https://bank.example/u/user12345678abc/top")?.path).toBe(
      "/u/user**78abc/top",
    );
    expect(redactUrl("https://bank.example/s/a1b2c3d4e5f6g7h8/view")?.path).toBe("/s/*/view");
    expect(redactUrl("https://bank.example/pages/db/dbca0100/input/")?.path).toBe(
      "/pages/db/dbca0100/input/",
    );
    expect(redactUrl("https://bank.example/accounts/0427/pin")?.path).toBe("/accounts/**27/pin");
    // Ten or more digits, or a second digit run, is never a screen name.
    expect(redactUrl("https://bank.example/CARD4111111111111111X/view")?.path).toBe("/*/view");
    expect(redactUrl("https://bank.example/XYZ1Q4111111111111111/view")?.path).toBe("/*/view");
    expect(redactUrl("https://bank.example/AB1C12345/view")?.path).toBe("/AB1C**45/view");
    // A base32 secret (one case, several digit runs) is a token.
    expect(redactUrl("https://bank.example/s/JBSWY3DPEHPK3PXP/view")?.path).toBe("/s/*/view");
    expect(redactUrl("https://bank.example/servlet/AIFDDT1meisai.smbc")?.path).toBe(
      "/servlet/AIFDDT1meisai.smbc",
    );
  });

  test("refuses what is not an absolute http(s) URL", () => {
    expect(redactUrl("javascript:alert(1)")).toBeUndefined();
    expect(redactUrl("/relative/path")).toBeUndefined();
    expect(redactUrl(42)).toBeUndefined();
  });
});

describe("redactText", () => {
  test("a digit-only secret is removed as a whole digit run only", () => {
    const secrets = new Set(["1000", "4001234567"]);
    expect(
      redactText("Timeout 10000ms at 1000 for 4001234567 in 40012345678", secrets, {
        message: true,
      }),
    ).toBe("Timeout **00ms at <secret> for <secret> in **78");
    expect(redactUrl("https://x.test/a/1000/b10000/acct4001234567", undefined, secrets)).toEqual(
      expect.objectContaining({ path: "/a/*/b**00/*" }),
    );
  });

  test("removes held secrets by exact match before any other rule", () => {
    expect(redactText("login failed for P@ss-w0rd!", ["P@ss-w0rd!"])).toBe(
      "login failed for <secret>",
    );
  });

  test("masks PINs, one-time codes, card and account numbers in text", () => {
    expect(redactText("認証コード 482913 を入力")).toBe("認証コード **13 を入力");
    expect(redactText("暗証番号 0427")).toBe("暗証番号 **27");
    expect(redactText("カード 4980 1234 1234 5678")).toBe("カード **78");
    expect(redactText("口座 １２３４５６７")).toBe("口座 **６７");
    expect(redactText("HTTP 500 in 3 s")).toBe("HTTP 500 in 3 s");
  });

  test("masks tokens, JWTs, base64, e-mail addresses and names", () => {
    expect(redactText("token eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjMifQ.abc123def456")).toBe(
      "token <token>",
    );
    expect(redactText("key dGhpcyBpcyBhIHRlc3Q0NTY3+/==")).toBe("key <token>");
    expect(redactText("ID taro.yamada@example.com")).toBe("ID <email>");
    expect(redactText("transactions_http_500 then ERR_HTTP2_PROTOCOL_ERROR")).toBe(
      "transactions_http_500 then ERR_HTTP2_PROTOCOL_ERROR",
    );
    expect(redactText("sid a1b2c3d4e5f6a7b8 and deadbeef12345678")).toBe("sid <token> and <token>");
    expect(redactText("ようこそ 山田太郎様")).toBe("ようこそ <name>様");
    expect(redactText("山田さん、こんにちは")).toBe("<name>さん、こんにちは");
  });

  test("rewrites URLs inside text without their query", () => {
    expect(redactText("net::ERR_TIMED_OUT at https://id.example.jp/auth?code=482913&state=x")).toBe(
      "net::ERR_TIMED_OUT at id.example.jp/auth",
    );
  });

  test("keeps only an exception's first line, without call logs, quotes or element previews", () => {
    const playwright = [
      "locator.fill: Timeout 10000ms exceeded.",
      "Call log:",
      "  - waiting for locator('input[name=\"otp\"]')",
      '  - locator resolved to <input name="otp" value="482913">',
    ].join("\n");
    expect(redactText(playwright, [], { message: true })).toBe(
      "locator.fill: Timeout **00ms exceeded.",
    );
    expect(
      redactText(
        `Unexpected token '<', "<!DOCTYPE html><title>山田太郎様</title>" is not valid JSON`,
        [],
        {
          message: true,
        },
      ),
    ).toBe('Unexpected token "…", "…" is not valid JSON');
    expect(
      redactText('waiting for selector `a[href*="4980123412341234"]` failed', [], {
        message: true,
      }),
    ).toBe('waiting for selector "…" failed');
  });

  test("removes a secret that contains another one whole", () => {
    expect(redactText("pw secretpw", ["secret", "secretpw"])).toBe("pw <secret>");
  });

  test("drops query values from a URL that is not absolute", () => {
    expect(redactText("at /ib/web/x.smbc?_TOKEN=abcdef12&pw=hunter2")).toBe(
      "at /ib/web/x.smbc?_TOKEN=*&pw=*",
    );
  });

  test("stays linear on long input", () => {
    // Each of these took seconds at 100k characters while a pattern was
    // retried from every position of one long word.
    for (const input of ["a".repeat(100_000), "1".repeat(100_000), "あ".repeat(100_000)]) {
      const start = performance.now();
      redactText(input, [], { message: true });
      expect(performance.now() - start).toBeLessThan(500);
    }
    const start = performance.now();
    redactUrl(`https://bank.example/${"(S(".repeat(30_000)}`);
    expect(performance.now() - start).toBeLessThan(500);
  });

  test("caps text and returns undefined for nothing", () => {
    expect(Array.from(redactText("あ".repeat(500)) ?? "").length).toBe(MAX_TEXT_LENGTH + 1);
    expect(redactText("   ")).toBeUndefined();
    expect(redactText(undefined)).toBeUndefined();
  });
});

describe("collector trace", () => {
  test("a failure no operation wrapped is one failed line with its page", () => {
    const { lines, target } = sink();
    const trace = createTrace("sbi-shinsei", runId, { sink: target });
    trace.secret("fixturePassword1");
    trace.setStage("ui-click");
    trace.failure("ui-click", new TypeError("Target closed for fixturePassword1\nstack"), {
      url: "https://bank.example.test/SFC/index.html?mode=1",
      title: "Login",
    });
    expect(lines).toEqual([
      {
        level: "warn",
        record: expect.objectContaining({
          stage: "ui-click",
          op: "ui-click",
          kind: "op",
          outcome: "failed",
          errorType: "TypeError",
          message: "Target closed for <secret>",
          page: { host: "bank.example.test", path: "/SFC/index.html", title: "Login" },
        }),
      },
    ]);
  });

  test("a browser response is an http line; a 4xx or 5xx is a failure", () => {
    const { lines, target } = sink();
    const trace = createTrace("sbi-shinsei", runId, { sink: target });
    trace.secret("fixtureToken123");
    trace.response({
      url: "https://bank.example.test/SFC/app/login?mode=1",
      method: "post",
      status: 302,
      headers: {
        location: "/SFC/next/fixtureToken123?x=1",
        "content-type": "text/html; charset=utf-8",
        "content-length": "12",
        "set-cookie": "a=fixtureCookie",
      },
    });
    trace.response({ url: "https://bank.example.test/api/x", status: 503, method: 7 });
    expect(lines).toEqual([
      {
        level: "log",
        record: expect.objectContaining({
          kind: "http",
          method: "POST",
          host: "bank.example.test",
          path: "/SFC/app/login",
          queryKeys: ["mode"],
          status: 302,
          location: { host: "bank.example.test", path: "/SFC/next/*" },
          contentType: "html",
          bytes: 12,
        }),
      },
      {
        level: "warn",
        record: expect.objectContaining({ kind: "http", method: "OTHER", status: 503 }),
      },
    ]);
    const text = JSON.stringify(lines);
    expect(text).not.toContain("fixtureToken123");
    expect(text).not.toContain("fixtureCookie");
  });

  test("writes each request with status, timing and redacted target, and returns the response", async () => {
    const { lines, target } = sink();
    const trace = createTrace("smbc-direct", runId, { sink: target, now: clock(1000, 1250) });
    const response = new Response("<html></html>", {
      status: 302,
      headers: {
        location: "/ib/web/top/TPALTOPacctList.smbc?sid=abc123def456ghi789",
        "content-type": "text/html; charset=Shift_JIS",
        "content-length": "13",
      },
    });
    const fetch = trace.fetch(async () => response);
    const result = await fetch("https://direct3.example.co.jp/ib/web/login.smbc?x=1", {
      method: "post",
      body: "password=hunter22",
    });
    expect(result).toBe(response);
    expect(await result.text()).toBe("<html></html>");
    expect(lines).toEqual([
      {
        level: "log",
        record: {
          event: "collector-trace",
          source: "smbc-direct",
          runId,
          invocation: trace.invocation,
          seq: 1,
          kind: "http",
          method: "POST",
          host: "direct3.example.co.jp",
          path: "/ib/web/login.smbc",
          queryKeys: ["x"],
          status: 302,
          durationMs: 250,
          location: { host: "direct3.example.co.jp", path: "/ib/web/top/TPALTOPacctList.smbc" },
          contentType: "html",
          bytes: 13,
        },
      },
    ]);
    expect(JSON.stringify(lines)).not.toContain("hunter22");
    expect(JSON.stringify(lines)).not.toContain("abc123");
  });

  test("a failed request and a failed operation say where and why, with secrets removed", async () => {
    const { lines, target } = sink();
    const trace = createTrace("mobile-suica", runId, { sink: target, now: () => 0 });
    trace.secret("taro-login-id");
    trace.secret("0427");
    const diagnostics = createDiagnostics("mobile-suica", runId, { onStage: trace.setStage });
    const failing = trace.fetch(async () => {
      throw new TypeError("fetch failed for taro-login-id");
    });
    const stepLines: string[] = [];
    const originalLog = console.log;
    const originalError = console.error;
    console.log = (line: string) => stepLines.push(line);
    console.error = (line: string) => stepLines.push(line);
    try {
      await expect(
        diagnostics.step("browser-bootstrap", () =>
          trace.op(
            "wait-login-return",
            async () => {
              await failing("https://id.example.jp/login?pin=0427");
            },
            {
              kind: "wait",
              timeoutMs: 45_000,
              page: () => ({
                url: "https://id.example.jp/auth/login?code=482913",
                title: "ログイン | 山田太郎様",
                notice: "ただいま混み合っています（エラーコード 0427）",
              }),
            },
          ),
        ),
      ).rejects.toThrow(TypeError);
    } finally {
      console.log = originalLog;
      console.error = originalError;
    }
    expect(stepLines.length).toBe(2);
    expect(lines.map(({ level, record }) => ({ level, ...record }))).toEqual([
      expect.objectContaining({
        level: "log",
        seq: 1,
        stage: "browser-bootstrap",
        op: "wait-login-return",
        kind: "wait",
        outcome: "started",
        timeoutMs: 45_000,
      }),
      expect.objectContaining({
        level: "warn",
        seq: 2,
        stage: "browser-bootstrap",
        op: "wait-login-return",
        kind: "http",
        host: "id.example.jp",
        path: "/login",
        queryKeys: ["pin"],
        category: "unknown",
        errorType: "TypeError",
        message: "fetch failed for <secret>",
      }),
      expect.objectContaining({
        level: "warn",
        seq: 3,
        kind: "wait",
        outcome: "failed",
        page: {
          host: "id.example.jp",
          path: "/auth/login",
          title: "ログイン | <name>様",
          notice: "ただいま混み合っています（エラーコード <secret>）",
        },
      }),
    ]);
    const all = traceText([JSON.stringify(lines)]);
    for (const secret of ["0427", "482913", "taro-login-id", "山田"]) {
      expect(all).not.toContain(secret);
    }
  });

  test("an operation's stage and name end with it", async () => {
    const { lines, target } = sink();
    const trace = createTrace("smbc-direct", runId, { sink: target, now: () => 0 });
    const diagnostics = createDiagnostics("smbc-direct", runId, { onStage: trace.setStage });
    const originalLog = console.log;
    console.log = () => undefined;
    try {
      await diagnostics.step("transactions-collection", () =>
        trace.op("statement-month", () => trace.count("history-rows", 12)),
      );
    } finally {
      console.log = originalLog;
    }
    trace.count("after", 1);
    expect(lines.map(({ record }) => [record.stage, record.op, record.kind])).toEqual([
      ["transactions-collection", "statement-month", "op"],
      ["transactions-collection", "statement-month", "count"],
      ["transactions-collection", "statement-month", "op"],
      [undefined, undefined, "count"],
    ]);
  });

  test("past the line cap only failures and a dropped count are written", async () => {
    const { lines, target } = sink();
    const trace = createTrace("smbc-direct", runId, { sink: target, maxLines: 2 });
    for (let index = 0; index < 202; index += 1) trace.count("row", index);
    trace.requestFailed("https://bank.example/a", "net::ERR_TIMED_OUT");
    expect(lines.map(({ record }) => record.kind)).toEqual([
      "count",
      "count",
      "dropped",
      "dropped",
      "http",
    ]);
    expect(lines[3]?.record.dropped).toBe(200);
    expect(lines[4]?.record).toMatchObject({ netError: "net::ERR_TIMED_OUT", path: "/a" });
  });

  test("names and run ids it does not accept read unknown", () => {
    const { lines, target } = sink();
    const trace = createTrace("Bad Source", "not-a-run", { sink: target });
    trace.count("山田", 1);
    trace.requestFailed("https://bank.example/", "Some provider text");
    expect(lines[0]?.record).toMatchObject({
      source: "unknown",
      runId: "unknown",
      name: "unknown",
    });
    expect(lines[1]?.record.netError).toBe("other");
  });

  test("a sink that throws does not change the operation's result", async () => {
    const trace = createTrace("smbc-direct", runId, {
      sink: {
        log: () => {
          throw new Error("sink down");
        },
        warn: () => {
          throw new Error("sink down");
        },
      },
    });
    expect(await trace.op("statement-month", () => 7)).toBe(7);
    const fetch = trace.fetch(async () => new Response("ok"));
    expect(await (await fetch("https://bank.example/")).text()).toBe("ok");
  });
});

test("curly-quoted text in an exception message is removed", () => {
  expect(redactText("value \u201Ctaro\u201D refused", [], { message: true })).toBe(
    'value "…" refused',
  );
});

test("unclosed curly and corner quotes stay linear", () => {
  for (const opener of ["\u201C", "「"]) {
    const start = performance.now();
    redactText(opener.repeat(100_000), [], { message: true });
    expect(performance.now() - start).toBeLessThan(500);
  }
});

describe("readPageContext", () => {
  test("keeps the URL when the title never answers (a dialog is open)", async () => {
    const context = await readPageContext(
      { url: () => "https://www.example.test/login", title: () => new Promise<string>(() => {}) },
      10,
    );
    expect(context).toEqual({ url: "https://www.example.test/login" });
  });

  test("reads both, and never throws", async () => {
    expect(
      await readPageContext({ url: () => "https://www.example.test/a", title: async () => "A" }),
    ).toEqual({ url: "https://www.example.test/a", title: "A" });
    expect(
      await readPageContext({
        url: () => {
          throw new Error("closed");
        },
        title: () => Promise.reject(new Error("closed")),
      }),
    ).toEqual({});
    expect(await readPageContext(undefined)).toBeUndefined();
    // A page object whose title throws at once still answers.
    expect(
      await readPageContext({
        url: () => "https://www.example.test/b",
        title: () => {
          throw new Error("detached");
        },
      }),
    ).toEqual({ url: "https://www.example.test/b" });
  });
});
