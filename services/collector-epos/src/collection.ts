import {
  readEposMonthlyUsage,
  readEposPaymentHistory,
  readEposPayments,
  readEposPoints,
  readEposPrepaidBalance,
} from "../../../packages/domain/src/epos";
import { requestedTargets, type Target } from "./inquiry";

export type Failure =
  | "not-configured"
  | "browser-unavailable"
  | "login-form-unsupported"
  | "login-unconfirmed"
  | "verification-required"
  | "session-ended"
  | "navigation-failed"
  | "period-unavailable"
  | "inquiry-unsupported"
  | "run-deadline"
  | "not-attempted";

export type Result = { target: Target; body: string } | { target: Target; error: Failure };

export class EposFailure extends Error {
  constructor(readonly code: Failure) {
    super(code);
  }
}

/** The validator reconstructs exactly the admitted object. Serialize it
 * rather than retaining the page or the browser's unchecked return value. */
export function capture(target: Target, value: unknown): string {
  const allowed = () => {
    switch (target.dataset) {
      case "monthly-usage":
        return readEposMonthlyUsage(value, target.month);
      case "payments":
        return readEposPayments(value);
      case "payment-history":
        return readEposPaymentHistory(value);
      case "points":
        return readEposPoints(value);
      case "prepaid-balance":
        return readEposPrepaidBalance(value);
    }
  };
  const body = JSON.stringify(allowed());
  if (new TextEncoder().encode(body).byteLength > 1024 * 1024)
    throw new EposFailure("inquiry-unsupported");
  return body;
}

export interface MemberSession {
  signIn(): Promise<void>;
  read(target: Target): Promise<unknown>;
  close(): Promise<void>;
}

export interface Collection {
  results: Result[];
  closeFailed: boolean;
}

/** A malformed single inquiry does not erase the other scopes. An ambiguous
 * sign-in, challenge or unexpected navigation stops all remaining requests. */
export async function collect(
  startedAt: string,
  launch: () => Promise<MemberSession>,
  now: () => number = Date.now,
  signal?: AbortSignal,
): Promise<Collection> {
  const targets = requestedTargets(startedAt);
  const deadline = Date.parse(startedAt) + 150_000;
  const results: Result[] = [];
  let session: MemberSession | undefined;
  let closeFailed = false;
  try {
    signal?.throwIfAborted();
    session = await launch();
    signal?.throwIfAborted();
    if (now() >= deadline) throw new EposFailure("run-deadline");
    await session.signIn();
    for (const target of targets) {
      signal?.throwIfAborted();
      if (now() >= deadline) throw new EposFailure("run-deadline");
      try {
        const value = await session.read(target);
        try {
          results.push({ target, body: capture(target, value) });
        } catch {
          throw new EposFailure("inquiry-unsupported");
        }
      } catch (error) {
        if (
          error instanceof EposFailure &&
          (error.code === "period-unavailable" || error.code === "inquiry-unsupported")
        )
          results.push({ target, error: error.code });
        else throw error;
      }
    }
  } catch (error) {
    signal?.throwIfAborted();
    const failure = error instanceof EposFailure ? error.code : "navigation-failed";
    for (const [index, target] of targets.slice(results.length).entries())
      results.push({ target, error: index === 0 ? failure : "not-attempted" });
  } finally {
    if (session) {
      try {
        await session.close();
      } catch {
        closeFailed = true;
      }
    }
  }
  return { results, closeFailed };
}
