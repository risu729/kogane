// The containers' bundled emitter is built from these sources, and writes
// the same lines as the package (ADR 0135).
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";
import { CONTAINER_TRACE_TARGETS, header, sourceHash } from "../scripts/container-trace";
import * as packageTrace from "../src/container";

const repositoryRoot = path.resolve(import.meta.dir, "../../..");

type Emitter = typeof packageTrace;

/** One fixed run through every method; `invocation` is random, so it is dropped. */
async function scenario(module: Emitter): Promise<unknown[]> {
  const lines: unknown[] = [];
  const keep = (line: string) => {
    const { invocation: _invocation, ...rest } = JSON.parse(line) as Record<string, unknown>;
    lines.push(rest);
  };
  let clock = 0;
  const trace = module.createTrace("sbi-shinsei", "00000000-0000-4000-8000-000000000001", {
    sink: { log: keep, warn: keep },
    maxLines: 14,
    now: () => (clock += 5),
  });
  trace.secret("fixtureSecret123");
  trace.setStage("ui-input");
  await trace.op("login-page", async () => "ok", { kind: "wait" });
  await trace
    .op(
      "login-response",
      async () => {
        throw new Error("Timeout 45000ms exceeded waiting for fixtureSecret123\nstack line");
      },
      {
        kind: "wait",
        page: () => ({ url: "https://bank.example.test/a/12345678/b?x=1", title: "Login" }),
      },
    )
    .catch(() => undefined);
  const fetcher = trace.fetch(
    async () =>
      new Response(null, { status: 302, headers: { location: "/next/fixtureSecret123" } }),
  );
  await fetcher("https://bank.example.test/path?token=1", { method: "POST" });
  trace.response({
    url: "https://bank.example.test/SFC/app/x?y=1",
    method: "POST",
    status: 500,
    headers: { "content-type": "application/json" },
  });
  trace.requestFailed("https://cdn.example.test/app.js?v=1", "net::ERR_CONNECTION_RESET");
  trace.page({ url: "https://bank.example.test/top", title: "Top fixtureSecret123" });
  trace.count("rows", 3);
  trace.failure("handoff", new Error("Unexpected fixtureSecret123"), {
    url: "https://bank.example.test/x",
  });
  for (let index = 0; index < 4; index += 1) trace.count("filler", index);
  await trace
    .op("after-cap", async () => {
      throw new TypeError("late");
    })
    .catch(() => undefined);
  return lines;
}

for (const target of CONTAINER_TRACE_TARGETS) {
  test(`${target} is built from the current package sources`, () => {
    const copy = readFileSync(path.join(repositoryRoot, target), "utf8");
    // A failure here means the package changed: run
    // `mise run //packages/collector-diagnostics:container-trace`.
    expect(copy.startsWith(header(sourceHash()))).toBe(true);
  });

  test(`${target} writes the same lines as the package`, async () => {
    const copy = (await import(path.join(repositoryRoot, target))) as Emitter;
    const expected = await scenario(packageTrace);
    expect(expected.length).toBeGreaterThan(8);
    expect(await scenario(copy)).toEqual(expected);
  });
}
