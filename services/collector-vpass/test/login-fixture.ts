// A synthetic Recludat vault (ADR 0160): no real login, token or vault is read.
import type { Env } from "../src/worker";

/** The Worker's two login bindings, answering with one synthetic login. */
export function loginBindings(username = "synthetic-user", secret = "synthetic-password") {
  return vaultBindings({
    status: "ok",
    logins: [{ username, password: secret, fields: {} }],
  });
}

/** The two bindings with the vault's answer as given. */
export function vaultBindings(answer: unknown): Pick<Env, "LOGIN" | "IDENTITY"> {
  return {
    LOGIN: {
      login: async () => answer,
      assertion: async () => {
        throw new Error("Vpass signs in with a password");
      },
    },
    IDENTITY: { getToken: async () => "synthetic-token" },
  };
}
