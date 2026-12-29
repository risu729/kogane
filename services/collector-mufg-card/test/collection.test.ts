import { describe, expect, test } from "bun:test";
import { sha256Hex } from "../../../packages/collection/src/index";
import {
  collect,
  MufgCardFailure,
  type Failure,
  type MemberSession,
  type MonthPage,
} from "../src/collection";
import { connectionOf, toConnections, type Connection } from "../src/connections";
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
const bill = (month: string, state: "confirmed" | "unconfirmed" = "confirmed"): MonthPage => ({
  state: "bill",
  view: monthView(month, state),
  total: "2400",
  otherMethods: "unused",
});
const pending = async (month: string) => bill(month, "unconfirmed");
const session: MemberSession = {
  async signIn() {},
  overview: async () => ({ view: overviewView(), revolving: "unused" }),
  months: async () => ({
    unconfirmed: ["2096-03"],
    confirmed: ["2096-02", "2096-01", "2095-12", "2095-11"],
  }),
  confirmed: async (month) => (month === "2095-11" ? { state: "empty" } : bill(month)),
  unconfirmed: async () => ({ state: "empty" }),
  async describe() {},
  async close() {},
};
const fails = (code: Failure) => async () => {
  throw new MufgCardFailure(code);
};
function run(
  over: () => Partial<MemberSession> = () => ({}),
  { everyMonth = false, now = clock, signal = undefined as AbortSignal | undefined } = {},
) {
  return collect(
    startedAt,
    connection,
    async () => ({ ...session, ...over() }),
    everyMonth,
    now,
    signal,
  );
}
const plan = async (outcome: Awaited<ReturnType<typeof run>>) =>
  mufgCardRunPlan({ ...props, outcome });

describe("a run", () => {
  const { card } = connection;
  test("stores the overview and the two newest bills of its card", async () => {
    const { run: manifest, artifacts } = await plan(await run());
    expect(manifest).toMatchObject({ providerOutcome: "success", coverageStatus: "complete" });
    expect(artifacts.map((artifact) => [artifact.unitKey, artifact.artifactKey])).toEqual([
      [`overview:${card}`, `overview/${card}.json`],
      [`confirmed:${card}:2096-02`, `confirmed/${card}/2096-02.json`],
      [`confirmed:${card}:2096-01`, `confirmed/${card}/2096-01.json`],
    ]);
    const usage = manifest.reports.filter((report) => report.reportKind === "usage-check");
    expect(usage.map((report) => [report.reportRef, report.outcome])).toEqual(
      ["other-payment-method", "revolving-plan", "unread-usage"].map((name) => [
        `usage-check.${name}.${card}`,
        "success",
      ]),
    );
  });

  test("that was requested reads every month and names none without a bill", async () => {
    const { run: manifest } = await plan(await run(undefined, { everyMonth: true }));
    expect(manifest.providerOutcome).toBe("success");
    expect(manifest.units.map((unit) => unit.unitKey)).toEqual([
      `overview:${card}`,
      ...["2096-02", "2096-01", "2095-12"].map((month) => `confirmed:${card}:${month}`),
    ]);
  });

  test.each([
    "login-rejected",
    "login-unconfirmed",
    "verification-required",
    "access-refused",
    "login-form-unsupported",
  ] as const)("fails with %s of its sign-in and answers no usage check", async (reason) => {
    const data = await run(() => ({ signIn: fails(reason) }));
    const { run: manifest } = await plan(data);
    expect(manifest.units).toHaveLength(1);
    expect(manifest.units[0]).toMatchObject({ artifactCount: 0, safeErrorCode: reason });
    expect(manifest.providerOutcome).toBe("failed");
    expect(data.card.checks).toEqual({
      otherMethods: "unreadable",
      revolving: "unreadable",
      unread: "unreadable",
    });
  });

  test.each(["verification-required", "access-refused"] as const)(
    "keeps what was read before %s on a later page",
    async (reason) => {
      const { run: manifest } = await plan(await run(() => ({ months: fails(reason) })));
      expect(manifest.providerOutcome).toBe("partial");
      expect(manifest.units.map((unit) => [unit.unitKey, unit.safeErrorCode])).toEqual([
        [`overview:${card}`, undefined],
        [`confirmed:${card}`, reason],
      ]);
    },
  );
});

describe("one month", () => {
  const month = async (page: MonthPage) => {
    const data = await run(() => ({
      confirmed: async (name) => (name === "2096-02" ? page : bill(name)),
    }));
    return data.card.months;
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
    let opened = 0;
    const data = await run(() => ({
      confirmed: fails("navigation-failed"),
      unconfirmed: async () => {
        opened++;
        return { state: "empty" };
      },
    }));
    expect(data.card.months.map((entry) => entry.result)).toEqual([
      { error: "navigation-failed" },
      { error: "not-attempted" },
    ]);
    expect(data.card.unconfirmed).toEqual([
      { month: "2096-03", result: { error: "not-attempted" } },
    ]);
    expect(opened).toBe(0);
  });
});

describe("the usage checks", () => {
  const checks = async (over: Partial<MemberSession>, everyMonth = false) =>
    (await run(() => over, { everyMonth })).card.checks;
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
});

test("the check for unread use counts the months a daily run reads", async () => {
  const wrong = (month: string) => ({
    confirmed: async (name: string) =>
      ({ ...bill(name), ...(name === month ? { total: "1" } : {}) }) as MonthPage,
  });
  const unread = async (over: Partial<MemberSession>, everyMonth = false) =>
    (await run(() => over, { everyMonth })).card.checks.unread;
  expect(await unread({})).toBe("unused");
  expect(await unread(wrong("2096-01"))).toBe("in_use");
  // An older bill is read on request only: the next daily run could not repeat the answer.
  expect(await unread(wrong("2095-12"), true)).toBe("unused");
  expect(await unread({ confirmed: fails("navigation-failed") })).toBe("unreadable");
  expect(await unread({ months: fails("navigation-failed") })).toBe("unreadable");
  const none = async () => ({ unconfirmed: [], confirmed: ["2096-02"] });
  expect(await unread({ months: none })).toBe("unreadable");
});

describe("the unconfirmed month", () => {
  const { card } = connection;
  test("is stored as a unit of its own, after the bills", async () => {
    const { run: manifest, artifacts } = await plan(await run(() => ({ unconfirmed: pending })));
    expect(manifest.providerOutcome).toBe("success");
    expect(artifacts.map((artifact) => [artifact.unitKey, artifact.artifactKey]).at(-1)).toEqual([
      `unconfirmed:${card}:2096-03`,
      `unconfirmed/${card}/2096-03.json`,
    ]);
    expect(artifacts).toHaveLength(4);
  });

  test("that can't be read fails alone, and its structure is logged", async () => {
    const steps: unknown[] = [];
    const view = monthView("2096-03", "unconfirmed");
    const page = { state: "bill", view, total: "2400", otherMethods: "unused" } as const;
    for (const [unconfirmed, code] of [
      [async () => ({ ...page, total: "2500" }), "total-mismatch"],
      [async () => ({ ...page, view: { ...view, section: "架空" } }), "inquiry-unsupported"],
      // The page of a bill that is confirmed by now is not taken for an open one.
      [async () => bill("2096-03"), "inquiry-unsupported"],
      [fails("navigation-failed"), "navigation-failed"],
    ] as [MemberSession["unconfirmed"], Failure][]) {
      const data = await run(() => ({
        unconfirmed,
        describe: async (at, detail) => void steps.push([at, detail.code, detail.refused]),
      }));
      const { run: manifest } = await plan(data);
      expect(manifest.providerOutcome).toBe("partial");
      expect(data.card.checks.unread).toBe(code === "navigation-failed" ? "unreadable" : "in_use");
      expect(
        manifest.units
          .filter((unit) => unit.artifactCount === 0)
          .map((unit) => [unit.unitKey, unit.safeErrorCode]),
      ).toEqual([[`unconfirmed:${card}:2096-03`, code]]);
    }
    expect(steps).toEqual([
      ["unconfirmed-refused", "total-mismatch", {}],
      ["unconfirmed-refused", "inquiry-unsupported", { section: 1 }],
      ["unconfirmed-refused", "inquiry-unsupported", { heading: 1 }],
    ]);
  });

  test("is read for each month the list offers, whatever the bills say", async () => {
    const data = await run(() => ({
      months: async () => ({ unconfirmed: ["2096-04", "2096-03"], confirmed: ["2096-02"] }),
      confirmed: async () => ({ ...bill("2096-02"), total: "1" }) as MonthPage,
      unconfirmed: async (month) => (month === "2096-04" ? { state: "empty" } : pending(month)),
    }));
    expect(data.card.months).toEqual([{ month: "2096-02", result: { error: "total-mismatch" } }]);
    expect(data.card.unconfirmed).toEqual([
      { month: "2096-03", result: { body: expect.any(String) } },
    ]);
  });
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
  expect(late.card.overview).toEqual({ error: "run-deadline" });
  expect(calls).toEqual(["close"]);
});

test("only a canonical capture is stored", async () => {
  const data = await run();
  const body = " " + (data.card.overview as { body: string }).body;
  await expect(plan({ ...data, card: { ...data.card, overview: { body } } })).rejects.toThrow(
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

test("a job reads its own login, wherever the vault lists it", async () => {
  const hash = (alias: string) => sha256Hex(new TextEncoder().encode(alias));
  const cards = { "0 1 * * *": await hash(connection.card), "0 2 * * *": await hash(otherCard) };
  for (const logins of [
    [connection, second],
    [second, connection],
  ]) {
    expect(await connectionOf(logins, cards, "0 1 * * *")).toBe(connection);
    expect(await connectionOf(logins, cards, "0 2 * * *")).toBe(second);
  }
  // A login that is gone fails its own job only.
  expect(await connectionOf([second], cards, "0 1 * * *")).toBe("configuration-invalid");
  expect(await connectionOf([second], cards, "0 2 * * *")).toBe(second);
  // A login without a job fails every job.
  const { "0 2 * * *": _, ...one } = cards;
  expect(await connectionOf([connection, second], one, "0 1 * * *")).toBe("login-unassigned");
});
