// A job save during a maintenance deferral keeps the occurrence that is due
// but not yet claimed when it leaves the pattern and zone unchanged, so the
// deferred run still runs once after the window (ADR 0039 amendment of
// 2026-12-01). A save that changes the pattern or zone starts from now, as
// before. Every value is synthetic.
import { afterEach, beforeAll, expect, setSystemTime, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { fullCoreDatabase, sqliteD1 } from "../../../packages/storage-d1/test/sqlite";
import { scheduleRoute } from "../src/schedule-store";
import { envelopeHeaders } from "./audit-envelope";

const OPERATOR = "operator@synthetic.test";
/** Monday 07:00 Japan time, weekly. */
const MONDAY = { kind: "daily", time: "07:00", weekdays: [1] };
/** Monday 2026-12-07, 07:00 Japan time. */
const NOMINAL = "2026-12-06T22:00:00.000Z";
/** The end of the Monday 00:00–08:00 window that day. */
const WINDOW_END = "2026-12-06T23:00:00.000Z";
/** 07:30 Japan time, inside the window and after the nominal time. */
const SAVED_AT = "2026-12-06T22:30:00.000Z";

beforeAll(() => {
  fullCoreDatabase().close();
}, 60_000);
afterEach(() => {
  setSystemTime();
});

/** The core image with `vpass` due at `NOMINAL` and deferred to `WINDOW_END`. */
function deferred(): Database {
  const sqlite = fullCoreDatabase();
  // Only the synthetic window applies: every seeded `vpass` rule gets a
  // disabled newest revision.
  sqlite.exec(`INSERT INTO provider_maintenance_rules(id,revision,source,timezone,pattern_json,enabled,reference_url,verified_at,scope,actor,created_at)
    SELECT id,MAX(revision)+1,source,timezone,pattern_json,0,reference_url,verified_at,scope,'synthetic','2026-11-01T00:00:00.000Z'
    FROM provider_maintenance_rules WHERE source='vpass' GROUP BY id`);
  sqlite
    .query(`INSERT INTO provider_maintenance_rules(id,revision,source,timezone,pattern_json,enabled,reference_url,verified_at,scope,actor,created_at)
    VALUES('vpass-synthetic-monday',1,'vpass','Asia/Tokyo',?,1,'https://www.smbc-card.com/mem/synthetic-notice.html','2026-11-01T00:00:00.000Z','collection','synthetic','2026-11-01T00:00:00.000Z')`)
    .run(JSON.stringify({ kind: "weekly", weekdays: [1], start: "00:00", end: "08:00" }));
  sqlite
    .query(
      "UPDATE collection_schedules SET enabled=1,timezone='Asia/Tokyo',pattern_json=?,next_nominal_at=?,next_run_at=? WHERE id='vpass'",
    )
    .run(JSON.stringify(MONDAY), NOMINAL, WINDOW_END);
  return sqlite;
}

async function save(sqlite: Database, body: Record<string, unknown>) {
  const { revision } = sqlite
    .query("SELECT revision FROM collection_schedules WHERE id='vpass'")
    .get() as { revision: number };
  const env = {
    DB: sqliteD1(sqlite),
    SCHEDULES_ENABLED: "true",
    SCHEDULE_ALARMS: {
      getByName: () => ({ reconcile: async () => null, alarmTime: async () => null }),
    },
  } as unknown as Env;
  const url = "https://pipeline.internal/internal/schedules/vpass";
  const response = await scheduleRoute(
    new Request(url, {
      method: "POST",
      headers: {
        "x-kogane-internal-caller": "kogane-evidence-browser",
        "x-kogane-operator": OPERATOR,
        ...envelopeHeaders(crypto.randomUUID()),
      },
      body: JSON.stringify({ revision, ...body }),
    }),
    env,
    new URL(url),
  );
  expect(response!.status).toBe(200);
  return sqlite
    .query("SELECT enabled,next_nominal_at,next_run_at FROM collection_schedules WHERE id='vpass'")
    .get();
}

test("saving the same pattern at 07:30 on Monday inside a 00:00–08:00 window keeps that day's run", async () => {
  const sqlite = deferred();
  try {
    setSystemTime(new Date(SAVED_AT));
    expect(await save(sqlite, { enabled: true, timezone: "Asia/Tokyo", pattern: MONDAY })).toEqual({
      enabled: 1,
      next_nominal_at: NOMINAL,
      next_run_at: WINDOW_END,
    });
    // The same pattern in another key order is the same pattern.
    expect(
      await save(sqlite, {
        enabled: true,
        timezone: "Asia/Tokyo",
        pattern: { weekdays: [1], time: "07:00", kind: "daily" },
      }),
    ).toEqual({ enabled: 1, next_nominal_at: NOMINAL, next_run_at: WINDOW_END });
    // Once the window has ended, the kept occurrence is due now.
    setSystemTime(new Date("2026-12-06T23:10:00.000Z"));
    expect(await save(sqlite, { enabled: true, timezone: "Asia/Tokyo", pattern: MONDAY })).toEqual({
      enabled: 1,
      next_nominal_at: NOMINAL,
      next_run_at: "2026-12-06T23:10:00.000Z",
    });
  } finally {
    sqlite.close();
  }
});

test("a job with an extra run reserves whichever of its runs comes next", async () => {
  const sqlite = deferred();
  try {
    const pattern = { ...MONDAY, extraRuns: [{ time: "18:00", weekdays: [1, 2, 3, 4, 5] }] };
    setSystemTime(new Date(SAVED_AT));
    // Monday 07:30 in Tokyo: that evening's run comes before the next 07:00.
    expect(await save(sqlite, { enabled: true, timezone: "Asia/Tokyo", pattern })).toEqual({
      enabled: 1,
      next_nominal_at: "2026-12-07T09:00:00.000Z",
      next_run_at: "2026-12-07T09:00:00.000Z",
    });
    expect(
      JSON.parse(
        (
          sqlite.query("SELECT pattern_json FROM collection_schedules WHERE id='vpass'").get() as {
            pattern_json: string;
          }
        ).pattern_json,
      ),
    ).toEqual(pattern);
    // Friday after 18:00: the next run is Monday's morning, deferred by its window.
    setSystemTime(new Date("2026-12-11T09:30:00.000Z"));
    expect(
      await save(sqlite, {
        enabled: true,
        timezone: "Asia/Tokyo",
        pattern: { ...pattern, extraRuns: [{ time: "18:00", weekdays: [1, 2, 3, 4] }] },
      }),
    ).toEqual({
      enabled: 1,
      next_nominal_at: "2026-12-13T22:00:00.000Z",
      next_run_at: "2026-12-13T23:00:00.000Z",
    });
  } finally {
    sqlite.close();
  }
});

test("a save that changes the pattern or zone, or disables the job, does not keep the occurrence", async () => {
  const sqlite = deferred();
  try {
    setSystemTime(new Date(SAVED_AT));
    // A new time: the next Monday 07:15, deferred to that Monday's window end.
    expect(
      await save(sqlite, {
        enabled: true,
        timezone: "Asia/Tokyo",
        pattern: { kind: "daily", time: "07:15", weekdays: [1] },
      }),
    ).toEqual({
      enabled: 1,
      next_nominal_at: "2026-12-13T22:15:00.000Z",
      next_run_at: "2026-12-13T23:00:00.000Z",
    });
  } finally {
    sqlite.close();
  }
  const zoned = deferred();
  try {
    setSystemTime(new Date(SAVED_AT));
    // The same wall time in UTC is a different occurrence: 07:00 UTC Monday.
    expect(await save(zoned, { enabled: true, timezone: "UTC", pattern: MONDAY })).toEqual({
      enabled: 1,
      next_nominal_at: "2026-12-07T07:00:00.000Z",
      next_run_at: "2026-12-07T07:00:00.000Z",
    });
  } finally {
    zoned.close();
  }
  const disabled = deferred();
  try {
    setSystemTime(new Date(SAVED_AT));
    expect(
      await save(disabled, { enabled: false, timezone: "Asia/Tokyo", pattern: MONDAY }),
    ).toEqual({ enabled: 0, next_nominal_at: null, next_run_at: null });
    // Enabled again, the job starts from now: next Monday.
    expect(
      await save(disabled, { enabled: true, timezone: "Asia/Tokyo", pattern: MONDAY }),
    ).toEqual({
      enabled: 1,
      next_nominal_at: "2026-12-13T22:00:00.000Z",
      next_run_at: "2026-12-13T23:00:00.000Z",
    });
  } finally {
    disabled.close();
  }
});

test("a save before the occurrence is due computes it from the pattern, as before", async () => {
  const sqlite = deferred();
  try {
    // 06:00 Japan time Monday, inside the window but before 07:00.
    setSystemTime(new Date("2026-12-06T21:00:00.000Z"));
    expect(await save(sqlite, { enabled: true, timezone: "Asia/Tokyo", pattern: MONDAY })).toEqual({
      enabled: 1,
      next_nominal_at: NOMINAL,
      next_run_at: WINDOW_END,
    });
  } finally {
    sqlite.close();
  }
});
