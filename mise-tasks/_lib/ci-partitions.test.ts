import { mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "bun:test";
import { dependencyClosure, type TaskRecord, testCommandArguments } from "./check-manifests.ts";
import { REPO_ROOT } from "./repo-root.ts";

// Used only to reject empty native shards, never to select files for execution.
// Cross-check the documented default discovery against the actual Bun fixture.
function defaultFiles(directory: string, prefix = ""): string[] {
  return readdirSync(directory, { withFileTypes: true })
    .flatMap((entry) => {
      if (entry.name.startsWith(".") || entry.name === "node_modules") return [];
      const name = `${prefix}${entry.name}`;
      if (entry.isDirectory()) return defaultFiles(join(directory, entry.name), `${name}/`);
      return entry.isFile() &&
        /[._](?:test|spec)\.(?:js|jsx|ts|tsx|mjs|cjs|mts|cts)$/u.test(entry.name)
        ? [name]
        : [];
    })
    .sort();
}

/** The processor shards the workflow runs. */
const SHARDS = [1, 2, 3];

function nonemptyShards(directory: string): boolean {
  return defaultFiles(directory).length >= SHARDS.length;
}

// The hard bound on each native process. Ten seconds suits the task listing
// and the small Bun fixture.
const DEFAULT_PROCESS_TIMEOUT = 10_000;
// A dry run of the repository graph is slower: mise reloads every task
// definition for each task it plans (about 200 tasks, 274 definitions). It
// takes about 8 seconds alone on a four-CPU machine and was measured at 17
// seconds beside the processor suite, so ten seconds killed it under load.
const PLAN_PROCESS_TIMEOUT = 60_000;

function native(command: string[], cwd = REPO_ROOT, timeout = DEFAULT_PROCESS_TIMEOUT): string {
  const result = Bun.spawnSync(command, {
    cwd,
    timeout,
    killSignal: "SIGKILL",
    env: { ...process.env, NO_COLOR: "1", MISE_TASK_SHOW_FULL_CMD: "true" },
  });
  expect(result.exitedDueToTimeout).not.toBe(true);
  expect(result.exitCode).toBe(0);
  return result.stdout.toString() + result.stderr.toString();
}

test(
  "hosted partitions cover exactly the executable leaves of local full verification",
  () => {
    const tasks = JSON.parse(
      native(["mise", "tasks", "ls", "--all", "--json", "--hidden"]),
    ) as TaskRecord[];
    const byName = new Map(tasks.map((task) => [task.name, task]));
    const leaves = (root: string) =>
      [...dependencyClosure(root, byName)].filter(
        (name) => (byName.get(name)?.run?.length ?? 0) > 0,
      );
    const processor = `${REPO_ROOT}/services/processor`;
    // An empty Bun shard returns success by default. Required coverage validation
    // rejects that state before the aggregate can accept the shard results.
    expect(nonemptyShards(processor)).toBe(true);
    const config = Bun.TOML.parse(readFileSync(`${processor}/bunfig.toml`, "utf8")) as {
      test?: Record<string, unknown>;
    };
    for (const key of ["root", "pathIgnorePatterns", "onlyFailures"])
      expect(config.test?.[key]).toBeUndefined();
    const full = leaves("//:checks").sort();
    const suites = Bun.YAML.parse(
      readFileSync(`${REPO_ROOT}/.github/workflows/ci.yml`, "utf8"),
    ) as { jobs: { suites: { strategy: { matrix: { suite: string[] } } } } };
    // By the partition names of coverage-suites.json: the leaves each hosted
    // runner executes besides the processor shards.
    const partitions = new Map([
      ["checks", leaves("//:ci:remainder")],
      ...suites.jobs.suites.strategy.matrix.suite.map(
        (suite) => [suite, leaves(`//:ci:suite:${suite}`)] as const,
      ),
    ]);
    // Preparation repeats on every runner that needs it; a test suite runs on
    // one, the one whose job validates its coverage report.
    const testRuns = [...partitions].flatMap(([partition, names]) =>
      names
        .filter((name) => name.endsWith(":test"))
        .map((name) => ({
          workspace: name === "//:root:test" ? "." : name.slice(2, -":test".length),
          partition,
        })),
    );
    expect(new Set(testRuns.map(({ workspace }) => workspace)).size).toBe(testRuns.length);
    const collected = (
      JSON.parse(readFileSync(`${REPO_ROOT}/mise-tasks/_lib/coverage-suites.json`, "utf8")) as {
        workspace: string;
        partition: string;
      }[]
    ).filter(({ partition }) => partition !== "processor");
    for (const { workspace, partition } of collected)
      expect(testRuns.filter((run) => run.workspace === workspace)).toEqual([
        {
          workspace,
          partition,
        },
      ]);
    const combined = new Set([...partitions.values()].flat());
    expect(combined.has("//services/processor:test")).toBe(false);
    for (const index of SHARDS) {
      const name = `//services/processor:test-shard-${index}`;
      const task = byName.get(name);
      expect(task?.run).toEqual([
        `node ../../mise-tasks/_lib/coverage-run.mjs bun test --parallel=2 --no-isolate --shard=${index}/${SHARDS.length}`,
      ]);
      expect(task?.dir).toBe(`${REPO_ROOT}/services/processor`);
      for (const leaf of leaves(name))
        combined.add(leaf === name ? "//services/processor:test" : leaf);
    }
    expect([...combined].sort()).toEqual(full);
    const complete = byName.get("//services/processor:test")?.run;
    expect(complete).toEqual([
      "node ../../mise-tasks/_lib/coverage-run.mjs bun test --parallel={{((num_cpus()|int)/2)|round(method='ceil')|int}} --no-isolate",
    ]);
    expect(testCommandArguments(String(complete?.[0]))).toEqual([]);

    // A file that shares one workerd or Chromium across its cases declares them
    // with settledTest(). A run with a fresh global per file kills that process
    // at the first timeout (services/processor/test/bun-timeout-kill.test.ts).
    const parallel = (command: string) => /\bbun test\b.*\s--parallel(?:=|\s|$)/u.test(command);
    const sharing = tasks.filter(
      ({ dir, run }) =>
        (run ?? []).some((command) => parallel(String(command))) &&
        defaultFiles(String(dir)).some((file) =>
          readFileSync(join(String(dir), file), "utf8").includes("= settledTest()"),
        ),
    );
    expect(sharing.map(({ name }) => name).sort()).toEqual([
      "//apps/web:test",
      "//experiments/observation-pipeline-local:test",
      "//services/processor:test",
      ...SHARDS.map((index) => `//services/processor:test-shard-${index}`),
    ]);
    for (const { run } of sharing)
      for (const command of (run ?? []).map(String).filter(parallel))
        expect(command).toMatch(/\s--no-isolate(?:\s|$)/u);

    const plan = native(
      ["mise", "run", "--dry-run", "--jobs", "1", "ci:remainder"],
      REPO_ROOT,
      PLAN_PROCESS_TIMEOUT,
    );
    const commands = plan.split("\n").filter((line) => line.includes("] $ "));
    // The four Docker bodies follow every workspace command.
    const lastTest = commands.findLastIndex((line) => line.includes(":test]"));
    expect(lastTest).toBeGreaterThan(0);
    const docker = commands.slice(-4);
    expect(commands.length - 4).toBeGreaterThan(lastTest);
    for (const line of docker)
      expect(line).toContain("$ ./node_modules/.bin/wrangler deploy --dry-run");
    expect(plan).not.toContain("[//services/processor:test]");
    // The listing and the plan, each within its own process bound.
  },
  DEFAULT_PROCESS_TIMEOUT + PLAN_PROCESS_TIMEOUT + 10_000,
);

test("native Bun shards discover every default test suffix with a disjoint complete union", () => {
  const directory = mkdtempSync(join(tmpdir(), "kogane-bun-shards-"));
  try {
    expect(nonemptyShards(directory)).toBe(false);
    const few = SHARDS.slice(1).map((index) => join(directory, `few-${index}.test.ts`));
    for (const file of few) writeFileSync(file, "");
    expect(nonemptyShards(directory)).toBe(false);
    for (const file of few) rmSync(file);
    writeFileSync(join(directory, "bunfig.toml"), '[test]\npreload = ["./preload.ts"]\n');
    writeFileSync(
      join(directory, "preload.ts"),
      "globalThis.preloads = (globalThis.preloads ?? 0) + 1;\n",
    );
    const files: string[] = [];
    for (const suffix of [".test", "_test", ".spec", "_spec"]) {
      for (const extension of ["js", "jsx", "ts", "tsx", "mjs", "cjs", "mts", "cts"]) {
        const file = `nested/${extension}/example${suffix}.${extension}`;
        mkdirSync(join(directory, "nested", extension), { recursive: true });
        writeFileSync(
          join(directory, file),
          `
import { expect, test } from "bun:test";
console.log("FILE=${file}");
test("${file}", async () => {
  expect(globalThis.preloads).toBe(1);
  expect(globalThis.active ?? false).toBe(false);
  globalThis.active = true;
  await Bun.sleep(1);
  globalThis.active = false;
});
`,
        );
        files.push(file);
      }
    }
    for (const excluded of [".hidden", "node_modules"]) {
      mkdirSync(join(directory, excluded));
      writeFileSync(
        join(directory, excluded, "excluded.test.ts"),
        'throw new Error("excluded file ran");\n',
      );
    }
    // Exercise the same worker count as a hosted shard and a four-CPU local run.
    const discovered = (args: string[]) =>
      [
        ...native(["bun", "test", "--parallel=2", "--no-isolate", ...args], directory).matchAll(
          /FILE=([^\s]+)/gu,
        ),
      ]
        .map((match) => match[1])
        .sort();
    expect(defaultFiles(directory)).toEqual(files.sort());
    expect(discovered([])).toEqual(defaultFiles(directory));
    const shards = SHARDS.map((index) => discovered([`--shard=${index}/${SHARDS.length}`]));
    for (const shard of shards) expect(shard.length).toBeGreaterThan(0);
    // Every file once: none missing, none in two shards.
    expect(shards.flat().sort()).toEqual(files);
    const empty = Bun.spawnSync(["bun", "test", "--parallel=2", "--no-isolate", "--shard=33/33"], {
      cwd: directory,
      timeout: 10_000,
      killSignal: "SIGKILL",
    });
    expect(empty.exitedDueToTimeout).not.toBe(true);
    // Record the native empty-shard behavior the required discovery guard covers.
    expect(empty.exitCode).toBe(0);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}, 40_000);
