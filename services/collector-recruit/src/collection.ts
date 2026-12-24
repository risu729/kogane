import { readPontaBalance } from "../../../packages/domain/src/ponta";
import { readRecruitPointBalances } from "../../../packages/domain/src/recruit-point";
import type { Source } from "./inquiry";

export type Failure =
  | "not-configured"
  | "browser-unavailable"
  | "login-form-unsupported"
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
  /** Submits the sign-in once and ends on the member page. */
  signIn(): Promise<void>;
  read(): Promise<unknown>;
  close(): Promise<void>;
}

export type Collection = ({ body: string } | { error: Failure }) & { closeFailed: boolean };

/** One sign-in and one page. Nothing is retried. */
export async function collect(
  source: Source,
  startedAt: string,
  launch: () => Promise<MemberSession>,
  now: () => number = Date.now,
  signal?: AbortSignal,
): Promise<Collection> {
  const deadline = Date.parse(startedAt) + 150_000;
  let session: MemberSession | undefined;
  let closeFailed = false;
  let result: { body: string } | { error: Failure };
  try {
    signal?.throwIfAborted();
    session = await launch();
    signal?.throwIfAborted();
    if (now() >= deadline) throw new RecruitFailure("run-deadline");
    await session.signIn();
    signal?.throwIfAborted();
    if (now() >= deadline) throw new RecruitFailure("run-deadline");
    result = { body: capture(source, await session.read()) };
  } catch (error) {
    signal?.throwIfAborted();
    result = { error: error instanceof RecruitFailure ? error.code : "inquiry-unsupported" };
  } finally {
    if (session) {
      try {
        await session.close();
      } catch {
        closeFailed = true;
      }
    }
  }
  return { ...result, closeFailed };
}
