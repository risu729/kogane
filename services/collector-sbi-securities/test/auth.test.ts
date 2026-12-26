import { describe, expect, test } from "bun:test";
import type { PasskeyRequest, SignPasskey } from "../../../packages/collection/src/passkey";
import { ASSERTION } from "../../../packages/collection/test/login-fixture";
import { requestPasskeyAccessToken } from "../src/auth";
import type { SbiHandshakeKey } from "../src/types";
import { transportOf } from "../src/transport";
import { CHALLENGE, passkeySite } from "./passkey-fixture";

/** One login that the site refuses at the assertion, as `calls` in order. */
async function login(
  challenge?: object,
  sign: SignPasskey = async () => ASSERTION,
): Promise<{
  calls: string[];
  asked: PasskeyRequest[];
  sent?: Record<string, string>;
  error: Error;
}> {
  const calls: string[] = [];
  const asked: PasskeyRequest[] = [];
  let sent: Record<string, string> | undefined;
  const fetcher = passkeySite((body) => {
    calls.push("submit");
    sent = Object.fromEntries(body);
    return new Response(null, { status: 403 });
  }, challenge);
  const error = await requestPasskeyAccessToken({
    authEntryUrl: "https://login.sbisec.co.jp/login/entry",
    sign: async (input) => {
      calls.push("sign");
      asked.push(input);
      return sign(input);
    },
    handshakeKey: { publicKeyParam: "synthetic", privateKeyPem: "synthetic" } as SbiHandshakeKey,
    channel: "kabu-app",
    transport: { ...transportOf({}), fetch: fetcher },
    beforeLogin: async () => void calls.push("record"),
  }).then(
    () => new Error("must fail"),
    (reason: Error) => reason,
  );
  return { calls, asked, ...(sent ? { sent } : {}), error };
}

describe("a login signed by the vault (ADR 0160)", () => {
  test("the vault signs the site's challenge, then the login is recorded and submitted", async () => {
    const { calls, asked, sent, error } = await login();
    expect(calls).toEqual(["sign", "record", "submit"]);
    // The site leaves its own name out, and the vault needs it.
    expect(asked).toEqual([
      {
        origin: "https://login.sbisec.co.jp",
        request: { challenge: CHALLENGE, rpId: "sbisec.co.jp", allowCredentials: [] },
      },
    ]);
    const { credentialId, ...rest } = ASSERTION;
    expect(sent).toEqual({
      _csrf: "synthetic-csrf",
      id: credentialId,
      rawId: credentialId,
      ...(rest as Record<string, string>),
      type: "public-key",
    });
    expect(error.message).toBe("SBI passkey assertion returned unexpected HTTP 403");
  });

  test("a site's own options reach the vault as a browser would write them", async () => {
    const { asked } = await login({
      publicKey: {
        challenge: "-_-_+/+/YQ==",
        rpId: "sbisec.co.jp",
        userVerification: "required",
        allowCredentials: [{ type: "public-key", id: "YWI=", transports: ["internal"] }],
      },
    });
    expect(asked[0]?.request).toEqual({
      challenge: "-_-_-_-_YQ",
      rpId: "sbisec.co.jp",
      userVerification: "required",
      allowCredentials: [{ type: "public-key", id: "YWI" }],
    });
  });

  test("another site's name is not signed for", async () => {
    const { calls, error } = await login({ challenge: CHALLENGE, rpId: "example.com" });
    expect(calls).toEqual([]);
    expect(error.message).toBe("SBI passkey RP ID does not match the challenge");
  });

  test("a refused signature records and submits nothing", async () => {
    const { calls, error } = await login(undefined, async () => {
      throw new Error("login-refused");
    });
    expect(calls).toEqual(["sign"]);
    expect(error.message).toBe("login-refused");
  });
});
