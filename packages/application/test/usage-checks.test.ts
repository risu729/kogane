// The usage checks (src/collection/usage-checks.ts, ADR 0152): every data type
// the catalogue does not call collected is watched or says why it is not.
import { describe, expect, test } from "bun:test";
import { usageCheckUnitKey } from "../../collection/src/usage-check.ts";
import { PROVIDER_DATA_TYPE_CATALOGUE } from "../src/collection/provider-data-types.ts";
import { USAGE_CHECKS, usageChecks, WITHOUT_USAGE_CHECK } from "../src/collection/usage-checks.ts";

const open = Object.entries(PROVIDER_DATA_TYPE_CATALOGUE).flatMap(([source, entries]) =>
  entries.filter((entry) => entry.status !== "collected").map((entry) => `${source} ${entry.type}`),
);
const watched = Object.entries(USAGE_CHECKS).flatMap(([source, checks]) =>
  checks.map((entry) => `${source} ${entry.type}`),
);
const unwatched = Object.entries(WITHOUT_USAGE_CHECK).flatMap(([source, types]) =>
  Object.keys(types).map((type) => `${source} ${type}`),
);

describe("the usage checks", () => {
  test("every uncollected data type has a check or a reason for having none, never both", () => {
    for (const entry of open)
      expect(watched.includes(entry) !== unwatched.includes(entry), entry).toBe(true);
  });

  test("nothing that is collected, or not in the catalogue, is still listed", () => {
    for (const entry of [...watched, ...unwatched]) expect(open, entry).toContain(entry);
  });

  test("a source's checks have valid names, each once, in order", () => {
    for (const [source, checks] of Object.entries(USAGE_CHECKS)) {
      const names = checks.map((entry) => entry.check);
      expect(names, source).toEqual([...new Set(names)].sort());
      for (const name of names) expect(usageCheckUnitKey(name)).toBe(`usage-check:${name}`);
      for (const entry of checks) expect(entry.issue).toBeGreaterThan(0);
    }
    expect(usageChecks("no-such-source")).toEqual([]);
  });
});
