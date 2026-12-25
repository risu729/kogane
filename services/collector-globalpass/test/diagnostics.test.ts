import { describe, expect, test, spyOn } from "bun:test";
import { logEvent, relayRunId, withRunId } from "../src/log-context";
// @ts-expect-error runtime container module is tested directly
import { createBrowserDiagnostics } from "../container/diagnostics.mjs";
// @ts-expect-error runtime container module is tested directly
import { signOut } from "../container/logout.mjs";
const runId = "01234567-89ab-4cde-8fab-0123456789ab";
describe("GLOBAL PASS diagnostic boundaries", () => {
  test("signoff reports a closed durable flag without replacing complete collection", async () => {
    const lines: string[] = [];
    const spy = spyOn(console, "log").mockImplementation((line) => lines.push(String(line)));
    try {
      for (const failure of [
        "count",
        "missing",
        "two",
        "click",
        "navigation",
        "refused",
        "still-signed-in",
        "hanging",
        "none",
      ]) {
        const fail = (stage: string) => {
          if (failure === stage) throw new Error("private-provider-text");
        };
        let clicked = false;
        const page = {
          locator: (selector: string) => ({
            count: async () => {
              if (selector === "#logoutArea") {
                if (failure === "hanging") return new Promise<number>(() => {});
                return failure === "still-signed-in" ? 1 : 0;
              }
              expect(selector).toBe("#logoutArea a:visible");
              fail("count");
              return failure === "missing" ? 0 : failure === "two" ? 2 : 1;
            },
            click: async () => {
              fail("click");
              clicked = true;
            },
          }),
          waitForURL: async (signedOff: (url: URL) => boolean) => {
            fail("navigation");
            expect(signedOff(new URL("https://bank.test/p/login/SYNTHETIC"))).toBe(true);
            expect(signedOff(new URL("https://bank.test/p/statementInquiry/S"))).toBe(false);
          },
          waitForResponse: async (isAnswer: (response: object) => boolean) => {
            const response = (path: string, status: number, navigation = true) => ({
              url: () => `https://bank.test${path}`,
              status: () => status,
              ok: () => status < 300,
              request: () => ({ isNavigationRequest: () => navigation }),
            });
            const seen = [
              response("/p/login/image.png", 200, false),
              response("/p/statementInquiry/S", 200),
              response("/p/login/SYNTHETIC", 302),
              response("/p/login/SYNTHETIC", failure === "refused" ? 500 : 200),
            ];
            const answer = seen.find(isAnswer);
            expect(answer).toBe(seen[3]!);
            return answer;
          },
        };
        const diagnostic = createBrowserDiagnostics("invalid");
        expect(await signOut(page, diagnostic, 200)).toEqual({
          type: "logout",
          failed: failure !== "none",
        });
        if (["missing", "two"].includes(failure)) expect(clicked).toBe(false);
        expect(diagnostic.failedStage).toBeUndefined();
      }
      expect(lines.join("\n")).not.toContain("private-");
    } finally {
      spy.mockRestore();
    }
  });
  test("preserves relay routing and accepts only run UUID metadata", () => {
    const url = new URL(withRunId("wss://relay.test/tcp?network=tamia", runId));
    expect(url.searchParams.get("network")).toBe("tamia");
    expect(relayRunId(url)).toBe(runId);
    expect(relayRunId(new URL("https://relay.test/?runId=private-account-value"))).toBeUndefined();
  });
  test("emits stage, UUID, status and safe type without exception content", async () => {
    const lines: string[] = [];
    const spy = spyOn(console, "log").mockImplementation((line) => {
      lines.push(String(line));
    });
    const error = Object.assign(new Error("password=private-token; body=private-account"), {
      name: "private-secret-name",
    });
    try {
      const diag = createBrowserDiagnostics(withRunId("wss://relay.test/tcp", runId));
      await expect(
        diag.step("login-submit", async () => {
          diag.http(503);
          throw error;
        }),
      ).rejects.toBe(error);
      const text = lines.join("\n");
      expect(text).not.toContain("private-");
      expect(text).toContain(runId);
      expect(text).toContain('"httpStatus":503');
      expect(text).toContain('"errorType":"UnknownError"');
      expect(text).toContain('"stage":"login-submit"');
    } finally {
      spy.mockRestore();
    }
  });
  test("logging failure cannot replace the original exception", async () => {
    const spy = spyOn(console, "log").mockImplementation(() => {
      throw new Error("logger unavailable");
    });
    const original = new Error("original");
    try {
      await expect(
        createBrowserDiagnostics("invalid").step("challenge", async () => {
          throw original;
        }),
      ).rejects.toBe(original);
    } finally {
      spy.mockRestore();
    }
  });
  test("snapshots an adversarial error name once before allowlisting", async () => {
    const lines: string[] = [];
    const spy = spyOn(console, "log").mockImplementation((line) => {
      lines.push(String(line));
    });
    let reads = 0;
    const original = new Error("private-message");
    Object.defineProperty(original, "name", {
      get: () => (++reads === 1 ? "Error" : "private-name"),
    });
    try {
      try {
        await createBrowserDiagnostics("invalid").step("challenge", () => {
          throw original;
        });
      } catch (caught) {
        expect(caught === original).toBe(true);
      }
      expect(reads).toBe(1);
      expect(lines.join("\n")).not.toContain("private-");
    } finally {
      spy.mockRestore();
    }
  });
  test("Worker logging is best effort at each severity", () => {
    for (const level of ["log", "warn", "error"] as const) {
      const spy = spyOn(console, level).mockImplementation(() => {
        throw new Error("logger unavailable");
      });
      try {
        expect(() => logEvent(level, "{}")).not.toThrow();
      } finally {
        spy.mockRestore();
      }
    }
  });
});
