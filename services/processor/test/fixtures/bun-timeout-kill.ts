// Run by test/bun-timeout-kill.test.ts as its own `bun test` process, never
// discovered by the suite: one process started while the module loads, one in
// beforeAll, then a case that times out. The last case prints what became of
// both.
import { afterAll, beforeAll, test } from "bun:test";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";

// After a top-level await, as Miniflare's workerd is in
// test/card-debit-accounts.test.ts, not synchronously at the first line.
await new Promise((resolve) => setTimeout(resolve, 10));
const atLoad = spawn("cat");
let inHook: ChildProcessWithoutNullStreams;
beforeAll(() => {
  inHook = spawn("cat");
});
afterAll(() => {
  atLoad.kill();
  inHook.kill();
});

// A process that got the signal exits and never echoes; one that did not
// echoes. Reading its exit alone could come too early to see the kill.
async function fate(child: ChildProcessWithoutNullStreams): Promise<string> {
  if (child.signalCode !== null) return child.signalCode;
  return await new Promise((resolve) => {
    child.once("exit", (code, signal) => resolve(signal ?? `exit ${code}`));
    child.stdout.once("data", () => resolve("alive"));
    child.stdin.on("error", () => {}); // The pipe of a killed process.
    child.stdin.write("ping\n");
  });
}

test("times out", () => new Promise((resolve) => setTimeout(resolve, 1_000)), 50);

test("reports", async () => {
  console.log(
    "FATE " +
      JSON.stringify({
        worker: process.env.JEST_WORKER_ID !== undefined,
        atLoad: await fate(atLoad),
        inHook: await fate(inHook),
      }),
  );
}, 15_000);
