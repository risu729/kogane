// A read the store refuses as overloaded is repeated before it becomes
// `503 catalogue_read_failed`, and a read that fails is logged as one closed
// line (ADR 0081, amendment of 2026-12-05).
import { afterEach, expect, it, vi } from "vitest";
import { HttpError } from "../src/http";
import { catalogue, catalogueTool, OVERLOADED_READ_RETRY_DELAYS_MS } from "../src/read";

const OVERLOADED = "D1_ERROR: D1 DB is overloaded. Requests queued for too long. synthetic-secret";

afterEach(() => {
  vi.restoreAllMocks();
});

function recordingWait() {
  const waits: number[] = [];
  return { waits, wait: async (ms: number) => void waits.push(ms) };
}

function failingTimes(times: number, message: string) {
  let calls = 0;
  return {
    calls: () => calls,
    read: async () => {
      calls += 1;
      if (calls <= times) throw new Error(message);
      return "answered";
    },
  };
}

it("repeats an overloaded read after a jittered backoff and answers it", async () => {
  const log = vi.spyOn(console, "error");
  const { waits, wait } = recordingWait();
  const read = failingTimes(2, OVERLOADED);
  expect(await catalogue(read.read, wait)).toBe("answered");
  expect(read.calls()).toBe(3);
  expect(waits).toHaveLength(2);
  OVERLOADED_READ_RETRY_DELAYS_MS.forEach((delay, index) => {
    expect(waits[index]).toBeGreaterThanOrEqual(delay);
    expect(waits[index]).toBeLessThan(delay * 1.5);
  });
  expect(log).not.toHaveBeenCalled();
});

it("answers catalogue_read_failed once the repeats are spent, with one closed log line", async () => {
  const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
  const { waits, wait } = recordingWait();
  const read = failingTimes(Infinity, OVERLOADED);
  const failed = await catalogue(read.read, wait).catch((error: unknown) => error);
  expect(failed).toBeInstanceOf(HttpError);
  expect(failed).toMatchObject({ status: 503, code: "catalogue_read_failed" });
  expect(read.calls()).toBe(OVERLOADED_READ_RETRY_DELAYS_MS.length + 1);
  expect(waits).toHaveLength(OVERLOADED_READ_RETRY_DELAYS_MS.length);
  expect(log.mock.calls).toEqual([
    [
      JSON.stringify({
        event: "catalogue_read_failed",
        errorName: "Error",
        errorKind: "overloaded",
        attempts: 3,
      }),
    ],
  ]);
  expect(log.mock.calls.flat().join("\n")).not.toContain("synthetic-secret");
});

it("does not repeat any other store failure or a bug", async () => {
  const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
  const { waits, wait } = recordingWait();
  const store = failingTimes(Infinity, "D1_ERROR: no such table: synthetic-secret");
  await expect(catalogue(store.read, wait)).rejects.toMatchObject({
    code: "catalogue_read_failed",
  });
  const bug = async () => {
    throw new TypeError("synthetic-secret is not a function");
  };
  await expect(catalogue(bug, wait)).rejects.toMatchObject({ code: "catalogue_read_failed" });
  expect(store.calls()).toBe(1);
  expect(waits).toEqual([]);
  expect(log.mock.calls.map(([line]) => JSON.parse(String(line)))).toEqual([
    { event: "catalogue_read_failed", errorName: "Error", errorKind: "d1", attempts: 1 },
    { event: "catalogue_read_failed", errorName: "TypeError", errorKind: "other", attempts: 1 },
  ]);
  expect(log.mock.calls.flat().join("\n")).not.toContain("synthetic-secret");
});

it("answers a refusal the read raises at once, unlogged", async () => {
  const log = vi.spyOn(console, "error");
  let calls = 0;
  const refused = await catalogueTool(async () => {
    calls += 1;
    throw new HttpError(413, "result_limit_exceeded");
  });
  expect(refused).toEqual({ status: 413, body: { error: "result_limit_exceeded" } });
  expect(calls).toBe(1);
  expect(log).not.toHaveBeenCalled();
});
