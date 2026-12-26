import type { LoginReadCode } from "../../../packages/collection/src/recludat-login";
import { isRecord } from "../../../packages/domain/src/guards";
import {
  readSumishinSbiActivity,
  readSumishinSbiBalance,
  SUMISHIN_SBI_ACTIVITY_SCHEMA,
  SUMISHIN_SBI_BALANCE_SCHEMA,
  SUMISHIN_SBI_MAX_BYTES,
} from "../../../packages/domain/src/sumishin-sbi-bank";

/** The codes a run can fail with (README.md). */
export type Failure =
  | LoginReadCode
  | "browser-unavailable"
  | "cookies-missing"
  | "cookies-unreadable"
  | "login-form-unsupported"
  | "login-unconfirmed"
  | "passkey-unavailable"
  | "verification-required"
  | "balance-unavailable"
  | "balance-unsupported"
  | "activity-unavailable"
  | "activity-unsupported"
  | "points-unavailable"
  | "points-unsupported"
  | "run-failed"
  | "run-deadline";

export class SbiBankFailure extends Error {
  constructor(readonly code: Failure) {
    super(code);
  }
}

/** The bank keeps the current month and the twelve before it on the page. */
const OFFERED_MONTHS = 13;
/** A scheduled run reads two past months again, so that some failed runs around
 * the end of a month lose no row. */
const RECENT_MONTHS = 3;

/** The months in Japan a run asks for, the current one first. */
export function requestedMonths(startedAt: string, everyMonth: boolean): string[] {
  const time = Date.parse(startedAt);
  if (!Number.isFinite(time)) throw new Error("invalid-start");
  const japan = new Date(time + 9 * 60 * 60 * 1000);
  return Array.from({ length: everyMonth ? OFFERED_MONTHS : RECENT_MONTHS }, (_, back) =>
    new Date(Date.UTC(japan.getUTCFullYear(), japan.getUTCMonth() - back, 1))
      .toISOString()
      .slice(0, 7),
  );
}

/** One answer the page received, and the query it asked with. */
export interface Answer {
  query: Record<string, string>;
  body: unknown;
}

const CUSTOMER_NUMBER = "customerNumber";

/** The answer's `params` without the customer number, at whatever depth. An
 * answer that also has it under another name or inside a text is refused. */
function paramsOf(body: unknown): Record<string, unknown> {
  if (!isRecord(body) || !isRecord(body.params)) throw new Error("no-params");
  const numbers = new Set<string>();
  const text = JSON.stringify(body.params, (key, value: unknown) => {
    if (key !== CUSTOMER_NUMBER) return value;
    if (typeof value === "string" && value.length >= 6) numbers.add(value);
    return undefined;
  });
  if ([...numbers].some((number) => text.includes(number))) throw new Error("customer-number");
  return JSON.parse(text) as Record<string, unknown>;
}

function serialize(value: unknown): string {
  const body = JSON.stringify(value);
  if (new TextEncoder().encode(body).length > SUMISHIN_SBI_MAX_BYTES) throw new Error("too-large");
  return body;
}

function supported<T>(code: Failure, task: () => T): T {
  try {
    return task();
  } catch {
    throw new SbiBankFailure(code);
  }
}

/** Each capture is stored only when the parser's own reader accepts it. */
export const captureBalance = ({ body }: Answer) =>
  supported("balance-unsupported", () => {
    const value = { schema: SUMISHIN_SBI_BALANCE_SCHEMA, params: paramsOf(body) };
    return { body: serialize(value), unread: readSumishinSbiBalance(value).unread };
  });

export const captureMonth = ({ query, body }: Answer, month: string) =>
  supported("activity-unsupported", () => {
    const { acctBusPdCode, crncyCode, dspYearMonth, scStartKey } = query;
    const value = {
      schema: SUMISHIN_SBI_ACTIVITY_SCHEMA,
      request: { acctBusPdCode, crncyCode, dspYearMonth, scStartKey },
      params: paramsOf(body),
    };
    readSumishinSbiActivity(value, month);
    return serialize(value);
  });

/** No parser reads the points yet, so only the total is required. */
export const capturePoints = ({ body }: Answer) =>
  supported("points-unsupported", () => {
    const params = paramsOf(body);
    if (!Object.hasOwn(params, "totalPoint")) throw new Error("no-total");
    return serialize({ schema: "sumishin-sbi-bank-points-v1", params });
  });

export interface MemberSession {
  /** Resolves on the home page with the time the owner's check took, in ms. */
  signIn(): Promise<number>;
  balance(): Promise<Answer>;
  /** The statement of each month, in the order given. The current month comes first. */
  months(wanted: readonly string[]): AsyncIterable<{ month: string; answer: Answer }>;
  points(): Promise<Answer>;
  close(): Promise<void>;
}

export type Result = { body: string } | { error: Failure };

export interface Collection {
  balance: Result;
  /** One for each month the run asked for. */
  activity: ({ month: string } & Result)[];
  points: Result;
  /** Where the balance page lists products no parser reads; null when it was not read. */
  unread: string[] | null;
  closeFailed: boolean;
}

/** One sign-in, then the three pages one after another. Nothing is retried, and
 * no page depends on another one. */
export async function collect(
  startedAt: string,
  months: readonly string[],
  /** `proceed` throws once the lease or the time is lost; call it right before the submit too. */
  launch: (proceed: () => void) => Promise<MemberSession>,
  now: () => number = Date.now,
  signal?: AbortSignal,
): Promise<Collection> {
  let deadline = Date.parse(startedAt) + 240_000;
  const proceed = () => {
    signal?.throwIfAborted();
    if (now() >= deadline) throw new SbiBankFailure("run-deadline");
  };
  const reason = (error: unknown): Failure => {
    signal?.throwIfAborted();
    return error instanceof SbiBankFailure ? error.code : "run-failed";
  };
  const attempt = async (task: () => Promise<string>): Promise<Result> => {
    try {
      proceed();
      return { body: await task() };
    } catch (error) {
      return { error: reason(error) };
    }
  };
  const bodies = new Map<string, Result>();
  let session: MemberSession | undefined;
  let unread: string[] | null = null;
  let closeFailed = false;
  let balance: Result;
  let points: Result;
  // Why a month is missing that has no result of its own.
  let missing: Failure = "activity-unavailable";
  try {
    proceed();
    session = await launch(proceed);
    proceed();
    deadline += await session.signIn();
    const member = session;
    balance = await attempt(async () => {
      const captured = captureBalance(await member.balance());
      unread = captured.unread;
      return captured.body;
    });
    try {
      proceed();
      for await (const { month, answer } of member.months(months)) {
        bodies.set(month, await attempt(async () => captureMonth(answer, month)));
        proceed();
      }
    } catch (error) {
      missing = reason(error);
    }
    points = await attempt(async () => capturePoints(await member.points()));
  } catch (error) {
    missing = reason(error);
    balance = points = { error: missing };
  } finally {
    if (session) {
      try {
        await session.close();
      } catch {
        closeFailed = true;
      }
    }
  }
  const activity = months.map((month) => ({
    month,
    ...(bodies.get(month) ?? { error: missing }),
  }));
  return { balance, activity, points, unread, closeFailed };
}
