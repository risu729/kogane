// A synthetic Recludat vault (ADR 0160): no real login, token or vault is read.
import type { Assertion, PasskeyRequest } from "../src/passkey";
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

/** Base64url texts of no real passkey. */
export const ASSERTION: Assertion = {
  credentialId: "c3ludGhldGljLWNyZWRlbnRpYWw",
  clientDataJSON: "c3ludGhldGljLWNsaWVudC1kYXRh",
  authenticatorData: "c3ludGhldGljLWF1dGhlbnRpY2F0b3I",
  signature: "c3ludGhldGljLXNpZ25hdHVyZQ",
  userHandle: "c3ludGhldGljLXVzZXI",
};

/** The two bindings of a collector that signs in with a passkey only. */
export function passkeyBindings(
  answer: (request: PasskeyRequest["request"]) => unknown = () => ({
    status: "ok",
    assertion: ASSERTION,
  }),
): ReturnType<typeof vaultBindings> {
  return {
    ...vaultBindings(undefined),
    LOGIN: {
      login: async () => {
        throw new Error("This collector signs in with a passkey");
      },
      assertion: async (_token, request) => answer(request),
    },
  };
}
