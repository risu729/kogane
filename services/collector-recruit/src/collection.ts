import type { LoginReadCode } from "../../../packages/collection/src/recludat-login";
import { readPontaBalance } from "../../../packages/domain/src/ponta";
import { readRecruitPointBalances } from "../../../packages/domain/src/recruit-point";
import type { Source } from "./inquiry";

export type Failure =
  | LoginReadCode
  | "browser-unavailable"
  | "login-form-unsupported"
  | "login-not-submitted"
  | "login-unconfirmed"
  | "verification-required"
  | "inquiry-unsupported"
  | "unlisted-balance"
  | "run-deadline";

export class RecruitFailure extends Error {
  constructor(readonly code: Failure) {
    super(code);
  }
}

/** The page readers return exactly the cells the parsers admit. The domain
 * reader checks them again, so nothing else can be stored. */
export function capture(source: Source, value: unknown): string {
  if (value === "unlisted") throw new RecruitFailure("unlisted-balance");
  try {
    if (source === "ponta") readPontaBalance(value);
    else readRecruitPointBalances(value);
  } catch {
    throw new RecruitFailure("inquiry-unsupported");
  }
  return JSON.stringify(value);
}

export interface MemberSession {
  /** Hands the signature over once and ends on the member page. */
  signIn(): Promise<void>;
  read(): Promise<unknown>;
  close(): Promise<void>;
}

export type Collection = ({ body: string } | { error: Failure }) & { closeFailed: boolean };

/** A page that shows a dialog answers no script, and the browser library waits
 * minutes for it. The run stops waiting at its own deadline instead. */
async function before<T>(limitMs: number, task: () => Promise<T>): Promise<T> {
  if (limitMs <= 0) throw new RecruitFailure("run-deadline");
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      task(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new RecruitFailure("run-deadline")), limitMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** One sign-in and one page. Nothing is retried. */
export async function collect(
  source: Source,
  startedAt: string,
  launch: () => Promise<MemberSession>,
  now: () => number = Date.now,
  signal?: AbortSignal,
): Promise<Collection> {
  const deadline = Date.parse(startedAt) + 240_000;
  let session: MemberSession | undefined;
  let closeFailed = false;
  let result: { body: string } | { error: Failure };
  try {
    signal?.throwIfAborted();
    session = await launch();
    signal?.throwIfAborted();
    const { signIn, read } = session;
    await before(deadline - now(), signIn);
    signal?.throwIfAborted();
    result = { body: capture(source, await before(deadline - now(), read)) };
  } catch (error) {
    signal?.throwIfAborted();
    result = { error: error instanceof RecruitFailure ? error.code : "inquiry-unsupported" };
  } finally {
    if (session) {
      try {
        await before(10_000, session.close);
      } catch {
        closeFailed = true;
      }
    }
  }
  return { ...result, closeFailed };
}
