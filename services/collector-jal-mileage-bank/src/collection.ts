import { JMB_MILEAGE_MAX_BYTES, readJmbMileageBalance } from "../../../packages/domain/src/jmb";

/** The codes a run can fail with (README.md). */
export type Failure =
  | "not-configured"
  | "browser-unavailable"
  | "login-form-unsupported"
  | "login-rejected"
  | "login-unconfirmed"
  | "verification-required"
  | "detail-unsupported"
  | "run-failed"
  | "run-deadline";

/** Whether the page still says that no mile expires. `unread` means that it
 * shows something else, which no reader turns into an expiry yet. */
export type ExpiryDisplay = ReturnType<typeof readJmbMileageBalance>["expiryDisplay"];

export type Result = { body: string; expiryDisplay: ExpiryDisplay } | { error: Failure };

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
  close(): Promise<void>;
}

export interface Collection {
  result: Result;
  closeFailed: boolean;
}

/** One sign-in and one page. Nothing is retried. */
export async function collect(
  startedAt: string,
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
  let session: MemberSession | undefined;
  let result: Result;
  let closeFailed = false;
  try {
    proceed();
    session = await launch(proceed);
    proceed();
    await session.signIn();
    proceed();
    result = capture(await session.read());
  } catch (error) {
    signal?.throwIfAborted();
    result = { error: error instanceof JmbFailure ? error.code : "run-failed" };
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
