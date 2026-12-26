import { FakeR2Bucket } from "../../../packages/collection/test/fake-bucket";
import { loginBindings, vaultBindings } from "../../../packages/collection/test/login-fixture";
import * as lease from "../../../packages/collection/src/schedule-lease";
import { describe, expect, spyOn, test } from "bun:test";
import { runSharedCollection } from "../src/worker";

async function trigger(manifestWriteFails = false) {
  const unavailable = () => {
    throw new Error("logger unavailable");
  };
  const spies = [
    spyOn(console, "log").mockImplementation(unavailable),
    spyOn(console, "error").mockImplementation(unavailable),
  ];
  const data = new FakeR2Bucket();
  data.faults = {
    beforePut: () => {
      if (manifestWriteFails) throw new Error("storage unavailable");
    },
  };
  let imports = 0;
  try {
    const response = await runSharedCollection(
      {
        COLLECTOR_SCHEMA_VERSION: "sony-bank-worker-poc-v2",
        // No saved login: the run ends before any provider request.
        ...vaultBindings({ status: "none" }),
        DATA: data,
        RAW_EVIDENCE_IMPORTER: {
          fetch: async () => {
            imports++;
            return Response.json({
              status: "sealed",
              source: "sony-bank",
              centralRunId: 1,
              sealed: true,
            });
          },
        },
      } as unknown as Env,
      { range: "all", from: "2099-01-01", to: "2099-01-02" },
    );
    return {
      response,
      result: response as { status?: string; error?: string },
      storedManifest: [...data.entries.values()]
        .map((entry) => new TextDecoder().decode(entry.bytes))
        .join("\n"),
      imports,
    };
  } finally {
    spies.forEach((spy) => spy.mockRestore());
  }
}

describe("Sony logging remains best effort", () => {
  test("logger errors preserve collection failure and allow manifest storage/import", async () => {
    const { response, result, storedManifest, imports } = await trigger();
    expect(response.status).not.toBe("success");
    expect(result.status).toBe("failed");
    expect(imports).toBe(0);
    expect(JSON.parse(storedManifest).safeErrorCode).toBe("login-none");
    expect(storedManifest).not.toContain("logger");
  });

  test("logger errors cannot replace the manifest write failure", async () => {
    const { response, result, imports } = await trigger(true);
    expect(response.status).not.toBe("success");
    expect(result.status).toBe("failed");
    expect(imports).toBe(0);
  });
});

describe("Sony collector-trace lines (ADR 0135)", () => {
  test("the Worker traces a refused login request without the account number or password", async () => {
    const credential = { branchNum: "001", accountNum: "7654321", loginPwd: "SyntheticPw99" };
    const lines: Array<Record<string, unknown>> = [];
    const capture = (line: unknown) => {
      try {
        lines.push(JSON.parse(String(line)) as Record<string, unknown>);
      } catch {
        /* Not a JSON line. */
      }
    };
    const spies = [
      spyOn(console, "log").mockImplementation(capture),
      spyOn(console, "warn").mockImplementation(capture),
      spyOn(console, "error").mockImplementation(capture),
      spyOn(globalThis, "fetch").mockImplementation((async () => {
        throw new Error(`refused ${credential.accountNum} ${credential.loginPwd}`);
      }) as unknown as typeof fetch),
    ];
    try {
      const response = await runSharedCollection(
        {
          COLLECTOR_SCHEMA_VERSION: "sony-bank-worker-poc-v2",
          ...loginBindings({
            username: credential.accountNum,
            password: credential.loginPwd,
            fields: { 店番号: credential.branchNum },
          }),
          DATA: new FakeR2Bucket(),
        } as unknown as Env,
        { range: "all", from: "2099-01-01", to: "2099-01-02" },
      );
      expect((response as { status?: string }).status).toBe("failed");
    } finally {
      spies.forEach((spy) => spy.mockRestore());
    }
    const all = lines.filter((line) => line.event === "collector-trace");
    expect(all.map((line) => [line.op, line.outcome])).toContainEqual([
      "recludat-login",
      "success",
    ]);
    const trace = all.filter((line) => line.op !== "recludat-login");
    expect(trace[0]).toMatchObject({
      source: "sony-bank",
      stage: "login",
      kind: "http",
      host: "sonybank.jp",
      path: "/pages/db/dbca0100/input/",
    });
    expect(String(trace[0]?.message)).toContain("<secret>");
    const text = JSON.stringify(trace);
    for (const secret of [credential.accountNum, credential.loginPwd])
      expect(text).not.toContain(secret);
  });
});

describe("Sony reads its login from Recludat (ADR 0160)", () => {
  const login = {
    username: "7654321",
    password: "SyntheticPw99",
    fields: { 店番号: "001" } as Record<string, string>,
  };
  const run = (bindings: object, data = new FakeR2Bucket()) =>
    runSharedCollection(
      { COLLECTOR_SCHEMA_VERSION: "sony-bank-worker-poc-v3", DATA: data, ...bindings } as never,
      { range: "recent", from: "2099-01-01", to: "2099-01-02" },
    );

  test.each<[string, unknown, string]>([
    ["no saved login", { status: "none" }, "login-none"],
    ["a refused Worker", { status: "refused" }, "login-refused"],
    ["two logins", { status: "ok", logins: [login, login] }, "login-several"],
    [
      "a branch number of another shape",
      { status: "ok", logins: [{ ...login, fields: { 店番号: "1" } }] },
      "collector_failed",
    ],
    ["no branch number", { status: "ok", logins: [{ ...login, fields: {} }] }, "login-missing"],
  ])("%s ends the run before the bank", async (_name, answer, expected) => {
    const fetcher = spyOn(globalThis, "fetch").mockImplementation((async () => {
      throw new Error("unexpected request");
    }) as unknown as typeof fetch);
    const data = new FakeR2Bucket();
    try {
      const result = await run(vaultBindings(answer), data);
      expect(result.status).toBe("failed");
      expect(fetcher).not.toHaveBeenCalled();
      const terminal = data.entries.get(result.terminalKey)!;
      expect(JSON.parse(new TextDecoder().decode(terminal.bytes)).safeErrorCode).toBe(expected);
    } finally {
      fetcher.mockRestore();
    }
  });

  test("a lease that ends during the read stores nothing", async () => {
    const reason = new lease.CollectionLeaseAbort("collection_deadline_exceeded");
    const held = spyOn(lease, "withCollectionLease").mockImplementation((async (
      _env: unknown,
      _source: unknown,
      work: (signal: AbortSignal) => Promise<unknown>,
    ) => work(AbortSignal.abort(reason))) as never);
    const data = new FakeR2Bucket();
    try {
      await expect(run(loginBindings(login), data)).rejects.toBe(reason);
      expect(data.entries.size).toBe(0);
    } finally {
      held.mockRestore();
    }
  });
});
