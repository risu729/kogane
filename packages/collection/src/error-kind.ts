/**
 * The closed class of a thrown error, for logs and retry decisions. The
 * message is read only to pick the class and is never logged: a collector's
 * or a store's error message may carry provider text or SQL. Only the class
 * and the error's closed name (`error-name.ts`) leave the process.
 *
 * The classes follow the runtime's and D1's own messages
 * (https://developers.cloudflare.com/d1/observability/debug-d1/): `overloaded`
 * is "D1 DB is overloaded" (requests queued for too long, too many queued, or
 * too many resources consumed within a 10-second window) and a Durable
 * Object's "is overloaded"; `network_lost` is "Network connection lost";
 * `object_reset` a reset object or isolate; `timeout` and `limit_exceeded`
 * an exceeded deadline or limit; `d1` any other D1 or SQLite error.
 */
type ErrorKind =
  | "network_lost"
  | "object_reset"
  | "timeout"
  | "limit_exceeded"
  | "overloaded"
  | "d1"
  | "other";

export function errorKind(error: unknown): ErrorKind {
  let message: string;
  try {
    message = error instanceof Error ? String(error.message) : String(error);
  } catch {
    // A value that cannot be turned into text (no prototype, a throwing getter).
    return "other";
  }
  if (/network connection lost/iu.test(message)) return "network_lost";
  if (
    /blockConcurrencyWhile|durable object (?:was )?reset|code was updated|object.*broken/iu.test(
      message,
    )
  )
    return "object_reset";
  if (/timed? ?out/iu.test(message)) return "timeout";
  if (/exceeded/iu.test(message)) return "limit_exceeded";
  if (/overloaded/iu.test(message)) return "overloaded";
  if (/D1_|SQLITE/u.test(message)) return "d1";
  return "other";
}
