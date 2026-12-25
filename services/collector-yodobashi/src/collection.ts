import { readYodobashiBalance } from "../../../packages/domain/src/yodobashi";
import type { LoginReadCode } from "../../../packages/collection/src/recludat-login";

export type Failure =
  | LoginReadCode
  | "browser-unavailable"
  | "access-refused"
  | "login-form-unsupported"
  /** Failed before the click: nothing was submitted to the provider. */
  | "login-not-sent"
  | "login-unconfirmed"
  | "verification-required"
  | "navigation-failed"
  | "balance-unsupported"
  | "run-deadline";

/** `empty` and `activity` were read from the page. The others say why not. */
export type History = "empty" | "activity" | "sign-in-required" | "unknown" | "not-attempted";

export class YodobashiFailure extends Error {
  constructor(readonly code: Failure) {
    super(code);
  }
}

export interface MemberSession {
  /** One submit at most. Resolves only on the member's own account page. */
  signIn(): Promise<void>;
  readBalance(): Promise<unknown>;
  readHistory(): Promise<History>;
  close(): Promise<void>;
}

export type Balance = { body: string } | { error: Failure };
export interface Collection {
  balance: Balance;
  history: History;
  closeFailed: boolean;
}

/** Rebuild the admitted object from its known fields. Nothing else the page
 * returned is kept, and a value the parser would refuse is never stored. */
export function capture(value: unknown): string {
  readYodobashiBalance(value);
  const { label, amount, unit, through, validity } = value as Record<string, string>;
  return JSON.stringify({ label, amount, unit, through, validity });
}

const DEADLINE_MS = 120_000;

export async function collect(
  startedAt: string,
  launch: () => Promise<MemberSession>,
  now: () => number = Date.now,
  signal?: AbortSignal,
): Promise<Collection> {
  const deadline = Date.parse(startedAt) + DEADLINE_MS;
  let session: MemberSession | undefined;
  let balance: Balance;
  let history: History = "not-attempted";
  let closeFailed = false;
  try {
    signal?.throwIfAborted();
    session = await launch();
    signal?.throwIfAborted();
    if (now() >= deadline) throw new YodobashiFailure("run-deadline");
    await session.signIn();
    signal?.throwIfAborted();
    const shown = await session.readBalance();
    try {
      balance = { body: capture(shown) };
    } catch {
      throw new YodobashiFailure("balance-unsupported");
    }
    signal?.throwIfAborted();
    // The balance is already complete. The history only says whether the
    // member started to have activity that nothing collects yet.
    if (now() < deadline) history = await session.readHistory().catch(() => "unknown" as const);
  } catch (error) {
    signal?.throwIfAborted();
    balance = { error: error instanceof YodobashiFailure ? error.code : "navigation-failed" };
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
  return { balance, history, closeFailed };
}
