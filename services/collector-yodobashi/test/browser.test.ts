// Drives the real browser module and the real Puppeteer client against
// synthetic pages in a local Chromium. One session per test: each has the
// runner's whole time limit.
import { afterAll, beforeEach, expect, test } from "bun:test";
import { createTrace } from "../../../packages/collector-diagnostics/src/trace";
import { traceText } from "../../../packages/collector-diagnostics/test/trace-text";
import { yodobashiFixture } from "../../../packages/parsers/test/yodobashi-fixture";
import { ACCOUNT, HISTORY, LOGIN, LOGIN_POST, openSession } from "../src/browser";
import { capture, type YodobashiFailure } from "../src/collection";
import * as page from "../src/page";
import { browserRun, type Answer } from "./browser-run";
import {
  ACTIVE_HISTORY,
  EMPTY_HISTORY,
  EXPIRATION,
  FORM,
  GOLD_POINT,
  HEADING,
  PASSWORD_AGAIN,
  accountPage,
} from "./markup";

const SHOP = "https://www.yodobashi.com/";
const MEMBER = { memberId: "synthetic@example.invalid", password: "syntheticpassword" };

let signedIn = false;
/** What the login POST answers, and whether it opens a member session. */
let login: Answer & { accepted: boolean };
let account: Answer;
/** What the account page answers a visitor who is not signed in. */
let visitor: Answer;
let history: Answer;
let form = FORM;
let posts: { url: string; body: string }[] = [];
let userAgents = new Set<string>();
const lines: string[] = [];

const run = browserRun((method, url, body, userAgent) => {
  if (new URL(url).hostname === new URL(ACCOUNT).hostname) userAgents.add(userAgent);
  // Chromium's own services post too, to other hosts and without the password.
  if (
    method === "POST" &&
    (new URL(url).hostname.endsWith(".yodobashi.com") || body.includes(MEMBER.password))
  ) {
    posts.push({ url, body });
    signedIn = login.accepted;
    return login;
  }
  if (url === LOGIN) return { html: form };
  if (url === ACCOUNT) return signedIn ? account : visitor;
  if (url === HISTORY) return signedIn ? history : { redirect: LOGIN };
  return { html: "<p>synthetic page</p>" };
});
afterAll(() => run.stop());

beforeEach(() => {
  signedIn = false;
  login = { accepted: true, redirect: ACCOUNT };
  account = { html: accountPage() };
  visitor = { redirect: LOGIN };
  history = { html: EMPTY_HISTORY };
  form = FORM;
  posts = [];
  userAgents = new Set();
  lines.length = 0;
});

function open(credentials: Partial<Parameters<typeof openSession>[1]> = {}, navigationMs?: number) {
  const trace = createTrace("yodobashi", "synthetic", {
    sink: { log: (line) => void lines.push(line), warn: (line) => void lines.push(line) },
  });
  return openSession(
    run.binding,
    { ...MEMBER, beforeLogin: async () => {}, ...credentials },
    trace,
    1_000,
    navigationMs,
  );
}

const code = (task: Promise<unknown>) =>
  task.then(
    () => "completed",
    (error: YodobashiFailure) => error.code,
  );

/** `html` with one exact change; refuses a change that no longer applies. */
function changed(html: string, from: string, to: string): string {
  expect(html).toContain(from);
  return html.replace(from, to);
}

test("one submit reaches the dated balance and the empty history", async () => {
  let recorded = 0;
  const session = await open({
    beforeLogin: async () => {
      expect(posts).toEqual([]);
      recorded++;
    },
  });
  await session.signIn();
  expect(capture(await session.readBalance())).toBe(JSON.stringify(yodobashiFixture()));
  expect(await session.readHistory()).toBe("empty");
  await session.close();
  await run.closed();
  expect(recorded).toBe(1);
  expect(posts.map((post) => post.url)).toEqual([LOGIN_POST]);
  // One name for the whole visit, without the word the provider does not answer.
  expect([...userAgents]).toEqual([expect.stringMatching(/^Mozilla\/5\.0 .* Chrome\/[\d.]+ /u)]);
  const sent = new URLSearchParams(posts[0]!.body);
  expect(Object.fromEntries(sent)).toEqual({
    postToken: "synthetic-token",
    loginType: "002",
    ...MEMBER,
    mailAddress: "",
    login: "login",
  });
  expect(lines.length).toBeGreaterThan(0);
  expect(traceText(lines)).not.toMatch(/synthetic@|syntheticpassword|synthetic-token|1200|2096/u);
});

test("another landing page after sign-in still ends on the account page", async () => {
  login = { accepted: true, redirect: SHOP };
  const session = await open();
  await session.signIn();
  expect(await session.readBalance()).toEqual(yodobashiFixture());
  expect(posts).toHaveLength(1);
  await session.close();
});

const RELOAD = "location.reload()";
test.each<[string, Answer, string, boolean?]>([
  ["the form again", { redirect: LOGIN }, "login-unconfirmed"],
  ["a rejection", { html: FORM + "<p>rejected</p>" }, "login-unconfirmed"],
  ["another site page", { redirect: SHOP }, "login-unconfirmed"],
  ["a code request", { html: "<p>認証コードを入力してください</p>" }, "verification-required"],
  ["a refusal", { status: 403, html: "<p>Access Denied</p>" }, "access-refused"],
  ["an error", { status: 500, html: "<p>error</p>" }, "login-unconfirmed"],
  // Chromium answers each of these by posting the credentials again.
  ["a page that reloads", { html: `<script>${RELOAD}</script>` }, "login-unconfirmed", true],
  [
    "a page that reloads later",
    { html: `<script>setTimeout(() => ${RELOAD}, 0)</script>` },
    "login-unconfirmed",
    true,
  ],
  [
    "a refusal that reloads",
    { status: 403, html: `<script>${RELOAD}</script>` },
    "access-refused",
    true,
  ],
  ["a repeated post", { status: 307, redirect: LOGIN_POST }, "login-unconfirmed", true],
])(
  "a sign-in answered by %s stops after its one submit",
  async (_name, answer, reason, repeats = false) => {
    login = { accepted: false, ...answer };
    const session = await open();
    expect(await code(session.signIn())).toBe(reason);
    await session.close();
    await run.closed();
    expect(posts).toHaveLength(1);
    expect(lines.join("\n").includes("login-repeats-blocked")).toBe(repeats);
  },
);

test.each<[string, () => string, string]>([
  [
    "posts elsewhere",
    () => changed(FORM, "/yc/login/action.html", "/yc/other.html"),
    "login-form-unsupported",
  ],
  [
    "selects no member choice",
    () => changed(FORM, 'value="002" checked', 'value="002"'),
    "login-form-unsupported",
  ],
  [
    "selects a new registration",
    () => changed(FORM, 'value="003"', 'value="003" checked'),
    "login-form-unsupported",
  ],
  [
    "hides the member id",
    () => changed(FORM, 'type="text" id="memberId"', 'type="hidden" id="memberId"'),
    "login-form-unsupported",
  ],
  [
    "asks to agree",
    () => changed(FORM, "<strong>ログイン", "<strong>同意してログイン"),
    "login-form-unsupported",
  ],
  ["has a second password", () => FORM + PASSWORD_AGAIN, "login-form-unsupported"],
  ["shows a CAPTCHA", () => FORM + '<iframe title="reCAPTCHA"></iframe>', "verification-required"],
  [
    "cuts the password off",
    () =>
      changed(FORM, 'type="password" id="password"', 'type="password" maxlength="8" id="password"'),
    "login-form-unsupported",
  ],
])("nothing is submitted when the form %s", async (_name, html, reason) => {
  form = html();
  const session = await open();
  expect(await code(session.signIn())).toBe(reason);
  await session.close();
  await run.closed();
  expect(posts).toEqual([]);
});

test("a provider that does not answer is told apart from an unconfirmed sign-in", async () => {
  visitor = { silent: true };
  let recorded = 0;
  const session = await open({ beforeLogin: async () => void recorded++ }, 500);
  expect(await code(session.signIn())).toBe("login-not-sent");
  await session.close();
  await run.closed();
  expect([posts, recorded]).toEqual([[], 0]);
  expect(lines.join("\n")).toContain("login-page");
  expect(lines.join("\n")).not.toContain("member-login");
});

test("a page that submits its form by itself sends nothing", async () => {
  // On the last character, so that no further typing hides a late report.
  const early = `document.querySelector("#password").addEventListener("input", ({ target }) => {
    if (target.value.length === ${MEMBER.password.length}) target.form.submit();
  })`;
  form = `${FORM}<script>${early}</script>`;
  let recorded = 0;
  const session = await open({
    beforeLogin: async () => {
      recorded++;
      await Bun.sleep(20);
    },
  });
  expect(await code(session.signIn())).toBe("login-form-unsupported");
  await session.close();
  await run.closed();
  expect([posts, recorded]).toEqual([[], 0]);
});

test("a page that submits its form while the attempt is recorded sends nothing", async () => {
  const late = `document.querySelector("#password").addEventListener("input", ({ target }) => {
    if (target.value.length === ${MEMBER.password.length})
      setTimeout(() => target.form.submit(), 900);
  })`;
  form = `${FORM}<script>${late}</script>`;
  const session = await open({ beforeLogin: () => Bun.sleep(1_000) });
  expect(await code(session.signIn())).toBe("login-form-unsupported");
  await session.close();
  await run.closed();
  expect(posts).toEqual([]);
});

test("a submitted login without an answer is unconfirmed and not sent again", async () => {
  login = { accepted: false, silent: true };
  const session = await open({}, 2_000);
  expect(await code(session.signIn())).toBe("login-unconfirmed");
  await session.close();
  await run.closed();
  expect(posts).toHaveLength(1);
  // It waits for the navigation limit, and a trace of a silent page adds more.
}, 20_000);

test("nothing is submitted once the run may no longer sign in", async () => {
  const session = await open({
    beforeLogin: async () => {
      throw new Error("synthetic lost lease");
    },
  });
  expect(await code(session.signIn())).toBe("login-not-sent");
  await session.close();
  expect(posts).toEqual([]);
});

test.each([
  ["no member id", { memberId: "" }],
  ["no password", { password: "" }],
  ["a line break after the member id", { memberId: MEMBER.memberId + "\n" }],
  ["a tab in the password", { password: "synthetic\tpassword" }],
])("%s is unsupported, and no browser starts", async (_name, credentials) => {
  expect(await code(open(credentials))).toBe("login-unsupported");
  expect(lines).toEqual([]);
});

const LIMITED = "期間限定ポイント";
test.each<[string, () => string]>([
  ["no expiry", () => accountPage(GOLD_POINT, "")],
  [
    "half an expiry",
    () => accountPage(GOLD_POINT, `<div class="expiration"><span>2096年4月30日</span></div>`),
  ],
  [
    "a second unit",
    () =>
      accountPage(
        GOLD_POINT,
        EXPIRATION,
        `<div class="gpUnit"><table><tr><th>${LIMITED}</th>
          <td class="txtArea">${GOLD_POINT}${EXPIRATION}</td></tr></table></div>`,
      ),
  ],
  [
    "a second row without a header cell",
    () => changed(accountPage(), "</table>", `<tr><td>${LIMITED}</td><td>500</td></tr></table>`),
  ],
  [
    "an amount beside the table",
    () => changed(accountPage(), "</table>", `</table><p>${LIMITED} 500</p>`),
  ],
  [
    "an amount without an element of its own",
    () => changed(accountPage(), "</table>", `</table>${LIMITED} ５００`),
  ],
  [
    "an amount in the paragraph after its label",
    () => changed(accountPage(), "</table>", `</table><p>${LIMITED}</p><p>500</p>`),
  ],
  [
    "a bar before an amount",
    () => changed(accountPage(), "</table>", `</table><p>${LIMITED}｜500</p>`),
  ],
  [
    "an amount in a list of its own",
    () => changed(accountPage(), "</table>", `</table><dl><dt>${LIMITED}</dt><dd>500</dd></dl>`),
  ],
  [
    "an amount before its unit",
    () => changed(accountPage(), "</table>", "</table><div>500</div><div>ポイント</div>"),
  ],
  ["an amount in another box", () => accountPage(GOLD_POINT, EXPIRATION, "<div>500ポイント</div>")],
  [
    "an amount inside the total",
    () => accountPage(changed(GOLD_POINT, "</div>", "うち期間限定 100</div>")),
  ],
  [
    "a hidden amount",
    () => accountPage(changed(GOLD_POINT, "<span", '<span style="display:none"')),
  ],
  ["no widget", () => "<p>1200 ゴールドポイント</p>"],
])("an account page with %s is refused", async (_name, html) => {
  account = { html: html() };
  const session = await open();
  await session.signIn();
  expect(await code(session.readBalance())).toBe("balance-unsupported");
  await session.close();
});

test("a link beside the total and a late widget are still one total", async () => {
  const widget = changed(
    accountPage(),
    "</table>",
    `</table><a><svg><path/></svg>ゴールドポイント利用履歴を見る</a>`,
  );
  account = {
    html: `<div id="late"></div><script>setTimeout(() => {
      document.querySelector("#late").innerHTML = ${JSON.stringify(widget)};
    }, 300);</script>`,
  };
  const session = await open();
  await session.signIn();
  expect(await session.readBalance()).toEqual(yodobashiFixture());
  await session.close();
});

const LATE_NOTICE = `${HEADING}<div id="late"></div><script>setTimeout(() => {
  document.querySelector("#late").innerHTML = ${JSON.stringify(EMPTY_HISTORY)};
}, 300);</script>`;
test.each<[string, Answer, string]>([
  ["a dated row", { html: ACTIVE_HISTORY }, "activity"],
  ["the empty notice beside a dated row", { html: EMPTY_HISTORY + ACTIVE_HISTORY }, "unknown"],
  ["the empty notice after a moment", { html: LATE_NOTICE }, "empty"],
  ["a busy notice", { html: HEADING + "<p>ただいま混み合っております</p>" }, "unknown"],
  ["maintenance", { html: "<p>maintenance</p>" }, "unknown"],
  ["an error", { status: 500, html: EMPTY_HISTORY }, "unknown"],
  ["the sign-in page", { redirect: LOGIN }, "sign-in-required"],
  ["the password again", { html: PASSWORD_AGAIN }, "sign-in-required"],
])("a history of %s is read as it is, with no second submit", async (_name, answer, state) => {
  history = answer;
  const session = await open();
  await session.signIn();
  expect(await session.readHistory()).toBe(state as never);
  await session.close();
  expect(posts).toHaveLength(1);
  expect(lines.join("\n")).not.toContain("SYNTHETIC ROW");
});

test("no page function names an inner function, which the bundler would wrap", () => {
  const functions = Object.values(page);
  expect(functions.length).toBeGreaterThan(0);
  for (const run of functions)
    expect(run.toString().replace(/^function \w+/u, "")).not.toMatch(
      /function\s+\w|=\s*(?:async\s*)?(?:function|\w+\s*=>|\([^()]*\)\s*=>)/u,
    );
});
