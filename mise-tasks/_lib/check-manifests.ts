// The single-task-runner guard (unified plan 08, acceptance G4-01, G4-02,
// G4-09). mise owns every development, build and test entry point, so:
//
//   * no repository-owned package.json may carry a `scripts` field. An empty
//     object is rejected too: it is the shape a half-finished migration leaves
//     behind, and the next edit fills it in;
//   * no tracked workflow, task file, wrangler config, Dockerfile, script or
//     document may invoke a package script (`bun run <name>`, `npm run …`) or
//     download a tool on the fly (`npx`, `bunx`). Running a *file* with Bun
//     (`bun scripts/x.ts`, `bun run src/x.ts`) stays allowed: that is a path,
//     not an entry point that has to be declared twice;
//   * every workspace has a native //path:ci task that reaches executable
//     checks in that workspace, and the hk aggregate reaches every workspace;
//     compatibility aliases cannot stand in for native task discovery;
//   * every tracked Wrangler configuration is either validated by a dry-run
//     task and listed in `infra/workers-ci.json`, or excluded there with a
//     reason. A config can not simply be forgotten;
//   * a workspace whose `src/**` imports a generated file declares the task
//     that writes it in the `depends` of its `typecheck`, `test` and `dry-run`
//     tasks. `infra/generated-files.json` is the declaration of which files
//     those are. A missing edge is not a build error but a race: mise runs
//     independent tasks in parallel, so the check passes whenever the export
//     happens to have run first and fails on a clean checkout (unified plan
//     U15, the U02/U03 follow-up);
//   * no Wrangler `types` output (`worker-configuration.d.ts`) is tracked:
//     each workspace's `types` task writes it before every check, so a
//     committed copy drifts and leaves the working tree dirty.
//   * a test task that lists its files or a shell glob leaves no test file
//     beside them that no command of the `checks` graph runs: a file added
//     next to a list is otherwise never run, and nothing fails.
//
// It validates what this repository declares, never what a dependency ships:
// node_modules is out of scope because git does not track it.
import { readFileSync } from "node:fs";
import { relative } from "node:path";
import { relativeImports } from "./import-boundaries.ts";
import { REPO_ROOT, trackedFiles } from "./repo-root.ts";

/** A mise task as `mise tasks ls --json` reports it. */
export interface TaskRecord {
  name: string;
  depends?: string[];
  depends_post?: string[];
  wait_for?: string[];
  dir?: string | null;
  run?: string[];
  /** The file that defines the task, absolute. */
  source?: string | null;
}

/** One Wrangler configuration the CI `workers` ledger validates. */
export interface WorkerEntry {
  name: string;
  path: string;
  config: string;
  /** Task that builds what the config serves; defaults to the frozen install. */
  prepare?: string;
}

/** A tracked Wrangler configuration that deliberately has no dry run. */
export interface ExcludedConfig {
  path: string;
  config: string;
  reason: string;
}

/** One entry of `infra/generated-files.json`. */
export interface GeneratedFile {
  /** Repository-relative path of the file the producing task writes. */
  path: string;
  /** The mise task that writes it. */
  producedBy: string;
  reason?: string;
}

/** A workspace source or test module and what its relative specifiers resolve to. */
export interface SourceImports {
  file: string;
  imports: readonly string[];
}

/**
 * The task kinds that must reach the producer. `types` and `build` are not on
 * the list on purpose: neither reads the generated file, and a dependency they
 * do not need would serialise work that can run in parallel.
 */
const GENERATED_INPUT_TASKS = ["typecheck", "test", "dry-run"] as const;

export function manifestViolations(manifest: unknown, file: string): string[] {
  if (manifest === null || typeof manifest !== "object" || Array.isArray(manifest))
    return [`${file}: manifest must be a JSON object`];
  return Object.hasOwn(manifest, "scripts")
    ? [`${file}: package scripts are not allowed; declare a mise task instead`]
    : [];
}

// `bun run <target>`, optionally preceded by flags. A target that names a path
// (it contains a slash or a file extension) runs a file and is allowed.
const RUN_PATTERN = /\b(bun|npm|pnpm|yarn)\s+run\s+((?:--[\w-]+(?:=\S+)?\s+)*)([^\s"'`;&|)]+)/gu;
const DOWNLOAD_PATTERN = /(?:^|[\s"'`(])(npx|bunx)\s/gu;

/** Package-script invocations inside one file. */
export function scriptInvocations(text: string, file: string): string[] {
  const found: string[] = [];
  for (const match of text.matchAll(RUN_PATTERN)) {
    const target = match[3] ?? "";
    if (target.includes("/") || /\.[cm]?[jt]sx?$/u.test(target)) continue;
    found.push(
      `${file}: "${match[1]} run ${target}" invokes a package script; run the mise task instead`,
    );
  }
  return found;
}

/**
 * On-demand tool downloads inside a task or workflow definition. A task must
 * run the locked binary, so that a checkout without network still fails loudly
 * instead of silently installing a different version (unified plan 08 §4).
 * Operational shell scripts that a human runs by hand are out of scope.
 */
export function toolDownloads(text: string, file: string): string[] {
  return [...text.matchAll(DOWNLOAD_PATTERN)].map(
    (match) =>
      `${file}: "${match[1]}" downloads a tool on demand; call the locked binary in node_modules/.bin`,
  );
}

/** Directories a `workspaces` glob of the root manifest selects. */
export function workspaceDirectories(globs: readonly string[], manifests: string[]): string[] {
  const patterns = globs.map(
    (glob) => new RegExp(`^${glob.replaceAll(".", "\\.").replaceAll("*", "[^/]+")}$`, "u"),
  );
  return manifests
    .map((file) => file.slice(0, -"/package.json".length))
    .filter((directory) => patterns.some((pattern) => pattern.test(directory)))
    .sort();
}

/** Native workspace CI tasks must reach executable checks in their own directory. */
export function uncoveredWorkspaces(
  directories: readonly string[],
  tasks: readonly TaskRecord[],
  root: string = REPO_ROOT,
): string[] {
  const byName = new Map(tasks.map((task) => [task.name, task]));
  return directories.filter(
    (directory) =>
      ![...dependencyClosure(`//${directory}:ci`, byName)].some((name) => {
        const task = byName.get(name);
        return (
          task?.dir != null &&
          (task.run?.length ?? 0) > 0 &&
          workspaceOf(relative(root, task.dir), directories) === directory
        );
      }),
  );
}

/** The workspace directory a task runs in, or undefined when it runs elsewhere. */
function workspaceOf(directory: string, directories: readonly string[]): string | undefined {
  return directories.find(
    (candidate) => directory === candidate || directory.startsWith(`${candidate}/`),
  );
}

/** Native path names make workspace ownership unambiguous; aliases never count. */
export function ciTaskMismatches(
  directories: readonly string[],
  tasks: readonly TaskRecord[],
  root: string = REPO_ROOT,
): string[] {
  const errors: string[] = [];
  for (const task of tasks) {
    const match = /^\/\/(.+):ci$/u.exec(task.name);
    if (match === null) continue;
    const directory = match[1] as string;
    if (!directories.includes(directory)) {
      errors.push(`${task.name}: no matching package workspace`);
    }
    if ((task.depends ?? []).length === 0) {
      errors.push(`${task.name}: depends on nothing; a workspace ci task must run checks`);
    }
    for (const member of tasks) {
      if (!member.name.startsWith(`//${directory}:`) || member.dir == null) continue;
      if (workspaceOf(relative(root, member.dir), directories) !== directory) {
        errors.push(`${member.name}: runs outside its named workspace ${directory}`);
      }
    }
  }
  return errors;
}

/**
 * Every tracked Wrangler configuration is accounted for: listed as a worker
 * (and so validated by the CI matrix) or excluded with a reason. Bootstrap,
 * test-harness and `wrangler dev` helper configs are the excluded kind.
 */
export function unaccountedConfigs(
  configs: readonly string[],
  workers: readonly WorkerEntry[],
  excluded: readonly ExcludedConfig[],
): string[] {
  const listed = new Set(workers.map((worker) => `${worker.path}/${worker.config}`));
  const skipped = new Map(excluded.map((entry) => [`${entry.path}/${entry.config}`, entry.reason]));
  const tracked = new Set(configs);
  return [
    ...configs
      .filter((config) => !listed.has(config) && !skipped.has(config))
      .map(
        (config) =>
          `infra/workers-ci.json: ${config} is neither a worker entry nor excluded with a reason`,
      ),
    ...[...skipped]
      .filter(
        ([config, reason]) => listed.has(config) || !tracked.has(config) || reason.trim() === "",
      )
      .map(
        ([config]) => `infra/workers-ci.json: the exclusion of ${config} is stale or has no reason`,
      ),
  ];
}

/**
 * The `<path>/<config>` pairs the native `//path:dry-run` tasks validate.
 * The Worker ledger must list exactly these, so hk cannot omit a configuration.
 */
export function dryRunTargets(tasks: readonly TaskRecord[], root: string = REPO_ROOT): string[] {
  const targets: string[] = [];
  for (const task of tasks) {
    if (!task.name.endsWith(":dry-run") || task.dir == null) continue;
    const directory = relative(root, task.dir);
    for (const command of task.run ?? []) {
      const config = /--config (\S+)/u.exec(command)?.[1] ?? "wrangler.jsonc";
      targets.push(`${directory}/${config}`);
    }
  }
  return targets.sort();
}

/** Differences between the dry-run tasks and the Worker validation ledger. */
export function ledgerMismatches(
  targets: readonly string[],
  workers: readonly WorkerEntry[],
  taskNames: readonly string[] = [],
): string[] {
  const listed = new Set(workers.map((worker) => `${worker.path}/${worker.config}`));
  const declared = new Set(targets);
  const known = new Set(taskNames);
  return [
    ...workers
      .filter((worker) => worker.prepare !== undefined && !known.has(worker.prepare))
      .map(
        (worker) =>
          `infra/workers-ci.json: ${worker.name} names the prepare task "${worker.prepare}", which does not exist`,
      ),
    ...targets
      .filter((target) => !listed.has(target))
      .map((target) => `infra/workers-ci.json: ${target} has a dry-run task but is not listed`),
    ...[...listed]
      .filter((target) => !declared.has(target))
      .sort()
      .map((target) => `infra/workers-ci.json: ${target} is listed but has no dry-run task`),
  ];
}

/** Native task prefixes for workspaces with a declared CI task. */
export function workspaceTaskPrefixes(
  directories: readonly string[],
  tasks: readonly TaskRecord[],
): Map<string, string> {
  const names = new Set(tasks.map((task) => task.name));
  return new Map(
    directories
      .filter((directory) => names.has(`//${directory}:ci`))
      .map((directory) => [directory, `//${directory}`]),
  );
}

/** Resolve the native ellipsis patterns used by the repository's aggregate tasks. */
function dependencyNames(reference: string, owner: string, names: readonly string[]): string[] {
  const namespace = owner.slice(0, owner.indexOf(":"));
  const absolute = reference.startsWith("//")
    ? reference
    : `${namespace}:${reference.replace(/^:/u, "")}`;
  const pattern = absolute
    .split("/...")
    .map((part) =>
      part
        .split("*")
        .map((literal) =>
          [...literal]
            .map((character) =>
              "\\^$.*+?()[]{}|".includes(character) ? "\\" + character : character,
            )
            .join(""),
        )
        .join(".*"),
    )
    .join("(?:/[^:]+)?");
  const regex = new RegExp(`^${pattern}$`, "u");
  return names.filter((name) => regex.test(name));
}

/** Every task reachable through normal and post dependencies, including wildcard tasks. */
export function dependencyClosure(
  name: string,
  byName: ReadonlyMap<string, TaskRecord>,
): Set<string> {
  const seen = new Set<string>();
  const names = [...byName.keys()];
  const queue = [name];
  while (queue.length > 0) {
    const current = queue.pop() as string;
    if (seen.has(current)) continue;
    seen.add(current);
    const task = byName.get(current);
    for (const reference of [...(task?.depends ?? []), ...(task?.depends_post ?? [])]) {
      queue.push(...dependencyNames(reference, current, names));
    }
  }
  return seen;
}

/** hk's aggregate must include every workspace, root checks and every deployment validation. */
export function aggregateCheckViolations(
  directories: readonly string[],
  tasks: readonly TaskRecord[],
): string[] {
  const closure = dependencyClosure("//:checks", new Map(tasks.map((task) => [task.name, task])));
  const required = [
    "//:ci:root",
    ...directories.map((directory) => `//${directory}:ci`),
    ...tasks.filter((task) => /^\/\/.+:dry-run$/u.test(task.name)).map((task) => task.name),
  ];
  return [
    ...required
      .filter((name) => !closure.has(name))
      .map((name) => `//:checks: does not reach ${name}`),
    ...["//:check", "//:verify", "//:fix"]
      .filter((name) => closure.has(name))
      .map((name) => `//:checks: must not call ${name}; hk would recurse`),
  ];
}

/**
 * Whether a resolved specifier names the generated file. An extension-less
 * specifier resolves to the path without its suffix, which is how a `.ts`
 * module would be imported; a `.json` one is named in full.
 */
function namesGenerated(resolved: string, path: string): boolean {
  return resolved === path || path.startsWith(`${resolved}.`);
}

/**
 * Workspaces whose source or test modules import a generated file without their checks
 * depending on the task that writes it.
 *
 * The dependency is not optional and it is not cosmetic: mise runs independent
 * tasks in parallel, so a missing edge does not fail — it races. It passes on a
 * machine where the export ran once and fails on a clean checkout, which is the
 * worst shape a CI failure can have.
 *
 * The whole `depends` closure counts, not just the direct list: a task that
 * depends on the workspace's build, which depends on the export, has declared
 * it.
 */
export function generatedInputViolations(
  generated: readonly GeneratedFile[],
  sources: readonly SourceImports[],
  directories: readonly string[],
  tasks: readonly TaskRecord[],
): string[] {
  const errors: string[] = [];
  const byName = new Map(tasks.map((task) => [task.name, task]));
  for (const file of generated) {
    if (!byName.has(file.producedBy))
      errors.push(
        `infra/generated-files.json: ${file.path} names the producing task "${file.producedBy}", which does not exist`,
      );
  }
  const shorts = workspaceTaskPrefixes(directories, tasks);
  const importedBy = new Map<string, GeneratedFile[]>();
  for (const source of sources) {
    const workspace = workspaceOf(source.file, directories);
    if (workspace === undefined) continue;
    for (const file of generated) {
      if (!source.imports.some((resolved) => namesGenerated(resolved, file.path))) continue;
      const listed = importedBy.get(workspace) ?? [];
      if (!listed.includes(file)) listed.push(file);
      importedBy.set(workspace, listed);
    }
  }
  const ordered = [...importedBy].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  for (const [workspace, files] of ordered) {
    // A workspace with no single `ci:` task is already `ciTaskMismatches`'s
    // failure; reporting it a second time here would only hide that one.
    const short = shorts.get(workspace);
    if (short === undefined) continue;
    for (const file of files) {
      if (!byName.has(file.producedBy)) continue;
      for (const kind of GENERATED_INPUT_TASKS) {
        const name = `${short}:${kind}`;
        if (!byName.has(name)) continue;
        if (dependencyClosure(name, byName).has(file.producedBy)) continue;
        errors.push(
          `${name}: ${workspace} imports the generated ${file.path}; add "${file.producedBy}", which writes it, to this task's depends`,
        );
      }
    }
  }
  return errors;
}

/**
 * Declared generated files that git tracks. Either the file stopped being
 * generated or someone committed an export; both make the declaration a lie,
 * and a lie here relaxes the check above for everyone.
 */
export function trackedGeneratedFiles(
  generated: readonly GeneratedFile[],
  tracked: readonly string[],
): string[] {
  const set = new Set(tracked);
  return generated
    .filter((file) => set.has(file.path))
    .map(
      (file) =>
        `infra/generated-files.json: ${file.path} is tracked by git, so it is not generated; drop the entry or stop committing the file`,
    );
}

/** Bun's default test file names, and the Node test runner files tasks name. */
const TEST_FILE =
  /(?:[._](?:test|spec)\.(?:js|jsx|ts|tsx|mjs|cjs|mts|cts)|\.node(?:-test)?\.mjs)$/u;
/**
 * `bun test` flags whose value is the next argument rather than a path.
 * `--bail` and `--parallel` take a value only after `=`: a separate next
 * argument stays a path or filter.
 */
const VALUE_FLAGS = new Set([
  "--timeout",
  "--shard",
  "--seed",
  "--rerun-each",
  "--retry",
  "--max-concurrency",
  "--coverage-dir",
  "--coverage-reporter",
  "--reporter",
  "--reporter-outfile",
  "--test-name-pattern",
  "-t",
  "--path-ignore-patterns",
  "--parallel-delay",
  "--timings",
  "--preload",
  "-r",
]);

/** The path arguments of a `bun test` or `node --test` command, or undefined for any other. */
export function testCommandArguments(command: string): string[] | undefined {
  let words = command.trim().split(/\s+/u);
  // The coverage wrapper runs the command that follows it unchanged.
  const wrapper = words.findIndex((word) => word.endsWith("coverage-run.mjs"));
  if (wrapper >= 0) words = words.slice(wrapper + 1).filter((word) => word !== "--baseline");
  const runner = `${words[0] ?? ""} ${words[1] ?? ""}`;
  if (runner !== "bun test" && runner !== "node --test") return undefined;
  const paths: string[] = [];
  for (let index = 2; index < words.length; index += 1) {
    const word = words[index] as string;
    if (!word.startsWith("-")) paths.push(word.replace(/^\.\//u, ""));
    else if (!word.includes("=") && VALUE_FLAGS.has(word)) index += 1;
  }
  return paths;
}

/**
 * Tracked test files beside the files a test command names that no command of
 * the local `checks` graph runs.
 *
 * A task that lists its test files (`bun test test/a.test.ts …`) or a shell
 * glob (`bun test ./test/*.test.ts`) runs exactly those, so a file added next
 * to them is never run and nothing fails. Every test file under the directory
 * such a list or glob names must be run by some command of the graph: the same
 * list, a glob, a directory argument, a plain `bun test` of the workspace or a
 * Bun path filter. A Vitest `include` is not read: a file only Vitest runs
 * counts as unrun when a list or glob names its directory. Today no list or
 * glob names a directory a Vitest suite reads (`worker-test/`, and the
 * default include of `services/app` and `packages/parsers`).
 */
export function unselectedTestFiles(
  tasks: readonly TaskRecord[],
  tracked: readonly string[],
  root: string = REPO_ROOT,
): string[] {
  const byName = new Map(tasks.map((task) => [task.name, task]));
  const tests = tracked.filter((file) => TEST_FILE.test(file));
  const selected = new Set<string>();
  /** Test file -> the task whose list or glob names its directory. */
  const listedBeside = new Map<string, string>();
  for (const name of [...dependencyClosure("//:checks", byName)].sort()) {
    const task = byName.get(name);
    if (task?.dir == null) continue;
    const directory = relative(root, task.dir);
    const prefix = directory === "" ? "" : `${directory}/`;
    const own = tests.filter((file) => file.startsWith(prefix));
    const local = (file: string): string => file.slice(prefix.length);
    for (const command of task.run ?? []) {
      const paths = testCommandArguments(command);
      if (paths === undefined) continue;
      const pick = (matches: (file: string) => boolean): void => {
        for (const file of own) if (matches(local(file))) selected.add(file);
      };
      if (paths.length === 0) pick(() => true);
      for (const path of paths) {
        const named = path.includes("*") || own.some((file) => local(file) === path);
        if (path.includes("*")) {
          const glob = new Bun.Glob(path);
          pick((file) => glob.match(file));
        } else if (named) pick((file) => file === path);
        else if (own.some((file) => local(file).startsWith(`${path}/`)))
          pick((file) => file.startsWith(`${path}/`));
        // Bun reads any other argument as a filter on the file path.
        else pick((file) => file.includes(path));
        if (!named) continue;
        const literal = path.split("*")[0] as string;
        const beside = literal.slice(0, literal.lastIndexOf("/") + 1);
        for (const file of own)
          if (local(file).startsWith(beside) && !listedBeside.has(file))
            listedBeside.set(file, name);
      }
    }
  }
  return [...listedBeside]
    .filter(([file]) => !selected.has(file))
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(
      ([file, task]) =>
        `${file}: ${task} lists the test files beside it, but no check runs this one; add it to that command`,
    );
}

/** The file `wrangler types` writes beside a workspace's Wrangler config. */
export const WRANGLER_TYPES_OUTPUT = "worker-configuration.d.ts";

/**
 * Tracked Wrangler `types` output. Every workspace's `types` task rewrites the
 * file and its typecheck, test and dry-run tasks depend on that task, so a
 * committed copy goes stale with the next Wrangler or workerd update and every
 * check run leaves the working tree dirty. Each workspace git-ignores it.
 */
export function trackedWorkerTypes(tracked: readonly string[]): string[] {
  return tracked
    .filter((file) => file === WRANGLER_TYPES_OUTPUT || file.endsWith(`/${WRANGLER_TYPES_OUTPUT}`))
    .map(
      (file) =>
        `${file}: Wrangler types output is tracked by git; the workspace types task regenerates it, so remove it from the index and git-ignore it`,
    );
}

const SCANNED = [
  "*.md",
  "*.yml",
  "*.yaml",
  "*.toml",
  "*.json",
  "*.jsonc",
  "*.sh",
  "*.ts",
  "*.tsx",
  "*.mjs",
  "*.cjs",
  "*.js",
  "Dockerfile",
  "*/Dockerfile",
  "**/Dockerfile",
  "*.Dockerfile",
];

function miseTasks(): TaskRecord[] {
  const result = Bun.spawnSync(["mise", "tasks", "ls", "--all", "--json", "--hidden"], {
    cwd: REPO_ROOT,
    env: { ...process.env, MISE_TASK_RUN_AUTO_INSTALL: "0" },
  });
  if (result.exitCode !== 0)
    throw new Error(`mise tasks ls failed: ${result.stderr.toString().trim()}`);
  // mise also lists tasks from parent and global configs; only this checkout's
  // task files define what CI runs.
  return (JSON.parse(result.stdout.toString()) as TaskRecord[]).filter(
    (task) => task.source != null && task.source.startsWith(`${REPO_ROOT}/`),
  );
}

export function check(): string[] {
  const errors: string[] = [];
  const manifests = trackedFiles("package.json", "*/package.json", "**/package.json");
  for (const file of manifests) {
    try {
      errors.push(
        ...manifestViolations(JSON.parse(readFileSync(`${REPO_ROOT}/${file}`, "utf8")), file),
      );
    } catch {
      errors.push(`${file}: invalid JSON`);
    }
  }
  for (const file of trackedFiles(...SCANNED)) {
    // The guard states the forbidden forms in order to recognise them.
    if (file.startsWith("mise-tasks/_lib/check-manifests")) continue;
    errors.push(...scriptInvocations(readFileSync(`${REPO_ROOT}/${file}`, "utf8"), file));
  }
  for (const file of trackedFiles(
    "mise.toml",
    "tasks.toml",
    "**/tasks.toml",
    "**/mise.toml",
    ".github/workflows",
  )) {
    errors.push(...toolDownloads(readFileSync(`${REPO_ROOT}/${file}`, "utf8"), file));
  }
  const root = JSON.parse(readFileSync(`${REPO_ROOT}/package.json`, "utf8")) as {
    workspaces?: string[];
  };
  const directories = workspaceDirectories(root.workspaces ?? [], manifests);
  const tasks = miseTasks();
  for (const directory of uncoveredWorkspaces(directories, tasks)) {
    errors.push(
      `${directory}: no executable //${directory}:ci checks; declare tasks in ${directory}/mise.toml`,
    );
  }
  errors.push(
    ...ciTaskMismatches(directories, tasks),
    ...aggregateCheckViolations(directories, tasks),
  );
  const ledger = JSON.parse(readFileSync(`${REPO_ROOT}/infra/workers-ci.json`, "utf8")) as {
    workers: WorkerEntry[];
    excluded?: ExcludedConfig[];
  };
  errors.push(
    ...ledgerMismatches(
      dryRunTargets(tasks),
      ledger.workers,
      tasks.map((task) => task.name),
    ),
    ...unaccountedConfigs(
      trackedFiles("**/wrangler*.json", "**/wrangler*.jsonc", "**/wrangler*.toml"),
      ledger.workers,
      ledger.excluded ?? [],
    ),
  );
  const generated = (
    JSON.parse(readFileSync(`${REPO_ROOT}/infra/generated-files.json`, "utf8")) as {
      files: GeneratedFile[];
    }
  ).files;
  const sources = trackedFiles(
    "apps/*/src/**",
    "apps/*/test/**",
    "experiments/*/src/**",
    "experiments/*/test/**",
    "packages/*/src/**",
    "packages/*/test/**",
    "poc/*/src/**",
    "services/*/src/**",
    "services/*/test/**",
  )
    .filter((file) => /\.[cm]?[jt]sx?$/u.test(file))
    .map((file) => ({
      file,
      imports: relativeImports(file, readFileSync(`${REPO_ROOT}/${file}`, "utf8")),
    }));
  errors.push(
    ...trackedGeneratedFiles(
      generated,
      generated.length === 0 ? [] : trackedFiles(...generated.map((file) => file.path)),
    ),
    ...generatedInputViolations(generated, sources, directories, tasks),
    ...trackedWorkerTypes(trackedFiles(WRANGLER_TYPES_OUTPUT, `**/${WRANGLER_TYPES_OUTPUT}`)),
    ...unselectedTestFiles(tasks, trackedFiles()),
  );
  return errors;
}

if (import.meta.main) {
  try {
    const errors = check();
    if (errors.length > 0) {
      console.error(errors.join("\n"));
      process.exitCode = 1;
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : "manifest check failed");
    process.exitCode = 1;
  }
}
