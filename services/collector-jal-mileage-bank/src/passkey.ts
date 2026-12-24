import { createPrivateKey } from "node:crypto";
import type { Page } from "@cloudflare/puppeteer";
import type { Protocol } from "devtools-protocol";

/** A relying party id has to be the sign-in host or a parent domain of it. */
const RP_IDS = ["jallogin.jal.co.jp", "jal.co.jp"];

export interface Passkey {
  memberNumber: string;
  credential: Protocol.WebAuthn.Credential;
}

/** Bitwarden writes a credential id as a UUID, or as `b64.` and base64url. */
function credentialId(value: string): Buffer {
  if (value.startsWith("b64.")) return Buffer.from(value.slice(4), "base64url");
  const hex = value.replaceAll("-", "");
  return /^[0-9a-f]{32}$/iu.test(hex) ? Buffer.from(hex, "hex") : Buffer.from(value, "base64url");
}

/**
 * The passkey in the Worker secret, as `scripts/sync-bitwarden-passkey.mjs`
 * writes it, or null when it is not one this collector can use. No part of the
 * secret reaches an exception.
 */
export function readPasskey(secret: string): Passkey | null {
  try {
    const value = JSON.parse(secret) as Record<string, unknown>;
    const text = (key: string) => {
      const field = value[key];
      if (typeof field !== "string" || !field) throw new Error("passkey-field");
      return field;
    };
    const memberNumber = text("username").replace(/[\s-]/gu, "");
    const rpId = text("rpId");
    const id = credentialId(text("credentialId"));
    const privateKey = Buffer.from(text("privateKeyPkcs8Base64Url"), "base64url");
    const key = createPrivateKey({ key: privateKey, format: "der", type: "pkcs8" });
    if (
      !/^(?:\d{7}|\d{9})$/u.test(memberNumber) ||
      !RP_IDS.includes(rpId) ||
      id.byteLength === 0 ||
      key.asymmetricKeyDetails?.namedCurve !== "prime256v1" ||
      value["counter"] !== 0
    )
      return null;
    return {
      memberNumber,
      credential: {
        credentialId: id.toString("base64"),
        isResidentCredential: true,
        rpId,
        privateKey: privateKey.toString("base64"),
        userHandle: Buffer.from(text("userHandle"), "base64url").toString("base64"),
        // A synced passkey always answers with counter 0. Chromium adds one
        // before each answer, and a site may take a used counter for a clone.
        signCount: -1,
        backupEligibility: true,
        backupState: true,
      },
    };
  } catch {
    return null;
  }
}

/** Answers the page's own WebAuthn request, as the owner's password manager does. */
export async function installPasskey(page: Page, { credential }: Passkey): Promise<void> {
  const client = await page.createCDPSession();
  await client.send("WebAuthn.enable", { enableUI: false });
  const { authenticatorId } = await client.send("WebAuthn.addVirtualAuthenticator", {
    options: {
      protocol: "ctap2",
      ctap2Version: "ctap2_1",
      transport: "internal",
      hasResidentKey: true,
      hasUserVerification: true,
      automaticPresenceSimulation: true,
      isUserVerified: true,
      defaultBackupEligibility: true,
      defaultBackupState: true,
    },
  });
  await client.send("WebAuthn.addCredential", { authenticatorId, credential });
}
