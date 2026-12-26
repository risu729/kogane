import { env } from "cloudflare:test";
import { expect, test, vi } from "vitest";
import {
  COLLECTOR_OPERATION_VERSION,
  OPERATION_CONNECTIONS,
} from "../../../packages/collection/src/operation-rpc";
import { ScheduledCollection } from "../src/schedule-entrypoint";
import { alarmCollection } from "../src/worker";

const answer = { status: "completed", runIds: [], failureCode: null } as const;
vi.mock("../src/worker", () => ({ default: {}, alarmCollection: vi.fn(async () => answer) }));

const entrypoint = new ScheduledCollection({} as ExecutionContext, env as Env);
const started = () => {
  const calls = vi.mocked(alarmCollection).mock.calls.map(([, ...rest]) => rest);
  vi.mocked(alarmCollection).mockClear();
  return calls;
};

test("the alarm and a request of each job start the run with that job's trigger", async () => {
  const jobs = OPERATION_CONNECTIONS.filter((job) => job.workspace === "collector-mufg-card");
  expect(jobs).toHaveLength(3);
  for (const { connectionId, source, action, cron } of jobs) {
    expect(await entrypoint.runScheduled(cron, 1)).toEqual(answer);
    const request = {
      version: COLLECTOR_OPERATION_VERSION,
      operationId: "op_" + "a".repeat(64),
      connectionId,
      source,
      action,
      requestedAtMs: 2,
    };
    expect(await entrypoint.runOperation(request)).toEqual(answer);
    // Only the request reads every month.
    expect(started()).toEqual([
      [cron, 1, false],
      [cron, 2, true],
    ]);
  }
});

test("a trigger without a card starts nothing", async () => {
  for (const cron of ["", "0 21 * * *", "toString"])
    expect(await entrypoint.runScheduled(cron, 0)).toEqual({
      status: "failed",
      runIds: [],
      failureCode: "invalid_schedule",
    });
  expect(started()).toEqual([]);
});
