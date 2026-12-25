import type { LoginReadCode } from "../../../packages/collection/src/recludat-login";
import { readWesterPointsBalance } from "../../../packages/domain/src/wester";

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
  "run-deadline",
] as const;
export type Failure = LoginReadCode | (typeof FAILURES)[number];

export type Result = { body: string } | { error: Failure };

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
  close(): Promise<void>;
}

export interface Collection {
  result: Result;
  closeFailed: boolean;
}

/** One sign-in and one inquiry. Nothing is retried. */
export async function collect(
  startedAt: string,
  launch: () => Promise<MemberSession>,
  now: () => number = Date.now,
  signal?: AbortSignal,
): Promise<Collection> {
  const deadline = Date.parse(startedAt) + 240_000;
  const proceed = () => {
    signal?.throwIfAborted();
    if (now() >= deadline) throw new WesterFailure("run-deadline");
  };
  let session: MemberSession | undefined;
  let result: Result;
  let closeFailed = false;
  try {
    proceed();
    session = await launch();
    proceed();
    await session.signIn();
    proceed();
    result = { body: capture(await session.read()) };
  } catch (error) {
    signal?.throwIfAborted();
    result = { error: error instanceof WesterFailure ? error.code : "navigation-failed" };
  } finally {
    if (session) {
      try {
        await session.close();
      } catch {
        closeFailed = true;
      }
    }
  }
  return { result, closeFailed };
}
