// What Bun's test runner does to child processes when a case times out, which
// a file sharing one Miniflare across its cases relies on (docs/ci.md,
// Miniflare under Bun; test/support/settle.ts): it SIGTERMs every
// process a hook or a case spawned, such as a workerd started in beforeAll,
// and leaves one started while the module loaded. A run that isolates its files
// (`--isolate`, which `--parallel` implies) kills the one started at load too,
// so the suite runs with `--no-isolate`. Should a Bun upgrade change any of
// this, this fails and names which; if the isolated run spares the process
// started at load, the suites can drop `--no-isolate`.
import { expect, test } from "bun:test";

// The nested `bun test` took up to 4 s on a loaded 4-core host, close to the
// 5 s default, which a blocking spawnSync does not escape either: Bun fails a
// synchronous case that runs past its deadline. The case therefore awaits the
// process and has its own deadline, covering the fixture's 15 s one.
test.each([
  { flags: [], worker: false, atLoad: "alive", count: "1 dangling process" },
  // How the hosted shards run (services/processor/mise.toml).
  {
    flags: ["--parallel=2", "--no-isolate"],
    worker: true,
    atLoad: "alive",
    count: "1 dangling process",
  },
  { flags: ["--parallel=2"], worker: true, atLoad: "SIGTERM", count: "2 dangling processes" },
])(
  "a timeout under $flags kills the process a hook spawned; at load: $atLoad",
  async ({ flags, worker, atLoad, count }) => {
    const fixture = new URL("./fixtures/bun-timeout-kill.ts", import.meta.url).pathname;
    // Bun runs a single file without a worker, so a second one goes with it.
    const second = new URL("./fixtures/bun-timeout-kill-second.ts", import.meta.url).pathname;
    const run = Bun.spawn([process.execPath, "test", ...flags, fixture, second], {
      cwd: new URL("./fixtures/", import.meta.url).pathname,
      // This file runs in such a worker itself.
      env: { ...process.env, JEST_WORKER_ID: undefined },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(run.stdout).text(),
      new Response(run.stderr).text(),
      run.exited,
    ]);
    const output = stdout + stderr;
    const fate = /^FATE (.*)$/mu.exec(output)?.[1];
    expect({ exitCode, fate: fate === undefined ? null : JSON.parse(fate) }).toEqual({
      // The deliberate timeout is the one failing case.
      exitCode: 1,
      fate: { worker, atLoad, inHook: "SIGTERM" },
    });
    expect(output).toContain(`killed ${count}`);
    expect(output).toMatch(/\(fail\) times out/u);
  },
  30_000,
);
