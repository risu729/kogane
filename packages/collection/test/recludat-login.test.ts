// The collector's side of Recludat's `KoganeLogin` entrypoint (ADR 0160).
// Every value is synthetic.
import { expect, test } from "bun:test";
import { createTrace } from "../../collector-diagnostics/src/trace";
import {
  LoginReadFailure,
  RETRY_DELAY_MS,
  readAssertion,
  readLogins,
  readPasskeyUsername,
  readPasswordLogin,
  type LoginReadOptions,
} from "../src/recludat-login";

const LOGIN = {
  username: "synthetic@example.invalid",
  password: "syntheticpassword",
};
const ok = (...logins: unknown[]) => ({ status: "ok", logins });

/** A vault that gives these answers in turn; a function is called, so it can throw. */
function setup(answers: unknown[], overrides: Partial<LoginReadOptions> = {}) {
  const tokens: string[] = [];
  const requests: unknown[] = [];
  const lines: string[] = [];
  const trace = createTrace("yodobashi", "00000000-0000-4000-8000-000000000000", {
    sink: { log: (line) => lines.push(line), warn: (line) => lines.push(line) },
  });
  let issued = 0;
  const options: LoginReadOptions = {
    vault: {
      login: async (token) => {
        tokens.push(token);
        const answer = answers.shift();
        return typeof answer === "function" ? answer() : answer;
      },
      assertion: async (token, request) => {
        tokens.push(token);
        requests.push(request);
        const answer = answers.shift();
        return typeof answer === "function" ? answer() : answer;
      },
    },
    identity: { getToken: async () => `synthetic-token-${++issued}` },
    trace,
    signal: new AbortController().signal,
    retryDelayMs: 1,
    ...overrides,
  };
  return { options, tokens, requests, lines, trace };
}

async function code(work: Promise<unknown>): Promise<unknown> {
  try {
    await work;
  } catch (error) {
    expect(error).toBeInstanceOf(LoginReadFailure);
    return (error as LoginReadFailure).code;
  }
  throw new Error("expected a failure");
}

test("one read gives the saved username and password", async () => {
  const { options, tokens } = setup([ok(LOGIN)]);
  expect(await readPasswordLogin(options)).toEqual({
    username: LOGIN.username,
    password: LOGIN.password,
    fields: {},
  });
  expect(tokens).toEqual(["synthetic-token-1"]);
});

test("the trace keeps a released field only when the collector names it as open", async () => {
  const fields = { branch: "001", code: "4321" };
  const { options, lines, trace } = setup([ok({ ...LOGIN, fields })], { openFields: ["branch"] });
  expect((await readPasswordLogin(options)).fields).toEqual(fields);
  trace.page({ title: "branch 001, code 4321" });
  expect(lines.at(-1)).toContain("branch 001, code <secret>");
});

test("every account of one site is returned with its requested fields", async () => {
  const first = { ...LOGIN, fields: { phoneLast4: "0000" } };
  const passkeyOnly = { username: "synthetic-b", password: null };
  const { options } = setup([ok(first, passkeyOnly)]);
  expect(await readLogins(options)).toEqual([first, { ...passkeyOnly, fields: {} }]);
});

test("a further property of a login is not passed on", async () => {
  const { options } = setup([ok({ ...LOGIN, name: null })]);
  expect(await readLogins(options)).toEqual([{ ...LOGIN, fields: {} }]);
});

test.each(["none", "missing", "unsupported", "refused", "disconnected"] as const)(
  "the answer %s ends the read at once",
  async (status) => {
    const { options, tokens } = setup([{ status, field: "synthetic" }, ok(LOGIN)]);
    expect(await code(readLogins(options))).toBe(`login-${status}`);
    expect(tokens).toHaveLength(1);
  },
);

test.each<[string, unknown]>([
  ["the answer unavailable", { status: "unavailable" }],
  [
    "a failed call",
    () => {
      throw new Error("synthetic connection text");
    },
  ],
])("%s is asked again once with a new token", async (_name, failure) => {
  const { options, tokens, lines } = setup([failure, ok(LOGIN)]);
  expect((await readLogins(options))[0]?.username).toBe(LOGIN.username);
  expect(tokens).toEqual(["synthetic-token-1", "synthetic-token-2"]);
  expect(lines.join("\n")).not.toContain("synthetic connection text");
});

test("a lasting outage ends after the second attempt", async () => {
  const { options, tokens } = setup(Array(9).fill({ status: "unavailable" }));
  expect(await code(readLogins(options))).toBe("login-unavailable");
  expect(tokens).toHaveLength(2);
});

test("a token that is not issued is a temporary failure, and the vault is not asked", async () => {
  const { options, tokens } = setup([ok(LOGIN)], {
    identity: {
      getToken: async () => {
        throw new Error("synthetic");
      },
    },
  });
  expect(await code(readLogins(options))).toBe("login-unavailable");
  expect(tokens).toEqual([]);
});

test("an attempt without an answer ends at its time limit", async () => {
  const { options, tokens } = setup([() => new Promise(() => {}), ok(LOGIN)], {
    attemptTimeoutMs: 20,
  });
  expect(await readLogins(options)).toHaveLength(1);
  expect(tokens).toHaveLength(2);
});

test("the wait is longer than the 45 seconds for which a crashed read blocks the vault", () => {
  expect(RETRY_DELAY_MS).toBeGreaterThan(45_000);
});

test("a token that comes after its attempt or the lease has ended is not used", async () => {
  const lease = new AbortController();
  const reason = new Error("synthetic lease end");
  const given: (() => void)[] = [];
  const identity = {
    getToken: () =>
      new Promise<string>((resolve) => given.push(() => resolve("synthetic-token-late"))),
  };
  const timedOut = setup([ok(LOGIN)], { identity, attemptTimeoutMs: 5 });
  expect(await code(readLogins(timedOut.options))).toBe("login-unavailable");
  const aborted = setup([ok(LOGIN)], { identity, signal: lease.signal });
  const read = readLogins(aborted.options);
  const together = setup([ok(LOGIN)], { identity, signal: lease.signal });
  const readTogether = readLogins(together.options);
  // The last token arrives in the same instant as the end of the lease.
  lease.abort(reason);
  given.at(-1)!();
  expect(await Promise.allSettled([read, readTogether])).toEqual([
    { status: "rejected", reason },
    { status: "rejected", reason },
  ]);
  expect(given).toHaveLength(4);
  for (const give of given) give();
  await Bun.sleep(5);
  expect([timedOut.tokens, aborted.tokens, together.tokens]).toEqual([[], [], []]);
});

test.each<[string, unknown]>([
  ["nothing", undefined],
  ["a list", []],
  ["an unknown status", { status: "synthetic" }],
  ["no logins", { status: "ok" }],
  ["an empty list", ok()],
  ["a login that is text", ok("synthetic")],
  ["a username that is a number", ok({ ...LOGIN, username: 1 })],
  ["a field that is not text", ok({ ...LOGIN, fields: { phoneLast4: 1 } })],
  ["fields that are a list", ok({ ...LOGIN, fields: ["synthetic"] })],
])("an answer with %s is unsupported and not asked again", async (_name, answer) => {
  const { options, tokens } = setup([answer, ok(LOGIN)]);
  expect(await code(readLogins(options))).toBe("login-unsupported");
  expect(tokens).toHaveLength(1);
});

test.each<[string, unknown[], string]>([
  ["no username", [{ ...LOGIN, username: null }], "login-missing"],
  ["no password", [{ ...LOGIN, password: null }], "login-missing"],
  ["an empty password", [{ ...LOGIN, password: "" }], "login-missing"],
  ["a password that is not released", [{ username: LOGIN.username }], "login-missing"],
  ["two accounts", [LOGIN, { ...LOGIN, username: "synthetic-b" }], "login-several"],
])("a password sign-in refuses %s", async (_name, logins, expected) => {
  const { options } = setup([ok(...logins)]);
  expect(await code(readPasswordLogin(options))).toBe(expected);
});

test("an ended lease stops a call, a wait and a new read with the lease's reason", async () => {
  const reason = new Error("synthetic lease end");
  const pending = new AbortController();
  const call = setup([() => new Promise(() => {})], { signal: pending.signal });
  const waiting = new AbortController();
  const wait = setup([{ status: "unavailable" }], {
    signal: waiting.signal,
    retryDelayMs: 60_000,
  });
  setTimeout(() => {
    pending.abort(reason);
    waiting.abort(reason);
  }, 20);
  const results = await Promise.allSettled([readLogins(call.options), readLogins(wait.options)]);
  expect(results).toEqual([
    { status: "rejected", reason },
    { status: "rejected", reason },
  ]);
  const late = setup([ok(LOGIN)], { signal: AbortSignal.abort(reason) });
  await expect(readLogins(late.options)).rejects.toBe(reason);
  expect([call.tokens.length, wait.tokens.length, late.tokens.length]).toEqual([1, 1, 0]);
});

test("no line of the run holds the token or a released value", async () => {
  // Not an email address, which the trace would mask without being told.
  const login = { ...LOGIN, username: "syntheticuser", fields: { phoneLast4: "syntheticfield" } };
  const { options, lines, trace } = setup([ok(login)]);
  await readLogins(options);
  await trace
    .op("later", async () => {
      throw new Error(
        `${login.username} ${login.password} ${login.fields.phoneLast4} synthetic-token-1`,
      );
    })
    .catch(() => {});
  const printed = lines.join("\n");
  expect(lines.length).toBeGreaterThan(2);
  expect(printed).toContain("recludat-login");
  expect(printed).not.toMatch(/syntheticuser|syntheticpassword|syntheticfield|synthetic-token/u);
});

const REQUEST = {
  challenge: "c3ludGhldGlj",
  rpId: "login.example.invalid",
  allowCredentials: [],
  userVerification: "required",
};
const ASSERTION = {
  credentialId: "Y3JlZGVudGlhbA",
  clientDataJSON: "Y2xpZW50LWRhdGE",
  authenticatorData: "YXV0aGVudGljYXRvcg",
  signature: "c2lnbmF0dXJl-_",
  userHandle: "dXNlcg",
};
const signed = (change: object = {}) => ({ status: "ok", assertion: { ...ASSERTION, ...change } });

test("a signature is made for the page's request and never logged", async () => {
  const { options, tokens, requests, lines, trace } = setup([
    signed(),
    signed({ userHandle: null }),
  ]);
  expect(await readAssertion(options, REQUEST)).toEqual(ASSERTION);
  expect((await readAssertion(options, REQUEST)).userHandle).toBeNull();
  expect(requests).toEqual([REQUEST, REQUEST]);
  expect(tokens).toEqual(["synthetic-token-1", "synthetic-token-2"]);
  trace.page({ notice: Object.values(ASSERTION).join(" ") });
  for (const value of Object.values(ASSERTION)) expect(lines.join("\n")).not.toContain(value);
});

test.each<[string, unknown, string]>([
  ["a temporary failure", { status: "unavailable" }, "login-unavailable"],
  ["an item without a passkey", { status: "missing", field: "passkey" }, "login-missing"],
  ["a request that fits no passkey", { status: "refused" }, "login-refused"],
  ["an answer without a signature", signed({ signature: "" }), "login-unsupported"],
  ["a value in another encoding", signed({ signature: "a+/=" }), "login-unsupported"],
  ["a login instead of a signature", ok(LOGIN), "login-unsupported"],
])("%s ends the signature without a second call", async (_name, answer, expected) => {
  const { options, tokens } = setup([answer, signed()]);
  expect(await code(readAssertion(options, REQUEST))).toBe(expected);
  expect(tokens).toHaveLength(1);
});

test("a passkey sign-in reads one username, and once only", async () => {
  const username = LOGIN.username;
  expect(await readPasskeyUsername(setup([ok({ username })]).options)).toBe(username);
  const outage = setup([{ status: "unavailable" }, ok({ username })]);
  expect(await code(readPasskeyUsername(outage.options))).toBe("login-unavailable");
  expect(outage.tokens).toHaveLength(1);
  for (const [logins, expected] of [
    [[{ username }, { username: "synthetic-b" }], "login-several"],
    [[{ username: null }], "login-missing"],
  ] as const)
    expect(await code(readPasskeyUsername(setup([ok(...logins)]).options))).toBe(expected);
});
