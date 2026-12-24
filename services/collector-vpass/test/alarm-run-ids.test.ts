// The run ids a Vpass alarm reports (one run per card) are the shared result
// helpers' own: each persisted run once, at most `MAX_RUN_IDS`, and a
// collection with more cards than that is `run_ids_over_limit`, never a
// completed answer the Processor refuses. Synthetic auth boundary, cards,
// months and storage only: no real key, credential, session or provider request.
import { FakeR2Bucket } from "../../../packages/collection/test/fake-bucket";
import { collectorOperationResult } from "../../../packages/collection/src/operation-rpc";
import { MAX_RUN_IDS, RUN_IDS_OVER_LIMIT } from "../../../packages/collection/src/schedule-result";
import { mysetAnswer } from "../../../packages/parsers/test/fixtures/vpass-credit";
import { afterEach, expect, spyOn, test } from "bun:test";
import { alarmCollection } from "../src/worker";
import * as mobileAuth from "../src/mobile-auth";

const restores: Array<() => void> = [];
afterEach(() => {
  for (const restore of restores.splice(0)) restore();
});

const SESSION_RUN = "2026-09-05T00-00-00-000Z";
const creditRun = (n: number) => `${SESSION_RUN}-credit-card-${String(n).padStart(3, "0")}`;
const runs = (cards: number) =>
  Array.from({ length: cards }, (_, i) => [creditRun(i + 1), cardRun(i + 1)]).flat();
const cardRun = (n: number) => `${SESSION_RUN}-card-${String(n).padStart(3, "0")}`;

/**
 * An alarm over `cards` synthetic cards. A card with a month collects it and
 * persists a successful run; a card without one fails and persists a failed run.
 * With `credit` refused, each card's first credit snapshot read is refused, so
 * the card persists a failed credit run beside its statement run; with
 * `benefit` refused, only the yearly benefit read is. With `forbidden`, that
 * read answers HTTP 403.
 */
async function alarmOver(
  cards: number,
  withMonths: boolean,
  refused: "nothing" | "credit" | "benefit" | "forbidden" = "nothing",
) {
  const records: Array<Record<string, unknown>> = [];
  for (const method of ["log", "warn", "error"] as const) {
    const spy = spyOn(console, method).mockImplementation((value) => {
      records.push(JSON.parse(String(value)) as Record<string, unknown>);
    });
    restores.push(() => spy.mockRestore());
  }
  const authSpies = [
    spyOn(mobileAuth, "assertPublicKeyHash").mockImplementation(() => {}),
    spyOn(mobileAuth, "buildConfigAuth").mockReturnValue("synthetic-config-auth"),
    spyOn(mobileAuth, "buildFirstLoginAuth").mockReturnValue("synthetic-login-auth"),
  ];
  restores.push(() => authSpies.forEach((spy) => spy.mockRestore()));
  const member = (content: Record<string, unknown>) =>
    Response.json({ header: { resultCode: 0 }, body: { content } });
  const refusal = () => Response.json({ header: { resultCode: 9 }, body: { content: {} } });
  const responses: Array<() => Response> = [
    () =>
      Response.json(
        { status: 200 },
        {
          headers: {
            "x-vappsessiontime": "synthetic-time",
            "set-cookie": "sid=synthetic-cookie; Path=/",
          },
        },
      ),
    () => Response.json({ status: 200, data: { login_token: "synthetic-token" } }),
    () =>
      member({
        DropdownListInitDisplayServiceBean: {
          multiCardInfoList: Array.from({ length: cards }, (_, i) => ({
            name: `Synthetic card ${i + 1}`,
            value: `synthetic-card-${i + 1}`,
          })),
        },
      }),
  ];
  for (let i = 0; i < cards; i += 1) {
    responses.push(() => member({ MultiCardUpdateBean: { cardIdentifyKey: `synthetic-${i}` } }));
    responses.push(() =>
      member({
        WebMeisaiTopDisplayServiceBean: {
          seikyuYMList: withMonths ? [{ value: "209901" }] : [],
        },
      }),
    );
    if (refused === "credit") responses.push(refusal);
    else {
      for (let snapshotRead = 0; snapshotRead < 5; snapshotRead += 1)
        responses.push(() => member({}));
      responses.push(
        refused === "benefit"
          ? refusal
          : refused === "forbidden"
            ? () => new Response("", { status: 403 })
            : () => member(mysetAnswer(null).body.content),
      );
    }
    if (withMonths)
      responses.push(() =>
        member({
          WebMeisaiTopDisplayServiceBean: {
            meisaiList: [],
            webMeisaiTopK3Vo: { allCnt: "0", nextPageRow: "1" },
          },
        }),
      );
  }
  const fetcher = spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(
      async () => {
        const response = responses.shift();
        if (!response) throw new Error("unexpected synthetic request");
        return response();
      },
      { preconnect: () => {} },
    ),
  );
  restores.push(() => fetcher.mockRestore());
  const data = new FakeR2Bucket();
  const env = {
    DATA: data,
    VPASS_AUTH_PUBLIC_KEY_B64: "c3ludGhldGlj",
    VPASS_CONFIG_PUBLIC_KEY_B64: "c3ludGhldGlj",
    VPASS_DEVICE_ID: "00000000-0000-4000-8000-000000000000",
    VPASS_ID: "synthetic-user",
    VPASS_PASSWORD: "synthetic-password",
  } as unknown as Parameters<typeof alarmCollection>[0];
  const result = await alarmCollection(env, "0 21 * * *", Date.parse("2026-09-05T00:00:00Z"));
  expect(responses).toHaveLength(0);
  const terminals = [...data.entries.keys()].filter((key) => key.endsWith("/terminal.json"));
  const terminal = (key: string) =>
    JSON.parse(new TextDecoder().decode(data.entries.get(key)!.bytes)) as Record<string, unknown>;
  // What the persisted terminals list: the objects the collection stored.
  const listedObjects = terminals.reduce(
    (total, key) => total + (terminal(key).artifacts as unknown[]).length,
    0,
  );
  return {
    result,
    terminals,
    records,
    listedObjects,
    terminal: (runId: string) => terminal(`runs/vpass/${runId}/terminal.json`),
  };
}

test("a collection of at most 100 runs completes and names every card run once", async () => {
  const { result, terminals } = await alarmOver(MAX_RUN_IDS / 2, true);
  const all = runs(MAX_RUN_IDS / 2);
  expect(result).toEqual({ status: "completed", runIds: all, failureCode: null });
  expect(collectorOperationResult(result)).toEqual(result);
  expect(terminals).toHaveLength(MAX_RUN_IDS);
});

test("a collection of more than 100 cards keeps every terminal and reports run_ids_over_limit", async () => {
  const cards = MAX_RUN_IDS / 2 + 3;
  const { result, terminals } = await alarmOver(cards, true);
  // Every card's run is persisted: no evidence is dropped at the result cap.
  expect(terminals).toHaveLength(cards * 2);
  expect(terminals.some((key) => key.includes(`/${cardRun(cards)}/`))).toBe(true);
  // The answer is a closed failure with the first 100 runs, which the
  // Processor accepts back, rather than an over-long answer it would refuse
  // (an `uncertain` operation) or a completed one naming a subset.
  const first = runs(cards).slice(0, MAX_RUN_IDS);
  expect(result).toEqual({ status: "failed", runIds: first, failureCode: RUN_IDS_OVER_LIMIT });
  expect(collectorOperationResult(result)).toEqual(result);
});

test("a failed collection of more than 100 cards keeps its code and lists the first 100 runs", async () => {
  const cards = MAX_RUN_IDS / 2 + 3;
  const { result, terminals } = await alarmOver(cards, false);
  expect(terminals).toHaveLength(cards * 2);
  const first = runs(cards).slice(0, MAX_RUN_IDS);
  expect(result).toEqual({ status: "failed", runIds: first, failureCode: "collection_failed" });
  expect(collectorOperationResult(result)).toEqual(result);
});

// Like every collector's persist log (`objects.length` of each persist
// result), the daily summary counts the objects its runs' terminals list: a
// successful card's credit and statement artifacts, none for a failed run.
test.each([
  ["successful", true, "nothing"],
  ["failed", false, "nothing"],
  ["credit-refused", true, "credit"],
  ["benefit-refused", true, "benefit"],
] as const)(
  "the daily summary counts the objects the %s cards' runs stored",
  async (_label, withMonths, refused) => {
    const { records, terminals, listedObjects } = await alarmOver(3, withMonths, refused);
    expect(terminals).toHaveLength(6);
    const summary = records.filter((record) => record.event === "vpass-daily-collection-complete");
    expect(summary).toHaveLength(1);
    expect(summary[0]!.objectCount).toBe(listedObjects);
  },
);

test("a refused credit snapshot persists its failed run in the card's acquisition session", async () => {
  const { result, terminals, terminal } = await alarmOver(1, true, "credit");
  expect(result).toEqual({
    status: "failed",
    runIds: [creditRun(1), cardRun(1)],
    failureCode: "collection_failed",
  });
  expect(terminals).toHaveLength(2);
  const failed = terminal(creditRun(1));
  expect(failed).toMatchObject({ runId: creditRun(1), providerOutcome: "failed" });
  // Every run of one Vpass session names that session, as the successful
  // credit and statement runs do (G1-16, ADR 0105).
  expect([failed.acquisitionSessionRef, failed.attemptId]).toEqual([SESSION_RUN, SESSION_RUN]);
  expect(terminal(cardRun(1)).acquisitionSessionRef).toBe(SESSION_RUN);
});

test.each(["benefit", "forbidden"] as const)(
  "a benefit read answered with %s fails the card and keeps its credit and statement runs",
  async (refused) => {
    const { result, terminal, records } = await alarmOver(1, true, refused);
    expect(result).toEqual({
      status: "failed",
      runIds: [creditRun(1), cardRun(1)],
      failureCode: "collection_failed",
    });
    const keys = (terminal(creditRun(1)).artifacts as { artifactKey: string }[]).map(
      (artifact) => artifact.artifactKey,
    );
    expect(keys).toContain("credit/authori.json");
    expect(keys).not.toContain("credit/benefit.json");
    for (const run of [creditRun(1), cardRun(1)])
      expect(terminal(run).providerOutcome).toBe("success");
    expect(JSON.stringify(records)).toContain("yearly benefit not_read");
  },
);
