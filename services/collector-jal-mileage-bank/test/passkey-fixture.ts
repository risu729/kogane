import { generateKeyPairSync } from "node:crypto";

/** A passkey made for one test run, in the shape of the Worker secret. */
export function passkeySecret(overrides: Record<string, unknown> = {}): string {
  const { privateKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  return JSON.stringify({
    username: "900000001",
    rpId: "jallogin.jal.co.jp",
    credentialId: "00112233-4455-6677-8899-aabbccddeeff",
    userHandle: Buffer.from("synthetic-member").toString("base64url"),
    counter: 0,
    privateKeyPkcs8Base64Url: privateKey
      .export({ format: "der", type: "pkcs8" })
      .toString("base64url"),
    ...overrides,
  });
}
