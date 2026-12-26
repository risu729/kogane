import type { LoginReadCode } from "../../../packages/collection/src/recludat-login";
import { readWesterPointsBalance } from "../../../packages/domain/src/wester";
import { captureMonth } from "./history";

/** The codes a run can fail with, besides those of the login read. `unknown-section` and `limited-points` say
 * that the member page shows something this collector does not read yet, for
 * example a first campaign or top-up-only point (docs/sources/wester.md). */
export const FAILURES = [
  "browser-unavailable",
  "login-form-unsupported",
  "login-not-submitted",
  "login-unconfirmed",
  "verification-required",
  "navigation-failed",
  "unknown-section",
  "limited-points",
  "inquiry-unsupported",
  "history-unsupported",
  "history-paged",
  "history-unavailable",
  "run-deadline",
] as const;
export type Failure = LoginReadCode | (typeof FAILURES)[number];

export type Result = { body: string } | { error: Failure };
export type MonthResult = { month: string } & Result;

export class WesterFailure extends Error {
  constructor(readonly code: Failure) {
    super(code);
  }
}

/** The page's own answer is not trusted. Serialize only what the parser's
 * reader accepts, in one fixed key order. */
export function capture(value: unknown): string {
  try {
    readWesterPointsBalance(value);
  } catch {
    throw new WesterFailure("inquiry-unsupported");
  }
  // The reader accepts exactly these keys and strings, so nothing else passes.
  const { heading, sections } = value as {
    heading: string;
    sections: { heading: string; rows: string[][] }[];
  };
  return JSON.stringify({
    heading,
    sections: sections.map((section) => ({ heading: section.heading, rows: section.rows })),
  });
}

export interface MemberSession {
  signIn(): Promise<void>;
  read(): Promise<unknown>;
  /** The rows of one month, `YYYY-MM`. */
  readMonth(month: string): Promise<unknown>;
  close(): Promise<void>;
}

export interface Collection {
  result: Result;
  /** One for each month the run asked for. */
  history: MonthResult[];
  closeFailed: boolean;
}

/** One sign-in, one inquiry and one search for each month. Nothing is retried,
 * and neither the balance nor a month depends on another. */
export async function collect(
  startedAt: string,
  months: readonly string[],
  launch: () => Promise<MemberSession>,
  now: () => number = Date.now,
  signal?: AbortSignal,
): Promise<Collection> {
  const deadline = Date.parse(startedAt) + 240_000;
  const proceed = () => {
    signal?.throwIfAborted();
    if (now() >= deadline) throw new WesterFailure("run-deadline");
  };
  const attempt = async (other: Failure, task: () => Promise<string>): Promise<Result> => {
    try {
      proceed();
      return { body: await task() };
    } catch (error) {
      signal?.throwIfAborted();
      return { error: error instanceof WesterFailure ? error.code : other };
    }
  };
  let session: MemberSession | undefined;
  let result: Result;
  const history: MonthResult[] = [];
  let closeFailed = false;
  try {
    proceed();
    session = await launch();
    proceed();
    const member = session;
    await member.signIn();
    result = await attempt("inquiry-unsupported", async () => capture(await member.read()));
    for (const month of months)
      history.push({
        month,
        ...(await attempt("history-unsupported", async () =>
          captureMonth(month, await member.readMonth(month)),
        )),
      });
  } catch (error) {
    signal?.throwIfAborted();
    const reason = error instanceof WesterFailure ? error.code : "navigation-failed";
    result = { error: reason };
    history.push(...months.map((month) => ({ month, error: reason })));
  } finally {
    if (session) {
      try {
        await session.close();
      } catch {
        closeFailed = true;
      }
    }
  }
  return { result, history, closeFailed };
}
