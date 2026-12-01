// A cursor is bound to its context and to the digest of its query spec
// (addendum 06 section 7). Reusing one query's cursor on another account
// condition, or on a context opened from a different published set, is
// refused rather than silently answered from the newest data. The context
// part is its paging basis: every pinned input except the evaluation clock,
// which every request sets anew (ADR 0091).
//
// The value is opaque to callers: base64url of the canonical JSON of the
// three fields below. It carries no scope, so a cursor is not a way to read
// outside a grant, and it is never a database offset a caller can invent —
// a decoded cursor whose digest does not match this request is rejected.
import { canonicalJson } from "../../../domain/src/context.ts";
import { hasExactKeys, isRecord, isSafeInt, isText } from "../../../domain/src/guards.ts";

export interface CursorPayload {
  /** `OpenedContext.pagingBasisRef` of the context that issued the cursor. */
  basisRef: string;
  queryDigest: string;
  offset: number;
}

const MAX_OFFSET = 1_000_000;

/** The canonical JSON of `payload` as unpadded base64url: the form of every cursor here. */
export function encodeCursorJson(payload: unknown): string {
  let binary = "";
  for (const byte of new TextEncoder().encode(canonicalJson(payload)))
    binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/gu, "-").replace(/\//gu, "_").replace(/=+$/u, "");
}

/** The JSON value of an unpadded base64url cursor, or null for anything else. */
export function decodeCursorJson(text: string, maxLength: number): unknown {
  if (text.length > maxLength || !/^[A-Za-z0-9_-]+$/u.test(text)) return null;
  try {
    const padded = text.replace(/-/gu, "+").replace(/_/gu, "/");
    const binary = atob(padded + "=".repeat((4 - (padded.length % 4)) % 4));
    return JSON.parse(
      new TextDecoder().decode(Uint8Array.from(binary, (char) => char.charCodeAt(0))),
    ) as unknown;
  } catch {
    return null;
  }
}

export function encodeCursor(payload: CursorPayload): string {
  return encodeCursorJson(payload);
}

/** `null` for anything that is not a cursor this service issued. */
export function decodeCursor(text: string): CursorPayload | null {
  const value = decodeCursorJson(text, 2048);
  if (
    !isRecord(value) ||
    !hasExactKeys(value, ["basisRef", "queryDigest", "offset"]) ||
    !isText(value.basisRef, 256) ||
    !isText(value.queryDigest, 128) ||
    !isSafeInt(value.offset, 0, MAX_OFFSET)
  )
    return null;
  return { basisRef: value.basisRef, queryDigest: value.queryDigest, offset: value.offset };
}

/** The arguments a cursor is bound to: the ones a client repeats beside it. */
export const QUERY_CURSOR_ARGUMENTS = ["intent", "filters"] as const;

/**
 * Why a cursor does not resume this request (ADR 0128, amendment of
 * 2026-11-22): `invalid_cursor` when it is not a cursor this service issued,
 * `context_expired` when it was issued under other pinned inputs (a later
 * publication, another perimeter), and `cursor_mismatch` when it was issued
 * on the same inputs for another query (its intent or filters).
 */
type CursorRefusal = "invalid_cursor" | "context_expired" | "cursor_mismatch";

/**
 * The offset a request resumes from, or why its cursor is refused. The
 * paging basis is checked before the query digest: the digest covers the
 * perimeter and the bases too, which the basis pins, so a digest that differs
 * under an equal basis can only come from the intent or the filters. A
 * refusal is never downgraded to "start again from the newest rows".
 */
export function resumeOffset(
  cursor: string | null,
  basisRef: string,
  queryDigest: string,
): { ok: true; offset: number } | { ok: false; reason: CursorRefusal } {
  if (cursor === null) return { ok: true, offset: 0 };
  const decoded = decodeCursor(cursor);
  if (decoded === null) return { ok: false, reason: "invalid_cursor" };
  if (decoded.basisRef !== basisRef) return { ok: false, reason: "context_expired" };
  if (decoded.queryDigest !== queryDigest) return { ok: false, reason: "cursor_mismatch" };
  return { ok: true, offset: decoded.offset };
}
