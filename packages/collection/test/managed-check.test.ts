import { expect, test } from "bun:test";
import { checkAfterCollection, checkManagedContainer } from "../src/managed-check";
import type { StartedContainer } from "../src/managed-container";

const RUN = { runId: "00000000-0000-4000-8000-000000000001", startedAt: "2026-12-24T00:00:00Z" };
const STARTED: StartedContainer = {
  startMs: 3,
  image: "sha256:synthetic",
  location: "nrt01",
  region: null,
  country: "JP",
};

async function checked(
  options: {
    run?: () => Promise<typeof RUN>;
    begin?: () => Promise<StartedContainer>;
    answer?: () => Promise<Response>;
    end?: () => Promise<{ destroyed: boolean }>;
  } = {},
) {
  const requests: { runId: string; path: string; body: unknown }[] = [];
  const logs: Record<string, unknown>[] = [];
  const ended: string[] = [];
  await checkManagedContainer({
    container: {
      subordinateRun: options.run ?? (async () => RUN),
      beginRun: options.begin ?? (async () => STARTED),
      fetch: async (runId, path, init) => {
        requests.push({ runId, path, body: JSON.parse(String(init.body)) });
        return (
          options.answer ??
          (async () =>
            Response.json({ ok: true, httpStatus: 200, browserMs: 5, pageMs: 7, extra: "private" }))
        )();
      },
      endRun: async (runId) => {
        ended.push(runId);
        return options.end ? options.end() : { destroyed: true };
      },
    },
    event: "synthetic-managed-check",
    workerVersion: "worker-version",
    durableObjectVersion: "object-version",
    log: (level, record) => void logs.push({ level, ...record }),
  });
  expect(logs).toHaveLength(1);
  expect(ended).toEqual(options.run ? [] : [RUN.runId]);
  return { entry: logs[0]!, requests };
}

test("a check opens this Worker's page through the internal relay and stops the container", async () => {
  const { entry, requests } = await checked();
  expect(entry).toMatchObject({
    level: "log",
    event: "synthetic-managed-check",
    outcome: "ok",
    runId: RUN.runId,
    workerVersion: "worker-version",
    durableObjectVersion: "object-version",
    ...STARTED,
    containerStatus: 200,
    httpStatus: 200,
    browserMs: 5,
    pageMs: 7,
    destroyed: true,
  });
  // Only the known counts of the container's answer are logged.
  expect(entry).not.toHaveProperty("extra");
  expect(requests).toEqual([
    {
      runId: RUN.runId,
      path: "/relay-check",
      body: { relayUrl: `ws://relay.internal/tcp?runId=${RUN.runId}` },
    },
  ]);
});

const fails = (message: string) => async () => {
  throw new Error(message);
};
test.each([
  ["the page did not load", "relay", { answer: async () => Response.json({ ok: false }) }],
  ["the server refused", "relay", { answer: async () => new Response(null, { status: 400 }) }],
  ["the request failed", "relay", { answer: fails("synthetic private text") }],
  ["its run could not be named", "start", { run: fails("synthetic private text") }],
  ["it did not start", "start", { begin: fails("container_image_missing") }],
  ["it could not be stopped", "stop", { end: fails("synthetic private text") }],
  // The first failure is the one to read.
  [
    "it did not start or stop",
    "start",
    { begin: fails("container_exited"), end: fails("synthetic private text") },
  ],
])("a failed check names its stage: %s", async (_name, stage, options) => {
  const { entry } = await checked(options);
  expect(entry).toMatchObject({ level: "error", outcome: "failed", stage });
  expect(JSON.stringify(entry)).not.toContain("synthetic private text");
});

test("a container that did not start is reported with its code", async () => {
  const { entry } = await checked({ begin: fails("container_image_missing") });
  expect(entry["code"]).toBe("container_image_missing");
});

test("only a collection that ran asks for a check, outside its own answer", async () => {
  const logs: Record<string, unknown>[] = [];
  const waiting: Promise<unknown>[] = [];
  let asked = 0;
  const after = (runIds: string[], request: () => Promise<boolean>) =>
    checkAfterCollection(
      { status: "failed", runIds, failureCode: "collection_failed" },
      { waitUntil: (task) => void waiting.push(task) },
      {
        event: "synthetic-managed-check",
        request: () => {
          asked += 1;
          return request();
        },
        log: (level, record) => void logs.push({ level, ...record }),
      },
    );
  after([], async () => true);
  expect(waiting).toHaveLength(0);
  after(["r"], async () => true);
  await Promise.all(waiting);
  expect(asked).toBe(1);
  expect(logs).toEqual([]);
  after(["r"], async () => false);
  await Promise.all(waiting);
  after(["r"], fails("synthetic private text"));
  await Promise.all(waiting);
  expect(logs).toEqual([
    { level: "warn", event: "synthetic-managed-check", outcome: "skipped" },
    expect.objectContaining({ level: "error", outcome: "failed", stage: "request" }),
  ]);
  expect(JSON.stringify(logs)).not.toContain("synthetic private text");
});
