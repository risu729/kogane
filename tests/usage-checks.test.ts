// A usage check (ADR 0152) is named twice: where the collector reports it and
// in `USAGE_CHECKS`, which the status view reads. A name only the table has
// shows as overdue; a name only the collector has would be shown nowhere, even
// when it says "in use". This holds the two together, per collector.
//
// Static: the first argument of `usageCheckReport` must be a string literal.
import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { coreSourceId } from "../packages/application/src/collection/descriptors.ts";
import { USAGE_CHECKS } from "../packages/application/src/collection/usage-checks.ts";
import { OPERATION_CONNECTIONS } from "../packages/collection/src/operation-rpc.ts";
import { REPO_ROOT } from "../scripts/config-bootstrap.ts";

/** Each collector workspace and the CORE source its terminals register under. */
const SOURCES: Readonly<Record<string, string | null>> = {
  ...Object.fromEntries(
    OPERATION_CONNECTIONS.map((entry) => [entry.workspace, coreSourceId(entry.terminalSource)]),
  ),
  // Run by hand, so it has no operation connection.
  "collector-smbc-direct": coreSourceId("smbc-direct"),
};

/** The check names a source text reports; a call whose name is no literal throws. */
function reportedChecks(text: string): string[] {
  return [...text.matchAll(/\busageCheckReport\(\s*([^,)]*)/gu)].map((call) => {
    const name = /^"([a-z0-9-]+)"$/u.exec(call[1]!.trim())?.[1];
    if (name === undefined) throw new Error(`usage_check_name_not_literal: ${call[1]}`);
    return name;
  });
}

const workspaces = readdirSync(join(REPO_ROOT, "services"))
  .filter((name) => name.startsWith("collector-"))
  .sort();

test("every collector workspace registers under a known source", () => {
  expect(Object.keys(SOURCES).sort()).toEqual(workspaces);
  expect(Object.values(SOURCES)).not.toContain(null);
});

test("each collector reports exactly the checks USAGE_CHECKS names for its source", () => {
  const reported: Record<string, string[]> = {};
  for (const workspace of workspaces) {
    const src = join(REPO_ROOT, "services", workspace, "src");
    const names = readdirSync(src, { recursive: true, encoding: "utf8" })
      .filter((file) => /\.tsx?$/u.test(file))
      .flatMap((file) => reportedChecks(readFileSync(join(src, file), "utf8")));
    if (names.length > 0) reported[SOURCES[workspace]!] = [...new Set(names)].sort();
  }
  const listed = Object.entries(USAGE_CHECKS)
    .filter(([, checks]) => checks.length > 0)
    .map(([source, checks]) => [source, checks.map((entry) => entry.check).sort()]);
  expect(reported).toEqual(Object.fromEntries(listed));
});

test("the names are read from the calls, and a computed name is refused", () => {
  expect(
    reportedChecks(
      'import { usageCheckReport } from "x"; usageCheckReport(\n  "a-b",\n  "unused")',
    ),
  ).toEqual(["a-b"]);
  expect(() => reportedChecks('usageCheckReport(name, "unused")')).toThrow("name_not_literal");
});
