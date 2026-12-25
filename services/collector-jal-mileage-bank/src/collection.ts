import type { LoginReadCode } from "../../../packages/collection/src/recludat-login";
import { splitActivity } from "./activity";
import { JMB_MILEAGE_MAX_BYTES, readJmbMileageBalance } from "../../../packages/domain/src/jmb";

/** The codes a run can fail with (README.md). */
export type Failure =
  | LoginReadCode
  | "browser-unavailable"
  | "login-form-unsupported"
  | "login-rejected"
  | "login-unconfirmed"
  | "verification-required"
  | "detail-unsupported"
  | "activity-unsupported"
  | "activity-unavailable"
  | "run-failed"
  | "run-deadline";

/** Whether the page still says that no mile expires. `unread` means that it
 * shows something else, which no reader turns into an expiry yet. */
export type ExpiryDisplay = ReturnType<typeof readJmbMileageBalance>["expiryDisplay"];

export type Result = { body: string; expiryDisplay: ExpiryDisplay } | { error: Failure };
export type MonthResult = { month: string } & ({ body: string } | { error: Failure });

export class JmbFailure extends Error {
  constructor(readonly code: Failure) {
    super(code);
  }
}

/** The page's own answer is not trusted. Serialize only what the parser's
 * reader accepts, in one fixed key order. */
export function capture(value: unknown): { body: string; expiryDisplay: ExpiryDisplay } {
  let expiryDisplay: ExpiryDisplay;
  try {
    ({ expiryDisplay } = readJmbMileageBalance(value));
  } catch {
    throw new JmbFailure("detail-unsupported");
  }
  // The reader accepts exactly these keys, so nothing else passes.
  const { page, title, balance, expiry } = value as {
    page: string;
    title: string;
    balance: string[];
    expiry: { lines: string[]; buckets: string[][] };
  };
  const body = JSON.stringify({
    page,
    title,
    balance,
    expiry: { lines: expiry.lines, buckets: expiry.buckets },
  });
  // The parser refuses more.
  if (new TextEncoder().encode(body).length > JMB_MILEAGE_MAX_BYTES)
    throw new JmbFailure("detail-unsupported");
  return { body, expiryDisplay };
}

export interface MemberSession {
  signIn(): Promise<void>;
  read(): Promise<unknown>;
  /** The activity table as the page opened, or of the whole period it offers. */
  readActivity(whole: boolean): Promise<unknown>;
  close(): Promise<void>;
}

export interface Collection {
  result: Result;
  /** One for each month the run asked for. */
  activity: MonthResult[];
  closeFailed: boolean;
}

/** One sign-in and one page. A run that asks for `whole` has the page show its
 * activity once more, for the whole period. Nothing is retried, and neither the
 * balance nor the activity depends on the other. */
export async function collect(
  startedAt: string,
  asked: { months: readonly string[]; whole: boolean },
  /** `proceed` throws once the lease or the time is lost; call it right before the submit too. */
  launch: (proceed: () => void) => Promise<MemberSession>,
  now: () => number = Date.now,
  signal?: AbortSignal,
): Promise<Collection> {
  const deadline = Date.parse(startedAt) + 150_000;
  const proceed = () => {
    signal?.throwIfAborted();
    if (now() >= deadline) throw new JmbFailure("run-deadline");
  };
  const reason = (error: unknown, other: Failure): Failure => {
    signal?.throwIfAborted();
    return error instanceof JmbFailure ? error.code : other;
  };
  let session: MemberSession | undefined;
  let result: Result;
  const bodies = new Map<string, string>();
  // Why a month is missing. A page can also simply not reach back to it.
  let missing: Failure = "activity-unavailable";
  let closeFailed = false;
  try {
    proceed();
    session = await launch(proceed);
    proceed();
    await session.signIn();
    proceed();
    try {
      result = capture(await session.read());
    } catch (error) {
      result = { error: reason(error, "run-failed") };
    }
    for (const whole of asked.whole ? [false, true] : [false]) {
      try {
        proceed();
        const shown = splitActivity(await session.readActivity(whole));
        for (const [month, body] of shown) bodies.set(month, body);
        missing = "activity-unavailable";
      } catch (error) {
        missing = reason(error, "activity-unsupported");
      }
    }
  } catch (error) {
    missing = reason(error, "run-failed");
    result = { error: missing };
  } finally {
    if (session) {
      try {
        await session.close();
      } catch {
        closeFailed = true;
      }
    }
  }
  const activity = asked.months.map((month): MonthResult => {
    const body = bodies.get(month);
    return body === undefined ? { month, error: missing } : { month, body };
  });
  return { result, activity, closeFailed };
}
