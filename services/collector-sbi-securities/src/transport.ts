/**
 * The one way this collector reaches SBI: every provider request goes through
 * a run's transport, so a `collector-trace` emitter (ADR 0135) sees each one.
 * A session made by `loginDomestic` or `loginForeign` carries the transport of
 * the run that made it; code without one (tests, scripts) uses `DIRECT`.
 */
export type Fetcher = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export interface Transport {
  readonly fetch: Fetcher;
  /**
   * Names one provider call whose request alone does not say what it asked
   * for (an MTS transaction code or a GraphQL operation, all posted to one
   * URL). Kebab-case names only; the emitter writes anything else as `unknown`.
   */
  op<T>(name: string, task: () => Promise<T>): Promise<T>;
  /**
   * A value learned from SBI that must never appear in a trace line (an SSO
   * token, a session id, the account number), registered as soon as it is
   * known.
   */
  secret(value: string): void;
}

const DIRECT: Transport = {
  // Called unbound: the Workers runtime's `fetch` refuses a `this`.
  fetch: (input, init) => fetch(input, init),
  op: (_name, task) => task(),
  secret: () => {},
};

/** The transport a session or option bag carries, else `DIRECT`. */
export function transportOf(holder: { readonly transport?: Transport } | undefined): Transport {
  return holder?.transport ?? DIRECT;
}

/** `GetSecuritiesBalanceList` → `get-securities-balance-list`. */
export function kebab(name: string): string {
  return name
    .replace(/([a-z0-9])([A-Z])/gu, "$1-$2")
    .replace(/[^A-Za-z0-9]+/gu, "-")
    .replace(/^-+|-+$/gu, "")
    .toLowerCase();
}
