import { FakeR2Bucket } from "../../../packages/collection/test/fake-bucket";
import { ASSERTION, passkeyBindings } from "../../../packages/collection/test/login-fixture";
import * as lease from "../../../packages/collection/src/schedule-lease";
import { afterEach, describe, expect, mock, spyOn, test } from "bun:test";
import {
  logFailure,
  MoneyForwardHttpError,
  MoneyForwardProtocolError,
  safeFailure,
} from "../src/diagnostics";
import { collectMoneyForward } from "../src/moneyforward";
import { persistSharedRun } from "../src/shared-collection";
import { runSharedCollection } from "../src/worker";

afterEach(() => mock.restore());
const PRIVATE = "private-body-token-cookie-email-account-id";
const sign = async () => ASSERTION;
/** A vault that refuses to sign (ADR 0160). */
const REFUSED = passkeyBindings(() => ({ status: "refused" }));
function captureLogs() {
  const lines: string[] = [];
  spyOn(console, "log").mockImplementation((line) => {
    lines.push(String(line));
  });
  spyOn(console, "error").mockImplementation((line) => {
    lines.push(String(line));
  });
  return lines;
}
/** A synthetic Money Forward; nothing leaves the test. */
function syntheticProvider(accounts: readonly string[], failingRoute?: string) {
  const csrf = '<meta name="csrf-token" content="synthetic-csrf">';
  return spyOn(globalThis, "fetch").mockImplementation((async (input: string | URL | Request) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const route = `${url.hostname}${url.pathname}`;
    if (failingRoute !== undefined && route.startsWith(failingRoute))
      return new Response(PRIVATE, { status: 503 });
    if (route === "id.moneyforward.com/sign_in") return new Response(csrf);
    if (route === "id.moneyforward.com/webauthn/assertion/options")
      return Response.json({ challenge: "synthetic-challenge" });
    if (route === "id.moneyforward.com/webauthn/assertion")
      return Response.json({ redirectPath: "/me" });
    if (route === "id.moneyforward.com/me") return new Response("<html></html>");
    if (route === "moneyforward.com/accounts")
      return new Response(
        `<a href="/sign_out">out</a>${accounts.map((hash) => `<a href="/accounts/show/${hash}">x</a>`).join("")}`,
      );
    if (route.startsWith("moneyforward.com/accounts/show/")) {
      const hash = url.pathname.slice("/accounts/show/".length);
      return new Response(
        `${csrf}<input name="account[id_hash]" value="${hash}"><input name="service[id]" value="1">`,
      );
    }
    if (route === "moneyforward.com/cf/fetch") return new Response("<table></table>");
    return new Response("unexpected", { status: 404 });
  }) as typeof fetch);
}

function fixture(data: FakeR2Bucket, bindings: object = passkeyBindings()) {
  return Object.assign({} as Env, {
    ...bindings,
    COLLECTOR_SCHEMA_VERSION: "test",
    DATA: data,
  });
}

describe("Money Forward safe stage diagnostics", () => {
  test("unknown or hostile errors cannot disclose data or break diagnostics", () => {
    const error = Object.assign(new Error(PRIVATE), { name: PRIVATE, status: 503 });
    expect(safeFailure(error)).toEqual({
      errorType: "UnknownError",
      failureCode: "operation_failed",
    });
    const hostile = new MoneyForwardHttpError(503);
    Object.defineProperty(hostile, "status", {
      get() {
        throw new Error(PRIVATE);
      },
    });
    expect(safeFailure(hostile)).toEqual({
      errorType: "UnknownError",
      failureCode: "operation_failed",
    });
    spyOn(console, "error").mockImplementation(() => {
      throw new Error(PRIVATE);
    });
    expect(logFailure("test-run", "passkey-options", error).errorType).toBe("UnknownError");
  });

  test("passkey options HTTP failure preserves stage and status but never body or token", async () => {
    const stages: string[] = [];
    try {
      await collectMoneyForward({
        sign,
        onStage: (stage) => {
          stages.push(stage);
        },
        fetcher: async (input) =>
          String(input).endsWith("/sign_in")
            ? new Response(`<meta name="csrf-token" content="${PRIVATE}">`)
            : new Response(PRIVATE, { status: 503 }),
      });
      throw new Error("expected failure");
    } catch (error) {
      expect(stages).toEqual(["login-entry", "passkey-options"]);
      expect(safeFailure(error)).toEqual({
        errorType: "MoneyForwardHttpError",
        failureCode: "provider_http_failed",
        httpStatus: 503,
      });
      expect(JSON.stringify(safeFailure(error))).not.toContain(PRIVATE);
    }
  });

  test("redirect limit failure omits response-controlled paths and cookie names", async () => {
    try {
      await collectMoneyForward({
        sign,
        fetcher: async () =>
          new Response(null, {
            status: 302,
            headers: {
              location: `https://id.moneyforward.com/${PRIVATE}`,
              "set-cookie": `${PRIVATE}=value; Secure; Path=/`,
            },
          }),
      });
      throw new Error("expected failure");
    } catch (error) {
      expect(safeFailure(error)).toMatchObject({
        failureCode: "provider_protocol_failed",
        reasonCode: "redirect-limit",
      });
      expect(String(error)).not.toContain(PRIVATE);
    }
  });

  test("broken stage callback does not prevent provider requests", async () => {
    let calls = 0;
    await expect(
      collectMoneyForward({
        sign,
        onStage: () => {
          throw new Error("logger failed");
        },
        fetcher: async () => {
          calls++;
          return new Response(PRIVATE, { status: 503 });
        },
      }),
    ).rejects.toThrow("Money Forward");
    expect(calls).toBe(1);
  });

  test("a refused signature still records a failed shared terminal when logging fails", async () => {
    const data = new FakeR2Bucket();
    spyOn(console, "log").mockImplementation(() => {
      throw new Error(PRIVATE);
    });
    spyOn(console, "error").mockImplementation(() => {
      throw new Error(PRIVATE);
    });
    syntheticProvider(["hash-a"]);
    const response = await runSharedCollection(fixture(data, REFUSED));
    expect(response.status).not.toBe("success");
    const result = response as { terminalKey: string; persistence: string };
    expect(result.persistence).toBe("persisted");
    const terminal = data.entries.get(result.terminalKey);
    expect(JSON.parse(new TextDecoder().decode(terminal!.bytes)).providerOutcome).toBe("failed");
    const contents = [...data.entries.values()]
      .map((e) => new TextDecoder().decode(e.bytes))
      .join("\n");
    expect(contents).toContain("login-refused");
    expect(contents).not.toContain(PRIVATE);
  });

  test("traces each provider request of a failing run without the passkey material", async () => {
    const lines: Array<Record<string, unknown>> = [];
    const capture = (line: unknown) => {
      lines.push(JSON.parse(String(line)) as Record<string, unknown>);
    };
    spyOn(console, "log").mockImplementation(capture);
    spyOn(console, "warn").mockImplementation(capture);
    spyOn(console, "error").mockImplementation(capture);
    let calls = 0;
    spyOn(globalThis, "fetch").mockImplementation((async (input: RequestInfo | URL) => {
      calls += 1;
      if (String(input).endsWith("/sign_in"))
        return new Response(`<meta name="csrf-token" content="${PRIVATE}">`);
      if (calls === 2) return Response.json({ challenge: "synthetic-challenge" });
      // A transport error quoting the signature: registration must remove it.
      throw new Error(`refused ${ASSERTION.signature} ${ASSERTION.userHandle}`);
    }) as typeof fetch);
    const response = await runSharedCollection(fixture(new FakeR2Bucket()));
    expect(response.status).toBe("failed");
    const trace = lines.filter((line) => line.event === "collector-trace");
    expect(trace).toContainEqual(
      expect.objectContaining({
        source: "moneyforward-me",
        stage: "passkey-assert",
        op: "collect",
        kind: "http",
        host: "id.moneyforward.com",
        path: "/webauthn/assertion",
        message: "refused <secret> <secret>",
      }),
    );
    expect(trace.at(-1)).toMatchObject({ op: "collect", kind: "op", outcome: "failed" });
    for (const forbidden of [PRIVATE, ...Object.values(ASSERTION)])
      expect(JSON.stringify(trace)).not.toContain(forbidden);
  });

  test("failed shared upload publishes no terminal and keeps diagnostics safe", async () => {
    const logs = captureLogs();
    const data = new FakeR2Bucket({
      beforePut: () => {
        throw new Error(PRIVATE);
      },
    });
    syntheticProvider(["hash-a"]);
    const response = await runSharedCollection(fixture(data, REFUSED));
    expect(response.status).not.toBe("success");
    const result = response as { persistence: string };
    expect(result.persistence).toBe("incomplete");
    expect([...data.entries.keys()].some((key) => key.endsWith("/terminal.json"))).toBe(false);
    expect(logs.join()).not.toContain(PRIVATE);
  });
});

describe("diagnostics snapshot error properties once", () => {
  test("stateful allowed-first name, status and reason getters never leak later values", () => {
    let nameReads = 0;
    const generic = new Error(PRIVATE);
    Object.defineProperty(generic, "name", { get: () => (++nameReads === 1 ? "Error" : PRIVATE) });
    expect(safeFailure(generic)).toEqual({ errorType: "Error", failureCode: "operation_failed" });
    expect(nameReads).toBe(1);

    let statusReads = 0;
    let reasonReads = 0;
    const protocol = new MoneyForwardProtocolError("invalid-response", 503);
    Object.defineProperty(protocol, "status", { get: () => (++statusReads === 1 ? 503 : PRIVATE) });
    Object.defineProperty(protocol, "reasonCode", {
      get: () => (++reasonReads === 1 ? "invalid-response" : PRIVATE),
    });
    const detail = safeFailure(protocol);
    expect(detail).toEqual({
      errorType: "MoneyForwardProtocolError",
      failureCode: "provider_protocol_failed",
      httpStatus: 503,
      reasonCode: "invalid-response",
    });
    expect(statusReads).toBe(1);
    expect(reasonReads).toBe(1);
    expect(JSON.stringify(detail)).not.toContain(PRIVATE);
  });
});

// INV05: a run that did not finish its collection never learned how many
// account details and monthly fragments there were, so its result and its
// stored manifest leave both counts out instead of reporting 0. A finished
// run reports what it read; an empty account list is a failed run.
// The provider is a synthetic `fetch`; nothing leaves the test.
describe("Money Forward run counts are reported only when the collection finished", () => {
  const COUNT_FIELDS = ["accountDetailCount", "monthlyFragmentCount"] as const;

  async function storedManifest(data: FakeR2Bucket, terminalKey: string) {
    const terminal = JSON.parse(new TextDecoder().decode(data.entries.get(terminalKey)!.bytes)) as {
      artifacts: { artifactKey: string; storageRef: { key: string } }[];
    };
    const entry = terminal.artifacts.find((artifact) => artifact.artifactKey === "manifest.json");
    if (entry === undefined) return undefined;
    return JSON.parse(new TextDecoder().decode(data.entries.get(entry.storageRef.key)!.bytes));
  }

  for (const [label, accounts, counts] of [
    ["two accounts", ["hash-a", "hash-b"], { accountDetailCount: 2, monthlyFragmentCount: 24 }],
  ] as const) {
    test(`a finished run reports its counts (${label})`, async () => {
      captureLogs();
      const data = new FakeR2Bucket();
      syntheticProvider(accounts);
      // Requested, so that the day the test runs does not change the month count.
      const result = await runSharedCollection(fixture(data), "all");
      expect(result.status).toBe("success");
      expect(result).toMatchObject(counts);
      expect(await storedManifest(data, result.terminalKey)).toMatchObject(counts);
    });
  }

  for (const [label, failingRoute] of [
    ["the passkey options", "id.moneyforward.com/webauthn/assertion/options"],
    ["an account detail", "moneyforward.com/accounts/show/"],
    ["a monthly fragment", "moneyforward.com/cf/fetch"],
  ] as const) {
    test(`a run stopped at ${label} leaves both counts out`, async () => {
      const logs = captureLogs();
      const data = new FakeR2Bucket();
      syntheticProvider(["hash-a", "hash-b"], failingRoute);
      const result = await runSharedCollection(fixture(data));
      expect(result.status).toBe("failed");
      expect(result.failureCount).toBe(1);
      expect(result.persistence).toBe("persisted");
      for (const field of COUNT_FIELDS) expect(Object.hasOwn(result, field)).toBe(false);
      // A failed run keeps no artifact, so no manifest carries a count either.
      expect(await storedManifest(data, result.terminalKey)).toBeUndefined();
      expect(logs.join()).not.toContain(PRIVATE);
    });
  }

  test("a list without accounts fails the run, because this login must show some", async () => {
    const logs = captureLogs();
    const data = new FakeR2Bucket();
    syntheticProvider([]);
    const result = await runSharedCollection(fixture(data));
    expect(result.status).toBe("failed");
    expect(logs.join("\n")).toContain("no-linked-account");
    for (const field of COUNT_FIELDS) expect(Object.hasOwn(result, field)).toBe(false);
  });

  test("a run without a signature sends none, records no login and leaves both counts out", async () => {
    captureLogs();
    const data = new FakeR2Bucket();
    const fetch = syntheticProvider(["hash-a"]);
    const log = spyOn(console, "warn").mockImplementation(() => {});
    const result = await runSharedCollection(fixture(data, REFUSED));
    expect(fetch.mock.calls.map(([url]) => String(url))).toEqual([
      "https://id.moneyforward.com/sign_in",
      "https://id.moneyforward.com/webauthn/assertion/options",
    ]);
    expect(result.status).toBe("failed");
    const terminal = JSON.parse(
      new TextDecoder().decode(data.entries.get(result.terminalKey)!.bytes),
    );
    expect(terminal).toMatchObject({ providerOutcome: "failed", safeErrorCode: "login-refused" });
    expect([...data.entries.keys()]).toEqual([result.terminalKey]);
    // A login record names a missing database here, so silence means none was tried.
    expect(log.mock.calls.join()).not.toContain("provider-login-unrecorded");
    for (const field of COUNT_FIELDS) expect(Object.hasOwn(result, field)).toBe(false);
  });

  test("a lease that ends during the signature stores nothing", async () => {
    captureLogs();
    const reason = new lease.CollectionLeaseAbort("collection_deadline_exceeded");
    spyOn(lease, "withCollectionLease").mockImplementation((async (
      _env: unknown,
      _source: string,
      run: (signal: AbortSignal) => Promise<unknown>,
    ) => {
      const controller = new AbortController();
      vaultAsked = () => controller.abort(reason);
      return run(controller.signal);
    }) as unknown as typeof lease.withCollectionLease);
    let vaultAsked = () => {};
    const data = new FakeR2Bucket();
    const fetch = syntheticProvider(["hash-a"]);
    const vault = passkeyBindings(() => {
      vaultAsked();
      return new Promise(() => {});
    });
    await expect(runSharedCollection(fixture(data, vault))).rejects.toBe(reason);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect([...data.entries.keys()]).toEqual([]);
  });

  test("a successful input without its account count derives no identity", async () => {
    const data = new FakeR2Bucket();
    const outcome = await persistSharedRun(data, {
      schemaVersion: "test",
      runId: "3f2504e0-4f89-41d3-9a0c-0305e82c3301",
      startedAt: "2026-09-11T21:15:00.000Z",
      completedAt: "2026-09-11T21:17:00.000Z",
      status: "success",
      artifacts: [
        {
          dataset: "accounts-index",
          filename: "accounts.html",
          mediaType: "text/html; charset=utf-8",
          body: "<html>synthetic index</html>",
        },
      ],
      failures: [],
    });
    expect(outcome.identity).toBe("identity_incomplete");
    const manifest = await storedManifest(data, outcome.result.terminalKey);
    for (const field of COUNT_FIELDS) expect(Object.hasOwn(manifest, field)).toBe(false);
  });
});
