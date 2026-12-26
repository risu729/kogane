// A synthetic Recludat vault (ADR 0160): no real login, token or vault is read.
import type { RecludatVault, WorkerIdentity } from "../src/recludat-login";

/** A collector's two login bindings, answering with one synthetic login. */
export function loginBindings(login: {
  username?: string;
  password?: string;
  fields?: Record<string, string>;
}) {
  return vaultBindings({ status: "ok", logins: [{ fields: {}, ...login }] });
}

/** The two bindings with the vault's answer as given. */
export function vaultBindings(answer: unknown): {
  LOGIN: RecludatVault;
  IDENTITY: WorkerIdentity;
} {
  return {
    LOGIN: {
      login: async () => answer,
      assertion: async () => {
        throw new Error("This collector signs in with a password");
      },
    },
    IDENTITY: { getToken: async () => "synthetic-token" },
  };
}
