import { describe, expect, spyOn, test } from "bun:test";
import { StopConditionError } from "../src/types";
import { FakeR2Bucket } from "../../../packages/collection/test/fake-bucket";
import { ASSERTION, passkeyBindings } from "../../../packages/collection/test/login-fixture";
import * as lease from "../../../packages/collection/src/schedule-lease";
import * as protection from "../src/login-protection";
import { runSharedCollection } from "../src/worker";

/** A run whose login page asks for the passkey once. */
async function run(bindings: ReturnType<typeof passkeyBindings>, signal?: AbortSignal) {
  const data = new FakeR2Bucket();
  let signature: unknown;
  const quiet = (["log", "warn", "error"] as const).map((level) =>
    spyOn(console, level).mockImplementation(() => {}),
  );
  const spies = [
    ...quiet,
    spyOn(protection, "loginWithPasskey").mockImplementation(async (_browser, sign) => {
      signature = await sign({
        origin: "https://my.jcb.co.jp",
        request: { challenge: "c3ludGhldGlj", rpId: "my.jcb.co.jp", allowCredentials: [] },
      });
      throw new Error("synthetic end of the login");
    }),
  ];
  if (signal)
    spies.push(
      spyOn(lease, "withCollectionLease").mockImplementation((async (
        _env: unknown,
        _source: unknown,
        work: (signal: AbortSignal) => Promise<unknown>,
      ) => work(signal)) as never) as never,
    );
  const env = {
    COLLECTOR_SCHEMA_VERSION: "myjcb-worker-poc-v1",
    MYJCB_CARD_SWITCH: JSON.stringify({
      "first-card": { root: "jcb-card-w", cards: ["recruit-card"] },
    }),
    DATA: data,
    ...bindings,
  } as unknown as Env;
  try {
    const result = await runSharedCollection(env, "scheduled").catch((error: unknown) => error);
    return { result, data, signature };
  } finally {
    for (const spy of spies) spy.mockRestore();
  }
}

describe("the vault's signature", () => {
  test("answers the page's request unchanged", async () => {
    const asked: unknown[] = [];
    const { signature, result } = await run(
      passkeyBindings((request) => {
        asked.push(request);
        return { status: "ok", assertion: ASSERTION };
      }),
    );
    expect(asked).toEqual([
      { challenge: "c3ludGhldGlj", rpId: "my.jcb.co.jp", allowCredentials: [] },
    ]);
    expect(signature).toEqual(ASSERTION);
    expect(result).toMatchObject({
      blockers: [{ code: "login" }, { code: "card_switch_stopped" }],
    });
  });

  test("a refusal fails the connection with the vault's code and is not asked again", async () => {
    let asked = 0;
    const { result } = await run(
      passkeyBindings(() => {
        asked += 1;
        return { status: "unavailable" };
      }),
    );
    expect(asked).toBe(1);
    expect(result).toMatchObject({
      status: "failed",
      persistence: "persisted",
      blockers: [
        { connectionId: "first-card", code: "login-unavailable" },
        { connectionId: "first-card--recruit-card", code: "card_switch_stopped" },
      ],
    });
  });

  test("a lease that ends during the signature stores nothing", async () => {
    const reason = new lease.CollectionLeaseAbort("collection_deadline_exceeded");
    const controller = new AbortController();
    const { result, data } = await run(
      passkeyBindings(() => {
        controller.abort(reason);
        return new Promise(() => {});
      }),
      controller.signal,
    );
    expect(result).toBe(reason);
    expect(data.entries.size).toBe(0);
  });
});

describe("safe passkey diagnostics", () => {
  test("keeps the diagnostic code separate from the upstream message", () => {
    const error = new StopConditionError("sensitive upstream detail", "passkey-assertion");
    expect(error.code).toBe("passkey-assertion");
    expect(error.code).not.toContain(error.message);
  });

  test("does not mistake login-page help text for a secret-question challenge", () => {
    const html = "<p>秘密の質問を忘れた場合</p>";
    expect(protection.humanChallengeReason(html, true)).toBeUndefined();
    expect(protection.humanChallengeReason(html, false)).toBe("secret-question");
  });
});
