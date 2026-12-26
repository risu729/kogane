// What lets the bank know the browser again that passed its check (ADR 0164).
// Never log or store the cookies in any other form.
import type { Cookies } from "./browser";

const SOURCE = "sumishin-sbi-bank";
const BOUND_TO = new TextEncoder().encode(`kogane-browser-cookies-v1:${SOURCE}`);
const IV_BYTES = 12;

interface CookieStore {
  SCHEDULE_DB: D1Database;
  COOKIE_KEY: string;
}

const algorithm = (iv: Uint8Array) => ({ name: "AES-GCM", iv, additionalData: BOUND_TO });

async function keyOf({ COOKIE_KEY }: CookieStore) {
  const raw = Buffer.from(COOKIE_KEY, "base64");
  if (raw.byteLength !== 32) throw new Error("cookie-key-invalid");
  return crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["encrypt", "decrypt"]);
}

/** The stored cookies that have not expired. `missing`: there are none.
 * `unreadable`: the store or the key did not give them. */
export async function loadCookies(env: CookieStore): Promise<Cookies | "missing" | "unreadable"> {
  try {
    const row = await env.SCHEDULE_DB.prepare(
      "SELECT sealed FROM collector_browser_cookies WHERE source=?",
    )
      .bind(SOURCE)
      .first<{ sealed: string }>();
    if (!row) return "missing";
    const sealed = Buffer.from(row.sealed, "base64");
    const opened = await crypto.subtle.decrypt(
      algorithm(sealed.subarray(0, IV_BYTES)),
      await keyOf(env),
      sealed.subarray(IV_BYTES),
    );
    const cookies = (JSON.parse(new TextDecoder().decode(opened)) as Cookies).filter(
      ({ expires }) => expires * 1000 > Date.now(),
    );
    return cookies.length ? cookies : "missing";
  } catch {
    return "unreadable";
  }
}

/** Replaces the stored cookies. False when that failed; the earlier ones stay. */
export async function saveCookies(env: CookieStore, cookies: Cookies): Promise<boolean> {
  try {
    const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
    const text = new TextEncoder().encode(JSON.stringify(cookies));
    const sealed = await crypto.subtle.encrypt(algorithm(iv), await keyOf(env), text);
    await env.SCHEDULE_DB.prepare(
      "INSERT INTO collector_browser_cookies(source,sealed,saved_at) VALUES (?,?,?) ON CONFLICT(source) DO UPDATE SET sealed=excluded.sealed,saved_at=excluded.saved_at",
    )
      .bind(
        SOURCE,
        Buffer.concat([iv, new Uint8Array(sealed)]).toString("base64"),
        new Date().toISOString(),
      )
      .run();
    return true;
  } catch {
    return false;
  }
}
