import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { ASSERTION } from "../../../packages/collection/test/login-fixture";
import { createPasskeySession } from "../src/passkey";
import { logRefusal } from "../src/refusal";

const MARKER = "PRIVATE_PROVIDER_TEXT_9c1e";
const warn = spyOn(console, "warn").mockImplementation(() => {});
afterEach(() => {
  warn.mockClear();
});
const lines = () => warn.mock.calls.map(([line]) => JSON.parse(String(line)) as unknown);

const html = (title: string, headers: Record<string, string> = {}) =>
  new Response(`<!DOCTYPE html><head><title>${title}</title></head><p>${MARKER}</p>`, {
    status: 403,
    headers: { "content-type": "text/html; charset=UTF-8", ...headers },
  });

describe("the line of a refused session request", () => {
  test("an ended session is told from a refused caller, with the location that answered", async () => {
    await logRefusal("keepalive", html("ログインしていません"));
    await logRefusal(
      "keepalive",
      html("403｜SBI VCトレード｜暗号資産", { "cf-ray": "8f00000000000000-NRT" }),
    );
    expect(lines()).toEqual([
      {
        message: "sbi_vc_refused",
        request: "keepalive",
        httpStatus: 403,
        page: "signed-out",
        mitigated: "none",
        colo: "unknown",
      },
      {
        message: "sbi_vc_refused",
        request: "keepalive",
        httpStatus: 403,
        page: "access-denied",
        mitigated: "none",
        colo: "NRT",
      },
    ]);
  });

  test("provider text outside the closed values is never copied", async () => {
    await logRefusal(
      "keepalive",
      html(MARKER, { "cf-mitigated": MARKER, "cf-ray": `1-${MARKER}` }),
    );
    await logRefusal("keepalive", Response.json({ meta: { status: MARKER } }, { status: 403 }));
    await logRefusal(
      "keepalive",
      new Response(null, { status: 403, headers: { "cf-mitigated": "challenge" } }),
    );
    expect(lines()).toMatchObject([
      { page: "other-html", mitigated: "other", colo: "unknown" },
      { page: "not-html", mitigated: "none" },
      { page: "not-html", mitigated: "challenge" },
    ]);
    expect(JSON.stringify(warn.mock.calls)).not.toContain(MARKER);
  });

  test("a body that breaks off does not hide the refusal", async () => {
    const broken = new ReadableStream({
      start: (controller) => controller.error(new Error(MARKER)),
    });
    await logRefusal(
      "keepalive",
      new Response(broken, { status: 403, headers: { "content-type": "text/html" } }),
    );
    expect(lines()).toMatchObject([{ httpStatus: 403, page: "unreadable" }]);
  });

  test("a sign-in names which of its two requests was refused", async () => {
    const opened = () =>
      Response.json({
        meta: { status: "OK" },
        body: { challenge: "c3ludGhldGlj", rpId: "sbivc.co.jp", userVerification: "required" },
      });
    let asked = 0;
    const signIn = (answers: Response[]) =>
      createPasskeySession(
        async () => {
          asked += 1;
          return ASSERTION;
        },
        (async () => answers.shift()!) as unknown as typeof fetch,
      );
    await expect(signIn([html("403｜SBI VCトレード")])).rejects.toThrow("passkey_http_403");
    expect(asked).toBe(0);
    await expect(signIn([opened(), html("other")])).rejects.toThrow("passkey_http_403");
    expect(lines()).toMatchObject([
      { request: "passkey-initiate", page: "access-denied" },
      { request: "passkey-login", page: "other-html" },
    ]);
  });
});
