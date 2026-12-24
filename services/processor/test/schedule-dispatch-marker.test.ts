import { afterAll, beforeAll, beforeEach, expect, spyOn } from "bun:test";
import { fileURLToPath } from "node:url";
import { Miniflare } from "miniflare";
import { layerBMigrations, applyMigration, harnessScripts } from "./harness.ts";
import { loadBundleFixture } from "./bundle-module-fixture.ts";
import { markAbandonedOccurrences, retryableOccurrence } from "../src/schedule-store.ts";
import { withCollectionLease } from "../../../packages/collection/src/schedule-lease.ts";
import { settledTest } from "./support/settle.ts";
import { startMigratedMiniflare } from "./migrated-miniflare.ts";

interface State {
  storage: {
    get<T>(key: string): Promise<T | undefined>;
    put(key: string, value: unknown): Promise<void>;
    getAlarm(): Promise<number | null>;
    setAlarm(value: number): Promise<void>;
    deleteAlarm(): Promise<void>;
  };
  blockConcurrencyWhile<T>(action: () => Promise<T>): Promise<T>;
}
interface Alarm {
  alarm(): Promise<void>;
  reconcile(id: string): Promise<string | null>;
}
let mf: Miniflare, db: D1Database;
let AlarmClass: new (state: State, env: Env) => Alarm;
let fixture: { dispose(): Promise<void> };
// Started while the module loads, never in a hook (test/support/settle.ts).
mf = await startMigratedMiniflare(
  {
    modules: true,
    script: "export default {fetch(){return new Response('synthetic')}}",
    compatibilityDate: "2026-09-07",
    d1Databases: ["DB", "UPGRADE"],
  },
  // UPGRADE stops one migration short; the last one runs over a stored row below.
  { DB: harnessScripts(), UPGRADE: harnessScripts(layerBMigrations().slice(0, -1)) },
);
await mf.ready;
const test = settledTest();
beforeAll(async () => {
  db = (await mf.getD1Database("DB")) as unknown as D1Database;
  await db
    .prepare(
      "INSERT INTO provider_maintenance_rules(id,revision,source,timezone,pattern_json,enabled,reference_url,verified_at,scope,actor,created_at) SELECT id,revision+1,source,timezone,pattern_json,0,reference_url,verified_at,scope,'synthetic','2026-01-01T00:00:00.000Z' FROM provider_maintenance_rules",
    )
    .run();
  const upgrade = (await mf.getD1Database("UPGRADE")) as unknown as D1Database;
  await upgrade
    .prepare(
      "INSERT INTO collection_schedule_occurrences(id,schedule_id,nominal_at,started_at,status,run_ids_json,failure_code) VALUES('before-upgrade','mizuho-bank','2026-01-01T00:00:00.000Z','2026-01-01T00:00:00.000Z','started','[]',NULL)",
    )
    .run();
  await applyMigration(upgrade, layerBMigrations().at(-1)!);
  const built = await Bun.build({
    entrypoints: [fileURLToPath(new URL("../src/schedule-alarm.ts", import.meta.url))],
    target: "bun",
    format: "esm",
    plugins: [
      {
        name: "synthetic-durable-base",
        setup(build) {
          build.onResolve({ filter: /^cloudflare:workers$/ }, () => ({
            path: "base",
            namespace: "synthetic",
          }));
          build.onLoad({ filter: /.*/, namespace: "synthetic" }, () => ({
            contents:
              "export class DurableObject {constructor(ctx,env){this.ctx=ctx;this.env=env}}",
            loader: "js",
          }));
        },
      },
    ],
  });
  if (!built.success) throw new Error("marker_alarm_bundle_failed");
  const loaded = await loadBundleFixture<{ ScheduleAlarm: typeof AlarmClass }>(
    await built.outputs[0]!.text(),
  );
  fixture = loaded;
  AlarmClass = loaded.module.ScheduleAlarm;
}, 30000);
afterAll(async () => {
  try {
    await mf?.dispose();
  } finally {
    await fixture?.dispose();
  }
});
beforeEach(async () => {
  await db.prepare("DELETE FROM collection_schedule_occurrences").run();
  await db
    .prepare(
      "UPDATE collection_execution_leases SET lease_ref=NULL,started_at=NULL,heartbeat_at=NULL",
    )
    .run();
  const at = new Date(Date.now() - 120000).toISOString();
  await db
    .prepare(
      "UPDATE collection_schedules SET enabled=1,next_nominal_at=?,next_run_at=? WHERE id='mizuho-bank'",
    )
    .bind(at, at)
    .run();
});
function state(onSetAlarm?: () => Promise<void>): State {
  const values = new Map<string, unknown>([["job", "mizuho-bank"]]);
  let alarm: number | null = null;
  return {
    storage: {
      async get<T>(key: string) {
        return values.get(key) as T | undefined;
      },
      async put(key, value) {
        values.set(key, value);
      },
      async getAlarm() {
        return alarm;
      },
      async setAlarm(value) {
        alarm = value;
        await onSetAlarm?.();
      },
      async deleteAlarm() {
        alarm = null;
      },
    },
    async blockConcurrencyWhile<T>(action: () => Promise<T>) {
      return action();
    },
  };
}
function environment(database: D1Database, action: () => Promise<void>): Env {
  return {
    DB: database,
    SCHEDULE_MIZUHO: {
      async runScheduled() {
        await withCollectionLease({ SCHEDULE_DB: db }, "mizuho-bank", action);
        return { status: "completed", runIds: ["synthetic-marker-run"], failureCode: null };
      },
    },
  } as unknown as Env;
}
function intercepted(intercept: (sql: string) => void | Promise<void>): D1Database {
  return {
    prepare(sql: string) {
      const statement = db.prepare(sql);
      if (
        !sql.includes("SET dispatched_at=?") &&
        !sql.startsWith("UPDATE collection_schedule_occurrences SET status=?")
      )
        return statement;
      return {
        bind(...args: unknown[]) {
          const bound = statement.bind(...args);
          return {
            first: bound.first.bind(bound),
            all: bound.all.bind(bound),
            async run() {
              await intercept(sql);
              return bound.run();
            },
          };
        },
        first: statement.first.bind(statement),
        all: statement.all.bind(statement),
        run: statement.run.bind(statement),
      };
    },
    batch: db.batch.bind(db),
  } as unknown as D1Database;
}
const futureCutoff = () => new Date(Date.now() + 3600000).toISOString();
const receipt = () =>
  db
    .prepare(
      "SELECT status,failure_code,dispatch_protocol,dispatched_at,retry_claimed_at FROM collection_schedule_occurrences WHERE schedule_id='mizuho-bank' ORDER BY nominal_at LIMIT 1",
    )
    .first<Record<string, unknown>>();
function gate() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}
test("a claim stopped before the marker makes no RPC and is retried once through the normal lease", async () => {
  let calls = 0;
  const failed = intercepted((sql) => {
    if (sql.includes("SET dispatched_at=?")) throw new Error("synthetic_marker_failure");
  });
  await new AlarmClass(
    state(),
    environment(failed, async () => {
      calls++;
    }),
  ).alarm();
  expect(calls).toBe(0);
  await markAbandonedOccurrences(db, futureCutoff());
  expect(await receipt()).toMatchObject({
    status: "not_dispatched",
    dispatched_at: null,
    retry_claimed_at: null,
  });
  const env = environment(db, async () => {
    calls++;
    expect((await receipt())?.dispatched_at).not.toBeNull();
    expect(
      await db
        .prepare("SELECT lease_ref FROM collection_execution_leases WHERE source='mizuho-bank'")
        .first<string>("lease_ref"),
    ).not.toBeNull();
  });
  await new AlarmClass(state(), env).alarm();
  await new AlarmClass(state(), env).alarm();
  expect(calls).toBe(1);
  expect(await receipt()).toMatchObject({ status: "completed", dispatch_protocol: 1 });
  expect((await receipt())?.retry_claimed_at).not.toBeNull();
});
test("a retry claim keeps its occurrence's one claim record, named by the first claim (ADR 0039, 2026-11-08)", async () => {
  const failed = intercepted((sql) => {
    if (sql.includes("SET dispatched_at=?")) throw new Error("synthetic_marker_failure");
  });
  await new AlarmClass(
    state(),
    environment(failed, async () => {}),
  ).alarm();
  const first = await db
    .prepare(
      "SELECT o.id,o.started_at,s.revision FROM collection_schedule_occurrences o JOIN collection_schedules s ON s.id=o.schedule_id WHERE o.schedule_id='mizuho-bank'",
    )
    .first<{ id: string; started_at: string; revision: number }>();
  // Every record that names the occurrence, whatever its path or operation.
  const records = () =>
    db
      .prepare(
        "SELECT a.path,a.operation,a.recorded_at,a.refs_json FROM audit_records a WHERE EXISTS(SELECT 1 FROM json_each(a.refs_json) r WHERE r.atom=?)",
      )
      .bind(`occurrence:${first!.id}`)
      .all<{ path: string; operation: string; recorded_at: string; refs_json: string }>()
      .then((result) => result.results);
  expect(await records()).toHaveLength(1);
  await markAbandonedOccurrences(db, futureCutoff());
  // A settings edit between the claims: the retry is fenced on the new revision.
  await db
    .prepare("UPDATE collection_schedules SET revision=revision+1 WHERE id='mizuho-bank'")
    .run();
  const info = spyOn(console, "log").mockImplementation(() => {});
  let lines: Record<string, unknown>[];
  try {
    await new AlarmClass(
      state(),
      environment(db, async () => {}),
    ).alarm();
    lines = info.mock.calls.map(([line]) => JSON.parse(String(line)) as Record<string, unknown>);
  } finally {
    info.mockRestore();
  }
  // The log line names the revision the retry's fence compared against (the
  // edit's), in claim_conflict's field; the audit record below still does not.
  expect(lines.filter((line) => line["event"] === "schedule_alarm")).toEqual([
    {
      event: "schedule_alarm",
      jobId: "mizuho-bank",
      occurrenceId: first!.id,
      outcome: "retry_claimed",
      scheduleRevision: first!.revision + 1,
    },
  ]);
  const retried = await db
    .prepare(
      "SELECT status,started_at,retry_claimed_at FROM collection_schedule_occurrences WHERE id=?",
    )
    .bind(first!.id)
    .first<{ status: string; started_at: string; retry_claimed_at: string | null }>();
  expect(retried).toMatchObject({ status: "completed", started_at: first!.started_at });
  expect(retried!.retry_claimed_at).not.toBeNull();
  // No second record: the first claim's record stands for the retry too.
  expect(await records()).toEqual([
    {
      path: "alarm",
      operation: "alarm.occurrence.claim",
      recorded_at: first!.started_at,
      refs_json: JSON.stringify([
        `occurrence:${first!.id}`,
        `schedule:mizuho-bank@${first!.revision}`,
      ]),
    },
  ]);
});
test("a persisted marker before RPC and lost completion remain uncertain and never replay", async () => {
  let calls = 0;
  const failed = intercepted((sql) => {
    if (sql.startsWith("UPDATE collection_schedule_occurrences SET status=?"))
      throw new Error("synthetic_receipt_failure");
  });
  const env = environment(failed, async () => {
    calls++;
    expect((await receipt())?.dispatched_at).not.toBeNull();
  });
  await new AlarmClass(state(), env).alarm();
  await markAbandonedOccurrences(db, futureCutoff());
  expect(await receipt()).toMatchObject({
    status: "uncertain",
    failure_code: "dispatch_uncertain",
  });
  await new AlarmClass(state(), env).alarm();
  expect(calls).toBe(1);
  expect(await retryableOccurrence(db, "mizuho-bank")).toBeNull();
});
test("a retry stopped before its marker exhausts its single retry without any provider call", async () => {
  let calls = 0;
  const failed = intercepted((sql) => {
    if (sql.includes("SET dispatched_at=?")) throw new Error("synthetic_marker_failure");
  });
  const env = environment(failed, async () => {
    calls++;
  });
  await new AlarmClass(state(), env).alarm();
  await markAbandonedOccurrences(db, futureCutoff());
  await new AlarmClass(state(), env).alarm();
  await markAbandonedOccurrences(db, futureCutoff());
  expect(await receipt()).toMatchObject({ status: "not_dispatched" });
  expect((await receipt())?.retry_claimed_at).not.toBeNull();
  expect(await retryableOccurrence(db, "mizuho-bank")).toBeNull();
  await new AlarmClass(state(), env).alarm();
  expect(calls).toBe(0);
});
test("a delayed original loses marker ownership while the retry races the next nominal alarm", async () => {
  const reached = gate(),
    resume = gate(),
    providerEntered = gate(),
    finishProvider = gate();
  let first = true,
    calls = 0;
  const delayed = intercepted(async (sql) => {
    if (first && sql.includes("SET dispatched_at=?")) {
      first = false;
      reached.release();
      await resume.promise;
    }
  });
  const action = async () => {
    calls++;
    providerEntered.release();
    await finishProvider.promise;
  };
  const original = new AlarmClass(state(), environment(delayed, action)).alarm();
  await reached.promise;
  await markAbandonedOccurrences(db, futureCutoff());
  const retry = new AlarmClass(state(), environment(db, action)).alarm();
  await providerEntered.promise;
  const next = new Date(Date.now() - 60000).toISOString();
  await db
    .prepare(
      "UPDATE collection_schedules SET next_nominal_at=?,next_run_at=? WHERE id='mizuho-bank'",
    )
    .bind(next, next)
    .run();
  await new AlarmClass(state(), environment(db, action)).alarm();
  resume.release();
  finishProvider.release();
  await Promise.all([original, retry]);
  expect(calls).toBe(1);
  expect(await receipt()).toMatchObject({ status: "completed" });
  expect(
    await db
      .prepare("SELECT COUNT(*) AS n FROM collection_schedule_occurrences")
      .first<number>("n"),
  ).toBe(2);
});
test("old build claims have no dispatch proof and cannot become retryable", async () => {
  await db
    .prepare(
      "INSERT INTO collection_schedule_occurrences(id,schedule_id,nominal_at,started_at,status) VALUES('legacy','mizuho-bank','2026-01-01T00:00:00.000Z','2026-01-01T00:00:00.000Z','started')",
    )
    .run();
  await markAbandonedOccurrences(db, futureCutoff());
  expect(await receipt()).toMatchObject({
    status: "uncertain",
    dispatch_protocol: 0,
    dispatched_at: null,
  });
  expect(await retryableOccurrence(db, "mizuho-bank")).toBeNull();
  await expect(
    db
      .prepare("UPDATE collection_schedule_occurrences SET dispatch_protocol=1 WHERE id='legacy'")
      .run(),
  ).rejects.toThrow("immutable_occurrence_identity");
});

test("the additive upgrade preserves old receipts without inventing dispatch proof", async () => {
  const upgrade = (await mf.getD1Database("UPGRADE")) as unknown as D1Database;
  await markAbandonedOccurrences(upgrade, futureCutoff());
  expect(
    await upgrade
      .prepare(
        "SELECT id,status,dispatch_protocol,dispatched_at,retry_claimed_at FROM collection_schedule_occurrences",
      )
      .first(),
  ).toEqual({
    id: "before-upgrade",
    status: "uncertain",
    dispatch_protocol: 0,
    dispatched_at: null,
    retry_claimed_at: null,
  });
  expect(await retryableOccurrence(upgrade, "mizuho-bank")).toBeNull();
});

test("a lost D1 marker acknowledgement never calls the collector or becomes replayable", async () => {
  let calls = 0;
  const lost = intercepted(async (sql) => {
    if (!sql.includes("SET dispatched_at=?")) return;
    const row = await db
      .prepare("SELECT id,attempt_ref FROM collection_schedule_occurrences WHERE status='started'")
      .first<{ id: string; attempt_ref: string }>();
    await db
      .prepare(
        "UPDATE collection_schedule_occurrences SET dispatched_at=? WHERE id=? AND attempt_ref=?",
      )
      .bind(new Date().toISOString(), row!.id, row!.attempt_ref)
      .run();
    throw new Error("synthetic_lost_marker_acknowledgement");
  });
  await new AlarmClass(
    state(),
    environment(lost, async () => {
      calls++;
    }),
  ).alarm();
  await markAbandonedOccurrences(db, futureCutoff());
  expect(await receipt()).toMatchObject({
    status: "uncertain",
    failure_code: "dispatch_uncertain",
  });
  expect((await receipt())?.dispatched_at).not.toBeNull();
  expect(await retryableOccurrence(db, "mizuho-bank")).toBeNull();
  expect(calls).toBe(0);
});

test.each(["disabled", "revision_changed", "reservation_changed"] as const)(
  "a retry whose schedule was %s during the alarm write neither dispatches nor consumes its allowance",
  async (change) => {
    // Claimed just now, so still within its one period (ADR 0039 amendment of
    // 2026-12-01): only the schedule change can stop its retry.
    await db
      .prepare(`INSERT INTO collection_schedule_occurrences(id,schedule_id,nominal_at,started_at,status,failure_code,dispatch_protocol,attempt_ref)
      VALUES('synthetic-stopped','mizuho-bank','2026-01-01T00:00:00.000Z',?,'not_dispatched','not_dispatched',1,'synthetic-original')`)
      .bind(new Date().toISOString())
      .run();
    const before = await db
      .prepare("SELECT * FROM collection_schedule_occurrences WHERE id='synthetic-stopped'")
      .first();
    let calls = 0;
    const context = state(async () => {
      if (change === "disabled")
        await db
          .prepare(
            "UPDATE collection_schedules SET enabled=0,revision=revision+1,next_nominal_at=NULL,next_run_at=NULL WHERE id='mizuho-bank'",
          )
          .run();
      else if (change === "revision_changed")
        await db
          .prepare("UPDATE collection_schedules SET revision=revision+1 WHERE id='mizuho-bank'")
          .run();
      else
        await db
          .prepare(
            "UPDATE collection_schedules SET next_nominal_at='2099-01-01T00:00:00.000Z',next_run_at='2099-01-01T00:00:00.000Z' WHERE id='mizuho-bank'",
          )
          .run();
    });
    const info = spyOn(console, "log").mockImplementation(() => {});
    let lines: Record<string, unknown>[];
    try {
      await new AlarmClass(
        context,
        environment(db, async () => {
          calls++;
        }),
      ).alarm();
      lines = info.mock.calls.map(([line]) => JSON.parse(String(line)) as Record<string, unknown>);
    } finally {
      info.mockRestore();
    }
    expect(calls).toBe(0);
    // A lost fence logs no retry_claimed line, so a logged revision is always
    // one the fence matched, never the one read before the edit.
    expect(lines.filter((line) => line["outcome"] === "retry_claimed")).toEqual([]);
    expect(
      await db
        .prepare("SELECT * FROM collection_schedule_occurrences WHERE id='synthetic-stopped'")
        .first(),
    ).toEqual(before);
    expect(await retryableOccurrence(db, "mizuho-bank")).toEqual({
      id: "synthetic-stopped",
      nominal_at: "2026-01-01T00:00:00.000Z",
    });
  },
);

test("a stopped occurrence is retried only until the pattern's next occurrence after its claim", async () => {
  const stopped = (id: string, nominal: string, startedAt: string) =>
    db
      .prepare(`INSERT INTO collection_schedule_occurrences(id,schedule_id,nominal_at,started_at,status,failure_code,dispatch_protocol,attempt_ref)
      VALUES(?,'mizuho-bank',?,?,'not_dispatched','not_dispatched',1,?)`)
      .bind(id, nominal, startedAt, `synthetic-${id}`)
      .run();
  // A stop claimed long ago, before the job was disabled for months.
  await stopped("synthetic-old", "2026-01-01T21:25:00.000Z", "2026-01-01T21:25:01.000Z");
  // The job runs at 06:25 Japan time. This stop's nominal is 06:25 on June 2;
  // maintenance deferred its claim to 09:00, so its period runs to 06:25 on
  // June 3 (2026-06-02T21:25Z), the next occurrence its claim reserved.
  await stopped("synthetic-deferred", "2026-06-01T21:25:00.000Z", "2026-06-02T00:00:00.000Z");
  expect(
    await retryableOccurrence(db, "mizuho-bank", Date.parse("2026-06-02T21:24:59.999Z")),
  ).toEqual({ id: "synthetic-deferred", nominal_at: "2026-06-01T21:25:00.000Z" });
  expect(
    await retryableOccurrence(db, "mizuho-bank", Date.parse("2026-06-02T21:25:00.000Z")),
  ).toBeNull();
  expect(await retryableOccurrence(db, "mizuho-bank")).toBeNull();
  // A weekday-evening extra run ends the stop's period that evening instead:
  // June 2 is a Tuesday, 18:00 is 09:00Z.
  const row = await db
    .prepare("SELECT pattern_json FROM collection_schedules WHERE id='mizuho-bank'")
    .first<{ pattern_json: string }>();
  const setPattern = (json: string) =>
    db
      .prepare("UPDATE collection_schedules SET pattern_json=? WHERE id='mizuho-bank'")
      .bind(json)
      .run();
  await setPattern(
    JSON.stringify({
      ...JSON.parse(row!.pattern_json),
      extraRuns: [{ time: "18:00", weekdays: [1, 2, 3, 4, 5] }],
    }),
  );
  expect(
    await retryableOccurrence(db, "mizuho-bank", Date.parse("2026-06-02T08:59:59.999Z")),
  ).toEqual({ id: "synthetic-deferred", nominal_at: "2026-06-01T21:25:00.000Z" });
  expect(
    await retryableOccurrence(db, "mizuho-bank", Date.parse("2026-06-02T09:00:00.000Z")),
  ).toBeNull();
  await setPattern(row!.pattern_json);
  // Re-enabled now, the alarm claims its due nominal occurrence and replays
  // neither old stop.
  let calls = 0;
  await new AlarmClass(
    state(),
    environment(db, async () => {
      calls++;
    }),
  ).alarm();
  expect(calls).toBe(1);
  expect(
    await db
      .prepare(
        "SELECT id,status,retry_claimed_at FROM collection_schedule_occurrences WHERE id LIKE 'synthetic-%' ORDER BY id",
      )
      .all()
      .then((result) => result.results),
  ).toEqual([
    { id: "synthetic-deferred", status: "not_dispatched", retry_claimed_at: null },
    { id: "synthetic-old", status: "not_dispatched", retry_claimed_at: null },
  ]);
});
