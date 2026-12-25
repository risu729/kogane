import { expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";

// An image starts only if its Dockerfile copies every module the entry file
// loads. Nothing before a deploy starts the image, so a missing name in COPY
// would first show as a collector that can't run.
const services = path.join(import.meta.dir, "..", "services");
const images = readdirSync(services).filter((name) =>
  existsSync(path.join(services, name, "Dockerfile")),
);

/** The files under `root` that `entry` loads, itself included. */
function loaded(root: string, entry: string): Set<string> {
  const found = new Set<string>();
  const queue = [entry];
  for (let file = queue.pop(); file !== undefined; file = queue.pop()) {
    if (found.has(file)) continue;
    found.add(file);
    const source = readFileSync(path.join(root, file), "utf8");
    // Static and dynamic imports, and files opened or started by a relative URL.
    for (const [, name] of source.matchAll(
      /(?:\bfrom\s+|\bimport\s*\(?\s*|\bnew URL\(\s*)["'](\.\/[^"']+)["']/gu,
    ))
      queue.push(path.join(path.dirname(file), name!));
  }
  return found;
}

test("the services with an image are found", () => {
  expect(images).toContain("collector-globalpass");
  expect(images).toContain("collector-st-george");
});

test.each(images)("%s: the image holds every module its entry file loads", (name) => {
  const dockerfile = readFileSync(path.join(services, name, "Dockerfile"), "utf8");
  const copied = new Set(
    [...dockerfile.matchAll(/^COPY (?!--from)(.+)$/gmu)]
      .flatMap(([, args]) => args!.trim().split(/\s+/u).slice(0, -1))
      .map((file) => path.basename(file)),
  );
  const command = /^CMD (\[.+\])$/mu.exec(dockerfile);
  const entry = (JSON.parse(command![1]!) as string[]).at(-1)!;
  const missing = [...loaded(path.join(services, name, "container"), entry)].filter(
    (file) => !copied.has(file),
  );
  expect(missing).toEqual([]);
});
