import { describe, expect, test } from "bun:test";
import { parseTerminalManifest, TERMINAL_MANIFEST_VERSION } from "../src/manifest";
import { usageCheckUnit, usageCheckUnitKey } from "../src/usage-check";
import { syntheticRun } from "./plan-fixtures";

describe("usageCheckUnit", () => {
  test("states each answer as a unit with no artifact and no error code", () => {
    expect(usageCheckUnit("term-deposit", "unused")).toEqual({
      unitKey: "usage-check:term-deposit",
      unitKind: "usage-check",
      artifactCount: 0,
      coverageStatus: "complete",
    });
    expect(usageCheckUnit("term-deposit", "in_use").coverageStatus).toBe("partial");
    expect(usageCheckUnit("term-deposit", "unreadable").coverageStatus).toBe("unknown");
  });

  test("a successful run may carry every answer", () => {
    const units = [
      usageCheckUnit("a", "unused"),
      usageCheckUnit("b", "in_use"),
      usageCheckUnit("c", "unreadable"),
    ];
    const manifest = parseTerminalManifest({
      ...syntheticRun(),
      manifestVersion: TERMINAL_MANIFEST_VERSION,
      providerOutcome: "success",
      artifacts: [],
      units,
      ranges: [],
      reports: [],
      transformations: [],
    });
    expect(manifest.units).toEqual(units);
  });

  test("refuses a name that is not lower-case words", () => {
    for (const name of ["", "Term", "term_deposit", "term:deposit", "1st", "a".repeat(65)])
      expect(() => usageCheckUnitKey(name), name).toThrow("invalid_usage_check");
  });
});
