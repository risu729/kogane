import { env } from "cloudflare:workers";
import { describe, expect, test } from "vitest";
import { runPrefix, storeArtifact } from "../src/storage";

describe("SbiVcSessionState", () => {
  test("starts with sanitized empty health state", async () => {
    const stub = env.SESSION_STATE.getByName("health-test");
    expect(await stub.getHealth()).toEqual({
      initializedAt: null,
      lastAttemptAt: null,
      lastSuccessAt: null,
      lastHttpStatus: null,
      lastGatewayStatus: null,
      lastCookieUpdateCount: 0,
      consecutiveFailures: 0,
      lastErrorCode: null,
      lastReauthAttemptAt: null,
      lastReauthSuccessAt: null,
      lastReauthErrorCode: null,
      manualAgreementPendingSince: null,
      lastSignatureFailure: null,
      sessionRefreshRequired: false,
    });
  });

  test("stores a sanitized collector artifact through the R2 binding", async () => {
    const runId = crypto.randomUUID();
    const prefix = runPrefix("2026-08-31T12:00:00.000Z", runId);
    const stored = await storeArtifact({
      bucket: env.DATA,
      prefix,
      runId,
      artifact: { dataset: "synthetic", body: JSON.stringify({ ok: true }) },
    });
    const object = await env.DATA.get(stored.key);
    expect(object).not.toBeNull();
    expect(await object!.json()).toEqual({ ok: true });
    expect(stored.sha256).toMatch(/^[0-9a-f]{64}$/u);
    expect(object!.checksums.sha256).toBeInstanceOf(ArrayBuffer);
    await expect(
      storeArtifact({
        bucket: env.DATA,
        prefix,
        runId,
        artifact: { dataset: "synthetic", body: JSON.stringify({ overwritten: true }) },
      }),
    ).rejects.toThrow("artifact_key_already_exists");
    await env.DATA.delete(stored.key);
  });
});
