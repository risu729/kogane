// The provider login a collector reads from Recludat's vault at sign-in
// (ADR 0160). Kogane keeps no copy: the Worker binding's `url` property names
// the provider's sign-in page, and the vault matches it to a saved login.
//
// Read before anything contacts the provider. Only a temporary failure is
// asked again; every other answer ends the run with its closed code, so no
// sign-in follows a failed read. Values never leave in an error or a log line.

/** Recludat accepts a token for this audience only. */
export const RECLUDAT_LOGIN_AUDIENCE = "recludat-vault/kogane-login-v1";

export interface RecludatLogin {
  /** Tells the accounts of one site apart. */
  username: string | null;
  password: string | null;
  /** The custom fields that the binding's `fields` property names. */
  fields: Record<string, string>;
}

/** The `KoganeLogin` entrypoint of `recludat-vault`. Its answer is checked here. */
export interface RecludatVault {
  login(token: string): Promise<unknown>;
}
/** The collector's own `oidc_tokens` binding: a new five-minute token for each call. */
export interface WorkerIdentity {
  getToken(): Promise<string>;
}

const REFUSALS = [
  "none",
  "missing",
  "unsupported",
  "refused",
  "disconnected",
  "unavailable",
] as const;
/** `login-several` is this side's own: a collector for one account got more. */
export type LoginReadCode = `login-${(typeof REFUSALS)[number] | "several"}`;

export class LoginReadFailure extends Error {
  constructor(readonly code: LoginReadCode) {
    super(code);
    this.name = "LoginReadFailure";
  }
}

export interface LoginReadOptions {
  vault: RecludatVault;
  identity: WorkerIdentity;
  /** The run's trace: names the read and removes the returned values from later lines. */
  trace: {
    op<T>(name: string, operation: () => Promise<T>, options?: { timeoutMs?: number }): Promise<T>;
    secret(value: unknown): void;
  };
  /** The collection lease's signal. Its reason is thrown once it aborts. */
  signal: AbortSignal;
  /** The wait before a further attempt after a temporary failure. */
  retryDelayMs?: number;
  attemptTimeoutMs?: number;
}

/**
 * Attempts in one request. One read may use 13 of the 32 Worker invocations
 * that Cloudflare allows a request, and downloads the whole vault.
 */
export const LOGIN_READ_ATTEMPTS = 2;
/** Before the second attempt: a crashed read blocks the next one for up to 45 seconds. */
export const RETRY_DELAY_MS = 60_000;
const ATTEMPT_TIMEOUT_MS = 60_000;

/** Settles like `work`, or rejects after `ms` or when the signal aborts. */
async function within<T>(work: Promise<T>, ms: number, signal: AbortSignal): Promise<T> {
  let stop = () => {};
  const limit = new Promise<never>((_resolve, reject) => {
    const abort = () => reject(signal.reason);
    const timer = setTimeout(() => reject(new LoginReadFailure("login-unavailable")), ms);
    signal.addEventListener("abort", abort, { once: true });
    stop = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", abort);
    };
    if (signal.aborted) abort();
  });
  try {
    return await Promise.race([work, limit]);
  } finally {
    stop();
  }
}

async function pause(ms: number, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  await new Promise<void>((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", done, { once: true });
  });
  signal.throwIfAborted();
}

const record = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function text(value: unknown): string | null {
  if (value !== null && typeof value !== "string") throw new LoginReadFailure("login-unsupported");
  return value;
}

/** The logins of an `ok` answer. Any other shape is not guessed at. */
function readAnswer(answer: unknown): RecludatLogin[] {
  if (!record(answer)) throw new LoginReadFailure("login-unsupported");
  const refusal = REFUSALS.find((status) => status === answer.status);
  if (refusal) throw new LoginReadFailure(`login-${refusal}`);
  if (answer.status !== "ok" || !Array.isArray(answer.logins) || answer.logins.length === 0)
    throw new LoginReadFailure("login-unsupported");
  return answer.logins.map((login: unknown) => {
    if (!record(login)) throw new LoginReadFailure("login-unsupported");
    const fields = login.fields ?? {};
    if (!record(fields) || Object.values(fields).some((value) => typeof value !== "string"))
      throw new LoginReadFailure("login-unsupported");
    return {
      username: text(login.username),
      password: text(login.password),
      fields: fields as Record<string, string>,
    };
  });
}

/**
 * Every login of the sign-in page that is meant for this Worker, in the vault's
 * order. One site can have several accounts, so a caller handles each of them
 * or refuses more than one. It never takes the first silently.
 */
export async function readLogins(options: LoginReadOptions): Promise<RecludatLogin[]> {
  const { vault, identity, trace, signal } = options;
  const timeoutMs = options.attemptTimeoutMs ?? ATTEMPT_TIMEOUT_MS;
  const attempt = async () => {
    let answer: unknown;
    let ended = false;
    try {
      const ask = async () => {
        const token = await identity.getToken();
        trace.secret(token);
        // Each read downloads the whole vault, so a token that comes after the
        // attempt has ended is not used.
        if (ended || signal.aborted) return undefined;
        return vault.login(token);
      };
      answer = await within(ask(), timeoutMs, signal);
    } catch {
      signal.throwIfAborted();
      // The token service or the call itself failed. Its text is not kept.
      throw new LoginReadFailure("login-unavailable");
    } finally {
      ended = true;
    }
    const logins = readAnswer(answer);
    for (const { username, password, fields } of logins)
      for (const value of [username, password, ...Object.values(fields)]) trace.secret(value);
    return logins;
  };
  for (let attempts = 1; ; attempts += 1) {
    signal.throwIfAborted();
    try {
      return await trace.op("recludat-login", attempt, { timeoutMs });
    } catch (error) {
      signal.throwIfAborted();
      if (
        !(error instanceof LoginReadFailure) ||
        error.code !== "login-unavailable" ||
        attempts >= LOGIN_READ_ATTEMPTS
      )
        throw error;
      await pause(options.retryDelayMs ?? RETRY_DELAY_MS, signal);
    }
  }
}

/**
 * The login of a collector that signs in to one account with a username and a
 * password. A second account ends the run before any sign-in, because choosing
 * one would leave the other uncollected without a sign of it.
 */
export async function readPasswordLogin(
  options: LoginReadOptions,
): Promise<{ username: string; password: string }> {
  const [login, ...others] = await readLogins(options);
  if (!login || others.length > 0) throw new LoginReadFailure("login-several");
  const { username, password } = login;
  if (!username || !password) throw new LoginReadFailure("login-missing");
  return { username, password };
}
