import { describe, expect, test } from "bun:test";
import iconv from "iconv-lite";
import { loginMizuho, type MizuhoRefusedPage } from "../src/login";
import { MizuhoClientError, parseSession } from "../src/client";

// Entirely synthetic login protocol fixtures. Never use a real bank fetcher here.
const ENTRY = "https://web.ib.mizuhobank.co.jp/servlet/LOGBNK0000000B.do";
const ORIGIN = "https://web1.ib.mizuhobank.co.jp";
const CUSTOMER = "/servlet/LOGBNK0000001B.do";
const PASSWORD = "/servlet/LOGBNK0000501B.do";
const NOTICE = "/servlet/LOGCNF0240001B.do";
const credentials = { customerNumber: "12345678", password: "SyntheticPassword123" };
const coreNames = [
  "_FORMID",
  "_FRAMEID",
  "_LUID",
  "_SUBINDEX",
  "_TARGETID",
  "_TOKEN",
  "POSTKEY",
].sort();
function fields(name: string, token: string): string {
  return Object.entries({
    _FORMID: name,
    _FRAMEID: "frame",
    _TARGETID: "frame",
    _LUID: "fixture-luid",
    _SUBINDEX: "",
    _TOKEN: token,
    POSTKEY: "fixture-postkey",
  })
    .map(([key, value]) => `<input type="hidden" name="${key}" value="${value}">`)
    .join("");
}
function page(name: string, content: string, token = "fixture-token"): string {
  return `<html><head><meta charset="Shift_JIS"><base href="${ORIGIN}:443/servlet/"></head><body>
    <form name="${name}" method="POST" action="">${fields(name, token)}${content}</form></body></html>`;
}
const customerPage = () =>
  page(
    "LOGBNK_00000B",
    `<input type="hidden" name="CLIENT_ENV" value="">
  <input name="txbCustNo" type="text" minlength="8" maxlength="10" autocomplete="off" value="">
  <button type="button" onclick="if(N00000InputCheck('txbCustNo')){doTransaction('/LOGBNK0000001B',null,false,null,this.form,null,null);}">次へ</button>`,
    "customer-token",
  );
const passwordPage = () =>
  page(
    "LOGBNK_00005B",
    `<input name="dsdt" type="hidden" value="0">
  <input name="PASSWD_LoginPwdInput" type="password" pattern=".{4,32}" autocomplete="off" value="">
  <button type="button" onclick="if(N00000InputCheck_32('PASSWD_LoginPwdInput')){doTransaction('/LOGBNK0000501B',null,false,null,this.form,null,null);}">ログイン</button>`,
    "password-token",
  );
const noticePage = () =>
  page(
    "LOGCNF_02400B",
    `<input type="checkbox" name="checkbox_check1" value="on">
  <input type="checkbox" name="chkMsgCnf_000" value="on"><input type="checkbox" name="chkMsgCnf_001" value="on">
  <button type="button" onclick="doTransaction('/LOGCNF0240001B',null,false,null,this.form,null,null)">次へ</button>`,
    "notice-token",
  );
const homePage = () =>
  page("MENTOP_02000B", '<input type="hidden" name="CLIENT_ENV" value="">', "home-token");
const html = (body: string, moreHeaders: Record<string, string> = {}) =>
  new Response(new Uint8Array(iconv.encode(body, "shift_jis")), {
    headers: { "content-type": "text/html; charset=Shift_JIS", ...moreHeaders },
  });
const redirect = (path: string, moreHeaders: Record<string, string> = {}, origin = ORIGIN) =>
  new Response(null, {
    status: 302,
    headers: {
      location: `${origin}:443${path}?REQTYPE=x&_FRAMEID=f&_TARGETID=f&_LUID=l&_TOKEN=t&_SUBINDEX=`,
      ...moreHeaders,
    },
  });
function queue(responses: (Response | Error)[]) {
  const calls: { url: string; init: RequestInit }[] = [];
  return {
    calls,
    fetcher: async (input: string | URL | Request, init: RequestInit = {}) => {
      calls.push({ url: String(input), init });
      const value = responses.shift();
      if (value instanceof Error) throw value;
      if (!value) throw new Error("unexpected synthetic request");
      return value;
    },
  };
}
/** The entry page, its `<base>` naming `origin`. */
const start = (origin = ORIGIN) =>
  html(customerPage().replace(ORIGIN, origin), {
    "set-cookie":
      "JSESSIONID=bootstrap-cookie; Domain=.ib.mizuhobank.co.jp; Path=/servlet; Secure; HttpOnly",
  });
const WEB2 = "https://web2.ib.mizuhobank.co.jp";
const WEB3 = "https://web3.ib.mizuhobank.co.jp";
const WEB4 = "https://web4.ib.mizuhobank.co.jp";
async function expectFixedFailure(promise: Promise<unknown>): Promise<void> {
  try {
    await promise;
    throw new Error("expected login rejection");
  } catch (error) {
    expect(error).toBeInstanceOf(MizuhoClientError);
    expect((error as MizuhoClientError).code).toMatch(/^login-/u);
    expect(String(error)).not.toContain(credentials.password);
    expect(String(error)).not.toContain(credentials.customerNumber);
    expect(String(error)).not.toContain("provider-private-value");
  }
}

describe("Mizuho automatic HTTP login", () => {
  test("reproduces the observed fresh login, JavaScript marker, cookie rotation and unchecked notices", async () => {
    const q = queue([
      start(),
      redirect(CUSTOMER),
      html(passwordPage()),
      redirect(PASSWORD, {
        "set-cookie":
          "JSESSIONID=authenticated-cookie; Domain=.ib.mizuhobank.co.jp; Path=/servlet/; Secure; HttpOnly",
      }),
      html(noticePage()),
      redirect(NOTICE),
      html(homePage()),
    ]);
    const session = await loginMizuho({ ...credentials, fetcher: q.fetcher });
    expect(q.calls).toHaveLength(7);
    expect(q.calls[0]?.url).toBe(ENTRY);
    expect(q.calls.map((call) => call.init.method ?? "GET")).toEqual([
      "GET",
      "POST",
      "GET",
      "POST",
      "GET",
      "POST",
      "GET",
    ]);
    expect(q.calls.every((call) => call.init.redirect === "manual")).toBe(true);
    const customer = new URLSearchParams(String(q.calls[1]?.init.body));
    expect(new URL(q.calls[1]!.url).origin).toBe(ORIGIN);
    expect(customer.get("txbCustNo")).toBe(credentials.customerNumber);
    expect(customer.get("CLIENT_ENV")).toContain(";");
    expect(customer.get("_TOKEN")).toBe("customer-token");
    expect(customer.get("_SUBINDEX")).toBe("");
    const password = new URLSearchParams(String(q.calls[3]?.init.body));
    expect(password.get("PASSWD_LoginPwdInput")).toBe(credentials.password);
    expect(password.get("dsdt")).toBe("1");
    expect(password.get("_TOKEN")).toBe("password-token");
    expect(password.has("txbCustNo")).toBe(false);
    const notices = new URLSearchParams(String(q.calls[5]?.init.body));
    expect([...notices.keys()].sort()).toEqual(coreNames);
    expect(notices.get("_TOKEN")).toBe("notice-token");
    const noticeCookies = new Headers(q.calls[5]?.init.headers).get("cookie")!;
    expect(noticeCookies).toContain("JSESSIONID=authenticated-cookie");
    expect(noticeCookies).not.toContain("bootstrap-cookie");
    expect((noticeCookies.match(/JSESSIONID=/gu) ?? []).length).toBe(1);
    expect(session.origin).toBe(ORIGIN);
    expect(session.form.name).toBe("MENTOP_02000B");
    expect(session.form.fields._TOKEN).toBe("home-token");
    expect(JSON.stringify(session)).not.toContain(credentials.password);
    expect(JSON.stringify(session)).not.toContain(credentials.customerNumber);
    expect(parseSession(JSON.stringify(session)).form.name).toBe("MENTOP_02000B");
  });
  test("accepts successful login with no optional notice screen", async () => {
    const q = queue([
      start(),
      redirect(CUSTOMER),
      html(passwordPage()),
      redirect(PASSWORD),
      html(homePage()),
    ]);
    const session = await loginMizuho({ ...credentials, fetcher: q.fetcher });
    expect(session.form.name).toBe("MENTOP_02000B");
    expect(q.calls).toHaveLength(5);
  });
  test("stops on an unknown challenge without requesting or submitting a PIN", async () => {
    const challenge = page(
      "LOGBNK_99999B",
      '<input name="challengePin" type="password"><p>追加認証</p>',
    );
    const q = queue([start(), redirect(CUSTOMER), html(challenge)]);
    await expectFixedFailure(loginMizuho({ ...credentials, fetcher: q.fetcher }));
    expect(q.calls).toHaveLength(3);
    expect(q.calls.some((call) => new URL(call.url).pathname === PASSWORD)).toBe(false);
  });
  test("does not retry a rejected password or disclose provider error text", async () => {
    const q = queue([
      start(),
      redirect(CUSTOMER),
      html(passwordPage()),
      redirect(PASSWORD),
      html(
        passwordPage().replace("</form>", '<p id="ErrorMessage">provider-private-value</p></form>'),
      ),
    ]);
    await expectFixedFailure(loginMizuho({ ...credentials, fetcher: q.fetcher }));
    expect(
      q.calls.filter(
        (call) => call.init.method === "POST" && new URL(call.url).pathname === PASSWORD,
      ),
    ).toHaveLength(1);
    expect(q.calls).toHaveLength(5);
  });
  test("does not retry a password POST after an uncertain transport failure", async () => {
    const q = queue([
      start(),
      redirect(CUSTOMER),
      html(passwordPage()),
      new Error(`provider-private-value ${credentials.password}`),
    ]);
    await expectFixedFailure(loginMizuho({ ...credentials, fetcher: q.fetcher }));
    expect(q.calls).toHaveLength(4);
  });
  test.each([
    "https://example.com/servlet/LOGBNK0000001B.do",
    `${ORIGIN}/servlet/TRANSFER0000001B.do`,
    `${ORIGIN}/servlet/LOGBNK0000501B.do`,
    `https://name@web1.ib.mizuhobank.co.jp${CUSTOMER}`,
    `${ORIGIN}:444${CUSTOMER}`,
    `${ORIGIN}${CUSTOMER}?unknown=provider-private-value`,
  ])("rejects unobserved redirects before another credential request: %s", async (location) => {
    const q = queue([start(), new Response(null, { status: 302, headers: { location } })]);
    await expectFixedFailure(loginMizuho({ ...credentials, fetcher: q.fetcher }));
    expect(q.calls).toHaveLength(2);
  });
  test("rejects an untrusted bootstrap form origin before submitting customer credentials", async () => {
    const q = queue([html(customerPage().replace(`${ORIGIN}:443`, "https://example.com"))]);
    await expectFixedFailure(loginMizuho({ ...credentials, fetcher: q.fetcher }));
    expect(q.calls).toHaveLength(1);
  });
  test("stops before credentials when the public entry is unavailable or unfamiliar", async () => {
    for (const body of [
      "<p>SERVICE unavailable: 50010</p>",
      "<p>SERVICE Unavailable:50020</p>",
      '<form name="UNRECOGNIZED"></form>',
    ]) {
      const q = queue([html(body)]);
      await expectFixedFailure(loginMizuho({ ...credentials, fetcher: q.fetcher }));
      expect(q.calls).toHaveLength(1);
    }
  });
  const refused = (contentType = "text/html; charset=Shift_JIS") =>
    new Response(
      new Uint8Array(
        iconv.encode(
          "<html><head><title>アクセス 拒否</title></head><body><h1>Access  Denied</h1><p>provider-private-value</p></body></html>",
          "shift_jis",
        ),
      ),
      { status: 403, headers: { "content-type": contentType } },
    );
  const customerPosts = (calls: { url: string; init: RequestInit }[]) =>
    calls.filter((call) => call.init.method === "POST" && new URL(call.url).pathname === CUSTOMER);
  test("starts again from another host's own entry page when the customer-number POST is refused with 403", async () => {
    const pages: unknown[] = [];
    const q = queue([
      start(),
      refused(),
      start(WEB2),
      redirect(CUSTOMER, {}, WEB2),
      html(passwordPage()),
      redirect(PASSWORD, {}, WEB2),
      html(homePage()),
    ]);
    const session = await loginMizuho({
      ...credentials,
      fetcher: q.fetcher,
      onRefusedPage: (refusedPage) => pages.push(refusedPage),
    });
    expect(session.form.name).toBe("MENTOP_02000B");
    expect(session.origin).toBe(WEB2);
    expect(q.calls.map((call) => `${call.init.method} ${new URL(call.url).host}`)).toEqual([
      "GET web.ib.mizuhobank.co.jp",
      "POST web1.ib.mizuhobank.co.jp",
      // Not the public entry page again: on 2026-12-18 it named the refused
      // host three times in a row.
      "GET web2.ib.mizuhobank.co.jp",
      "POST web2.ib.mizuhobank.co.jp",
      "GET web2.ib.mizuhobank.co.jp",
      "POST web2.ib.mizuhobank.co.jp",
      "GET web2.ib.mizuhobank.co.jp",
    ]);
    // The second visit is a fresh one: no cookie from the refused attempt.
    const retryHeaders = q.calls[2]!.init.headers as Record<string, string>;
    expect(retryHeaders.cookie).toBeUndefined();
    expect(q.calls[2]!.url).toBe(`${WEB2}/servlet/LOGBNK0000000B.do`);
    expect(retryHeaders.referer).toBe(`${WEB2}/servlet/LOGBNK0000000B.do`);
    expect(customerPosts(q.calls)).toHaveLength(2);
    expect(pages).toEqual([
      { url: ORIGIN + CUSTOMER, title: "アクセス 拒否", notice: "Access Denied" },
    ]);
  });
  test("starts again when the redirect after the customer-number POST is refused with 403", async () => {
    const q = queue([
      start(),
      redirect(CUSTOMER),
      refused(),
      start(WEB2),
      redirect(CUSTOMER, {}, WEB2),
      html(passwordPage()),
      redirect(PASSWORD, {}, WEB2),
      html(homePage()),
    ]);
    const session = await loginMizuho({ ...credentials, fetcher: q.fetcher });
    expect(session.origin).toBe(WEB2);
    expect(customerPosts(q.calls).map((call) => new URL(call.url).origin)).toEqual([ORIGIN, WEB2]);
    const passwordPosts = q.calls.filter(
      (call) => call.init.method === "POST" && new URL(call.url).pathname === PASSWORD,
    );
    expect(passwordPosts).toHaveLength(1);
  });
  test("never sends the customer number again to a host that refused it", async () => {
    const q = queue([
      start(),
      refused(),
      start(),
      start(WEB2),
      redirect(CUSTOMER, {}, WEB2),
      html(passwordPage()),
      redirect(PASSWORD, {}, WEB2),
      html(homePage()),
    ]);
    const session = await loginMizuho({ ...credentials, fetcher: q.fetcher });
    expect(session.origin).toBe(WEB2);
    expect(customerPosts(q.calls).map((call) => new URL(call.url).origin)).toEqual([ORIGIN, WEB2]);
    // Four entry visits in all (one per host), even when some sent nothing.
    const stuck = queue([start(), refused(), start(), start(), start()]);
    try {
      await loginMizuho({ ...credentials, fetcher: stuck.fetcher });
      throw new Error("expected login rejection");
    } catch (error) {
      expect((error as MizuhoClientError).code).toBe("login-http-error");
    }
    expect(stuck.calls).toHaveLength(5);
    expect(customerPosts(stuck.calls)).toHaveLength(1);
    // Every restart opened the first host that had not refused.
    expect(stuck.calls.slice(2).map((call) => call.url)).toEqual([
      `${WEB2}/servlet/LOGBNK0000000B.do`,
      `${WEB2}/servlet/LOGBNK0000000B.do`,
      `${WEB2}/servlet/LOGBNK0000000B.do`,
    ]);
  });
  test("a restart skips every refused host, whichever the public entry page named", async () => {
    const q = queue([
      start(WEB2),
      refused(),
      start(),
      refused(),
      start(WEB3),
      redirect(CUSTOMER, {}, WEB3),
      html(passwordPage()),
      redirect(PASSWORD, {}, WEB3),
      html(homePage()),
    ]);
    const session = await loginMizuho({ ...credentials, fetcher: q.fetcher });
    expect(session.origin).toBe(WEB3);
    expect(customerPosts(q.calls).map((call) => new URL(call.url).origin)).toEqual([
      WEB2,
      ORIGIN,
      WEB3,
    ]);
    expect(q.calls[2]!.url).toBe(`${ORIGIN}/servlet/LOGBNK0000000B.do`);
    expect(q.calls[4]!.url).toBe(`${WEB3}/servlet/LOGBNK0000000B.do`);
  });
  test("a 403 from a host's own entry page counts as that host refusing", async () => {
    const q = queue([
      start(),
      refused(),
      refused(),
      start(WEB3),
      redirect(CUSTOMER, {}, WEB3),
      html(passwordPage()),
      redirect(PASSWORD, {}, WEB3),
      html(homePage()),
    ]);
    const session = await loginMizuho({ ...credentials, fetcher: q.fetcher });
    expect(session.origin).toBe(WEB3);
    expect(
      q.calls.map((call) => `${call.init.method} ${new URL(call.url).host}`).slice(0, 4),
    ).toEqual([
      "GET web.ib.mizuhobank.co.jp",
      "POST web1.ib.mizuhobank.co.jp",
      "GET web2.ib.mizuhobank.co.jp",
      "GET web3.ib.mizuhobank.co.jp",
    ]);
    expect(customerPosts(q.calls)).toHaveLength(2);
  });
  test("signs in on the third host after two refuse, as on 2026-12-19", async () => {
    const q = queue([
      start(),
      refused(),
      start(WEB2),
      redirect(CUSTOMER, {}, WEB2),
      refused(),
      start(WEB3),
      redirect(CUSTOMER, {}, WEB3),
      html(passwordPage()),
      redirect(PASSWORD, {}, WEB3),
      html(homePage()),
    ]);
    const session = await loginMizuho({ ...credentials, fetcher: q.fetcher });
    expect(session.origin).toBe(WEB3);
    expect(customerPosts(q.calls).map((call) => new URL(call.url).origin)).toEqual([
      ORIGIN,
      WEB2,
      WEB3,
    ]);
  });
  test("signs in on the fourth visit, the last host, after three refuse", async () => {
    const q = queue([
      start(),
      refused(),
      start(WEB2),
      refused(),
      start(WEB3),
      refused(),
      start(WEB4),
      redirect(CUSTOMER, {}, WEB4),
      html(passwordPage()),
      redirect(PASSWORD, {}, WEB4),
      html(homePage()),
    ]);
    const session = await loginMizuho({ ...credentials, fetcher: q.fetcher });
    expect(session.origin).toBe(WEB4);
    expect(customerPosts(q.calls).map((call) => new URL(call.url).origin)).toEqual([
      ORIGIN,
      WEB2,
      WEB3,
      WEB4,
    ]);
    const passwordPosts = q.calls.filter(
      (call) => call.init.method === "POST" && new URL(call.url).pathname === PASSWORD,
    );
    expect(passwordPosts).toHaveLength(1);
  });
  test("gives up with login-http-error once every host refused the customer number, never sending the password", async () => {
    const q = queue([
      start(),
      refused(),
      start(WEB2),
      refused(),
      start(WEB3),
      refused(),
      start(WEB4),
      refused(),
    ]);
    try {
      await loginMizuho({ ...credentials, fetcher: q.fetcher });
      throw new Error("expected login rejection");
    } catch (error) {
      expect((error as MizuhoClientError).code).toBe("login-http-error");
    }
    expect(q.calls).toHaveLength(8);
    expect(customerPosts(q.calls)).toHaveLength(4);
    expect(
      q.calls.filter((_, index) => index % 2 === 0).map((call) => new URL(call.url).host),
    ).toEqual([
      "web.ib.mizuhobank.co.jp",
      "web2.ib.mizuhobank.co.jp",
      "web3.ib.mizuhobank.co.jp",
      "web4.ib.mizuhobank.co.jp",
    ]);
    expect(q.calls.some((call) => new URL(call.url).pathname === PASSWORD)).toBe(false);
  });
  test("does not start again after a refused entry page or a refused password POST", async () => {
    const entry = queue([refused()]);
    await expectFixedFailure(loginMizuho({ ...credentials, fetcher: entry.fetcher }));
    expect(entry.calls).toHaveLength(1);
    const password = queue([start(), redirect(CUSTOMER), html(passwordPage()), refused()]);
    await expectFixedFailure(loginMizuho({ ...credentials, fetcher: password.fetcher }));
    expect(password.calls).toHaveLength(4);
    const otherStatus = queue([start(), new Response("x", { status: 500 })]);
    await expectFixedFailure(loginMizuho({ ...credentials, fetcher: otherStatus.fetcher }));
    expect(otherStatus.calls).toHaveLength(2);
  });
  test("reads a refused page's title in the charset it is in, named or not", async () => {
    // Synthetic text. The bank's 403 page was UTF-8 with no charset in its
    // content type on 2026-12-14 and 12-17; its other pages are Shift_JIS.
    const body =
      "<html><head><title>合成エラー | 合成銀行</title></head><body><h1>合成エラー</h1></body></html>";
    const utf8 = new TextEncoder().encode(body);
    const sjis = new Uint8Array(iconv.encode(body, "shift_jis"));
    // Cut inside the heading's last character, as the read bound can.
    const cut = utf8.subarray(
      0,
      new TextEncoder().encode(
        "<html><head><title>合成エラー | 合成銀行</title></head><body><h1>合成エラ",
      ).length + 1,
    );
    // A stray invalid byte after the heading: only a named UTF-8 charset keeps
    // this page from being read as Shift_JIS.
    const stray = new Uint8Array([...utf8.subarray(0, -14), 0xff, ...utf8.subarray(-14)]);
    for (const [bytes, contentType, notice] of [
      [utf8, "text/html", "合成エラー"],
      [utf8, "text/html; charset=UTF-8", "合成エラー"],
      [sjis, "text/html", "合成エラー"],
      [sjis, "text/html; charset=Windows-31J", "合成エラー"],
      [cut, "text/html", "合成エラ"],
      [stray, 'text/html; charset="utf-8"', "合成エラー"],
    ] as const) {
      const pages: MizuhoRefusedPage[] = [];
      const q = queue([
        new Response(bytes, { status: 403, headers: { "content-type": contentType } }),
      ]);
      await expectFixedFailure(
        loginMizuho({
          ...credentials,
          fetcher: q.fetcher,
          onRefusedPage: (page) => pages.push(page),
        }),
      );
      expect(pages).toEqual([{ url: ENTRY, title: "合成エラー | 合成銀行", notice }]);
    }
  });
  test("reports a refused non-HTML page by URL only, and a throwing reporter changes nothing", async () => {
    const pages: unknown[] = [];
    const q = queue([
      start(),
      refused("text/plain"),
      start(WEB2),
      refused(),
      start(WEB3),
      refused(),
      start(WEB4),
      refused(),
    ]);
    let calls = 0;
    try {
      await loginMizuho({
        ...credentials,
        fetcher: q.fetcher,
        onRefusedPage: (refusedPage) => {
          pages.push(refusedPage);
          if (++calls > 1) throw new Error("sink broken");
        },
      });
      throw new Error("expected login rejection");
    } catch (error) {
      expect((error as MizuhoClientError).code).toBe("login-http-error");
    }
    expect(pages[0]).toEqual({ url: ORIGIN + CUSTOMER });
    expect(pages).toHaveLength(4);
    expect(JSON.stringify(pages)).not.toContain(credentials.customerNumber);
  });
  test("reads at most a bounded prefix of an endless refused page", async () => {
    let pulled = 0;
    let cancelled = false;
    const endless = new Response(
      new ReadableStream<Uint8Array>({
        pull(controller) {
          pulled += 16 * 1024;
          controller.enqueue(new TextEncoder().encode("<title>x</title>".padEnd(16 * 1024, " ")));
        },
        cancel() {
          cancelled = true;
        },
      }),
      { status: 403, headers: { "content-type": "text/html" } },
    );
    const pages: unknown[] = [];
    const q = queue([start(), endless, start(WEB2), refused(), start(WEB3), refused()]);
    await expectFixedFailure(
      loginMizuho({
        ...credentials,
        fetcher: q.fetcher,
        onRefusedPage: (refusedPage) => pages.push(refusedPage),
      }),
    );
    expect(cancelled).toBe(true);
    expect(pulled).toBeLessThanOrEqual(128 * 1024);
    expect(pages[0]).toEqual({ url: ORIGIN + CUSTOMER, title: "x" });
    expect(pages).toHaveLength(3);
  });
  test("keeps the hard deadline while reading a refused page that never ends", async () => {
    let requests = 0;
    const pages: unknown[] = [];
    await expectFixedFailure(
      loginMizuho({
        ...credentials,
        timeoutMs: 20,
        onRefusedPage: (refusedPage) => pages.push(refusedPage),
        fetcher: async () => {
          requests++;
          if (requests === 1) return start();
          return new Response(new ReadableStream({}), {
            status: 403,
            headers: { "content-type": "text/html" },
          });
        },
      }).catch((error: unknown) => {
        expect((error as MizuhoClientError).code).toBe("login-timeout");
        throw error;
      }),
    );
    expect(requests).toBe(2);
    expect(pages).toEqual([]);
  });
  test("has a hard deadline even when a transport ignores AbortSignal", async () => {
    let requests = 0;
    await expectFixedFailure(
      loginMizuho({
        ...credentials,
        timeoutMs: 5,
        fetcher: async () => {
          requests++;
          return new Promise<Response>(() => {});
        },
      }),
    );
    expect(requests).toBe(1);
  });
  test("bounds an unfinished response body and does not submit credentials", async () => {
    let requests = 0;
    await expectFixedFailure(
      loginMizuho({
        ...credentials,
        timeoutMs: 5,
        fetcher: async () => {
          requests++;
          return new Response(
            new ReadableStream({
              start(controller) {
                controller.enqueue(new Uint8Array([65]));
              },
            }),
            { headers: { "content-type": "text/html; charset=Shift_JIS" } },
          );
        },
      }),
    );
    expect(requests).toBe(1);
  });
});
