import { execFileSync } from "node:child_process";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "bun:test";
import istanbulCoverage from "istanbul-lib-coverage";
import { REPO_ROOT, trackedFiles } from "./repo-root.ts";

test("every native coverage invocation belongs to the expected collection manifest", () => {
  const expected = (
    JSON.parse(readFileSync(join(REPO_ROOT, "mise-tasks/_lib/coverage-suites.json"), "utf8")) as {
      workspace: string;
      suite: string;
    }[]
  ).map(({ workspace, suite }) => ({ workspace, suite }));
  const actual = trackedFiles("mise.toml", "**/mise.toml").flatMap((path) => {
    const source = readFileSync(join(REPO_ROOT, path), "utf8");
    expect(source).not.toMatch(/"(?:bun test|\.\/node_modules\/\.bin\/vitest run)/);
    const workspace = path === "mise.toml" ? "." : path.slice(0, -"/mise.toml".length);
    return ["bun", "vitest", "vitest-node"]
      .filter((suite) => source.includes("coverage-run.mjs " + suite + " "))
      .map((suite) => ({ workspace, suite }));
  });
  expect(actual).toEqual(expected);
});

test("summary refuses failed, missing, stale and truncated native reports", () => {
  const root = mkdtempSync(join(tmpdir(), "kogane-coverage-summary-"));
  try {
    mkdirSync(join(root, "mise-tasks/_lib"), { recursive: true });
    mkdirSync(join(root, "services/processor/src"), { recursive: true });
    const directory = join(root, "services/processor/coverage/bun/1-of-3");
    mkdirSync(directory, { recursive: true });
    symlinkSync(join(REPO_ROOT, "node_modules"), join(root, "node_modules"), "dir");
    // The summary fixture is independent of the repository's current Bun pin.
    const fixtureBun = "1.4.2";
    writeFileSync(
      join(root, "package.json"),
      JSON.stringify({ type: "module", packageManager: `bun@${fixtureBun}` }),
    );
    for (const file of ["coverage-summary.mjs", "coverage-target.mjs"])
      copyFileSync(join(REPO_ROOT, "mise-tasks/_lib", file), join(root, "mise-tasks/_lib", file));
    writeFileSync(
      join(root, "mise-tasks/_lib/coverage-suites.json"),
      JSON.stringify([{ workspace: "services/processor", suite: "bun", partition: "processor" }]),
    );
    writeFileSync(join(root, "services/processor/src/reached.ts"), "export const reached = 1;\n");
    writeFileSync(join(root, "services/processor/src/unloaded.ts"), "export const unloaded = 1;\n");
    const git = (...args: string[]) =>
      execFileSync("git", args, {
        cwd: root,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      }).trim();
    git("init");
    git("add", "services/processor/src");
    git(
      "-c",
      "user.name=Coverage Fixture",
      "-c",
      "user.email=fixture@example.invalid",
      "commit",
      "-m",
      "fixture",
    );
    const metadata = {
      schema: "kogane-test-coverage-v1",
      workspace: "services/processor",
      suite: "bun",
      runtime: "bun-host",
      checkoutSha: git("rev-parse", "HEAD"),
      shard: "1/3",
      baseline: false,
      runId: "run-current",
      attempt: "2",
      requestedHeadSha: "pr-current",
      baseSha: "base-current",
      versions: {
        bun: fixtureBun,
        node: execFileSync("node", ["--version"], { encoding: "utf8" }).trim().slice(1),
        provider: "bun-native",
        vitest: null,
        workersPlugin: null,
      },
      state: "passed",
      exitCode: 0,
      signal: null,
    };
    const lcov = "SF:src/reached.ts\nFNF:0\nFNH:0\nDA:1,1\nLF:1\nLH:1\nend_of_record\n";
    const run = (partition = "processor-1") =>
      Bun.spawnSync(["node", "mise-tasks/_lib/coverage-summary.mjs", partition], {
        cwd: root,
        env: {
          ...process.env,
          GITHUB_STEP_SUMMARY: "",
          GITHUB_RUN_ID: "run-current",
          GITHUB_RUN_ATTEMPT: "2",
          COVERAGE_HEAD_SHA: "pr-current",
          COVERAGE_BASE_SHA: "base-current",
        },
        timeout: 10_000,
      });
    const save = (value: unknown) =>
      writeFileSync(join(directory, "metadata.json"), JSON.stringify(value));
    save(metadata);
    writeFileSync(join(directory, "lcov.info"), lcov);
    expect(run().exitCode).toBe(0);
    // A partition that names no suite never passes as an empty collection.
    for (const unknown of ["checks", "processor", "processor-0", "processor-4", "undefined"])
      expect(run(unknown).exitCode).toBe(1);
    // Every shard the workflow runs has a report the summary accepts.
    const workflow = Bun.YAML.parse(
      readFileSync(join(REPO_ROOT, ".github/workflows/ci.yml"), "utf8"),
    ) as { jobs: { processor: { strategy: { matrix: { shard: number[] } } } } };
    const shards = workflow.jobs.processor.strategy.matrix.shard;
    for (const shard of shards) {
      const own = join(root, `services/processor/coverage/bun/${shard}-of-${shards.length}`);
      mkdirSync(own, { recursive: true });
      writeFileSync(
        join(own, "metadata.json"),
        JSON.stringify({ ...metadata, shard: `${shard}/${shards.length}` }),
      );
      writeFileSync(join(own, "lcov.info"), lcov);
      expect([shard, run(`processor-${shard}`).exitCode]).toEqual([shard, 0]);
    }
    const collection = JSON.parse(
      readFileSync(join(root, "coverage/processor-1/collection.json"), "utf8"),
    );
    expect(collection.complete).toBe(true);
    expect(collection.suites[0].sourcesAbsentFromReport).toEqual([
      "services/processor/src/unloaded.ts",
    ]);
    save({ ...metadata, state: "failed", exitCode: 1 });
    expect(run().exitCode).toBe(1);
    save({ ...metadata, state: "started", exitCode: null });
    expect(run().exitCode).toBe(1);
    save({ ...metadata, checkoutSha: "stale" });
    expect(run().exitCode).toBe(1);
    save(metadata);
    writeFileSync(join(directory, "lcov.info"), lcov.replace("end_of_record\n", ""));
    expect(run().exitCode).toBe(1);
    writeFileSync(join(directory, "lcov.info"), lcov.replace("LF:1", "LF:not-a-counter"));
    expect(run().exitCode).toBe(1);
    for (const key of ["runId", "attempt", "requestedHeadSha", "baseSha"]) {
      save({ ...metadata, [key]: "old-invocation" });
      writeFileSync(join(directory, "lcov.info"), lcov);
      expect(run().exitCode).toBe(1);
    }
    for (const bun of ["old", "1.4.3"]) {
      save({ ...metadata, versions: { ...metadata.versions, bun } });
      expect(run().exitCode).toBe(1);
    }
    save(metadata);
    for (const malformed of [
      lcov.replace("FNH:0", "FNH:100"),
      lcov.replace("LF:1\n", ""),
      lcov.replace("LF:1", "LF:1\nLF:1"),
      lcov.replace("LH:1", "LH:99"),
      lcov.replace("DA:1,1\n", ""),
      lcov.replace("src/reached.ts", "src/nonexistent.ts"),
      lcov.replace("src/reached.ts", "../../package.json"),
      lcov.replace("DA:1,1", "DA:999,1"),
      lcov.replace("DA:1,1", "DA:1,-1"),
    ]) {
      writeFileSync(join(directory, "lcov.info"), malformed);
      expect(run().exitCode).toBe(1);
    }
    rmSync(join(directory, "lcov.info"));
    expect(run().exitCode).toBe(1);
    rmSync(join(directory, "metadata.json"));
    expect(run().exitCode).toBe(1);

    for (const [suite, runtime, plugin] of [
      ["vitest", "workerd", "1.3.6"],
      ["vitest-node", "node", null],
    ] as const) {
      const workspace = "packages/native-" + runtime;
      const reportDirectory = join(root, workspace, "coverage", runtime, "serial");
      mkdirSync(reportDirectory, { recursive: true });
      mkdirSync(join(root, workspace, "src"), { recursive: true });
      const file = join(root, workspace, "src/reached.ts");
      writeFileSync(file, "export const reached = 1;\n");
      writeFileSync(
        join(root, workspace, "package.json"),
        JSON.stringify({
          devDependencies: {
            vitest: "4.1.11",
            "@vitest/coverage-istanbul": "4.1.11",
            ...(plugin ? { "@cloudflare/vitest-plugin": plugin } : {}),
          },
        }),
      );
      git("add", workspace);
      git(
        "-c",
        "user.name=Coverage Fixture",
        "-c",
        "user.email=fixture@example.invalid",
        "commit",
        "-m",
        runtime + " fixture",
      );
      writeFileSync(
        join(root, "mise-tasks/_lib/coverage-suites.json"),
        JSON.stringify([{ workspace, suite, partition: "checks" }]),
      );
      const identity = {
        ...metadata,
        workspace,
        suite,
        runtime,
        shard: "serial",
        checkoutSha: git("rev-parse", "HEAD"),
        versions: {
          ...metadata.versions,
          provider: "4.1.11",
          vitest: "4.1.11",
          workersPlugin: plugin,
        },
      };
      writeFileSync(
        join(reportDirectory, "lcov.info"),
        lcov.replace("FNH:0\n", "FNH:0\nBRF:0\nBRH:0\n"),
      );
      const nativeCoverage = {
        [file]: {
          path: file,
          statementMap: { "0": { start: { line: 1, column: 0 }, end: { line: 1, column: 1 } } },
          fnMap: {},
          branchMap: {},
          s: { "0": 1 },
          f: {},
          b: {},
        },
      };
      const map = istanbulCoverage.createCoverageMap(nativeCoverage);
      const nativeSummary = {
        total: map.getCoverageSummary().toJSON(),
        [file]: map.fileCoverageFor(file).toSummary().toJSON(),
      };
      const writeJson = (name: string, data: unknown) =>
        writeFileSync(join(reportDirectory, name), JSON.stringify(data));
      writeJson("coverage-final.json", nativeCoverage);
      writeJson("coverage-summary.json", nativeSummary);
      writeJson("metadata.json", identity);
      const valid = run("checks");
      expect(valid.exitCode).toBe(0);
      expect(valid.stdout.toString()).toContain(plugin ? "workerd / Istanbul" : "Node / Istanbul");
      for (const change of [
        { runtime: plugin ? "node" : "workerd" },
        { versions: { ...identity.versions, workersPlugin: plugin ? null : "1.3.6" } },
        { versions: { ...identity.versions, provider: "old" } },
        { versions: { ...identity.versions, vitest: "old" } },
      ]) {
        writeJson("metadata.json", { ...identity, ...change });
        expect(run("checks").exitCode).toBe(1);
      }
      writeJson("metadata.json", identity);
      writeJson("coverage-final.json", { [file]: {} });
      expect(run("checks").exitCode).toBe(1);
      writeJson("coverage-final.json", nativeCoverage);
      const empty = istanbulCoverage.createCoverageMap({}).getCoverageSummary().toJSON();
      writeJson("coverage-summary.json", { total: empty, [file]: empty });
      expect(run("checks").exitCode).toBe(1);
      writeJson("coverage-summary.json", nativeSummary);
      writeFileSync(
        join(reportDirectory, "lcov.info"),
        lcov.replace("DA:1,1", "DA:1,0").replace("LH:1", "LH:0"),
      );
      expect(run("checks").exitCode).toBe(1);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 30_000);
