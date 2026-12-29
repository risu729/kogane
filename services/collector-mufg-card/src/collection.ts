import type { LoginReadCode } from "../../../packages/collection/src/recludat-login";
import type { UsageCheckResult } from "../../../packages/collection/src/usage-check";
import {
  readMufgCardDetail,
  readMufgCardOverview,
  type MufgCardMonthState,
} from "../../../packages/domain/src/mufg-card";
import type { Connection } from "./connections";
import { refusedParts } from "./refusal";

export type Failure =
  | LoginReadCode
  | "configuration-invalid"
  | "browser-unavailable"
  | "login-form-unsupported"
  | "login-rejected"
  | "login-unconfirmed"
  | "verification-required"
  | "access-refused"
  | "navigation-failed"
  | "inquiry-unsupported"
  | "total-mismatch"
  | "run-deadline"
  | "login-unassigned"
  | "not-attempted";

export type Captured = { body: string } | { error: Failure };

export class MufgCardFailure extends Error {
  constructor(readonly code: Failure) {
    super(code);
  }
}

/** How many confirmed months a scheduled run reads. A month does not change
 * once its bill is confirmed; the second one covers a day that failed. */
const SCHEDULED_MONTHS = 2;
const RUN_MS = 9 * 60_000;

/** What the page functions return; nothing in it is trusted. */
export interface OverviewPage {
  view: Record<string, unknown>;
  revolving: UsageCheckResult;
}
export interface MonthList {
  /** The months after the newest confirmed bill; one was seen. */
  unconfirmed: string[];
  /** Newest first. */
  confirmed: string[];
}
export type MonthPage =
  | { state: "empty" }
  | {
      state: "bill";
      view: Record<string, unknown>;
      /** `当月ご請求額` without its separators, with `-` when it is below zero. */
      total: string;
      otherMethods: UsageCheckResult;
    };

/** Why a page was not understood, in closed words. */
export interface Detail {
  code: Failure;
  /** The part of the page a page function did not find as expected. */
  part?: string;
  /** The parts of a view its reader refuses. */
  refused?: Record<string, number>;
}

export interface MemberSession {
  signIn(): Promise<void>;
  overview(): Promise<OverviewPage>;
  /** Opens the confirmed bill from the overview and reads its month selector. */
  months(): Promise<MonthList>;
  confirmed(month: string): Promise<MonthPage>;
  unconfirmed(month: string): Promise<MonthPage>;
  /** Logs the structure of the page that is open, after its content was read
   * and then refused. Never throws. */
  describe(at: string, detail: Detail): Promise<void>;
  close(): Promise<void>;
}

export interface CardChecks {
  otherMethods: UsageCheckResult;
  revolving: UsageCheckResult;
  /** Whether a month a daily run reads has use that no reader takes. */
  unread: UsageCheckResult;
}
export interface MonthResult {
  month: string;
  result: Captured;
}
export interface CardResult {
  card: string;
  overview: Captured;
  /** Bills by payment month. A month the page says has no bill is not listed. */
  months: MonthResult[];
  /** The same for the months whose bill is not confirmed yet. */
  unconfirmed: MonthResult[];
  /** Why the month list could not be read, when the overview could. */
  listError?: Failure;
  checks: CardChecks;
}
export interface Collection {
  card: CardResult;
  closeFailed: boolean;
}

/** Serializes only what the parser's reader accepts, in one key order. */
export function captureOverview(card: string, view: Record<string, unknown>): string {
  const { heading, section, headers, bills, points } = view;
  const value = { card, heading, section, headers, bills, points };
  readMufgCardOverview(value);
  return JSON.stringify(value);
}

export function captureMonth(
  state: MufgCardMonthState,
  card: string,
  month: string,
  view: Record<string, unknown>,
  total?: string,
): string {
  const { heading, payment, section, headers, rows } = view;
  const value = { card, heading, payment, section, headers, rows };
  const detail = readMufgCardDetail(value, state);
  if (detail.scheduledOn.slice(0, 7) !== month) throw new MufgCardFailure("inquiry-unsupported");
  // A line the page did not show, or showed in a place not read here, would be
  // missing from a month that looks complete.
  if (
    total !== undefined &&
    detail.rows.reduce((sum, row) => sum + BigInt(row.amount), 0n).toString() !== total
  )
    throw new MufgCardFailure("total-mismatch");
  return JSON.stringify(value);
}

function code(error: unknown, fallback: Failure): Failure {
  return error instanceof MufgCardFailure ? error.code : fallback;
}

async function readCard(
  connection: Connection,
  session: MemberSession,
  everyMonth: boolean,
  proceed: () => void,
): Promise<CardResult> {
  const { card } = connection;
  proceed();
  await session.signIn();
  const result = failedCard(card, "not-attempted");
  const { checks } = result;
  /** Keeps what was read when a later page fails. */
  const attempt = async <T>(
    fallback: Failure,
    task: () => Promise<T>,
  ): Promise<{ value: T } | { error: Failure }> => {
    try {
      proceed();
      return { value: await task() };
    } catch (error) {
      return { error: code(error, fallback) };
    }
  };

  const overview = await attempt("navigation-failed", () => session.overview());
  if ("error" in overview) {
    result.overview = { error: overview.error };
    return result;
  }
  checks.revolving = overview.value.revolving;
  const body = await attempt("inquiry-unsupported", async () =>
    captureOverview(card, overview.value.view),
  );
  if ("error" in body)
    await session.describe("overview-refused", {
      code: body.error,
      refused: refusedParts(overview.value.view),
    });
  result.overview = "error" in body ? { error: body.error } : { body: body.value };

  const list = await attempt("navigation-failed", () => session.months());
  if ("error" in list) return { ...result, listError: list.error };
  const months = everyMonth
    ? list.value.confirmed
    : list.value.confirmed.slice(0, SCHEDULED_MONTHS);
  const pages = [
    ...months.map((month) => ({ state: "confirmed" as const, month, into: result.months })),
    // After the bills, so that a failure here leaves them alone.
    ...list.value.unconfirmed.map((month) => ({
      state: "unconfirmed" as const,
      month,
      into: result.unconfirmed,
    })),
  ];
  let lost = false;
  for (const { state, month, into } of pages) {
    if (lost) {
      into.push({ month, result: { error: "not-attempted" } });
      continue;
    }
    const page = await attempt("navigation-failed", () => session[state](month));
    if ("error" in page) {
      into.push({ month, result: { error: page.error } });
      // The next month opens from this page, which is not the expected one.
      lost = page.error !== "inquiry-unsupported";
      continue;
    }
    const value = page.value;
    // The newest bill answers for today; an older one is history.
    if (state === "confirmed" && month === months[0])
      checks.otherMethods = value.state === "empty" ? "unused" : value.otherMethods;
    if (value.state === "empty") continue;
    const captured = await attempt("inquiry-unsupported", async () =>
      captureMonth(state, card, month, value.view, value.total),
    );
    if ("error" in captured)
      await session.describe(state === "confirmed" ? "month-refused" : "unconfirmed-refused", {
        code: captured.error,
        refused: refusedParts(value.view, state),
      });
    into.push({
      month,
      result: "error" in captured ? { error: captured.error } : { body: captured.value },
    });
  }
  // Every list seen has an open month. One without could hide its lines.
  if (list.value.unconfirmed.length)
    checks.unread = unreadUse(result, months.slice(0, SCHEDULED_MONTHS));
  return result;
}

/** A failed unit alone does not show in the status view: a page whose content
 * is refused has use that is not stored. An older bill does not count, because
 * only a requested run opens it and the next daily run would take it back. */
function unreadUse(card: CardResult, daily: string[]): UsageCheckResult {
  const errors = [
    ...card.months.filter(({ month }) => daily.includes(month)),
    ...card.unconfirmed,
  ].flatMap(({ result }) => ("error" in result ? [result.error] : []));
  if (errors.some((error) => error === "inquiry-unsupported" || error === "total-mismatch"))
    return "in_use";
  return errors.length ? "unreadable" : "unused";
}

function failedCard(card: string, error: Failure): CardResult {
  return {
    card,
    overview: { error },
    months: [],
    unconfirmed: [],
    checks: { otherMethods: "unreadable", revolving: "unreadable", unread: "unreadable" },
  };
}

/** One sign-in, nothing retried. */
export async function collect(
  startedAt: string,
  connection: Connection,
  launch: (connection: Connection) => Promise<MemberSession>,
  everyMonth: boolean,
  now: () => number = Date.now,
  signal?: AbortSignal,
): Promise<Collection> {
  const deadline = Date.parse(startedAt) + RUN_MS;
  const proceed = () => {
    signal?.throwIfAborted();
    if (now() >= deadline) throw new MufgCardFailure("run-deadline");
  };
  let closeFailed = false;
  let session: MemberSession | undefined;
  let card: CardResult;
  try {
    proceed();
    session = await launch(connection);
    card = await readCard(connection, session, everyMonth, proceed);
  } catch (error) {
    signal?.throwIfAborted();
    card = failedCard(connection.card, code(error, "login-unconfirmed"));
  } finally {
    if (session) {
      try {
        await session.close();
      } catch {
        closeFailed = true;
      }
    }
  }
  signal?.throwIfAborted();
  return { card, closeFailed };
}
