import { expect, test } from "bun:test";
import { usageCheckAnswers } from "../../../packages/collection/src/usage-check";
import {
  captureMonth,
  capturePoints,
  collect,
  requestedMonths,
  SbiBankFailure,
  type Answer,
  type MemberSession,
} from "../src/collection";
import { sumishinSbiBankRunPlan } from "../src/storage";
import { balanceAnswer, monthAnswer, pointsAnswer } from "./bank";

const START = "2096-02-10T00:00:00.000Z";
const month = (value: string): Answer => ({
  query: {
    crncyCode: "01",
    dspYearMonth: value.replace("-", ""),
    procMethod: "2",
    scStartKey: "",
    acctBusPdCode: "0101001",
  },
  body: monthAnswer(value.replace("-", "")),
});
const session = (changes: Partial<MemberSession> = {}): MemberSession => ({
  signIn: async () => 0,
  balance: async () => ({ query: {}, body: balanceAnswer() }),
  async *months(wanted) {
    for (const value of wanted) yield { month: value, answer: month(value) };
  },
  points: async () => ({ query: {}, body: pointsAnswer() }),
  close: async () => {},
  ...changes,
});
const run = (changes: Partial<MemberSession> = {}, now = () => Date.parse(START)) =>
  collect(START, requestedMonths(START, false), async () => session(changes), now);
const plan = async (data: Awaited<ReturnType<typeof run>>) =>
  (
    await sumishinSbiBankRunPlan({
      ...data,
      runId: "synthetic",
      startedAt: START,
      completedAt: START,
      version: "test",
    })
  ).run;
const checks = (terminal: Awaited<ReturnType<typeof plan>>) =>
  Object.fromEntries(usageCheckAnswers(terminal).map(({ check, result }) => [check, result]));
const failWith = (code: ConstructorParameters<typeof SbiBankFailure>[0]) => async () => {
  throw new SbiBankFailure(code);
};

test("a run asks for the months of Japan's calendar", () => {
  expect(requestedMonths("2096-02-29T15:00:00.000Z", false)).toEqual([
    "2096-03",
    "2096-02",
    "2096-01",
  ]);
  const all = requestedMonths(START, true);
  expect([all.length, all.at(-1)]).toEqual([13, "2095-02"]);
  expect(() => requestedMonths("", false)).toThrow("invalid-start");
});

test("a whole run has the balance, each month and the points, and no customer number", async () => {
  const data = await run();
  const terminal = await plan(data);
  expect(terminal).toMatchObject({ providerOutcome: "success", coverageStatus: "complete" });
  expect(terminal.units.map((unit) => unit.unitKey)).toEqual([
    "balance",
    "activity:JPY:2096-02",
    "activity:JPY:2096-01",
    "activity:JPY:2095-12",
    "points",
  ]);
  expect(JSON.stringify(data)).not.toMatch(/customerNumber|9900000001|procMethod/u);
  expect(checks(terminal)).toEqual({
    "debit-card": "unused",
    "other-balance": "unused",
    "point-balance": "in_use",
    "point-expiry": "unused",
    "point-history": "in_use",
    "term-deposit": "unused",
  });
});

test("a product no parser reads is reported beside the balance", async () => {
  for (const [list, expected] of [
    ["loanData", { "other-balance": "in_use", "term-deposit": "unused" }],
    ["otherTermDepositBalData", { "other-balance": "unused", "term-deposit": "in_use" }],
    ["yenStructureDepositBalData", { "other-balance": "unused", "term-deposit": "in_use" }],
  ] as const) {
    const body = balanceAnswer() as { params: Record<string, unknown> };
    body.params[list] = [{ customerNumber: "9900000001", bal: "1" }];
    const data = await run({ balance: async () => ({ query: {}, body }) });
    const terminal = await plan(data);
    expect(terminal.providerOutcome).toBe("success");
    expect(checks(terminal)).toMatchObject(expected);
    expect(JSON.stringify(data)).not.toContain("9900000001");
  }
});

test("each page fails alone and under its own reason", async () => {
  const data = await run({
    balance: failWith("balance-unavailable"),
    async *months(wanted) {
      yield { month: wanted[0]!, answer: month(wanted[0]!) };
      throw new SbiBankFailure("activity-unavailable");
    },
    points: async () => ({ query: {}, body: { params: {} } }),
    close: async () => {
      throw new Error("synthetic");
    },
  });
  expect(data.balance).toEqual({ error: "balance-unavailable" });
  expect(data.activity.map((row) => ("error" in row ? row.error : "stored"))).toEqual([
    "stored",
    "activity-unavailable",
    "activity-unavailable",
  ]);
  expect(data.points).toEqual({ error: "points-unsupported" });
  const terminal = await plan(data);
  expect(terminal).toMatchObject({
    providerOutcome: "partial",
    safeErrorCode: "balance-unavailable",
  });
  expect(terminal.reports.map((row) => row.safeErrorCode)).toContain("browser-close-failed");
  expect(new Set(Object.values(checks(terminal)))).toEqual(new Set(["unreadable"]));
});

test("points and debit card rows are noticed, and an unknown shape is not taken for none", async () => {
  const none = {
    totalPoint: "0",
    usuallyPointBalance: "0",
    limitPointBalance: "0",
    expirationBalanceInfo: [],
    pointDetailInfo: [],
  };
  const { limitPointBalance: _, ...noLimit } = none;
  for (const [params, balance, expiry, history] of [
    [none, "unused", "unused", "unused"],
    [{ ...none, limitPointBalance: "1,200" }, "in_use", "unused", "unused"],
    [{ ...none, expirationBalanceInfo: [{}] }, "unused", "in_use", "unused"],
    [{ ...none, pointDetailInfo: [{}] }, "unused", "unused", "in_use"],
    [{ ...none, pointDetailInfo: null }, "unused", "unused", "unreadable"],
    [noLimit, "unreadable", "unused", "unused"],
    [{ ...none, totalPoint: "-" }, "unreadable", "unused", "unused"],
    [{ ...noLimit, totalPoint: "5" }, "in_use", "unused", "unused"],
  ] as const) {
    const data = await run({ points: async () => ({ query: {}, body: { params } }) });
    expect(checks(await plan(data))).toMatchObject({
      "point-balance": balance,
      "point-expiry": expiry,
      "point-history": history,
    });
  }
  // The second month has the row, and the third one is missing.
  for (const [text, expected] of [
    ["デビット　000000", "in_use"],
    ["ﾃﾞﾋﾞｯﾄ 000000", "in_use"],
    ["架空デビット", "unreadable"],
  ] as const) {
    const data = await run({
      async *months(wanted) {
        for (const value of wanted.slice(0, 2)) {
          const { query, body } = month(value);
          const { params } = body as { params: { sbji020201Tr01: { sumry: string }[] } };
          if (value !== wanted[0]) params.sbji020201Tr01[0]!.sumry = text;
          yield { month: value, answer: { query, body } };
        }
      },
    });
    expect(checks(await plan(data))["debit-card"]).toBe(expected);
  }
});

test("one unreadable month leaves the others", async () => {
  const data = await run({
    async *months(wanted) {
      for (const value of wanted)
        yield { month: value, answer: value === "2096-01" ? month("2095-01") : month(value) };
    },
  });
  expect(data.activity.map((row) => "error" in row && row.error)).toEqual([
    false,
    "activity-unsupported",
    false,
  ]);
});

test("a failed sign-in fails every unit and closes the browser", async () => {
  let closed = 0;
  const data = await run({
    signIn: failWith("verification-required"),
    close: async () => void closed++,
  });
  expect(closed).toBe(1);
  expect(data).toMatchObject({
    balance: { error: "verification-required" },
    points: { error: "verification-required" },
    unread: null,
  });
  expect((await plan(data)).providerOutcome).toBe("failed");
});

test("nothing starts after the deadline or a lost lease", async () => {
  const launch = async () => {
    throw new Error("launched");
  };
  const late = () => Date.parse(START) + 240_000;
  expect((await collect(START, ["2096-02"], launch, late)).balance).toEqual({
    error: "run-deadline",
  });
  const lost = AbortSignal.abort(new Error("lease-lost"));
  expect(collect(START, ["2096-02"], launch, () => Date.parse(START), lost)).rejects.toThrow(
    "lease-lost",
  );
});

test("the owner's check costs the reads no time", async () => {
  let time = Date.parse(START);
  const waited = (reported: number) => async () => {
    time = Date.parse(START) + 400_000;
    return reported;
  };
  const now = () => time;
  expect((await run({ signIn: waited(0) }, now)).points).toEqual({ error: "run-deadline" });
  time = Date.parse(START);
  expect((await run({ signIn: waited(360_000) }, now)).points).toHaveProperty("body");
});

test("a month of another account or with another page is not stored", () => {
  for (const change of [{ acctBusPdCode: "0201001" }, { crncyCode: "02" }, { scStartKey: "x" }]) {
    const answer = month("2096-02");
    expect(() =>
      captureMonth({ ...answer, query: { ...answer.query, ...change } }, "2096-02"),
    ).toThrow("activity-unsupported");
  }
});

test("an answer with the customer number under another name is not stored", () => {
  for (const extra of [{ holder: "9900000001" }, { list: [{ note: "No. 9900000001" }] }]) {
    const body = pointsAnswer() as { params: object };
    expect(() =>
      capturePoints({ query: {}, body: { params: { ...body.params, ...extra } } }),
    ).toThrow("points-unsupported");
  }
});
