// Which delivered documents each kind of run asks for (ADR 0158), from the two
// service-binding methods down to the mailbox terminal. Provider modules are
// replaced, so nothing is contacted.
import { createExecutionContext, env } from "cloudflare:test";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { readTerminal } from "../../../packages/collection/src/index";
import {
  COLLECTOR_OPERATION_VERSION,
  OPERATION_CONNECTIONS,
} from "../../../packages/collection/src/operation-rpc";
import { MAILBOX_INDEX_UNIT, type MailboxWalk } from "../src/mailbox";
import { ScheduledCollection } from "../src/schedule-entrypoint";

const walks: MailboxWalk[] = [];

vi.mock("../../../packages/collection/src/schedule-lease", () => ({
  withCollectionLease: (_env: unknown, _source: string, run: (signal: AbortSignal) => unknown) =>
    run(new AbortController().signal),
}));
vi.mock("../src/auth", () => ({ parseCredential: () => ({}) }));
vi.mock("../src/crypto", () => ({ parseHandshakeKey: () => ({}) }));
vi.mock("../src/sbi", () => ({
  collectDomesticArtifacts: async () => ({ artifacts: [], session: {} }),
  collectForeignArtifacts: async () => [],
}));
vi.mock("../src/main-site", () => ({
  collectMainSiteArtifacts: async (options: {
    deferMailbox: (collect: (walk: MailboxWalk) => Promise<void>) => void;
    onMailboxUnit: (unit: { unitKey: string; coverageStatus: "complete" }) => void;
    onMailboxArtifact: (artifact: object) => void;
    onMailboxProgress: (next: string | null) => void;
  }) => {
    options.deferMailbox(async (walk) => {
      walks.push(walk);
      options.onMailboxArtifact({
        dataset: "mailbox-inventory",
        mediaType: "application/json",
        unitKey: MAILBOX_INDEX_UNIT,
        body: { rows: [] },
      });
      options.onMailboxUnit({ unitKey: MAILBOX_INDEX_UNIT, coverageStatus: "complete" });
      options.onMailboxProgress(null);
    });
    return [];
  },
}));

const connection = OPERATION_CONNECTIONS.find((entry) => entry.connectionId === "sbi-securities")!;

/** Runs one entrypoint method and returns the walk it asked for and what its terminal states. */
async function collect(due: string, requested: boolean, cursor: string | null = null) {
  // Two days late: the range follows the day the run was due.
  vi.setSystemTime(new Date(Date.parse(due) + 2 * 86_400_000));
  const db = {
    prepare: () => ({
      bind: () => ({
        first: async () => ({ next_identity: cursor, persisted_run_id: "previous" }),
        run: async () => ({ meta: { changes: 1 } }),
      }),
    }),
  };
  const entrypoint = new ScheduledCollection(createExecutionContext(), {
    ...env,
    SCHEDULE_DB: db,
    SBI_CREDENTIAL_JSON: "synthetic",
    SBI_HANDSHAKE_KEY_JSON: "synthetic",
  } as unknown as Env);
  const result = requested
    ? await entrypoint.runOperation({
        version: COLLECTOR_OPERATION_VERSION,
        operationId: `op_${"a".repeat(64)}`,
        connectionId: connection.connectionId,
        source: connection.source,
        action: connection.action,
        requestedAtMs: 0,
      })
    : await entrypoint.runScheduled(connection.cron, Date.parse(due));
  const runId = result.runIds.find((id) => id.endsWith("-mailbox"))!;
  const read = await readTerminal(env.DATA, "sbi-securities", runId);
  if (read.outcome !== "found") throw new Error("terminal_missing");
  return { walk: walks.at(-1), scopeKind: read.manifest.requestedScope.scopeKind };
}

beforeEach(() => {
  walks.length = 0;
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.spyOn(console, "log").mockImplementation(() => {});
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

test("the alarm asks for recent documents, and for every one on the 1st and 15th in Tokyo", async () => {
  // 21:00 UTC is 06:00 the next day in Tokyo.
  expect(await collect("2027-01-05T21:00:00Z", false)).toEqual({
    walk: { since: "2026-12", startIdentity: null },
    scopeKind: "unspecified",
  });
  for (const due of ["2026-12-31T21:00:00Z", "2027-01-14T21:00:00Z"])
    expect(await collect(due, false)).toEqual({
      walk: { since: null, startIdentity: null },
      scopeKind: "full_snapshot",
    });
});

test("a requested run asks for every document on any day", async () => {
  expect(await collect("2027-01-05T21:00:00Z", true)).toEqual({
    walk: { since: null, startIdentity: null },
    scopeKind: "full_snapshot",
  });
});

test("a daily run finishes the walk an earlier run could not", async () => {
  const cursor = "b".repeat(64);
  expect(await collect("2027-01-05T21:00:00Z", false, cursor)).toEqual({
    walk: { since: null, startIdentity: cursor },
    scopeKind: "full_snapshot",
  });
});
