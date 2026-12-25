// Drives the real browser module against synthetic pages in an offline
// Chromium. The signature is made up. Only the Browser Run launch and three
// Puppeteer names differ.
import { afterAll, beforeEach, expect, mock, test } from "bun:test";
import { chromium } from "playwright";
import type { SignPasskey } from "../../../packages/collection/src/passkey";
import { createTrace } from "../../../packages/collector-diagnostics/src/trace";
import { traceText } from "../../../packages/collector-diagnostics/test/trace-text";
import { jmbActivityTable, jmbFixture } from "../../../packages/parsers/test/jmb-fixture";
import { capture, JmbFailure } from "../src/collection";
import { detailPage, LOGIN_PAGE, OTP_SCREEN } from "./markup";

const DETAIL = "https://www121.jal.co.jp/JmbWeb/JR/CnfMlg_ja.do";
const LOGIN = "https://jallogin.jal.co.jp/contents/login";
const LOGIN_API = "https://jallogin.jal.co.jp/account/login";
const RETURN = DETAIL + "?code=one-time-value";

const chrome = await chromium.launch({
  executablePath: process.env["CHROMIUM_PATH"] ?? chromium.executablePath(),
});
afterAll(() => chrome.close());

interface Reply {
  path?: string;
  html?: string;
  json?: unknown;
  status?: number;
}
let posts: URLSearchParams[] = [];
/** What the page sent to the login API by itself. */
let own = 0;
let closed = 0;
let launched = 0;
/** Form POSTs that reached the detail host. */
let relayed = 0;
let tabFails = false;
const lines: string[] = [];
const answered: string[] = [];
/** Each test replaces the answers it needs. */
let answers: Record<string, Reply> = {};
let second: unknown;

function reply(url: string, method: string, body: string): Reply {
  if (url !== LOGIN_API && method === "POST") relayed++;
  if (url !== LOGIN_API || method !== "POST")
    return answers[url] ?? answers[url.split("?")[0]!] ?? { status: 404 };
  const fields = new URLSearchParams(body);
  if (fields.has("opened")) {
    own++;
    return { json: { resultCode: "CO-SC0001" } };
  }
  posts.push(fields);
  if (fields.has("Fs2AuthenticationResponse")) return { json: second };
  return answers[LOGIN_API] ?? { json: { resultCode: "CO-SC0002", challenge: btoa("synthetic") } };
}

await mock.module("@cloudflare/puppeteer", () => ({
  default: {
    launch: async () => {
      launched++;
      const context = await chrome.newContext({ serviceWorkers: "block", offline: true });
      return {
        newPage: async () => {
          if (tabFails) throw new Error("synthetic");
          const page = await context.newPage();
          // Fetch pauses each redirect hop again. A Playwright route does not.
          const cdp = await context.newCDPSession(page);
          cdp.on("Fetch.requestPaused", ({ requestId, request }) => {
            const answer = reply(request.url, request.method, request.postData ?? "");
            const type = "json" in answer ? "application/json" : "text/html; charset=utf-8";
            const text =
              "json" in answer
                ? JSON.stringify(answer.json)
                : "<!doctype html><meta charset=utf-8>" + (answer.html ?? "");
            cdp
              .send("Fetch.fulfillRequest", {
                requestId,
                responseCode: answer.path === undefined ? (answer.status ?? 200) : 302,
                responseHeaders: [
                  answer.path === undefined
                    ? { name: "content-type", value: type }
                    : { name: "location", value: answer.path },
                ],
                body: Buffer.from(text).toString("base64"),
              })
              // Closing the session can overtake the reply to a favicon request.
              .catch(() => {});
          });
          await cdp.send("Fetch.enable");
          const waitForFunction = page.waitForFunction.bind(page);
          return Object.assign(page, {
            createCDPSession: () => context.newCDPSession(page),
            evaluateOnNewDocument: (task: (...names: string[]) => void, ...names: string[]) =>
              page.addInitScript(`(${task.toString()})(...${JSON.stringify(names)})`),
            setViewport: (size: { width: number; height: number }) => page.setViewportSize(size),
            // Playwright takes the page function's argument before its options.
            waitForFunction: (task: (value: unknown) => unknown, options: object, value: unknown) =>
              waitForFunction(task, value, options),
          });
        },
        close: async () => {
          closed++;
          await context.close();
        },
      };
    },
  },
}));
const { openSession } = await import("../src/browser");

beforeEach(() => {
  posts = [];
  own = 0;
  asked = [];
  relayed = 0;
  closed = 0;
  launched = 0;
  tabFails = false;
  lines.length = 0;
  answered.length = 0;
  second = { resultCode: "CO-SC0003", next: RETURN };
  answers = {
    [DETAIL]: { path: LOGIN + "?MESSAGE_AUTH=one-time-value" },
    [LOGIN]: { html: LOGIN_PAGE },
    [RETURN]: { html: detailPage() },
  };
});

const text = (value: string | Uint8Array) => Buffer.from(value).toString("base64url");
let asked: Parameters<SignPasskey>[0][] = [];
const signs: SignPasskey = async (request) => {
  asked.push(request);
  return {
    credentialId: text("synthetic-credential"),
    clientDataJSON: text("synthetic-client-data"),
    // The counter of a synced passkey stays 0.
    authenticatorData: text(new Uint8Array(37)),
    signature: text("synthetic-signature"),
    userHandle: text("synthetic-member"),
  };
};

function open(beforeLogin = async () => {}, sign = signs, memberNumber = "900-000 001") {
  const trace = createTrace("jal-mileage-bank", "synthetic", {
    sink: { log: (line) => void lines.push(line), warn: (line) => void lines.push(line) },
  });
  return openSession(
    {} as BrowserRun,
    { memberNumber, sign, beforeLogin },
    trace,
    (code) => void answered.push(code),
  );
}

const code = (task: Promise<unknown>) =>
  task.then(
    () => "completed",
    (error: JmbFailure) => error.code,
  );

test("one passkey sign-in reads the balance and the activity and nothing beside them", async () => {
  let recorded = 0;
  const session = await open(async () => {
    expect(posts).toEqual([]);
    recorded++;
  });
  await session.signIn();
  const value = await session.read();
  expect(value).toEqual(jmbFixture());
  expect(await session.readActivity(false)).toEqual(jmbActivityTable());
  await session.close();
  expect(recorded).toBe(1);
  expect(posts).toHaveLength(2);
  expect(posts[0]!.get("ID")).toBe("900000001");
  expect(posts[1]!.get("user")).toBe("synthetic-member");
  expect(posts[1]!.get("counter")).toBe("0");
  expect(asked).toEqual([
    {
      origin: "https://jallogin.jal.co.jp",
      request: {
        challenge: text("synthetic"),
        rpId: "jallogin.jal.co.jp",
        allowCredentials: [],
        userVerification: "required",
      },
    },
  ]);
  expect(own).toBe(1);
  // The page leaves as soon as it has the last answer, often before the body is read.
  expect(answered.slice(0, 2)).toEqual(["CO-SC0001", "CO-SC0002"]);
  expect(closed).toBe(1);
  const log = traceText(lines);
  expect(log).toContain("CnfMlg_ja.do");
  expect(log).not.toMatch(/900000001|one-time-value|架空|1,?200|AA0001/u);
});

const WHOLE = DETAIL + "?code=another-value&state=another-value";
const AUTHORIZE = "https://jallogin.jal.co.jp/authorize";
const signedIn = async (pages: Record<string, Reply>) => {
  const session = await open();
  await session.signIn();
  answers = { ...answers, ...pages };
  return session;
};

test("the whole period is one more form through the sign-in host", async () => {
  const session = await signedIn({
    [DETAIL]: { path: AUTHORIZE },
    [AUTHORIZE]: { path: WHOLE },
    [WHOLE]: { html: detailPage(jmbFixture(), true) },
  });
  expect(await session.readActivity(false)).toEqual(jmbActivityTable());
  expect(relayed).toBe(0);
  expect(await session.readActivity(true)).toEqual(jmbActivityTable(true));
  expect([relayed, posts.length]).toEqual([1, 2]);
  expect(answered).not.toContain("repeat-stopped");
  await session.close();
  expect(traceText(lines)).not.toMatch(/another-value|架空|AA0001|2095/u);
});

test("a period that sends its form again is stopped", async () => {
  const session = await signedIn({
    [DETAIL]: { html: "<h1>x</h1><script>location.reload()</script>" },
  });
  expect(await code(session.readActivity(true))).toBe("activity-unavailable");
  expect(relayed).toBe(1);
  expect(answered).toContain("repeat-stopped");
  await session.close();
});

test("a verification request behind the whole period ends it", async () => {
  const session = await signedIn({ [DETAIL]: { path: LOGIN }, [LOGIN]: { html: OTP_SCREEN } });
  expect(await code(session.readActivity(true))).toBe("verification-required");
  expect(posts).toHaveLength(2);
  await session.close();
});

for (const [name, from, to] of [
  ["without that choice", "まとめて表示", "すべて"],
  ["whose choice names no range", "20950301-20960301", ""],
  ["whose form leads elsewhere", 'action="/JmbWeb/JR/CnfMlg_ja.do"', 'action="/JmbWeb/other"'],
  ["whose choice is disabled", "<select ", "<select disabled "],
] as [string, string, string][]) {
  test(`a page ${name} is left as it is`, async () => {
    const html = detailPage().replace(from, to);
    expect(html).not.toBe(detailPage());
    answers = { ...answers, [RETURN]: { html } };
    const session = await open();
    await session.signIn();
    expect(await code(session.readActivity(true))).toBe("activity-unsupported");
    expect(relayed).toBe(0);
    expect(await session.readActivity(false)).toEqual(jmbActivityTable());
    await session.close();
  });
}

for (const [name, first, then, reason, count] of [
  ["a rejected passkey", { json: { resultCode: "CO-AT5000" } }, null, "login-rejected", 1],
  ["a rejected second step", null, { resultCode: "CO-AT5004" }, "login-rejected", 2],
  [
    "a one-time password screen",
    null,
    { resultCode: "CO-SC0002", html: OTP_SCREEN },
    "verification-required",
    2,
  ],
  [
    "a refusal page",
    null,
    { resultCode: "CS-AT1031", next: "/contents/deny_error" },
    "login-unconfirmed",
    2,
  ],
] as [string, Reply | null, unknown, string, number][]) {
  test(`${name} stops the sign-in with its reason and is not repeated`, async () => {
    answers = {
      ...answers,
      "https://jallogin.jal.co.jp/contents/deny_error": { html: "<h1>x</h1>" },
    };
    if (first) answers[LOGIN_API] = first;
    second = then;
    const session = await open();
    expect(await code(session.signIn())).toBe(reason);
    expect(posts).toHaveLength(count);
    await session.close();
  });
}

test("a page that repeats the sign-in is stopped before the repeat leaves", async () => {
  const loop = LOGIN_PAGE.replace("const second = await send(", "for (;;) await send(").replace(
    /if \(second\.html\)[\s\S]*?else fail\("認証に失敗しました。"\);/u,
    "",
  );
  expect(loop).not.toBe(LOGIN_PAGE);
  // The answer to a form POST that reloads itself makes the browser POST again.
  const form = LOGIN_PAGE.replace(
    "if (second.html) contents.innerHTML = second.html;",
    `if (second.html) { contents.innerHTML = second.html; contents.querySelector("form").submit(); }`,
  );
  const RELAY = "https://www121.jal.co.jp/relay";
  for (const [html, counts] of [
    [loop, [2, 0]],
    [form, [2, 1]],
  ] as [string, [number, number]][]) {
    posts = [];
    relayed = 0;
    answered.length = 0;
    second = {
      resultCode: "CO-SC0003",
      html: `<form method="post" action="${RELAY}"><input name="code" value="x"></form>`,
    };
    answers = {
      ...answers,
      [LOGIN]: { html },
      [RELAY]: { html: "<h1>x</h1><script>location.reload()</script>" },
    };
    const session = await open();
    expect(await code(session.signIn())).toBe("login-unconfirmed");
    expect([posts.length, relayed]).toEqual(counts);
    expect(answered).toContain("repeat-stopped");
    await session.close();
  }
});

test("a signature that went to another address is not sent again", async () => {
  answers["https://jallogin.jal.co.jp/account/other"] = { json: {} };
  answers[LOGIN] = {
    html: LOGIN_PAGE.replace(
      "const second = await send(",
      `const copy = btoa(String.fromCharCode(...new Uint8Array(credential.response.signature)));
      await fetch("/account/other", { method: "POST", body: copy });
      const second = await send(`,
    ),
  };
  const session = await open();
  expect(await code(session.signIn())).toBe("login-unconfirmed");
  expect([posts.length, relayed]).toEqual([1, 1]);
  await session.close();
});

test("requests of the page's own are limited before and after the number", async () => {
  const again = `for (let left = 2; left > 0; left--) await send({ opened: "1" });`;
  for (const [html, reason, counts] of [
    // One more around the number, as a risk check could send, does not stop the sign-in.
    [
      LOGIN_PAGE.replace("let credential;", `await send({ opened: "1" }); let credential;`),
      "completed",
      [2, 2],
    ],
    [
      LOGIN_PAGE.replace('send({ opened: "1" });', `(async () => { ${again} ${again} })();`),
      "login-form-unsupported",
      [2, 0],
    ],
    [
      LOGIN_PAGE.replace("let credential;", `${again} let credential;`),
      "login-unconfirmed",
      [2, 1],
    ],
  ] as [string, string, [number, number]][]) {
    expect(html).not.toBe(LOGIN_PAGE);
    posts = [];
    own = 0;
    answered.length = 0;
    answers = { ...answers, [LOGIN]: { html } };
    const session = await open();
    expect(await code(session.signIn())).toBe(reason);
    expect([own, posts.length]).toEqual(counts);
    expect(answered.includes("repeat-stopped")).toBe(reason !== "completed");
    await session.close();
  }
});

test("a repeat on the way to the form ends the run before the sign-in", async () => {
  const RELAY = "https://www121.jal.co.jp/relay";
  answers = {
    ...answers,
    [DETAIL]: {
      html: `<form method="post" action="${RELAY}"></form><script>document.forms[0].submit()</script>`,
    },
    [RELAY]: { html: "<h1>x</h1><script>location.reload()</script>" },
  };
  let recorded = 0;
  const first = await open(async () => void recorded++);
  expect(await code(first.signIn())).toBe("login-form-unsupported");
  await first.close();
  expect([recorded, posts.length, relayed]).toEqual([0, 0, 1]);

  // A hidden frame that starts with the typing is still in time for the submit.
  relayed = 0;
  answered.length = 0;
  answers = {
    ...answers,
    [DETAIL]: { path: LOGIN + "?MESSAGE_AUTH=one-time-value" },
    [LOGIN]: {
      html:
        LOGIN_PAGE +
        `<iframe name="hidden" hidden></iframe><form id="relay" method="post" target="hidden" action="${RELAY}"></form>
        <script>document.addEventListener("input", () => document.getElementById("relay").submit(), { once: true });</script>`,
    },
  };
  const second = await open(async () => {
    while (!answered.includes("repeat-stopped")) await Bun.sleep(10);
  });
  expect(await code(second.signIn())).toBe("login-form-unsupported");
  await second.close();
  expect([posts.length, relayed]).toEqual([0, 1]);
});

for (const [name, html, status, reason] of [
  ["a refused page", LOGIN_PAGE, 403, "login-form-unsupported"],
  [
    "a form without the passkey button",
    LOGIN_PAGE.replace("パスキーでログインする", "別の方法"),
    200,
    "login-form-unsupported",
  ],
  [
    "a disabled button",
    LOGIN_PAGE.replace('id="open"', 'id="open" disabled'),
    200,
    "login-form-unsupported",
  ],
  [
    "another member field",
    LOGIN_PAGE.replace('name="id" maxlength', 'name="other" maxlength'),
    200,
    "login-form-unsupported",
  ],
  [
    "a check before the form",
    '<iframe title="reCAPTCHA" width="300" height="80"></iframe>' + LOGIN_PAGE,
    200,
    "verification-required",
  ],
] as [string, string, number, string][]) {
  test(`${name} sends nothing`, async () => {
    answers = { ...answers, [LOGIN]: { html, status } };
    const session = await open();
    expect(await code(session.signIn())).toBe(reason);
    await session.close();
    expect(posts).toEqual([]);
  });
}

test("a signature that is not given ends the sign-in with its own reason", async () => {
  for (const [error, reason] of [
    [new JmbFailure("login-refused"), "login-refused"],
    [new Error("private"), "login-unconfirmed"],
  ] as const) {
    posts = [];
    const session = await open(undefined, async () => {
      throw error;
    });
    expect(await code(session.signIn())).toBe(reason);
    await session.close();
    expect(posts.map((fields) => fields.has("Fs2AuthenticationResponse"))).toEqual([false]);
  }
  expect(traceText(lines)).not.toContain("private");
});

test("a passkey request before the number was sent is not signed and ends the run", async () => {
  answers = {
    ...answers,
    [LOGIN]: {
      html:
        LOGIN_PAGE +
        `<script>document.getElementById("open").addEventListener("click", () =>
          navigator.credentials.get({ publicKey: { challenge: new Uint8Array(8), allowCredentials: [] } }).catch(() => {}));</script>`,
    },
  };
  const session = await open();
  expect(await code(session.signIn())).toBe("login-form-unsupported");
  await session.close();
  expect([asked, posts]).toEqual([[], []]);
});

test("a page that gives up before it has a signature is not taken for a refusal", async () => {
  answers = {
    ...answers,
    [LOGIN]: {
      html: LOGIN_PAGE.replace(
        "credentials.get({",
        "credentials.get({ signal: AbortSignal.timeout(100),",
      ),
    },
  };
  let done = () => {};
  const late = new Promise<void>((resolve) => (done = resolve));
  const session = await open(undefined, async (request) => {
    await late;
    return signs(request);
  });
  expect(await code(session.signIn())).toBe("login-unconfirmed");
  done();
  await Bun.sleep(100);
  await session.close();
  expect(posts).toHaveLength(1);
});

test("an ID that is not a JMB number starts no browser", async () => {
  for (const value of ["member@example.invalid", "90000000", ""])
    expect(await code(open(undefined, signs, value))).toBe("login-unsupported");
  expect(launched).toBe(0);
});

test("an attempt that cannot be recorded sends nothing", async () => {
  const session = await open(async () => {
    throw new Error("synthetic");
  });
  expect(await code(session.signIn())).toBe("login-unconfirmed");
  await session.close();
  expect(posts).toEqual([]);
});

const PAGE = detailPage();
const ROW = "<tr><td>2096年04月</td><td>" + "9".repeat(300) + "</td></tr>";
for (const [name, html, display] of [
  ["without the balance heading", PAGE.replace("現在の有効マイル残高", "残高"), null],
  ["with two balance blocks", PAGE + PAGE, null],
  ["as it is", PAGE, "none-displayed"],
  ["without the expiry table", PAGE.replace("termmile", "other"), "unread"],
  ["without the details form", PAGE.replace('name="mlgDetails"', 'name="other"'), "unread"],
  ["without the expiry field", PAGE.replace('name="expMlg"', 'name="other"'), "unread"],
  ["without the expiry dates", PAGE.replaceAll("2096/04/30", ""), "unread"],
  [
    "with an oversized expiry table",
    PAGE.replace(/(termmile[\s\S]*?<tbody>)/u, `$1${ROW.repeat(200)}`),
    "unread",
  ],
] as [string, string, string | null][]) {
  test(`only the balance block decides whether there is a value: a page ${name}`, async () => {
    answers = { ...answers, [RETURN]: { html } };
    const session = await open();
    await session.signIn();
    const value = await session.read();
    if (display === null) expect(value).toBeNull();
    else {
      expect(value).toMatchObject({ balance: jmbFixture().balance });
      expect(capture(value).expiryDisplay).toBe(display as "unread");
    }
    await session.close();
  });
}

test("a browser without a tab is closed again", async () => {
  tabFails = true;
  expect(await code(open())).toBe("browser-unavailable");
  expect(closed).toBe(1);
});
