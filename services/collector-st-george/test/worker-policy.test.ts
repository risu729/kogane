import { describe, expect, test, spyOn } from "bun:test";
import { FakeR2Bucket } from "../../../packages/collection/test/fake-bucket";
import { LoginReadFailure } from "../../../packages/collection/src/recludat-login";
import { readTerminal } from "../../../packages/collection/src/index";
import {
  CollectionCoordinator,
  REQUESTED_LOGIN_SPACING_MS,
  authorized,
  blocksLaterLogins,
  credentialDigest,
  parseCollectionOutput,
  loginCredential,
  type BeginLogin,
  type CollectionOutput,
  type Credential,
  type StateStorage,
} from "../src/worker-policy";
import { persistSharedRun, type SharedRunInput } from "../src/shared-collection";
import { stGeorgeScheduledResult } from "../src/result";
import type { StatementArchive } from "../src/statements";
import { snapshot } from "./fixture";
import { RUN_STAGES, type RunDiagnostic } from "../src/run-diagnostic";

const loginDiagnostic = (loginPostCount: 0 | 1 | 2, stage = "login-state"): RunDiagnostic => ({
  stage,
  errorType: "CollectionError",
  refusal: "unknown",
  loginPostCount,
  durationMs: 1,
  notices: [],
});

class Storage implements StateStorage {
  values = new Map<string, unknown>();
  async get<T>(key: string): Promise<T | undefined> {
    return structuredClone(this.values.get(key)) as T | undefined;
  }
  async put<T>(key: string, value: T): Promise<void> {
    this.values.set(key, structuredClone(value));
  }
  async delete(key: string): Promise<void> {
    this.values.delete(key);
  }
  async transaction<T>(closure: (storage: StateStorage) => Promise<T>): Promise<T> {
    const before = structuredClone(this.values);
    try {
      return await closure(this);
    } catch (error) {
      this.values = before;
      throw error;
    }
  }
}
const LOGIN: Credential = { userId: "u", securityNumber: "1", password: "p" };
/** A collection that reads the saved login first, then asks the bank. */
const signIn =
  (bank: () => Promise<CollectionOutput>, login: () => Credential = () => LOGIN) =>
  async (_runId: string, _archive: StatementArchive, begin: BeginLogin) => {
    await begin(login());
    return bank();
  };
describe("durable collection policy", () => {
  test("ambiguous bank failures pause only after an observed login POST or without a diagnostic", async () => {
    for (const reason of ["http-denied", "bank-request-error", "unexpected-route"] as const) {
      for (const count of [0, 1, 2, undefined] as const) {
        const state = new Storage();
        const bucket = new FakeR2Bucket();
        let reads = 0;
        const create = () =>
          new CollectionCoordinator(
            state,
            signIn(async () => {
              reads++;
              return {
                status: "failed",
                reason,
                ...(count === undefined ? {} : { diagnostic: loginDiagnostic(count) }),
              };
            }),
            (run) => persistSharedRun(bucket, run),
          );
        expect(await create().trigger()).toMatchObject({
          status: count === 0 ? "failed" : "blocked",
          reason,
        });
        if (count === 0) expect(state.values.get("state")).toBeUndefined();
        expect(await create().trigger()).toMatchObject({
          status: count === 0 ? "failed" : "paused",
          reason,
        });
        expect(reads).toBe(count === 0 ? 2 : 1);
      }
    }
  });
  test("explicit refusal and challenge codes pause regardless of the observed POST count", async () => {
    for (const reason of [
      "login-rejected",
      "authentication-challenge",
      "human-required",
    ] as const) {
      for (const count of [0, 1, 2] as const) {
        const state = new Storage();
        const bucket = new FakeR2Bucket();
        let reads = 0;
        const coordinator = new CollectionCoordinator(
          state,
          signIn(async () => {
            reads++;
            return { status: "failed", reason, diagnostic: loginDiagnostic(count) };
          }),
          (run) => persistSharedRun(bucket, run),
        );
        expect(await coordinator.trigger()).toMatchObject({ status: "blocked", reason });
        expect(await coordinator.trigger()).toMatchObject({ status: "paused", reason });
        expect(reads).toBe(1);
      }
    }
  });
  test("a zero POST count only makes a failure retryable before the login click", () => {
    const preSubmit = [
      "request-validation",
      "profile-create",
      "relay-start",
      "display-start",
      "browser-start",
      "browser-ready",
      "browser-connect",
      "extractor-load",
      "login-navigate",
      "login-state",
      "login-form",
      "credential-user-id",
      "credential-security-number",
      "credential-password",
      "login-pre-submit-state",
    ];
    for (const stage of preSubmit) expect(RUN_STAGES.has(stage)).toBe(true);
    for (const reason of ["http-denied", "bank-request-error", "unexpected-route"] as const) {
      for (const stage of RUN_STAGES) {
        // The click and everything after it (and an unknown stage) may have sent the
        // credential by a route the exact-URL POST count does not see.
        expect(blocksLaterLogins(reason, loginDiagnostic(0, stage))).toBe(
          !preSubmit.includes(stage),
        );
        expect(blocksLaterLogins(reason, loginDiagnostic(1, stage))).toBe(true);
      }
    }
  });
  test("an invalid zero-POST diagnostic cannot make an ambiguous failure retryable", async () => {
    const state = new Storage();
    const bucket = new FakeR2Bucket();
    const coordinator = new CollectionCoordinator(
      state,
      signIn(async () => ({
        status: "failed",
        reason: "http-denied",
        diagnostic: { ...loginDiagnostic(0), stage: "private-invalid-stage" },
      })),
      (run) => persistSharedRun(bucket, run),
    );
    expect(await coordinator.trigger()).toMatchObject({ status: "blocked", reason: "http-denied" });
    expect(await coordinator.trigger()).toMatchObject({ status: "paused", reason: "http-denied" });
  });
  test("a persistence retry retains the zero-POST diagnostic without contacting the bank again", async () => {
    const state = new Storage();
    const bucket = new FakeR2Bucket();
    let reads = 0;
    let outage = true;
    const create = () =>
      new CollectionCoordinator(
        state,
        async () => {
          reads++;
          return { status: "failed", reason: "http-denied", diagnostic: loginDiagnostic(0) };
        },
        (run) => {
          if (outage) throw new Error("synthetic persistence outage");
          return persistSharedRun(bucket, run);
        },
      );
    expect(await create().trigger()).toMatchObject({
      status: "failed",
      reason: "persistence-incomplete",
    });
    outage = false;
    expect(await create().trigger()).toMatchObject({ status: "failed", reason: "http-denied" });
    expect(reads).toBe(1);
    expect(state.values.get("state")).toBeUndefined();
    expect(await create().trigger()).toMatchObject({ status: "failed", reason: "http-denied" });
    expect(reads).toBe(2);
  });
  test("legacy blocked state has no invented run id and never starts a bank request", async () => {
    const state = new Storage();
    await state.put("state", { kind: "blocked", reason: "login-rejected" });
    const coordinator = new CollectionCoordinator(
      state,
      async () => {
        throw new Error("must not call provider");
      },
      async () => {
        throw new Error("must not persist");
      },
    );
    expect(await coordinator.trigger()).toEqual({ status: "paused", reason: "login-rejected" });
  });
  test("an R2 outage retries a large captured snapshot after restart without another bank request", async () => {
    const state = new Storage();
    const bucket = new FakeR2Bucket();
    const financial = snapshot();
    financial.accounts[0]!.transactions = Array.from({ length: 200 }, () => ({
      ...financial.accounts[0]!.transactions[0]!,
      description: "Synthetic purchase ".repeat(40),
    }));
    expect(new TextEncoder().encode(JSON.stringify(financial)).length).toBeGreaterThan(128 * 1024);
    let reads = 0;
    let outage = true;
    const collect = async () => {
      reads++;
      return { status: "success" as const, snapshot: financial };
    };
    const persist = async (run: Parameters<typeof persistSharedRun>[1]) => {
      if (outage) throw new Error("synthetic storage outage");
      return persistSharedRun(bucket, run);
    };
    const first = new CollectionCoordinator(state, collect, persist);
    expect(await first.trigger()).toMatchObject({
      status: "failed",
      reason: "persistence-incomplete",
    });
    const chunks = [...state.values.values()].filter(
      (value): value is Uint8Array => value instanceof Uint8Array,
    );
    expect(chunks.length).toBeGreaterThan(2);
    expect(chunks.every((chunk) => chunk.byteLength <= 64 * 1024)).toBe(true);
    outage = false;
    const restarted = new CollectionCoordinator(state, collect, persist);
    expect(await restarted.trigger()).toMatchObject({ status: "stored" });
    expect(reads).toBe(1);
    expect(state.values.size).toBe(0);
  });
  test("a refused, challenged or unrecognised login pauses later logins; a requested collection tries one", async () => {
    for (const reason of [
      "login-rejected",
      "authentication-challenge",
      "human-required",
      "http-denied",
      "bank-request-error",
      "unexpected-route",
    ] as const) {
      const state = new Storage();
      const bucket = new FakeR2Bucket();
      let reads = 0;
      let clock = Date.parse("2026-11-08T00:00:00.000Z");
      const create = () =>
        new CollectionCoordinator(
          state,
          signIn(async () => {
            reads++;
            return { status: "failed", reason };
          }),
          (run) => persistSharedRun(bucket, run),
          () => clock,
        );
      const first = await create().trigger();
      expect(first).toMatchObject({ status: "blocked", reason });
      expect(first.runId).toBeString();
      const restarted = create();
      // The alarm never lifts a pause.
      expect(await restarted.trigger()).toEqual({ status: "paused", reason, runId: first.runId! });
      expect(reads).toBe(1);
      // A requested collection tries exactly one login; a second refusal pauses again.
      expect(await restarted.trigger({ operatorRequested: true })).toMatchObject({
        status: "blocked",
        reason,
      });
      expect(reads).toBe(2);
      // Another request within 24 hours does not log in again, whoever sends it.
      clock += REQUESTED_LOGIN_SPACING_MS - 1;
      expect(await restarted.trigger({ operatorRequested: true })).toMatchObject({
        status: "paused",
        reason,
      });
      expect(reads).toBe(2);
      clock += 1;
      await restarted.trigger({ operatorRequested: true });
      expect(reads).toBe(3);
    }
  });
  test("a changed credential lifts the pause by itself; an unreadable one does not", async () => {
    const state = new Storage();
    let password: string | null = "first";
    let asked = 0;
    let outcome: CollectionOutput = { status: "failed", reason: "login-rejected" };
    const coordinator = new CollectionCoordinator(
      state,
      signIn(
        async () => {
          asked++;
          return outcome;
        },
        () => {
          if (password === null) throw new LoginReadFailure("login-unavailable");
          return { ...LOGIN, password };
        },
      ),
      (run) => persistSharedRun(new FakeR2Bucket(), run),
    );
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      expect(await coordinator.trigger()).toMatchObject({ status: "blocked" });
      const paused = state.values.get("state") as { credential: { salt: string; hash: string } };
      const { salt, hash } = paused.credential;
      expect(hash).toBe(await credentialDigest({ ...LOGIN, password }, salt));
      expect(await coordinator.trigger()).toMatchObject({ status: "paused" });
      password = null;
      const unread = { status: "failed", reason: "login-unavailable" };
      expect(await coordinator.trigger()).toEqual(unread as never);
      // A requested collection spends its one login only when it signs in.
      expect(await coordinator.trigger({ operatorRequested: true })).toEqual(unread as never);
      expect(state.values).toEqual(new Map([["state", paused]]));
      expect(asked).toBe(1);
      expect(
        warn.mock.calls.slice(1).map(([line]) => JSON.parse(line as string).cause as string),
      ).toEqual(["credential-unchanged", "login-unavailable", "login-unavailable"]);
      password = "second";
      outcome = { status: "success", snapshot: snapshot() };
      expect(await coordinator.trigger()).toMatchObject({ status: "stored" });
      expect(asked).toBe(2);
      // The digest is gone with the pause.
      expect(state.values.size).toBe(0);
    } finally {
      warn.mockRestore();
    }
  });
  test("a login that cannot be read is a failed run with its code and pauses nothing", async () => {
    const state = new Storage();
    const coordinator = new CollectionCoordinator(
      state,
      async () => {
        throw new LoginReadFailure("login-none");
      },
      (run) => persistSharedRun(new FakeR2Bucket(), run),
    );
    const result = await coordinator.trigger();
    expect(result).toMatchObject({ status: "failed", reason: "login-none" });
    expect(stGeorgeScheduledResult(result).failureCode).toBe("st_george_login_none");
    expect(state.values.size).toBe(0);
  });
  test("the saved login needs its security number and values that one line can hold", async () => {
    const login = { username: "u", password: "p", fields: { "Security number": "1" } };
    expect(loginCredential(login)).toEqual(LOGIN);
    expect(() => loginCredential({ ...login, fields: {} })).toThrow("login-missing");
    for (const password of ["a\nb", "a\0b", "x".repeat(257)])
      expect(() => loginCredential({ ...login, password })).toThrow("invalid-credentials");
  });
  test("the credential digest changes with every value and with the salt", async () => {
    const salt = btoa("synthetic-salt-0");
    const a = await credentialDigest(LOGIN, salt);
    expect(a).toBe(await credentialDigest({ ...LOGIN }, salt));
    for (const other of [{ userId: "x" }, { securityNumber: "2" }, { password: "q" }])
      expect(a).not.toBe(await credentialDigest({ ...LOGIN, ...other }, salt));
    expect(a).not.toBe(await credentialDigest(LOGIN, btoa("synthetic-salt-1")));
    // A base64 SHA-256 output: nothing of the credential is kept in it.
    expect(a).toMatch(/^[A-Za-z0-9+/]{43}=$/u);
  });
  test("a refused run persisted late keeps the digest of the credential it sent", async () => {
    const state = new Storage();
    let password = "old";
    let outage = true;
    let reads = 0;
    const coordinator = new CollectionCoordinator(
      state,
      signIn(
        async () => {
          reads++;
          return { status: "failed", reason: "login-rejected" };
        },
        () => ({ ...LOGIN, password }),
      ),
      async (run) => {
        if (outage) throw new Error("synthetic storage outage");
        return persistSharedRun(new FakeR2Bucket(), run);
      },
    );
    expect(await coordinator.trigger()).toMatchObject({ reason: "persistence-incomplete" });
    // The owner changes the login before the refused run is stored.
    password = "new";
    outage = false;
    expect(await coordinator.trigger()).toMatchObject({ status: "blocked" });
    const { credential } = state.values.get("state") as {
      credential: { salt: string; hash: string };
    };
    expect(credential.hash).toBe(
      await credentialDigest({ ...LOGIN, password: "old" }, credential.salt),
    );
    // So the new credential is tried by the next alarm, with no request.
    expect(await coordinator.trigger()).toMatchObject({ status: "blocked" });
    expect(reads).toBe(2);
  });
  test("a requested lift refused by the lease keeps the pause and the day's request", async () => {
    const state = new Storage();
    let busy = false;
    let reads = 0;
    const coordinator = new CollectionCoordinator(
      state,
      async (...args) => {
        if (busy) throw new Error("collection_busy_or_uncertain");
        return signIn(async () => {
          reads++;
          return { status: "failed", reason: "login-rejected" };
        })(...args);
      },
      (run) => persistSharedRun(new FakeR2Bucket(), run),
    );
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      expect(await coordinator.trigger()).toMatchObject({ status: "blocked" });
      const pause = state.values.get("state");
      busy = true;
      expect(await coordinator.trigger({ operatorRequested: true })).toEqual({ status: "busy" });
      expect(state.values.get("state")).toEqual(pause);
      expect(state.values.has("requestedLoginAt")).toBe(false);
      // The alarm still does not log in; a later request still can.
      busy = false;
      expect(await coordinator.trigger()).toMatchObject({ status: "paused" });
      expect(reads).toBe(1);
      expect(await coordinator.trigger({ operatorRequested: true })).toMatchObject({
        status: "blocked",
      });
      expect(reads).toBe(2);
    } finally {
      warn.mockRestore();
    }
  });
  test("a legacy login block is lifted by one requested collection", async () => {
    const state = new Storage();
    await state.put("state", { kind: "blocked", reason: "login-rejected", runId: "legacy" });
    let reads = 0;
    const coordinator = new CollectionCoordinator(
      state,
      signIn(async () => {
        reads++;
        return { status: "success", snapshot: snapshot() };
      }),
      (run) => persistSharedRun(new FakeR2Bucket(), run),
    );
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      expect(await coordinator.trigger()).toMatchObject({ status: "paused", runId: "legacy" });
      expect(await coordinator.trigger({ operatorRequested: true })).toMatchObject({
        status: "stored",
      });
      expect(reads).toBe(1);
      expect(state.values.get("state")).toBeUndefined();
    } finally {
      warn.mockRestore();
    }
  });
  test("a pause and every skipped run log which run paused, since when and what lifts it", async () => {
    const state = new Storage();
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const coordinator = new CollectionCoordinator(
        state,
        signIn(async () => ({ status: "failed", reason: "login-rejected" })),
        (run) => persistSharedRun(new FakeR2Bucket(), run),
      );
      const first = await coordinator.trigger();
      await coordinator.trigger();
      await coordinator.trigger({ operatorRequested: true });
      const events = warn.mock.calls.map(([line]) => JSON.parse(line as string));
      const paused = {
        event: "st-george-collection-paused",
        reason: "login-rejected",
        pausedRunId: first.runId,
        pausedSince: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/u),
        liftedBy: "credential-change-or-requested-collection",
      };
      expect(events.slice(0, 3)).toEqual([
        paused,
        {
          event: "st-george-collection-skipped-paused",
          reason: "login-rejected",
          pausedRunId: first.runId,
          pausedSince: events[0].pausedSince,
          liftedBy: "credential-change-or-requested-collection",
          cause: "credential-unchanged",
        },
        {
          event: "st-george-pause-lifted",
          reason: "login-rejected",
          pausedRunId: first.runId,
          cause: "requested-collection",
        },
      ]);
      expect(events[3]).toMatchObject({ event: "st-george-collection-paused" });
    } finally {
      warn.mockRestore();
    }
  });
  test("lifting a block of the older policy is logged with its reason", async () => {
    const state = new Storage();
    await state.put("state", { kind: "blocked", reason: "runtime-failed" });
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      await new CollectionCoordinator(
        state,
        async () => ({ status: "success", snapshot: snapshot() }),
        (run) => persistSharedRun(new FakeR2Bucket(), run),
      ).trigger();
      expect(JSON.parse(warn.mock.calls[0]![0] as string)).toEqual({
        event: "st-george-pause-lifted",
        reason: "runtime-failed",
        pausedRunId: null,
        cause: "not-a-login-refusal",
      });
    } finally {
      warn.mockRestore();
    }
  });
  test("the snapshot contract refuses a malformed history as invalid-snapshot without retaining rows", async () => {
    for (const invalid of [{ dateText: "31/02/2026" }, { debitText: "1.0" }]) {
      const state = new Storage();
      const candidate = snapshot();
      Object.assign(candidate.accounts[0]!.transactions[0]!, invalid);
      const output = { status: "success", snapshot: candidate } as const;
      const saved: SharedRunInput[] = [];
      const coordinator = new CollectionCoordinator(
        state,
        async () => output,
        (run) => {
          saved.push(run);
          return persistSharedRun(new FakeR2Bucket(), run);
        },
      );
      const result = await coordinator.trigger();
      expect(result).toMatchObject({ status: "failed", reason: "invalid-snapshot" });
      expect(stGeorgeScheduledResult(result).failureCode).toBe("st_george_invalid_snapshot");
      expect(saved).toHaveLength(1);
      expect(saved[0]?.reason).toBe("invalid-snapshot");
      expect(saved[0]?.snapshot).toBeUndefined();
      expect(state.values.size).toBe(0);
      expect(() => parseCollectionOutput(output)).toThrow("invalid-snapshot");
    }
  });
  test("the usage check's answer passes only as one of its closed values", () => {
    const answer = (extra: object) => {
      const output = parseCollectionOutput({ status: "success", snapshot: snapshot(), ...extra });
      return output.status === "success" ? output.termDeposit : null;
    };
    expect(answer({ termDeposit: "unused" })).toBe("unused");
    expect(answer({ termDeposit: "in_use" })).toBe("in_use");
    // An older container image sends none.
    expect(answer({})).toBe("unreadable");
    expect(answer({ termDeposit: "Synthetic deposit" })).toBe("unreadable");
    expect(() => answer({ other: true })).toThrow("invalid-snapshot");
  });
  test("a stored run carries the usage check's answer, also after a failed write", async () => {
    const state = new Storage();
    const saved: SharedRunInput[] = [];
    const coordinator = new CollectionCoordinator(
      state,
      async () => ({ status: "success", snapshot: snapshot(), termDeposit: "in_use" }),
      (run) => {
        saved.push(run);
        if (saved.length === 1) throw new Error("synthetic R2 outage");
        return persistSharedRun(new FakeR2Bucket(), run);
      },
    );
    expect(await coordinator.trigger()).toMatchObject({ reason: "persistence-incomplete" });
    expect(await coordinator.trigger()).toMatchObject({ status: "stored" });
    expect(saved.map((run) => run.termDeposit)).toEqual(["in_use", "in_use"]);
  });
  test("statement files are kept through a failed write and not asked for again", async () => {
    const state = new Storage();
    const bucket = new FakeR2Bucket();
    const accountKey = snapshot().accounts[0]!.accountKey;
    const pdf = (size: number) => {
      const bytes = new Uint8Array(size).fill(7);
      bytes.set(new TextEncoder().encode("%PDF-"));
      return bytes;
    };
    const files = [
      { accountKey, date: "2026-06-30", bytes: pdf(100_000) },
      { accountKey, date: "2025-12-31", bytes: pdf(9) },
    ];
    const archives: StatementArchive[] = [];
    let outage = true;
    const coordinator = () =>
      new CollectionCoordinator(
        state,
        async (_runId, archive) => {
          archives.push(archive);
          return {
            status: "success",
            snapshot: snapshot(),
            termDeposit: "unused",
            statements:
              archives.length === 1
                ? { files, result: "unused", missing: [], walked: { [accountKey]: "2019-12-25" } }
                : { files: [], result: "unused", missing: [], walked: {} },
          };
        },
        async (run) => {
          if (outage) throw new Error("synthetic R2 outage");
          return persistSharedRun(bucket, run);
        },
      );
    expect(await coordinator().trigger()).toMatchObject({ reason: "persistence-incomplete" });
    // Not stored yet, so not to be left out by a later run either.
    expect(state.values.has("statements")).toBe(false);
    outage = false;
    const result = await coordinator().trigger();
    expect(result).toMatchObject({ status: "stored" });
    expect(archives).toHaveLength(1);
    const read = await readTerminal(bucket, "st-george", result.runId!);
    if (read.outcome !== "found") throw new Error("terminal missing");
    for (const { date, bytes } of files) {
      const artifact = read.manifest.artifacts.find(
        (value) => value.artifactKey === `statement/${accountKey}/${date}.pdf`,
      )!;
      expect(artifact).toMatchObject({ mediaType: "application/pdf", role: "provider_export" });
      const stored = await bucket.get(artifact.storageRef.key);
      expect(new Uint8Array(await stored!.arrayBuffer())).toEqual(bytes);
    }
    expect([...state.values.keys()]).toEqual(["statements"]);
    expect(await coordinator().trigger()).toMatchObject({ status: "stored" });
    const stored = [`${accountKey}/2025-12-31`, `${accountKey}/2026-06-30`];
    expect(archives[1]).toEqual({ stored, missing: [], walked: { [accountKey]: "2019-12-25" } });
    expect(state.values.get("statements")).toEqual(archives[1]);
  });
  test("a run at the limits is kept through a failed write; the archive grows, and never shrinks", async () => {
    const state = new Storage();
    const bucket = new FakeR2Bucket();
    const accountKey = snapshot().accounts[0]!.accountKey;
    const other = "b".repeat(64);
    state.values.set("statements", {
      stored: [`${other}/2024-06-30`],
      missing: [`${accountKey}/2025-06-30`, `${other}/2023-06-30`],
      walked: { [other]: "2020-01-01", [accountKey]: "2025-01-25" },
    });
    const bytes = new Uint8Array(2 * 1024 * 1024);
    bytes.set(new TextEncoder().encode("%PDF-"));
    const files = ["2026-06-30", "2025-06-30", "2024-06-30"].map((date) => ({
      accountKey,
      date,
      bytes,
    }));
    let outage = true;
    const coordinator = () =>
      new CollectionCoordinator(
        state,
        async () => ({
          status: "success",
          snapshot: snapshot(),
          statements: {
            files,
            result: "unreadable",
            missing: [`${accountKey}/2023-06-30`],
            walked: { [accountKey]: "2024-01-25" },
          },
        }),
        async (run) => {
          if (outage) throw new Error("synthetic R2 outage");
          return persistSharedRun(bucket, run);
        },
      );
    expect(await coordinator().trigger()).toMatchObject({ reason: "persistence-incomplete" });
    outage = false;
    expect(await coordinator().trigger()).toMatchObject({ status: "stored" });
    expect(state.values.get("statements")).toEqual({
      stored: [
        ...files.map(({ date }) => `${accountKey}/${date}`).reverse(),
        `${other}/2024-06-30`,
      ],
      // One that has its file now is no longer without one.
      missing: [`${accountKey}/2023-06-30`, `${other}/2023-06-30`],
      walked: { [other]: "2020-01-01", [accountKey]: "2024-01-25" },
    });
  });
  test("a malformed statement answer costs the files, never the accounts", () => {
    const accountKey = snapshot().accounts[0]!.accountKey;
    const file = { accountKey, date: "2026-06-30", pdf: btoa("%PDF-1.4 synthetic") };
    const read = (statements: unknown) => {
      const output = parseCollectionOutput({ status: "success", snapshot: snapshot(), statements });
      return output.status === "success" ? output.statements! : null;
    };
    const report = {
      files: [file],
      result: "unused",
      missing: [],
      walked: { [accountKey]: "2019-12-25" },
    };
    const large = (day: string) => ({
      ...file,
      date: day,
      pdf: btoa("%PDF-".padEnd(2 * 1024 * 1024)),
    });
    const most = ["2026-06-30", "2025-06-30", "2024-06-30"].map(large);
    expect(read({ ...report, files: most })!.files).toHaveLength(3);
    expect(read(report)!.files.map(({ date }) => date)).toEqual(["2026-06-30"]);
    const refused = { files: [], result: "unreadable" as const, missing: [], walked: {} };
    for (const bad of [
      undefined,
      null,
      { ...report, other: 1 },
      { ...report, missing: undefined },
      { ...report, missing: [`${"b".repeat(64)}/2026-06-30`] },
      { ...report, missing: [`${accountKey}/2026-06-31`] },
      { ...report, missing: [`${accountKey}x2026-06-30`] },
      { ...report, result: "Synthetic" },
      { ...report, missing: [], walked: { ["b".repeat(64)]: "2019-12-25" } },
      { ...report, files: [file, file] },
      { ...report, files: [{ ...file, accountKey: "b".repeat(64) }] },
      { ...report, files: [{ ...file, date: "2026-06-31" }] },
      { ...report, files: [{ ...file, date: "../../secret" }] },
      { ...report, files: [{ ...file, pdf: btoa("<html>") }] },
      { ...report, files: [...most, { ...file, date: "2023-06-30" }] },
      { ...report, files: [{ ...file, pdf: "%PDF-" }] },
      { ...report, files: [{ ...file, pdf: btoa("%PDF-" + "x".repeat(2 * 1024 * 1024)) }] },
    ])
      expect(read(bad)).toEqual(refused);
  });
  test("any other failure is a failed run and the next trigger tries again", async () => {
    for (const reason of [
      "runtime-failed",
      "network-error",
      "container-failed",
      "login-layout-unknown",
      "session-expired",
      "invalid-credentials",
    ] as const) {
      const state = new Storage();
      const bucket = new FakeR2Bucket();
      let reads = 0;
      const coordinator = new CollectionCoordinator(
        state,
        async () => {
          reads++;
          return { status: "failed", reason };
        },
        (run) => persistSharedRun(bucket, run),
      );
      const first = await coordinator.trigger();
      expect(first).toMatchObject({ status: "failed", reason });
      expect(first.runId).toBeString();
      expect(first.terminalKey).toBeString();
      expect(state.values.size).toBe(0);
      expect(await coordinator.trigger()).toMatchObject({ status: "failed", reason });
      expect(reads).toBe(2);
    }
  });
  test("a block left by the older any-failure policy no longer stops the run", async () => {
    const state = new Storage();
    await state.put("state", {
      kind: "blocked",
      reason: "runtime-failed",
      runId: "00000000-0000-4000-8000-000000000000",
    });
    let reads = 0;
    const coordinator = new CollectionCoordinator(
      state,
      async () => {
        reads++;
        return { status: "success", snapshot: snapshot() };
      },
      (run) => persistSharedRun(new FakeR2Bucket(), run),
    );
    expect(await coordinator.trigger()).toMatchObject({ status: "stored" });
    expect(reads).toBe(1);
    expect(state.values.size).toBe(0);
  });
  test("a lease held by another execution is busy, contacts nobody and records no run", async () => {
    const state = new Storage();
    let persisted = 0;
    const coordinator = new CollectionCoordinator(
      state,
      async () => {
        throw new Error("collection_busy_or_uncertain");
      },
      async () => {
        persisted++;
        throw new Error("must not persist");
      },
    );
    expect(await coordinator.trigger()).toEqual({ status: "busy" });
    expect(persisted).toBe(0);
    expect(state.values.size).toBe(0);
  });
  test("an in-flight marker left by a reset object does not stop the next attempt", async () => {
    const state = new Storage();
    await state.put("state", { kind: "running" });
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    let reads = 0;
    try {
      const coordinator = new CollectionCoordinator(
        state,
        async () => {
          reads++;
          return { status: "success", snapshot: snapshot() };
        },
        (run) => persistSharedRun(new FakeR2Bucket(), run),
      );
      expect(await coordinator.trigger()).toMatchObject({ status: "stored" });
      expect(reads).toBe(1);
      expect(JSON.parse(warn.mock.calls[0]![0] as string)).toEqual({
        event: "st-george-interrupted-attempt-cleared",
      });
    } finally {
      warn.mockRestore();
    }
  });
  test("concurrent triggers never start a second authentication", async () => {
    const state = new Storage();
    const bucket = new FakeR2Bucket();
    let release!: () => void;
    const wait = new Promise<void>((resolve) => {
      release = resolve;
    });
    let reads = 0;
    const coordinator = new CollectionCoordinator(
      state,
      async () => {
        reads++;
        await wait;
        return { status: "success", snapshot: snapshot() };
      },
      (run) => persistSharedRun(bucket, run),
    );
    const pending = coordinator.trigger();
    expect(await coordinator.trigger()).toEqual({ status: "busy" });
    expect(await coordinator.trigger({ operatorRequested: true })).toEqual({ status: "busy" });
    release();
    expect(await pending).toMatchObject({ status: "stored" });
    expect(reads).toBe(1);
  });
  test("a holder that stopped itself fails with its own reason, not container-failed", async () => {
    // ADR 0085: withCollectionLease rejects with the stop's code. The lease is
    // released only once that action settles, so the next attempt cannot overlap it.
    for (const [code, reason] of [
      ["collection_deadline_exceeded", "deadline-exceeded"],
      ["collection_lease_lost", "collection-interrupted"],
    ] as const) {
      const state = new Storage();
      let calls = 0;
      const coordinator = new CollectionCoordinator(
        state,
        async () => {
          calls++;
          throw new Error(code);
        },
        (run) => persistSharedRun(new FakeR2Bucket(), run),
      );
      expect(await coordinator.trigger()).toMatchObject({ status: "failed", reason });
      expect(await coordinator.trigger()).toMatchObject({ status: "failed", reason });
      expect(calls).toBe(2);
    }
  });
  test("credentials and error text cannot enter the safe outcome", () => {
    expect(
      parseCollectionOutput({
        status: "failed",
        reason: "password=synthetic",
        cookie: "synthetic",
      }),
    ).toEqual({ status: "failed", reason: "container-failed" });
    expect(
      authorized(
        new Request("https://test", { headers: { authorization: "Bearer " + "x".repeat(32) } }),
        "x".repeat(32),
      ),
    ).toBe(true);
    expect(
      authorized(
        new Request("https://test", { headers: { authorization: "Bearer short" } }),
        "short",
      ),
    ).toBe(false);
  });
});
