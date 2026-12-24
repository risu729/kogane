import { DurableObject } from "cloudflare:workers";
import {
  afterMaintenance,
  nextNominal,
  type SchedulePattern,
} from "../../../packages/collection/src/schedule-model";
import { alarmClaimWrite } from "../../../packages/application/src/index.ts";
import { errorKind as alarmErrorKind } from "../../../packages/collection/src/error-kind";
import { loggedErrorName } from "../../../packages/collection/src/error-name";
import { isLeaseAbortCode } from "../../../packages/collection/src/schedule-result";
import { collectorBindingName } from "./collector-binding";
import {
  jobFor,
  readSchedule,
  maintenanceForSchedule,
  bootstrapSchedules,
  expireStaleLeases,
  retryableOccurrence,
} from "./schedule-store";
interface DispatchResult {
  status: "completed" | "failed";
  runIds: string[];
  failureCode: string | null;
}
/** The closed class of a thrown error (`packages/collection/src/error-kind.ts`). */
export { alarmErrorKind };
/**
 * One structured line per alarm decision (ADR 0085 follow-up): which job,
 * which occurrence, and what the alarm did with it. Identifiers, schedule
 * revisions, instants, durations and closed codes only.
 */
function logAlarm(record: Record<string, unknown>): void {
  try {
    console.log(JSON.stringify(record));
  } catch {
    /* Logging never changes the alarm's outcome. */
  }
}
/** Where an alarm was when it threw, so a lost bookkeeping step is named. */
type AlarmPhase = "load" | "plan" | "claim" | "dispatch" | "record";
/** The longest one turn takes: D1 answers or fails well within it. */
const TURN_LIMIT_MS = 30_000;
export class ScheduleAlarm extends DurableObject<Env> {
  private turn: Promise<unknown> = Promise.resolve();
  /**
   * Runs `reconcile` and the alarm's planning one at a time, so neither sets
   * the reservation from a job row the other has since moved. Not
   * `blockConcurrencyWhile`: when its callback throws or takes 30 seconds the
   * platform resets the object, and a D1 failure while the processor tick
   * repairs a job's reservation then stopped the collection this object was
   * awaiting (ADR 0085, third amendment of 2026-12-24). A turn that takes as
   * long fails here too, but only its caller hears of it. The action calls
   * `current` after its reads: it throws once the turn is over, so a late
   * answer sets no reservation and claims nothing.
   */
  private async inTurn<T>(action: (current: () => void) => Promise<T>): Promise<T> {
    const before = this.turn;
    let finish!: () => void;
    this.turn = new Promise<void>((resolve) => {
      finish = resolve;
    });
    await before;
    let over = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const limit = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        over = true;
        reject(new Error("schedule_turn_timeout"));
      }, TURN_LIMIT_MS);
    });
    try {
      return await Promise.race([
        action(() => {
          if (over) throw new Error("schedule_turn_timeout");
        }),
        limit,
      ]);
    } finally {
      clearTimeout(timer);
      finish();
    }
  }
  async alarmTime(): Promise<string | null> {
    const value = await this.ctx.storage.getAlarm();
    return value === null ? null : new Date(value).toISOString();
  }
  async reconcile(id: string): Promise<string | null> {
    jobFor(id);
    return this.inTurn(async (current) => {
      await this.ctx.storage.put("job", id);
      const row = await readSchedule(this.env.DB, id);
      if (!row.enabled || !row.next_nominal_at) {
        current();
        await this.ctx.storage.deleteAlarm();
        return null;
      }
      const due = afterMaintenance(
        Date.parse(row.next_nominal_at),
        await maintenanceForSchedule(this.env.DB, row),
      );
      // Don't move an overdue reservation backward across a currently active maintenance.
      const retry = row.kind === "collection" ? await retryableOccurrence(this.env.DB, id) : null;
      const actual = afterMaintenance(
        retry ? Date.now() : Math.max(due, Date.now()),
        await maintenanceForSchedule(this.env.DB, row),
      );
      current();
      await this.ctx.storage.setAlarm(actual);
      if (!retry)
        await this.env.DB.prepare(
          "UPDATE collection_schedules SET next_run_at=? WHERE id=? AND revision=? AND next_nominal_at=?",
        )
          .bind(new Date(actual).toISOString(), id, row.revision, row.next_nominal_at)
          .run();
      return new Date(actual).toISOString();
    });
  }
  override async alarm(): Promise<void> {
    const trace: { jobId: string | null; occurrenceId: string | null; phase: AlarmPhase } = {
      jobId: null,
      occurrenceId: null,
      phase: "load",
    };
    try {
      await this.performAlarm(trace);
    } catch (error) {
      // Logged first: an object being reset can refuse the re-arm below.
      // The log never stands between the failure and the re-arm.
      try {
        console.error(
          JSON.stringify({
            event: "schedule_bookkeeping_retry",
            code: "scheduling_unavailable",
            jobId: trace.jobId,
            occurrenceId: trace.occurrenceId,
            phase: trace.phase,
            errorName: loggedErrorName(error),
            errorKind: alarmErrorKind(error),
          }),
        );
      } catch {
        /* Logging never changes the alarm's outcome. */
      }
      // D1 or dispatch bookkeeping can be unavailable longer than native
      // alarm retries. Re-arm recovery explicitly; the persisted occurrence
      // claim and next nominal prevent a repeated provider submission.
      await this.ctx.storage.setAlarm(Date.now() + 60_000);
    }
  }
  private async performAlarm(trace: {
    jobId: string | null;
    occurrenceId: string | null;
    phase: AlarmPhase;
  }): Promise<void> {
    const id = await this.ctx.storage.get<string>("job");
    if (!id) {
      logAlarm({ event: "schedule_alarm", outcome: "no_job" });
      return;
    }
    trace.jobId = id;
    const pending = await this.inTurn(async (current) => {
      const row = await readSchedule(this.env.DB, id);
      trace.phase = "plan";
      if (!row.enabled || !row.next_nominal_at) {
        current();
        await this.ctx.storage.deleteAlarm();
        logAlarm({ event: "schedule_alarm", jobId: id, outcome: "disabled" });
        return null;
      }
      const rules = await maintenanceForSchedule(this.env.DB, row),
        now = Date.now();
      const due = afterMaintenance(
        Math.max(Date.parse(row.next_run_at ?? row.next_nominal_at), now),
        rules,
      );
      const retry = row.kind === "collection" ? await retryableOccurrence(this.env.DB, id) : null;
      current();
      if (retry) {
        const retryDue = afterMaintenance(now, rules);
        // Retain the next normal alarm even if this retry stops at any await.
        await this.ctx.storage.setAlarm(retryDue > now ? Math.min(due, retryDue) : due);
        if (retryDue > now) return null;
        const attemptRef = crypto.randomUUID();
        trace.phase = "claim";
        trace.occurrenceId = retry.id;
        // Fence settings/reservation changes made while the alarm write awaited.
        // A lost fence consumes none of this occurrence's single retry.
        const claimed = await this.env.DB.prepare(`UPDATE collection_schedule_occurrences
          SET status='started',failure_code=NULL,finished_at=NULL,retry_claimed_at=?,attempt_ref=?
          WHERE id=? AND status='not_dispatched' AND retry_claimed_at IS NULL
            AND dispatch_protocol=1 AND dispatched_at IS NULL
            AND EXISTS(SELECT 1 FROM collection_schedules s
              WHERE s.id=? AND s.enabled=1 AND s.revision=? AND s.next_nominal_at=?)`)
          .bind(
            new Date(now).toISOString(),
            attemptRef,
            retry.id,
            id,
            row.revision,
            row.next_nominal_at,
          )
          .run();
        if (claimed.meta.changes !== 1) return null;
        // The fence above bound `row.revision`, and the UPDATE changed the row
        // only if the stored revision still equalled it, so this is the
        // revision the retry was fenced on. A log line, not an audit record.
        logAlarm({
          event: "schedule_alarm",
          jobId: id,
          occurrenceId: retry.id,
          outcome: "retry_claimed",
          scheduleRevision: row.revision,
        });
        return {
          job: jobFor(id),
          nominal: Date.parse(retry.nominal_at),
          occurrenceId: retry.id,
          attemptRef,
        };
      }
      if (due > now) {
        await this.ctx.storage.setAlarm(due);
        await this.env.DB.prepare(
          "UPDATE collection_schedules SET next_run_at=? WHERE id=? AND revision=? AND next_nominal_at=?",
        )
          .bind(new Date(due).toISOString(), id, row.revision, row.next_nominal_at)
          .run();
        logAlarm({
          event: "schedule_alarm",
          jobId: id,
          outcome: "deferred",
          nominalAt: row.next_nominal_at,
          runAt: row.next_run_at,
          dueAt: new Date(due).toISOString(),
        });
        return null;
      }
      const nominal = Date.parse(row.next_nominal_at);
      if (nominal > now) {
        await this.ctx.storage.setAlarm(nominal);
        logAlarm({
          event: "schedule_alarm",
          jobId: id,
          outcome: "early",
          nominalAt: row.next_nominal_at,
        });
        return null;
      }
      const next = nextNominal(JSON.parse(row.pattern_json) as SchedulePattern, row.timezone, now),
        nextDue = afterMaintenance(next, rules);
      // Reserve the next occurrence BEFORE claiming or contacting the provider.
      await this.ctx.storage.setAlarm(nextDue);
      const occurrenceId = `scheduled:${id}:${nominal}`;
      trace.occurrenceId = occurrenceId;
      trace.phase = "claim";
      const job = jobFor(id);
      const claimedAt = new Date(now).toISOString();
      const attemptRef = crypto.randomUUID();
      // A collection occurrence's claim carries its audit record as the last
      // statement of the claim batch, joined to the occurrence row it wrote
      // (ADR 0064, plan slice S7). The processor tick and keepalive record none.
      const audit =
        job.kind === "collection"
          ? alarmClaimWrite(
              {
                jobId: id,
                source: job.source,
                occurrenceId,
                scheduleRevision: row.revision,
                claimedAt,
              },
              crypto.randomUUID(),
            )
          : null;
      // An occurrence already claimed is skipped and answered `claim_conflict`
      // below: its id, or its (schedule_id, nominal_at) under another id. Those
      // are the table's two keys, so each has its own clause (SQLite 3.35+, as
      // D1 runs it). Any other refusal (a CHECK or NOT NULL failure) raises,
      // rolls back the batch, schedule move included, and the alarm retries
      // in a minute (`schedule_bookkeeping_retry`); `OR IGNORE` skipped such a
      // row, moved the schedule past its nominal and logged `claim_conflict`.
      const results = await this.env.DB.batch([
        this.env.DB.prepare(`INSERT INTO collection_schedule_occurrences(id,schedule_id,nominal_at,started_at,status,dispatch_protocol,attempt_ref)
          SELECT ?,id,next_nominal_at,?,'started',1,? FROM collection_schedules WHERE id=? AND revision=? AND enabled=1 AND next_nominal_at=?
          ON CONFLICT(id) DO NOTHING ON CONFLICT(schedule_id,nominal_at) DO NOTHING`).bind(
          occurrenceId,
          claimedAt,
          attemptRef,
          id,
          row.revision,
          row.next_nominal_at,
        ),
        this.env.DB.prepare(
          "UPDATE collection_schedules SET next_nominal_at=?,next_run_at=? WHERE id=? AND revision=? AND next_nominal_at=?",
        ).bind(
          new Date(next).toISOString(),
          new Date(nextDue).toISOString(),
          id,
          row.revision,
          row.next_nominal_at,
        ),
        ...(audit ? [this.env.DB.prepare(audit.sql).bind(...audit.binds)] : []),
      ]);
      if (results[0]?.meta.changes !== 1) {
        logAlarm({
          event: "schedule_alarm",
          jobId: id,
          occurrenceId,
          outcome: "claim_conflict",
          scheduleRevision: row.revision,
        });
        return null;
      }
      logAlarm({
        event: "schedule_alarm",
        jobId: id,
        occurrenceId,
        outcome: "claimed",
        nominalAt: row.next_nominal_at,
        lagMs: now - nominal,
        claimMs: Date.now() - now,
        nextDueAt: new Date(nextDue).toISOString(),
      });
      return { job: jobFor(id), nominal, occurrenceId, attemptRef };
    });
    if (!pending) return;
    trace.phase = "dispatch";
    // This durable compare-and-set must COMPLETE before any collector RPC.
    // A delayed original attempt loses to abandonment/retry ownership, and a
    // duplicate handler loses to the first marker. A lost D1 answer is safe:
    // no RPC starts, and a present marker conservatively remains uncertain.
    const marked = await this.env.DB.prepare(`UPDATE collection_schedule_occurrences
      SET dispatched_at=? WHERE id=? AND status='started' AND dispatch_protocol=1
        AND attempt_ref=? AND dispatched_at IS NULL`)
      .bind(new Date().toISOString(), pending.occurrenceId, pending.attemptRef)
      .run();
    if (marked.meta.changes !== 1) return;
    const dispatchStarted = Date.now();
    // Written before the call, so a log that has this line and no result
    // below shows the alarm stopped while the collector call was open.
    logAlarm({
      event: "schedule_dispatch_start",
      jobId: id,
      occurrenceId: pending.occurrenceId,
      target: pending.job.kind === "processor" ? "processor" : pending.job.workspace,
    });
    let result: DispatchResult;
    let thrown: unknown = null;
    try {
      if (pending.job.kind === "processor") {
        // The idempotent processor also repairs reservations whose configuration
        // was saved while another object's RPC was unavailable.
        await this.ctx.exports.ScheduledPipeline.runTick();
        // Only this alarm frees silent leases: each release is recorded with
        // `alarm:processor-tick` as its principal (ADR 0085). It runs before
        // the reservation repair, so a failing reconcile cannot keep a silent
        // lease held.
        await expireStaleLeases(this.env.DB);
        await bootstrapSchedules(this.env);
        result = { status: "completed", runIds: [], failureCode: null };
      } else {
        const binding = collectorBindingName(pending.job.workspace!) as keyof Env;
        const target = this.env[binding] as unknown as {
          runScheduled(cron: string, time: number): Promise<DispatchResult>;
        };
        result = await target.runScheduled(pending.job.cron!, pending.nominal);
      }
    } catch (error) {
      thrown = error;
      result = { status: "failed", runIds: [], failureCode: "dispatch_uncertain" };
    }
    logAlarm({
      event: "schedule_dispatch_result",
      jobId: id,
      occurrenceId: pending.occurrenceId,
      status: result.status,
      failureCode: result.failureCode,
      runCount: Array.isArray(result.runIds) ? result.runIds.length : 0,
      durationMs: Date.now() - dispatchStarted,
      ...(thrown === null
        ? {}
        : { errorName: loggedErrorName(thrown), errorKind: alarmErrorKind(thrown) }),
    });
    trace.phase = "record";
    // Never throw a provider uncertainty back into an automatic login retry.
    await this.env.DB.prepare(
      "UPDATE collection_schedule_occurrences SET status=?,run_ids_json=?,failure_code=?,finished_at=? WHERE id=? AND status='started' AND attempt_ref=?",
    )
      .bind(
        // A lost dispatch answer, or a holder that stopped itself after it may
        // have contacted the provider (ADR 0085): uncertain, never replayed.
        result.failureCode === "dispatch_uncertain" || isLeaseAbortCode(result.failureCode)
          ? "uncertain"
          : result.status,
        JSON.stringify(result.runIds),
        result.failureCode,
        new Date().toISOString(),
        pending.occurrenceId,
        pending.attemptRef,
      )
      .run();
  }
}
