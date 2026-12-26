import { describe, expect, test } from "bun:test";
import type { SignPasskey } from "../../../packages/collection/src/passkey";
import { ASSERTION } from "../../../packages/collection/test/login-fixture";
import { createPasskeySession } from "../src/passkey";

const challenge = "c3ludGhldGljLWNoYWxsZW5nZQ";

/** The site's two passkey calls, with the challenge's answer changed by `opened`. */
function site(opened: Record<string, unknown> = {}) {
  const calls: { url: string; cookie: string | null; body: unknown }[] = [];
  const fetcher = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    calls.push({
      url,
      cookie: new Headers(init?.headers).get("cookie"),
      body: JSON.parse(String(init?.body)),
    });
    const answer = (body: object, cookies: string[]) => {
      const headers = new Headers({ "content-type": "application/json" });
      for (const cookie of cookies) headers.append("set-cookie", `${cookie}; Secure; HttpOnly`);
      return new Response(JSON.stringify({ meta: { status: "OK" }, body }), { headers });
    };
    return url.endsWith("/initiateLoginWithPasskey")
      ? answer({ challenge, rpId: "sbivc.co.jp", userVerification: "required", ...opened }, [
          "JSESSIONID=jsession",
          "AWSALB=alb",
          "AWSALBCORS=cors",
        ])
      : answer({ accountId: "secure", isAgreed: true }, [
          "vct_bff_sid=sid",
          ...[0, 1, 2, 3].map((index) => `AWSALBAPP-${index}=app${index}`),
        ]);
  }) as typeof fetch;
  return { calls, fetcher };
}

describe("a session from a signature of the vault (ADR 0160)", () => {
  test("the vault signs the site's challenge and the site gets its answer", async () => {
    const { calls, fetcher } = site();
    const asked: Parameters<SignPasskey>[0][] = [];
    let callsWhenRecorded: number | undefined;
    const session = await createPasskeySession(
      async (input) => {
        asked.push(input);
        return ASSERTION;
      },
      fetcher,
      async () => {
        callsWhenRecorded = calls.length;
      },
    );
    expect(asked).toEqual([
      {
        origin: "https://simple.sbivc.co.jp",
        request: {
          challenge,
          rpId: "sbivc.co.jp",
          allowCredentials: [],
          userVerification: "required",
        },
      },
    ]);
    expect(calls).toHaveLength(2);
    expect(calls[1]!.cookie).toContain("JSESSIONID=jsession");
    expect(calls[1]!.body).toEqual({
      event: "loginWithPasskey",
      data: { challenge, ...ASSERTION },
    });
    expect(session.secureKey).toBe("secure");
    expect(session.cookies.awsAlbApp).toEqual(["app0", "app1", "app2", "app3"]);
    // The login record is written after the signature and before it is posted.
    expect(callsWhenRecorded).toBe(1);
  });

  test("a refused signature posts no login and records none", async () => {
    const { calls, fetcher } = site();
    let recorded = false;
    const refused = createPasskeySession(
      async () => {
        throw new Error("login-refused");
      },
      fetcher,
      async () => {
        recorded = true;
      },
    );
    await expect(refused).rejects.toThrow("login-refused");
    expect(calls).toHaveLength(1);
    expect(recorded).toBe(false);
  });

  test.each([
    [{ rpId: "example.com" }, "passkey_initiation_rejected"],
    [{ userVerification: "preferred" }, "passkey_initiation_rejected"],
    [{ challenge: "not base64url!" }, "invalid_passkey_challenge"],
  ])("the vault is not asked for %p", async (opened, code) => {
    const sign: SignPasskey = async () => {
      throw new Error("must not be asked");
    };
    await expect(createPasskeySession(sign, site(opened).fetcher)).rejects.toThrow(code);
  });
});
