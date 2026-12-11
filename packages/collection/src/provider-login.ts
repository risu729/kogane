// A provider login that a collector is about to submit (ADR 0140).
//
// The row is written before the login, so it is in the core D1 by the time the
// provider's login notice reaches the Processor's Fumi owner, which claims one
// row per notice. A failed write never stops the login: the notice then finds
// no row and is left for review, which is the safe direction. The row holds
// the source, the collector's own name for the login path and the instant;
// nothing the provider sent.
import { loggedErrorName } from "./error-name";

export interface ProviderLoginDatabase {
  prepare(sql: string): {
    bind(...values: unknown[]): { run(): Promise<unknown> };
  };
}

const CODE = /^[a-z0-9-]{1,64}$/;
const INSERT = "INSERT INTO provider_logins(id,source,channel,attempted_at) VALUES (?,?,?,?)";

/** Records one login before it is submitted; resolves whether or not the write succeeded. */
export async function recordProviderLogin(
  db: ProviderLoginDatabase | undefined,
  source: string,
  channel: string,
  now: () => Date = () => new Date(),
): Promise<void> {
  if (!CODE.test(source) || !CODE.test(channel)) throw new Error("invalid provider login code");
  if (!db) {
    console.warn(
      JSON.stringify({
        event: "provider-login-unrecorded",
        source,
        channel,
        reason: "no_database",
      }),
    );
    return;
  }
  try {
    await db.prepare(INSERT).bind(crypto.randomUUID(), source, channel, now().toISOString()).run();
  } catch (error) {
    console.error(
      JSON.stringify({
        event: "provider-login-unrecorded",
        source,
        channel,
        reason: "write_failed",
        errorName: loggedErrorName(error),
      }),
    );
  }
}
