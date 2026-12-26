import { describe, expect, test } from "bun:test";
import {
  collect,
  MufgCardFailure,
  type Failure,
  type MemberSession,
  type MonthPage,
} from "../src/collection";
import { toConnections, type Connection } from "../src/connections";
import { mufgCardRunPlan } from "../src/storage";
import { connection, monthView, otherCard, overviewView } from "./markup";

const startedAt = "2096-03-01T00:00:00.000Z";
const clock = () => Date.parse(startedAt);
const props = {
  runId: crypto.randomUUID(),
  startedAt,
  completedAt: "2096-03-01T00:00:20.000Z",
  version: "mufg-card-collector-v1",
};
const second = { ...connection, card: otherCard, userId: "syntheticusertwo" };
const bill = (month: string): MonthPage => ({
  state: "bill",
  view: monthView(month),
  total: "2400",
  otherMethods: "unused",
});
const session: MemberSession = {
  async signIn() {},
  overview: async () => ({ view: overviewView(), revolving: "unused" }),
  months: async () => ({
    unconfirmed: ["2096-03"],
    confirmed: ["2096-02", "2096-01", "2095-12", "2095-11"],
  }),
  confirmed: async (month) => (month === "2095-11" ? { state: "empty" } : bill(month)),
  unconfirmed: async () => "unused",
  async describe() {},
  async close() {},
};
const fails = (code: Failure) => async () => {
  throw new MufgCardFailure(code);
};
function run(
  over: (connection: Connection) => Partial<MemberSession> = () => ({}),
  { everyMonth = false, now = clock, signal = undefined as AbortSignal | undefined } = {},
) {
  return collect(
    startedAt,
    [connection, second],
    async (item) => ({ ...session, ...over(item) }),
    everyMonth,
    now,
    signal,
  );
}
const plan = async (data: Awaited<ReturnType<typeof run>>) =>
  mufgCardRunPlan({ ...props, ...data });

describe("a run over several logins", () => {
  test("stores the overview and the two newest bills of each card", async () => {
    const { run: manifest, artifacts } = await plan(await run());
    expect(manifest).toMatchObject({ providerOutcome: "success", coverageStatus: "complete" });
    const { card } = connection;
    expect(artifacts.map((artifact) => [artifact.unitKey, artifact.artifactKey])).toEqual(
      [card, otherCard].flatMap((alias) => [
        [`overview:${alias}`, `overview/${alias}.json`],
        [`confirmed:${alias}:2096-02`, `confirmed/${alias}/2096-02.json`],
        [`confirmed:${alias}:2096-01`, `confirmed/${alias}/2096-01.json`],
      ]),
    );
    const usage = manifest.reports.filter((report) => report.reportKind === "usage-check");
    expect(usage.map((report) => [report.reportRef, report.outcome])).toEqual(
      [card, otherCard].flatMap((alias) =>
        ["other-payment-method", "revolving-plan", "unconfirmed-usage"].map((name) => [
          `usage-check.${name}.${alias}`,
          "success",
        ]),
      ),
    );
  });

  test("a requested run reads every month and names none without a bill", async () => {
    const { run: manifest } = await plan(await run(undefined, { everyMonth: true }));
    expect(manifest.providerOutcome).toBe("success");
    expect(manifest.units.map((unit) => unit.unitKey).slice(0, 4)).toEqual([
      `overview:${connection.card}`,
      ...["2096-02", "2096-01", "2095-12"].map((month) => `confirmed:${connection.card}:${month}`),
    ]);
    expect(manifest.units).toHaveLength(8);
  });

  test.each([
    ["login-rejected", "success"],
    ["login-unconfirmed", "not-attempted"],
    ["verification-required", "not-attempted"],
    ["access-refused", "not-attempted"],
    ["login-form-unsupported", "not-attempted"],
  ] as const)("%s of the first login leaves the second %s", async (reason, next) => {
    let logins = 0;
    const data = await run((item) => ({
      signIn: async () => {
        logins++;
        if (item === connection) await fails(reason)();
      },
    }));
    const { run: manifest } = await plan(data);
    expect(logins).toBe(next === "success" ? 2 : 1);
    expect(manifest.units[0]).toMatchObject({ artifactCount: 0, safeErrorCode: reason });
    if (next === "success") expect(manifest.units[1]!.safeErrorCode).toBeUndefined();
    else expect(manifest.units[1]!.safeErrorCode).toBe(next);
    expect(manifest.providerOutcome).toBe(next === "success" ? "partial" : "failed");
    expect(data.cards[0]!.checks).toEqual({
      otherMethods: "unreadable",
      revolving: "unreadable",
      unconfirmed: "unreadable",
    });
  });

  test.each(["verification-required", "access-refused"] as const)(
    "%s on a later page ends the run and keeps what was read",
    async (reason) => {
      const data = await run(() => ({ months: fails(reason) }));
      expect(data.cards[0]!.overview).toHaveProperty("body");
      expect(data.cards[0]!.listError).toBe(reason);
      expect(data.cards[1]!.overview).toEqual({ error: "not-attempted" });
      const { run: manifest } = await plan(data);
      expect(manifest.units.map((unit) => [unit.unitKey, unit.safeErrorCode])).toEqual([
        [`overview:${connection.card}`, undefined],
        [`confirmed:${connection.card}`, reason],
        [`overview:${otherCard}`, "not-attempted"],
      ]);
    },
  );
});

describe("one month", () => {
  const month = async (page: MonthPage) => {
    const data = await run(() => ({
      confirmed: async (name) => (name === "2096-02" ? page : bill(name)),
    }));
    return data.cards[0]!.months;
  };
  const view = monthView();
  test("that the reader does not accept is refused alone and stores nothing of it", async () => {
    const [line] = view.rows as [string[]];
    for (const changed of [
      { ...view, rows: [line.with(2, "２")] },
      { ...view, rows: [line.with(5, "private")] },
      { ...view, payment: ["お支払日", "2096年03月09日"] },
      { ...view, heading: "ご利用明細の照会(未確定分)" },
    ]) {
      const months = await month({
        state: "bill",
        view: changed,
        total: "1200",
        otherMethods: "unused",
      });
      expect(months[0]).toEqual({ month: "2096-02", result: { error: "inquiry-unsupported" } });
      expect(months[1]!.result).toHaveProperty("body");
    }
  });

  test("whose lines do not add up to the bill is refused", async () => {
    const months = await month({ state: "bill", view, total: "2500", otherMethods: "unused" });
    expect(months[0]!.result).toEqual({ error: "total-mismatch" });
  });

  test("that does not open leaves the ones after it unread", async () => {
    let unconfirmed = 0;
    const data = await run(() => ({
      confirmed: fails("navigation-failed"),
      unconfirmed: async () => {
        unconfirmed++;
        return "unused";
      },
    }));
    expect(data.cards[0]!.months.map((entry) => entry.result)).toEqual([
      { error: "navigation-failed" },
      { error: "not-attempted" },
    ]);
    expect(unconfirmed).toBe(0);
  });
});

describe("the usage checks", () => {
  const checks = async (over: Partial<MemberSession>, everyMonth = false) =>
    (await run(() => over, { everyMonth })).cards[0]!.checks;
  test("take the payment methods from the newest bill only", async () => {
    const use = (used: string) => ({
      confirmed: async (month: string): Promise<MonthPage> => ({
        ...(bill(month) as MonthPage & { state: "bill" }),
        otherMethods: month === used ? "in_use" : "unused",
      }),
    });
    expect((await checks(use("2096-02"), true)).otherMethods).toBe("in_use");
    expect((await checks(use("2096-01"), true)).otherMethods).toBe("unused");
    expect((await checks({ confirmed: async () => ({ state: "empty" }) })).otherMethods).toBe(
      "unused",
    );
  });

  test("say unused for the open month only when every page says so", async () => {
    const two = { months: async () => ({ unconfirmed: ["2096-04", "2096-03"], confirmed: [] }) };
    for (const [answers, expected] of [
      [["unused", "unused"], "unused"],
      [["unused", "in_use"], "in_use"],
      [["unused", "unreadable"], "unreadable"],
    ] as const) {
      const left = [...answers];
      expect((await checks({ ...two, unconfirmed: async () => left.shift()! })).unconfirmed).toBe(
        expected,
      );
    }
    expect(
      (await checks({ months: async () => ({ unconfirmed: [], confirmed: [] }) })).unconfirmed,
    ).toBe("unreadable");
    const failed = await run(() => ({ unconfirmed: fails("navigation-failed") }));
    expect(failed.cards[0]!.checks.unconfirmed).toBe("unreadable");
    // A check never fails the data beside it.
    expect((await plan(failed)).run.providerOutcome).toBe("success");
  });

  test.each(["verification-required", "access-refused"] as const)(
    "still stop the other logins when the open month ends with %s",
    async (reason) => {
      const data = await run(() => ({ unconfirmed: fails(reason) }));
      const { run: manifest } = await plan(data);
      expect(data.cards[0]!.checks.unconfirmed).toBe("unreadable");
      expect(data.cards[1]!.overview).toEqual({ error: "not-attempted" });
      expect(manifest.units.map((unit) => unit.safeErrorCode)).toEqual([
        undefined,
        undefined,
        undefined,
        "not-attempted",
      ]);
    },
  );
});

test("no exception text is kept, and a failed close is explicit", async () => {
  const data = await run(() => ({
    signIn: async () => {
      throw new Error("private-login");
    },
    close: async () => {
      throw new Error("private-close");
    },
  }));
  const { run: manifest } = await plan(data);
  expect(JSON.stringify(manifest)).not.toContain("private");
  expect(manifest.units[0]!.safeErrorCode).toBe("login-unconfirmed");
  expect(manifest.reports.map((report) => report.safeErrorCode)).toContain("browser-close-failed");
});

test("a lost lease and the deadline both close the browser before the next step", async () => {
  const controller = new AbortController();
  const calls: string[] = [];
  const over = () => ({
    signIn: async () => {
      calls.push("login");
      controller.abort(new Error("lease-lost"));
    },
    overview: async () => {
      calls.push("overview");
      return session.overview();
    },
    close: async () => void calls.push("close"),
  });
  await expect(run(over, { signal: controller.signal })).rejects.toThrow("lease-lost");
  expect(calls).toEqual(["login", "close"]);
  calls.length = 0;
  let time = clock();
  const late = await run(() => ({ ...over(), signIn: async () => void (time += 540_000) }), {
    now: () => time,
  });
  expect(late.cards.map((card) => card.overview)).toEqual([
    { error: "run-deadline" },
    { error: "not-attempted" },
  ]);
  expect(calls).toEqual(["close"]);
});

test("only a canonical capture is stored", async () => {
  const data = await run();
  const [first] = data.cards;
  const body = " " + (first!.overview as { body: string }).body;
  await expect(plan({ ...data, cards: [{ ...first!, overview: { body } }] })).rejects.toThrow(
    "noncanonical-mufg-card-capture",
  );
});

test("the vault's logins become cards only when every one of them is usable", () => {
  const login = ({ card, userId, password, phoneLast4 }: Connection) => ({
    username: userId,
    password,
    fields: { card, phoneLast4 },
  });
  const [one, two] = [login(connection), login(second)];
  expect(toConnections([one, two])).toEqual([connection, second]);
  const { card, phoneLast4 } = one.fields;
  for (const logins of [
    [],
    [{ ...one, username: null }],
    [{ ...one, username: "with space" }],
    [{ ...one, password: null }],
    [{ ...one, password: "" }],
    [{ ...one, fields: { card } }],
    [{ ...one, fields: { phoneLast4 } }],
    [{ ...one, fields: { card: "card-short", phoneLast4 } }],
    [{ ...one, fields: { card, phoneLast4: "73910" } }],
    [one, { ...two, fields: one.fields }],
    [one, { ...two, username: one.username }],
    Array.from({ length: 9 }, (_, index) => ({
      ...one,
      username: `syntheticuser${index}`,
      fields: { card: `card-syntheticfixtur${"abcdefghi"[index]}`, phoneLast4 },
    })),
  ])
    expect(toConnections(logins)).toBeNull();
});
