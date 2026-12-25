import { expect, test } from "bun:test";
import {
  afterMaintenance,
  deferralUnions,
  longestDeferral,
  nextNominal,
  MAX_EXTRA_RUNS,
  validPattern,
  validMaintenance,
  wallTimeInstant,
  type MaintenanceRule,
} from "../src/schedule-model";
import {
  RUN_IDS_OVER_LIMIT,
  scheduledCompletion,
  scheduledFailure,
  scheduledResult,
} from "../src/schedule-result";
import { withCollectionLease, type ScheduleLeaseDatabase } from "../src/schedule-lease";
const ms = (value: string) => Date.parse(value);
function rule(pattern: MaintenanceRule["pattern"]): MaintenanceRule {
  return {
    id: "synthetic",
    source: "synthetic",
    timezone: "Asia/Tokyo",
    pattern,
    enabled: true,
    referenceUrl: "https://example.com/maintenance",
    verifiedAt: "2026-01-01T00:00:00.000Z",
    scope: "collection",
    revision: 1,
  };
}
test("monthly maintenance has exactly the declared six fields", () => {
  const pattern = {
    kind: "monthly",
    weekday: 6,
    nth: 3,
    offsetDays: 1,
    start: "01:00",
    end: "05:00",
  };
  expect(validMaintenance(pattern)).toBe(true);
  expect(validMaintenance({ ...pattern, extra: true })).toBe(false);
});
test("third Saturday's following Sunday is not the third Sunday", () => {
  const rules = [
    rule({ kind: "monthly", weekday: 6, nth: 3, offsetDays: 1, start: "01:00", end: "05:00" }),
  ];
  expect(afterMaintenance(ms("2026-11-21T17:00:00.000Z"), rules)).toBe(
    ms("2026-11-21T20:00:00.000Z"),
  );
  expect(afterMaintenance(ms("2026-11-14T17:00:00.000Z"), rules)).toBe(
    ms("2026-11-14T17:00:00.000Z"),
  );
});
test("cross-midnight and adjacent maintenance close to their union's end", () => {
  const rules = [
    rule({ kind: "weekly", weekdays: [6], start: "22:00", end: "08:00" }),
    rule({ kind: "weekly", weekdays: [0], start: "08:00", end: "09:00" }),
  ];
  expect(afterMaintenance(ms("2026-10-03T21:25:00.000Z"), rules)).toBe(
    ms("2026-10-04T00:00:00.000Z"),
  );
  expect(afterMaintenance(ms("2026-10-04T00:00:00.000Z"), rules)).toBe(
    ms("2026-10-04T00:00:00.000Z"),
  );
});
test("nonexistent Sydney wall time skips one day; repeated time executes once", () => {
  const daily = { kind: "daily" as const, time: "02:30", weekdays: [0, 1, 2, 3, 4, 5, 6] };
  expect(nextNominal(daily, "Australia/Sydney", ms("2026-10-03T14:00:00.000Z"))).toBe(
    ms("2026-10-04T15:30:00.000Z"),
  );
  const first = nextNominal(daily, "Australia/Sydney", ms("2026-04-04T14:00:00.000Z"));
  expect(first).toBe(ms("2026-04-04T15:30:00.000Z"));
  expect(nextNominal(daily, "Australia/Sydney", first)).toBe(ms("2026-04-05T16:30:00.000Z"));
});
test("a daily job with extra runs answers the earliest of its runs", () => {
  const pattern = {
    kind: "daily" as const,
    time: "06:00",
    weekdays: [0, 1, 2, 3, 4, 5, 6],
    extraRuns: [{ time: "18:00", weekdays: [1, 2, 3, 4, 5] }],
  };
  expect(validPattern(pattern)).toBe(true);
  const after = (value: string) =>
    new Date(nextNominal(pattern, "Asia/Tokyo", ms(value))).toISOString();
  // Friday 2026-01-09: 06:00 and 18:00 in Tokyo.
  expect(after("2026-01-08T20:59:59.999Z")).toBe("2026-01-08T21:00:00.000Z");
  expect(after("2026-01-08T21:00:00.000Z")).toBe("2026-01-09T09:00:00.000Z");
  expect(after("2026-01-09T09:00:00.000Z")).toBe("2026-01-09T21:00:00.000Z");
  // Saturday and Sunday have only the morning run.
  expect(after("2026-01-09T21:00:00.000Z")).toBe("2026-01-10T21:00:00.000Z");
  expect(after("2026-01-10T21:00:00.000Z")).toBe("2026-01-11T21:00:00.000Z");
});
test("extra runs are closed, bounded and at distinct times", () => {
  const daily = { kind: "daily", time: "06:00", weekdays: [1] };
  const run = (time: string) => ({ time, weekdays: [1] });
  expect(validPattern(daily)).toBe(true);
  const bounded = ["07:00", "08:00", "09:00", "10:00"].map(run);
  expect(validPattern({ ...daily, extraRuns: bounded.slice(0, MAX_EXTRA_RUNS) })).toBe(true);
  for (const extraRuns of [
    undefined,
    null,
    [],
    {},
    bounded.slice(0, MAX_EXTRA_RUNS + 1),
    [run("06:00")],
    [run("07:00"), run("07:00")],
    [run("24:00")],
    [{ time: "07:00", weekdays: [] }],
    [{ time: "07:00", weekdays: [7] }],
    [{ ...run("07:00"), kind: "daily" }],
  ])
    expect(validPattern({ ...daily, extraRuns })).toBe(false);
  expect(validPattern({ kind: "interval", minutes: 5, extraRuns: [run("07:00")] })).toBe(false);
});
// Sydney moves its clocks from 02:00 standard time to 03:00 summer time on
// Sunday 2026-10-04 (2026-10-03T16:00:00Z); 02:00–02:59 does not exist that day.
function sydney(pattern: MaintenanceRule["pattern"]): MaintenanceRule {
  return { ...rule(pattern), timezone: "Australia/Sydney" };
}
test("a maintenance window starting in the skipped hour still defers, from the clock change", () => {
  const rules = [sydney({ kind: "weekly", weekdays: [0], start: "02:30", end: "04:00" })];
  // 02:30 is never shown; the window opens at the change, 03:00 summer time,
  // the first minute whose wall time reaches it, and ends at 04:00.
  expect(afterMaintenance(ms("2026-10-03T16:00:00.000Z"), rules)).toBe(
    ms("2026-10-03T17:00:00.000Z"),
  );
  expect(afterMaintenance(ms("2026-10-03T16:30:00.000Z"), rules)).toBe(
    ms("2026-10-03T17:00:00.000Z"),
  );
  // Not earlier: 01:59 standard time is outside it.
  expect(afterMaintenance(ms("2026-10-03T15:59:00.000Z"), rules)).toBe(
    ms("2026-10-03T15:59:00.000Z"),
  );
  // The same window a week later, with no clock change, opens at 02:30.
  expect(afterMaintenance(ms("2026-10-10T15:00:00.000Z"), rules)).toBe(
    ms("2026-10-10T15:00:00.000Z"),
  );
  expect(afterMaintenance(ms("2026-10-10T15:30:00.000Z"), rules)).toBe(
    ms("2026-10-10T17:00:00.000Z"),
  );
});
test("a window from the skipped hour to just after it keeps the part the clock shows", () => {
  const rules = [sydney({ kind: "weekly", weekdays: [0], start: "02:30", end: "03:15" })];
  // 03:00–03:15 summer time is inside the stated 02:30–03:15.
  expect(afterMaintenance(ms("2026-10-03T16:05:00.000Z"), rules)).toBe(
    ms("2026-10-03T16:15:00.000Z"),
  );
});
test("a maintenance window ending in the skipped hour still defers, to the same wall time before the change", () => {
  const rules = [sydney({ kind: "weekly", weekdays: [0], start: "01:00", end: "02:30" })];
  // 01:30 standard time is inside it. 02:30 is read on the clock before the
  // change (+10:00), which is 03:30 summer time: the later, conservative end.
  expect(afterMaintenance(ms("2026-10-03T15:30:00.000Z"), rules)).toBe(
    ms("2026-10-03T16:30:00.000Z"),
  );
  expect(afterMaintenance(ms("2026-10-03T16:15:00.000Z"), rules)).toBe(
    ms("2026-10-03T16:30:00.000Z"),
  );
});
test("joined deferrals count a window whose start or end is in the skipped hour", () => {
  const rules = [sydney({ kind: "weekly", weekdays: [0], start: "02:30", end: "05:00" })];
  // It opens at the change (03:00 summer time) and ends at 05:00 summer time.
  expect(deferralUnions(rules, ms("2026-10-03T00:00:00.000Z"), 86_400_000, 86_400_000)).toEqual([
    { start: ms("2026-10-03T16:00:00.000Z"), end: ms("2026-10-03T18:00:00.000Z") },
  ]);
  expect(longestDeferral(rules, ms("2026-10-03T00:00:00.000Z"), 86_400_000, 86_400_000)).toBe(
    120 * 60_000,
  );
});
test("a window wholly inside the skipped hour defers only from the clock change", () => {
  // 02:15–02:45: the start opens at the change and the end is read on the
  // clock before it (03:45 summer time).
  const inside = [sydney({ kind: "weekly", weekdays: [0], start: "02:15", end: "02:45" })];
  expect(afterMaintenance(ms("2026-10-03T15:59:00.000Z"), inside)).toBe(
    ms("2026-10-03T15:59:00.000Z"),
  );
  expect(afterMaintenance(ms("2026-10-03T16:00:00.000Z"), inside)).toBe(
    ms("2026-10-03T16:45:00.000Z"),
  );
  // 02:30–03:00: no minute of it is shown, and 03:00 exists, so it is empty.
  const empty = [sydney({ kind: "weekly", weekdays: [0], start: "02:30", end: "03:00" })];
  expect(afterMaintenance(ms("2026-10-03T16:00:00.000Z"), empty)).toBe(
    ms("2026-10-03T16:00:00.000Z"),
  );
});
test("a window from Saturday night to a skipped Sunday end defers past the change", () => {
  const rules = [sydney({ kind: "weekly", weekdays: [6], start: "23:00", end: "02:30" })];
  // Saturday 23:00 standard time to 02:30 read as +10:00, 03:30 summer time.
  expect(afterMaintenance(ms("2026-10-03T13:00:00.000Z"), rules)).toBe(
    ms("2026-10-03T16:30:00.000Z"),
  );
});
// Sydney moves its clocks back from 03:00 summer time to 02:00 standard time on
// Sunday 2026-04-05 (2026-04-04T16:00:00Z); 02:00–02:59 is shown twice.
test("on the fall-back day a repeated window end is placed at its second occurrence", () => {
  const ending = [sydney({ kind: "weekly", weekdays: [0], start: "01:00", end: "02:30" })];
  // 01:00 summer time to the second 02:30 (standard time): no run starts in
  // either pass of 02:00–02:29, nor between them.
  expect(afterMaintenance(ms("2026-04-04T14:00:00.000Z"), ending)).toBe(
    ms("2026-04-04T16:30:00.000Z"),
  );
  // The first 02:30 (summer time) is still inside the window.
  expect(afterMaintenance(ms("2026-04-04T15:30:00.000Z"), ending)).toBe(
    ms("2026-04-04T16:30:00.000Z"),
  );
  expect(afterMaintenance(ms("2026-04-04T16:15:00.000Z"), ending)).toBe(
    ms("2026-04-04T16:30:00.000Z"),
  );
  // The minute the second 02:30 is shown, the window has ended.
  expect(afterMaintenance(ms("2026-04-04T16:30:00.000Z"), ending)).toBe(
    ms("2026-04-04T16:30:00.000Z"),
  );
  // The joined deferral counts the whole span, two and a half hours: the
  // stated ninety minutes and the repeated hour.
  expect(longestDeferral(ending, ms("2026-04-04T00:00:00.000Z"), 86_400_000, 86_400_000)).toBe(
    150 * 60_000,
  );
});
test("on the fall-back day a repeated window start keeps its first occurrence", () => {
  const starting = [sydney({ kind: "weekly", weekdays: [0], start: "02:30", end: "04:00" })];
  // From the first 02:30 to 04:00 standard time, two and a half hours.
  expect(afterMaintenance(ms("2026-04-04T15:29:00.000Z"), starting)).toBe(
    ms("2026-04-04T15:29:00.000Z"),
  );
  expect(afterMaintenance(ms("2026-04-04T15:30:00.000Z"), starting)).toBe(
    ms("2026-04-04T18:00:00.000Z"),
  );
  // A window wholly inside the repeated hour covers both of its passes.
  const inside = [sydney({ kind: "weekly", weekdays: [0], start: "02:15", end: "02:45" })];
  expect(afterMaintenance(ms("2026-04-04T15:15:00.000Z"), inside)).toBe(
    ms("2026-04-04T16:45:00.000Z"),
  );
  expect(afterMaintenance(ms("2026-04-04T16:20:00.000Z"), inside)).toBe(
    ms("2026-04-04T16:45:00.000Z"),
  );
});
test("a dated survey time and a daily run in the skipped hour stay unplaced", () => {
  expect(wallTimeInstant(Date.UTC(2026, 9, 4), "02:30", "Australia/Sydney")).toBeNull();
  expect(wallTimeInstant(Date.UTC(2026, 9, 4), "03:00", "Australia/Sydney")).toBe(
    ms("2026-10-03T16:00:00.000Z"),
  );
  const daily = { kind: "daily" as const, time: "02:00", weekdays: [0] };
  expect(nextNominal(daily, "Australia/Sydney", ms("2026-10-03T00:00:00.000Z"))).toBe(
    ms("2026-10-10T15:00:00.000Z"),
  );
});
test("nested VPoint manifests retain failed status and exact safe run reference", () => {
  expect(
    scheduledResult({
      manifest: { status: "failed", runId: "synthetic-run" },
      terminal: { persisted: true },
    }),
  ).toEqual({ status: "failed", runIds: ["synthetic-run"], failureCode: "collection_failed" });
  expect(
    scheduledResult({
      manifest: { status: "success", runId: "synthetic-run" },
      terminal: { persisted: false },
    }).status,
  ).toBe("failed");
  expect(scheduledResult(null).status).toBe("failed");
  expect(
    scheduledResult({
      status: "success",
      runIds: ["session-card-001", "session-card-002", "session-card-001", "unsafe value"],
    }).runIds,
  ).toEqual(["session-card-001", "session-card-002"]);
});
test("a run whose terminal was not written is never reported as a persisted run", () => {
  // Synthetic shapes of the collectors that report one run: a `persistence`
  // outcome (Sony Bank, Money Forward, MyJCB, Mizuho) or a `terminal` summary
  // (Mobile Suica, V Point). No terminal exists for either run.
  for (const persistence of ["incomplete", "conflict", "failed"]) {
    expect(
      scheduledResult({ runId: "synthetic-unwritten", status: "success", persistence }),
    ).toEqual({ status: "failed", runIds: [], failureCode: "collection_failed" });
  }
  expect(
    scheduledResult({
      manifest: { status: "partial", runId: "synthetic-unwritten" },
      terminal: { persisted: false },
    }),
  ).toEqual({ status: "failed", runIds: [], failureCode: "collection_failed" });
  // A failed run that did write its terminal is still referenced.
  expect(
    scheduledResult({ runId: "synthetic-failed", status: "failed", persistence: "persisted" }),
  ).toEqual({ status: "failed", runIds: ["synthetic-failed"], failureCode: "collection_failed" });
  expect(
    scheduledResult({
      runId: "synthetic-resend",
      status: "success",
      persistence: "already_persisted",
    }).runIds,
  ).toEqual(["synthetic-resend"]);
  // A list of run ids does not outrank the persistence verdict: a value
  // that says its terminal was not written links no run, listed or not.
  expect(
    scheduledResult({
      status: "success",
      runIds: ["synthetic-unwritten"],
      terminal: { persisted: false },
    }),
  ).toEqual({ status: "failed", runIds: [], failureCode: "collection_failed" });
  expect(
    scheduledResult({ status: "success", runIds: ["synthetic-unwritten"], persistence: "conflict" })
      .runIds,
  ).toEqual([]);
});
test("a reported run id is one a terminal key can carry", () => {
  // `runs/<source>/<runId>/terminal.json` refuses `:` (keys.ts `RUN_ID`), so
  // no persisted run can have such an id; reporting one links nothing.
  expect(
    scheduledResult({ runId: "synthetic:run", status: "success", persistence: "persisted" }).runIds,
  ).toEqual([]);
  expect(
    scheduledResult({ status: "success", runIds: ["synthetic:run", "synthetic-run"] }).runIds,
  ).toEqual(["synthetic-run"]);
  expect(
    scheduledFailure(new Error("synthetic"), [
      "synthetic-card-001",
      "synthetic:card",
      "synthetic-card-001",
    ]).runIds,
  ).toEqual(["synthetic-card-001"]);
});
test("a collection with more runs than a result carries is a closed failure, never a subset", () => {
  const ids = (n: number) =>
    Array.from({ length: n }, (_, i) => `synthetic-card-${String(i + 1).padStart(3, "0")}`);
  // Exactly the cap, with repeats, is a completed collection naming each run once.
  expect(scheduledCompletion([...ids(100), ...ids(100)])).toEqual({
    status: "completed",
    runIds: ids(100),
    failureCode: null,
  });
  expect(scheduledCompletion([])).toEqual({ status: "completed", runIds: [], failureCode: null });
  // One more is `run_ids_over_limit` with the first 100 in the order persisted:
  // a completed answer would let the operation trail state a verdict for runs
  // it never looked at. Repeats and ids no terminal key carries do not count.
  expect(scheduledCompletion([...ids(100), "synthetic:card", ids(1)[0]])).toEqual({
    status: "completed",
    runIds: ids(100),
    failureCode: null,
  });
  expect(scheduledCompletion(ids(101))).toEqual({
    status: "failed",
    runIds: ids(100),
    failureCode: RUN_IDS_OVER_LIMIT,
  });
  expect(scheduledResult({ status: "success", runIds: ids(101) })).toEqual({
    status: "failed",
    runIds: ids(100),
    failureCode: RUN_IDS_OVER_LIMIT,
  });
  // A failure keeps its own code, the lease abort's included (it must stay
  // uncertain), and lists the first 100 runs it persisted.
  expect(scheduledResult({ status: "failed", runIds: ids(101) })).toEqual({
    status: "failed",
    runIds: ids(100),
    failureCode: "collection_failed",
  });
  expect(scheduledFailure(new Error("collection_lease_lost"), ids(101))).toEqual({
    status: "failed",
    runIds: ids(100),
    failureCode: "collection_lease_lost",
  });
});
test("a persistent active lease blocks provider entry; no time expiry is consulted", async () => {
  let ref: string | null = "interrupted",
    calls = 0;
  const db: ScheduleLeaseDatabase = {
    prepare(sql) {
      return {
        bind(...values) {
          return {
            async run() {
              if (sql.startsWith("INSERT")) return { meta: { changes: 0 } };
              if (sql.includes("lease_ref IS NULL")) {
                if (ref !== null) return { meta: { changes: 0 } };
                ref = String(values[0]);
                return { meta: { changes: 1 } };
              }
              if (ref === values[1]) ref = null;
              return { meta: { changes: 1 } };
            },
          };
        },
      };
    },
  };
  await expect(
    withCollectionLease({ SCHEDULE_DB: db }, "synthetic", async () => {
      calls++;
    }),
  ).rejects.toThrow("collection_busy_or_uncertain");
  expect(calls).toBe(0);
  expect(ref).toBe("interrupted");
  ref = null;
  await withCollectionLease({ SCHEDULE_DB: db }, "synthetic", async () => {
    calls++;
  });
  expect(calls).toBe(1);
  expect(ref).toBeNull();
});
test("the longest joined deferral is measured from each union's own start", () => {
  const hour = 3_600_000,
    day = 24 * hour,
    from = ms("2026-11-01T00:00:00.000Z");
  const dated = (start: number, end: number) =>
    rule({ kind: "once", from: new Date(start).toISOString(), to: new Date(end).toISOString() });
  // Two adjacent dated windows join; a later short one stays its own union.
  const joined = [
    dated(from + day, from + 4 * day),
    dated(from + 4 * day, from + 6 * day),
    dated(from + 20 * day, from + 20 * day + hour),
  ];
  expect(longestDeferral(joined, from, 92 * day, 92 * day)).toBe(5 * day);
  // A window already running at `from` counts only what remains of it.
  expect(longestDeferral([dated(from - day, from + hour)], from, 92 * day, 92 * day)).toBe(hour);
  // A cross-midnight weekly window is measured from its start, not from `from`.
  const weekly = [rule({ kind: "weekly", weekdays: [6], start: "22:00", end: "08:00" })];
  expect(longestDeferral(weekly, from, 92 * day, 92 * day)).toBe(10 * hour);
  // Windows that cover every minute never end: the answer is "more than cap".
  const endless = [
    rule({ kind: "weekly", weekdays: [0, 1, 2, 3, 4, 5, 6], start: "00:00", end: "12:00" }),
    rule({ kind: "weekly", weekdays: [0, 1, 2, 3, 4, 5, 6], start: "12:00", end: "00:00" }),
  ];
  expect(longestDeferral(endless, from, 92 * day, 7 * day)).toBeGreaterThan(7 * day);
  expect(() => afterMaintenance(from, endless)).toThrow("maintenance_unavailable");
  // Disabled and feature-only rules defer nothing.
  expect(
    longestDeferral(
      [
        { ...dated(from, from + 30 * day), enabled: false },
        { ...weekly[0]!, scope: "feature-only" },
      ],
      from,
      92 * day,
      92 * day,
    ),
  ).toBe(0);
});
test("each joined deferral is reported with its own start and end", () => {
  const hour = 3_600_000,
    day = 24 * hour,
    from = ms("2026-11-01T00:00:00.000Z");
  const dated = (start: number, end: number) =>
    rule({ kind: "once", from: new Date(start).toISOString(), to: new Date(end).toISOString() });
  // Separate unions stay separate, so a long one never hides another.
  const rules = [
    dated(from - day, from + hour),
    dated(from + day, from + 11 * day),
    dated(from + 30 * day, from + 38 * day),
    dated(from + 38 * day, from + 39 * day),
  ];
  expect(deferralUnions(rules, from, 92 * day, 92 * day)).toEqual([
    { start: from, end: from + hour },
    { start: from + day, end: from + 11 * day },
    { start: from + 30 * day, end: from + 39 * day },
  ]);
  expect(longestDeferral(rules, from, 92 * day, 92 * day)).toBe(10 * day);
  expect(deferralUnions([], from, 92 * day, 92 * day)).toEqual([]);
});
