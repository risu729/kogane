import type { LoginReadCode } from "../../../packages/collection/src/recludat-login";
import { hasExactKeys, isRecord } from "../../../packages/domain/src/guards";
import type { Target } from "./targets";

export type Failure =
  | LoginReadCode
  | "browser-unavailable"
  | "login-form-unsupported"
  | "login-unconfirmed"
  | "verification-required"
  | "travel-site-unavailable"
  | "session-ended"
  | "navigation-failed"
  | "inquiry-unsupported"
  | "run-deadline"
  | "not-attempted";

type Result = { target: Target; body: string } | { target: Target; error: Failure };

export class SmartExFailure extends Error {
  constructor(readonly code: Failure) {
    super(code);
  }
}

const MAX_BYTES = 256 * 1024;

/** One displayed cell. Control characters other than a line break never occur. */
function cell(value: unknown): string {
  if (typeof value !== "string" || value.length > 1024 || /[^\P{Cc}\n]/u.test(value))
    throw new SmartExFailure("inquiry-unsupported");
  return value;
}

function cells<const K extends string>(value: unknown, keys: readonly K[]): Record<K, string> {
  if (!isRecord(value) || !hasExactKeys(value, keys))
    throw new SmartExFailure("inquiry-unsupported");
  return Object.fromEntries(keys.map((key) => [key, cell(value[key])])) as Record<K, string>;
}

function list(value: unknown): unknown[] {
  if (!Array.isArray(value) || value.length > 1000) throw new SmartExFailure("inquiry-unsupported");
  return Array.from(value);
}

/**
 * Rebuilds the projection from its known keys, so that nothing else the page
 * answered is stored. What the cells say is the parser's question: a kind of
 * row it does not read yet must be stored, or the original would be lost
 * (ADR 0153).
 */
function projection(target: Target, value: unknown) {
  if (!isRecord(value)) throw new SmartExFailure("inquiry-unsupported");
  if (target.dataset === "points-balance") {
    if (!hasExactKeys(value, ["label", "amount", "unit", "categories"]))
      throw new SmartExFailure("inquiry-unsupported");
    return {
      label: cell(value.label),
      amount: cell(value.amount),
      unit: cell(value.unit),
      categories: list(value.categories).map((part) => {
        if (!isRecord(part) || !hasExactKeys(part, ["label", "amount", "unit", "rows"]))
          throw new SmartExFailure("inquiry-unsupported");
        return {
          label: cell(part.label),
          amount: cell(part.amount),
          unit: cell(part.unit),
          rows: list(part.rows).map((row) => cells(row, ["label", "through", "amount", "unit"])),
        };
      }),
    };
  }
  if (target.dataset === "usage-history") {
    if (!hasExactKeys(value, ["offered", "range", "count", "emptyMessage", "reservations"]))
      throw new SmartExFailure("inquiry-unsupported");
    return {
      offered: cell(value.offered),
      range: cell(value.range),
      count: cell(value.count),
      emptyMessage: value.emptyMessage === null ? null : cell(value.emptyMessage),
      reservations: list(value.reservations).map((reservation) => {
        if (!isRecord(reservation) || !hasExactKeys(reservation, ["number", "rows"]))
          throw new SmartExFailure("inquiry-unsupported");
        return {
          number: cell(reservation.number),
          rows: list(reservation.rows).map((row) =>
            cells(row, ["billedOn", "kind", "rideOn", "amount"]),
          ),
        };
      }),
    };
  }
  if (
    !hasExactKeys(value, ["month", "rows", "pagerItems", "emptyMessage"]) ||
    value.month !== target.month.replace("-", "/") ||
    !Number.isSafeInteger(value.pagerItems)
  )
    throw new SmartExFailure("inquiry-unsupported");
  return {
    month: value.month,
    rows: list(value.rows).map((row) =>
      cells(row, ["reflectedDate", "action", "category", "amount", "reason"]),
    ),
    pagerItems: value.pagerItems,
    emptyMessage: value.emptyMessage === null ? null : cell(value.emptyMessage),
  };
}

export function capture(target: Target, value: unknown): string {
  const body = JSON.stringify(projection(target, value));
  if (new TextEncoder().encode(body).byteLength > MAX_BYTES)
    throw new SmartExFailure("inquiry-unsupported");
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

/** One sign-in, then each inquiry once. A page in another form loses only its
 * own scope. Any other failure ends the run, because the session or the site
 * is no longer in a known state. Nothing is retried. */
export async function collect(
  startedAt: string,
  targets: readonly Target[],
  launch: () => Promise<MemberSession>,
  now: () => number = Date.now,
  signal?: AbortSignal,
): Promise<Collection> {
  const deadline = Date.parse(startedAt) + 240_000;
  const proceed = () => {
    signal?.throwIfAborted();
    if (now() >= deadline) throw new SmartExFailure("run-deadline");
  };
  const results: Result[] = [];
  let session: MemberSession | undefined;
  let closeFailed = false;
  try {
    proceed();
    session = await launch();
    proceed();
    await session.signIn();
    for (const target of targets) {
      proceed();
      try {
        results.push({ target, body: capture(target, await session.read(target)) });
      } catch (error) {
        if (!(error instanceof SmartExFailure) || error.code !== "inquiry-unsupported") throw error;
        results.push({ target, error: error.code });
      }
    }
  } catch (error) {
    signal?.throwIfAborted();
    const failure = error instanceof SmartExFailure ? error.code : "navigation-failed";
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
