import type { LoginReadCode } from "../../../packages/collection/src/recludat-login";
import type { UsageCheckResult } from "../../../packages/collection/src/usage-check";
import { readMufgCardDetail, readMufgCardOverview } from "../../../packages/domain/src/mufg-card";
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
  | "on-hold"
  | "not-attempted";

export type Captured = { body: string } | { error: Failure };

export class MufgCardFailure extends Error {
  constructor(readonly code: Failure) {
    super(code);
  }
}

/** Codes after which no other login is tried. The others say something about
 * one login only: the provider refused it, or one of its pages is new. */
const STOP: ReadonlySet<Failure> = new Set([
  "browser-unavailable",
  "login-form-unsupported",
  "login-unconfirmed",
  "verification-required",
  "access-refused",
  "run-deadline",
]);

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
  unconfirmed(month: string): Promise<UsageCheckResult>;
  /** Logs the structure of the page that is open, after its content was read
   * and then refused. Never throws. */
  describe(at: string, detail: Detail): Promise<void>;
  close(): Promise<void>;
}

export interface CardChecks {
  otherMethods: UsageCheckResult;
  revolving: UsageCheckResult;
  unconfirmed: UsageCheckResult;
}
export interface CardResult {
  card: string;
  overview: Captured;
  /** Bills by payment month. A month the page says has no bill is not listed. */
  months: { month: string; result: Captured }[];
  /** Why the month list could not be read, when the overview could. */
  listError?: Failure;
  /** Why the unconfirmed month could not be read. No unit fails for it, but a
   * challenge or a cut connection there still ends the run. */
  checkError?: Failure;
  checks: CardChecks;
}
export interface Collection {
  cards: CardResult[];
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
  card: string,
  month: string,
  view: Record<string, unknown>,
  total?: string,
): string {
  const { heading, payment, section, headers, rows } = view;
  const value = { card, heading, payment, section, headers, rows };
  const detail = readMufgCardDetail(value);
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
  const checks: CardChecks = {
    otherMethods: "unreadable",
    revolving: "unreadable",
    unconfirmed: "unreadable",
  };
  const result: CardResult = { card, overview: { error: "not-attempted" }, months: [], checks };
  /** Keeps what was read when a later page fails. A challenge, a
   * cut connection or the deadline still ends the whole run, but only after this
   * card is recorded. */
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
  for (const [index, month] of months.entries()) {
    const page = await attempt("navigation-failed", () => session.confirmed(month));
    if ("error" in page) {
      result.months.push({ month, result: { error: page.error } });
      // The next month opens from this page, which is not the expected one.
      if (page.error !== "inquiry-unsupported") {
        for (const rest of months.slice(index + 1))
          result.months.push({ month: rest, result: { error: "not-attempted" } });
        return result;
      }
      continue;
    }
    const value = page.value;
    // The newest bill answers for today; an older one is history.
    if (index === 0) checks.otherMethods = value.state === "empty" ? "unused" : value.otherMethods;
    if (value.state === "empty") continue;
    const captured = await attempt("inquiry-unsupported", async () =>
      captureMonth(card, month, value.view, value.total),
    );
    if ("error" in captured)
      await session.describe("month-refused", {
        code: captured.error,
        refused: refusedParts(value.view),
      });
    result.months.push({
      month,
      result: "error" in captured ? { error: captured.error } : { body: captured.value },
    });
  }
  const unconfirmed = await attempt("navigation-failed", async () => {
    const answers: UsageCheckResult[] = [];
    for (const month of list.value.unconfirmed) answers.push(await session.unconfirmed(month));
    return answers;
  });
  if ("value" in unconfirmed) {
    const answers = unconfirmed.value;
    checks.unconfirmed = answers.includes("in_use")
      ? "in_use"
      : answers.length > 0 && answers.every((answer) => answer === "unused")
        ? "unused"
        : "unreadable";
  } else result.checkError = unconfirmed.error;
  return result;
}

function failedCard(card: string, error: Failure): CardResult {
  return {
    card,
    overview: { error },
    months: [],
    checks: { otherMethods: "unreadable", revolving: "unreadable", unconfirmed: "unreadable" },
  };
}

function stops(result: CardResult): boolean {
  return [result.overview, ...result.months.map((entry) => entry.result)]
    .flatMap((entry) => ("error" in entry ? [entry.error] : []))
    .concat(result.listError ?? [], result.checkError ?? [])
    .some((error) => STOP.has(error));
}

/** One sign-in per login, one login after the other, nothing retried. */
export async function collect(
  startedAt: string,
  connections: readonly Connection[],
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
  const cards: CardResult[] = [];
  let closeFailed = false;
  let stopped = false;
  for (const connection of connections) {
    if (connection.held || stopped) {
      cards.push(failedCard(connection.card, connection.held ? "on-hold" : "not-attempted"));
      continue;
    }
    let session: MemberSession | undefined;
    let result: CardResult;
    try {
      proceed();
      session = await launch(connection);
      result = await readCard(connection, session, everyMonth, proceed);
    } catch (error) {
      signal?.throwIfAborted();
      result = failedCard(connection.card, code(error, "login-unconfirmed"));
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
    cards.push(result);
    stopped = stops(result);
  }
  return { cards, closeFailed };
}
