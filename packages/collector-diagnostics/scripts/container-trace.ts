// Writes the `collector-trace` emitter (ADR 0135) into each container that
// drives a browser itself. A container image is built from its service
// folder alone and cannot import `packages/`, so it gets one bundled,
// dependency-free copy. The copy names the hash of the package sources it was
// built from; `test/container-trace.test.ts` fails when they differ.
//
// Run: `mise run //packages/collector-diagnostics:container-trace`.

import { createHash } from "node:crypto";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

const packageRoot = path.resolve(import.meta.dir, "..");
const repositoryRoot = path.resolve(packageRoot, "../..");

/** The copies, relative to the repository root. */
export const CONTAINER_TRACE_TARGETS = [
  "services/collector-globalpass/container/collector-trace.mjs",
  "services/collector-sbi-shinsei/container/collector-trace.mjs",
  "services/collector-st-george/container/collector-trace.mjs",
] as const;

/** The hash of every package source file, by name, so any change asks for a new copy. */
export function sourceHash(): string {
  const directory = path.join(packageRoot, "src");
  const hash = createHash("sha256");
  for (const name of readdirSync(directory).sort()) {
    hash.update(`${name}\0`);
    hash.update(readFileSync(path.join(directory, name)));
    hash.update("\0");
  }
  return hash.digest("hex");
}

export function header(hash: string): string {
  return [
    "// GENERATED from packages/collector-diagnostics/src/container.ts: do not edit.",
    "// The collector-trace emitter (ADR 0135) for a container that cannot import",
    "// packages/. Rewrite with `mise run //packages/collector-diagnostics:container-trace`.",
    `// source-sha256: ${hash}`,
    "",
  ].join("\n");
}

async function main(): Promise<void> {
  // The bundle's module comments are relative to the working directory.
  process.chdir(packageRoot);
  const built = await Bun.build({
    entrypoints: [path.join(packageRoot, "src/container.ts")],
    target: "node",
    format: "esm",
  });
  const [output] = built.outputs;
  if (!built.success || !output) throw new Error("collector-trace bundle failed");
  const body = header(sourceHash()) + (await output.text());
  for (const target of CONTAINER_TRACE_TARGETS) {
    writeFileSync(path.join(repositoryRoot, target), body);
  }
}

if (import.meta.main) await main();
