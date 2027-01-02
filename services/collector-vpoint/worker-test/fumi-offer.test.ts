import { env } from "cloudflare:workers";
import { evictDurableObject, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { VPointSession } from "../src/session";
import {
  FUMI_MANIFEST_JSON,
  FUMI_MANIFEST_VERSION,
  FUMI_PLUGIN_ID,
  FUMI_PREVIOUS_MANIFEST_JSON,
  FUMI_PREVIOUS_MANIFEST_VERSION,
  fumiRequestSha256,
  sha256,
  type FumiOfferRequest,
} from "../src/fumi-offer";
import { VPOINT_EMAIL_SUBJECT } from "../src/email";

const stubs: DurableObjectStub<VPointSession>[] = [];
beforeAll(async () => {
  // The real lease API needs only its operational table, not the financial schema.
  await env.SCHEDULE_DB.exec(
    "CREATE TABLE IF NOT EXISTS collection_execution_leases (source TEXT PRIMARY KEY,lease_ref TEXT,started_at TEXT,heartbeat_at TEXT)",
  );
});
beforeEach(() => {
  vi.spyOn(globalThis, "fetch").mockRejectedValue(
    new Error("Unexpected synthetic network request"),
  );
});
afterEach(async () => {
  for (const stub of stubs.splice(0))
    await runInDurableObject(stub, async (_instance, state) => state.storage.deleteAll());
  vi.restoreAllMocks();
});
async function fixture(age = 1000) {
  const stub = env.VPOINT_SESSION.get(env.VPOINT_SESSION.newUniqueId());
  stubs.push(stub);
  const requestedAt = new Date(Date.now() - age).toISOString();
  await runInDurableObject(stub, async (_instance, state) =>
    state.storage.put("email-challenge", {
      version: 1,
      requestedAt,
      codePageUrl: "https://tsite.jp/tm/pc/login/STKIp0002042.do",
      codeForm: [["org.apache.struts.taglib.html.TOKEN", "synthetic-token"]],
      cookies: [
        {
          name: "JSID",
          value: "synthetic-challenge-cookie",
          domain: "tsite.jp",
          path: "/",
          secure: true,
          expiresAt: null,
        },
      ],
    }),
  );
  const receivedAt = new Date().toISOString();
  const request: FumiOfferRequest = {
    schemaVersion: 1,
    kind: "owner",
    operationId: "a".repeat(64),
    requestSha256: "",
    attempt: { generation: 1, expiresAt: Date.now() + 5000 },
    source: { eventId: "b".repeat(64), rawSha256: "c".repeat(64), receivedAt },
    pluginId: FUMI_PLUGIN_ID,
    manifestVersion: FUMI_MANIFEST_VERSION,
    manifestSha256: await sha256(FUMI_MANIFEST_JSON),
    input: {
      subject: VPOINT_EMAIL_SUBJECT,
      text: "認証コード 123456\n--------------------\nhttps://example.invalid/12345",
      envelope: {
        from: "provider@example.invalid",
        to: "synthetic-otp@example.invalid",
        receivedAt,
      },
    },
  };
  request.requestSha256 = await fumiRequestSha256(request);
  return { stub, request };
}
const status = (request: FumiOfferRequest) => ({
  schemaVersion: 1 as const,
  operationId: request.operationId,
  requestSha256: request.requestSha256,
});
/** The form without the digests and the attempt (ADR 0111, amendment 2027-01-02). */
function shortForm(request: FumiOfferRequest) {
  const { requestSha256: _digest, attempt: _attempt, manifestSha256: _pin, ...short } = request;
  return short;
}
async function pauseAlarm(stub: DurableObjectStub<VPointSession>) {
  await runInDurableObject(stub, async (_instance, state) =>
    state.storage.setAlarm(Date.now() + 600_000),
  );
}
function provider() {
  return vi.mocked(globalThis.fetch).mockImplementation(async (input) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (!["tsite.jp", "mypage.tsite.jp"].includes(url.hostname))
      throw new Error("Unexpected synthetic host");
    if (url.pathname.endsWith("STKIp0002045.do"))
      return new Response(null, {
        status: 302,
        headers: {
          location: "https://mypage.tsite.jp/?hid=1",
          "set-cookie": "AUTH=synthetic; Domain=tsite.jp; Path=/; Secure",
        },
      });
    if (url.pathname.startsWith("/api/"))
      return Response.json({
        status: { code: "0000" },
        results:
          url.pathname.endsWith("tpoint_history") || url.pathname.endsWith("tmoney_history")
            ? { total: 0, history: [], graph: {} }
            : {},
      });
    return new Response("<html>synthetic</html>");
  });
}
describe("private durable owner offers", () => {
  it("accepts once, survives eviction, and rejects a changed immutable request", async () => {
    const { stub, request } = await fixture();
    expect((await stub.fumiOffer(request)).result).toBe("handled");
    await pauseAlarm(stub);
    await evictDurableObject(stub);
    expect(await stub.fumiReceipt(status(request))).toEqual({
      ...status(request),
      result: "handled",
    });
    expect(await stub.fumiOffer({ ...request, attempt: { generation: 2, expiresAt: 0 } })).toEqual({
      ...status(request),
      result: "handled",
    });
    const changed = { ...request, input: { ...request.input, text: "5678" } };
    changed.requestSha256 = await fumiRequestSha256(changed);
    expect((await stub.fumiOffer(changed)).result).toBe("rejected");
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });
  it("accepts a code still pinned to the previous manifest while Fumi pins the new one", async () => {
    const { stub, request } = await fixture();
    request.manifestVersion = FUMI_PREVIOUS_MANIFEST_VERSION;
    request.manifestSha256 = await sha256(FUMI_PREVIOUS_MANIFEST_JSON);
    request.requestSha256 = await fumiRequestSha256(request);
    expect((await stub.fumiOffer(request)).result).toBe("handled");
    await pauseAlarm(stub);
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });
  it("accepts the shorter form, whatever its manifest version, by its operation id alone", async () => {
    const { stub, request } = await fixture();
    const short = { ...shortForm(request), manifestVersion: "9.9.9" };
    const { schemaVersion, operationId } = short;
    expect(await stub.fumiReceipt({ schemaVersion, operationId })).toStrictEqual({
      schemaVersion,
      operationId,
      result: "not_found",
    });
    const handled = { schemaVersion, operationId, result: "handled" };
    expect(await stub.fumiOffer(short)).toStrictEqual(handled);
    await pauseAlarm(stub);
    await evictDurableObject(stub);
    expect(await stub.fumiOffer(short)).toStrictEqual(handled);
    expect(await stub.fumiOffer({ ...short, input: {} })).toStrictEqual(handled);
    expect(await stub.fumiReceipt({ schemaVersion, operationId })).toStrictEqual(handled);
    // Fumi can go back to the earlier form: the stored digest is the body's.
    const requestSha256 = await fumiRequestSha256(short);
    expect(await stub.fumiOffer({ ...short, requestSha256 })).toStrictEqual({
      ...handled,
      requestSha256,
    });
    expect(
      (await stub.fumiReceipt({ schemaVersion, operationId, requestSha256: "0".repeat(64) }))
        .result,
    ).toBe("rejected");
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });
  it("keeps the body's digest through the job of an offer that sent none", async () => {
    provider();
    const { stub, request } = await fixture();
    const short = shortForm(request);
    expect((await stub.fumiOffer(short)).result).toBe("handled");
    await pauseAlarm(stub);
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    await pauseAlarm(stub);
    const { schemaVersion, operationId } = short;
    const sealed = { schemaVersion, operationId, requestSha256: await fumiRequestSha256(short) };
    expect(await stub.fumiReceipt(sealed)).toStrictEqual({ ...sealed, result: "handled" });
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    expect(await stub.fumiReceipt(sealed)).toStrictEqual({ ...sealed, result: "handled" });
  });
  it("answers a retry that lost its digest and attempt between two sends", async () => {
    const { stub, request } = await fixture();
    expect((await stub.fumiOffer(request)).result).toBe("handled");
    await pauseAlarm(stub);
    const { requestSha256: _digest, attempt: _attempt, ...resent } = request;
    const { schemaVersion, operationId } = request;
    const handled = { schemaVersion, operationId, result: "handled" };
    expect(await stub.fumiOffer(resent)).toStrictEqual(handled);
    expect(await stub.fumiReceipt({ schemaVersion, operationId })).toStrictEqual(handled);
  });
  it("accepts mail for a challenge requested three minutes earlier", async () => {
    const { stub, request } = await fixture(180_000);
    expect((await stub.fumiOffer(request)).result).toBe("handled");
    await pauseAlarm(stub);
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });
  it("serializes two operations against one challenge without two external attempts", async () => {
    const { stub, request } = await fixture();
    const second = {
      ...request,
      operationId: "d".repeat(64),
      source: { ...request.source, rawSha256: "e".repeat(64) },
    };
    second.requestSha256 = await fumiRequestSha256(second);
    const results = await Promise.all([stub.fumiOffer(request), stub.fumiOffer(second)]);
    await pauseAlarm(stub);
    expect(results.map((value) => value.result).sort()).toEqual(["handled", "retryable_error"]);
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });
  it("returns no-claim fallback for unrelated, ambiguous, pre-request and expired mail", async () => {
    for (const change of ["subject", "recipient", "ambiguous", "pre-request", "expired"]) {
      const { stub, request } = await fixture(change === "expired" ? 241_000 : 1000);
      if (change === "subject") request.input.subject = "Unrelated OTP";
      if (change === "recipient") request.input.envelope!.to = "other@example.invalid";
      if (change === "ambiguous") request.input.text = "1234 and 5678";
      if (change === "pre-request")
        request.source.receivedAt = request.input.envelope!.receivedAt = new Date(
          Date.now() - 10_000,
        ).toISOString();
      request.requestSha256 = await fumiRequestSha256(request);
      expect((await stub.fumiOffer(request)).result).toBe("not_applicable");
      expect((await stub.fumiReceipt(status(request))).result).toBe("not_applicable");
    }
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });
  it("rejects stale attempt claims and exposes not_found only while nothing was accepted", async () => {
    const { stub, request } = await fixture();
    request.attempt!.expiresAt = Date.now() - 1;
    expect((await stub.fumiOffer(request)).result).toBe("retryable_error");
    expect((await stub.fumiReceipt(status(request))).result).toBe("not_found");
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });
  it("continues durable auth through collection and a terminal, without retaining OTP bytes", async () => {
    const calls = provider();
    const { stub, request } = await fixture();
    expect((await stub.fumiOffer(request)).result).toBe("handled");
    await pauseAlarm(stub);
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    await pauseAlarm(stub);
    expect(await stub.getSession()).toContain("AUTH=synthetic");
    const mid = await runInDurableObject(stub, async (_instance, state) =>
      state.storage.get("fumi:job"),
    );
    expect(JSON.stringify(mid)).not.toContain("123456");
    expect(JSON.stringify(mid)).not.toContain("synthetic-token");
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    expect(
      await runInDurableObject(stub, async (_instance, state) =>
        state.storage.get(`fumi:receipt:${request.operationId}`),
      ),
    ).toMatchObject({ state: "complete", value: { result: "handled" } });
    expect((await env.DATA.list({ prefix: "runs/v-point/" })).objects.length).toBeGreaterThan(0);
    const count = calls.mock.calls.length;
    expect((await stub.fumiOffer(request)).result).toBe("handled");
    expect(calls).toHaveBeenCalledTimes(count);
  });
  it("aliases a second operation for the same message while the job stays exclusive", async () => {
    const { stub, request } = await fixture();
    expect((await stub.fumiOffer(request)).result).toBe("handled");
    await pauseAlarm(stub);
    const again = { ...request, operationId: "d".repeat(64) };
    again.requestSha256 = await fumiRequestSha256(again);
    expect((await stub.fumiOffer(again)).result).toBe("handled");
    expect(
      await runInDurableObject(stub, async (_instance, state) =>
        state.storage.get(`fumi:receipt:${again.operationId}`),
      ),
    ).toMatchObject({ state: "accepted_alias", value: { result: "handled" } });
    // A queued job keeps a later run from requesting another code.
    expect((await stub.ensureEmailChallenge("synthetic-another-run")).status).toBe("pending");
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });
  it("fails the receipt when the owner's collection writes no terminal", async () => {
    provider();
    const { stub, request } = await fixture();
    expect((await stub.fumiOffer(request)).result).toBe("handled");
    await pauseAlarm(stub);
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    await pauseAlarm(stub);
    vi.spyOn(env.DATA, "put").mockRejectedValue(new Error("synthetic_storage_refusal"));
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    expect(
      await runInDurableObject(stub, async (_instance, state) =>
        state.storage.get(`fumi:receipt:${request.operationId}`),
      ),
    ).toMatchObject({ state: "failed", value: { result: "handled" } });
    expect(
      await runInDurableObject(stub, async (_instance, state) => state.storage.get("fumi:job")),
    ).toBeUndefined();
  });
  function traceLines() {
    const lines: Array<Record<string, unknown>> = [];
    for (const level of ["log", "warn", "error"] as const)
      vi.spyOn(console, level).mockImplementation((value: unknown) => {
        const text = String(value);
        if (text.includes('"event":"collector-trace"')) lines.push(JSON.parse(text));
      });
    return lines;
  }
  it("traces each login request of the durable auth with the code and cookie as <secret>", async () => {
    const calls = provider();
    // A redirect that carries the code and the challenge cookie in its path:
    // only their registration keeps them out of the line.
    const fallback = calls.getMockImplementation()!;
    calls.mockImplementation(async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.pathname.endsWith("STKIp0002045.do"))
        return new Response(null, {
          status: 302,
          headers: {
            location: "https://mypage.tsite.jp/s/synthetic-challenge-cookie/c/123456/",
            "set-cookie": "AUTH=synthetic; Domain=tsite.jp; Path=/; Secure",
          },
        });
      return fallback(input, init);
    });
    const lines = traceLines();
    const { stub, request } = await fixture();
    expect((await stub.fumiOffer(request)).result).toBe("handled");
    await pauseAlarm(stub);
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    await pauseAlarm(stub);
    const auth = lines.filter((line) => line.stage === "email-auth-complete");
    const http = auth.filter((line) => line.kind === "http");
    expect(http.map((line) => [line.path, line.status])).toEqual([
      // Seven digits after a mixed-case prefix are masked like an account
      // number; the last two still tell the login screens apart.
      ["/tm/pc/login/STKIp**45.do", 302],
      ["/s/*/c/*/", 200],
      ["/", 200],
      ["/api/user_info", 200],
      ["/api/balance_info", 200],
    ]);
    expect(http[0]?.location).toEqual({ host: "mypage.tsite.jp", path: "/s/*/c/*/" });
    expect(auth.at(-1)).toMatchObject({ op: "email-auth-complete", outcome: "success" });
    const text = JSON.stringify(lines);
    for (const value of ["123456", "synthetic-challenge-cookie", "synthetic-token"])
      expect(text).not.toContain(value);
  });
  it("records the code submission as a provider login before it is sent (ADR 0140)", async () => {
    // Only the columns the collector writes; the full table is CORE 0127.
    await env.SCHEDULE_DB.exec(
      "CREATE TABLE IF NOT EXISTS provider_logins (id TEXT PRIMARY KEY,source TEXT NOT NULL,channel TEXT NOT NULL,attempted_at TEXT NOT NULL,claimed_by TEXT)",
    );
    await env.SCHEDULE_DB.exec("DELETE FROM provider_logins");
    const calls = provider();
    let recordedBeforeSubmit: number | undefined;
    const fallback = calls.getMockImplementation()!;
    calls.mockImplementation(async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.pathname.endsWith("STKIp0002045.do") && recordedBeforeSubmit === undefined)
        recordedBeforeSubmit = (
          await env.SCHEDULE_DB.prepare("SELECT COUNT(*) AS n FROM provider_logins").first<{
            n: number;
          }>()
        )?.n;
      return fallback(input, init);
    });
    const { stub, request } = await fixture();
    expect((await stub.fumiOffer(request)).result).toBe("handled");
    await pauseAlarm(stub);
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    await pauseAlarm(stub);
    expect(recordedBeforeSubmit).toBe(1);
    const rows = await env.SCHEDULE_DB.prepare(
      "SELECT source, channel, claimed_by FROM provider_logins",
    ).all();
    expect(rows.results).toEqual([{ source: "vpoint", channel: "email-code", claimed_by: null }]);
  });
  it("a rejected code is a failed email-auth-complete line with the reason", async () => {
    const calls = provider();
    const fallback = calls.getMockImplementation()!;
    calls.mockImplementation(async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.pathname.endsWith("STKIp0002045.do")) return new Response("<html>synthetic</html>");
      return fallback(input, init);
    });
    const lines = traceLines();
    const { stub, request } = await fixture();
    expect((await stub.fumiOffer(request)).result).toBe("handled");
    await pauseAlarm(stub);
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    expect(lines.find((line) => line.outcome === "failed")).toMatchObject({
      stage: "email-auth-complete",
      op: "email-auth-complete",
      message: "V Point email code was rejected or expired",
    });
  });
  it("traces each request of a new e-mail challenge without the member number", async () => {
    const form = '<form><input name="TID"><input name="NINSYO_CD"></form>';
    vi.mocked(globalThis.fetch).mockImplementation(async (input) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.hostname !== "tsite.jp") throw new Error("Unexpected synthetic host");
      // The code page answers with a Location that names the member number.
      if (url.pathname.endsWith("STKIp0002042.do"))
        return new Response(form, {
          headers: { location: "https://tsite.jp/m/482193765/" },
        });
      return new Response(form);
    });
    const lines = traceLines();
    const stub = env.VPOINT_SESSION.get(env.VPOINT_SESSION.newUniqueId());
    stubs.push(stub);
    expect((await stub.ensureEmailChallenge("11111111-1111-4111-8111-111111111111")).status).toBe(
      "created",
    );
    const http = lines.filter((line) => line.kind === "http");
    expect(http).toHaveLength(5);
    expect(http.every((line) => line.stage === "email-challenge-request")).toBe(true);
    expect(http.at(-1)?.location).toEqual({ host: "tsite.jp", path: "/m/*/" });
    expect(lines.at(-1)).toMatchObject({ op: "email-challenge-request", outcome: "success" });
    expect(lines.every((line) => line.runId === "11111111-1111-4111-8111-111111111111")).toBe(true);
    expect(JSON.stringify(lines)).not.toContain("482193765");
  });
  it("never replays an external attempt after an interrupted durable stage", async () => {
    const { stub, request } = await fixture();
    await stub.fumiOffer(request);
    await runInDurableObject(stub, async (_instance, state) => {
      const job = await state.storage.get<Record<string, unknown>>("fumi:job");
      if (!job) throw new Error("Synthetic job missing");
      delete job["code"];
      delete job["challenge"];
      job["stage"] = "authenticating";
      await state.storage.put("fumi:job", job);
      await state.storage.setAlarm(Date.now() + 600_000);
    });
    await evictDurableObject(stub);
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    expect((await stub.fumiReceipt(status(request))).result).toBe("handled");
    expect(
      await runInDurableObject(stub, async (_instance, state) =>
        state.storage.get(`fumi:receipt:${request.operationId}`),
      ),
    ).toMatchObject({ state: "uncertain" });
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });
  it("retries a challenge being created without consuming mail or advancing its receipt", async () => {
    const { stub, request } = await fixture();
    await runInDurableObject(stub, async (_instance, state) =>
      state.storage.put("email-requesting", {
        token: "synthetic-request",
        requestedAt: new Date().toISOString(),
      }),
    );
    expect((await stub.fumiOffer(request)).result).toBe("retryable_error");
    expect((await stub.fumiReceipt(status(request))).result).toBe("not_found");
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });
});
