import { describe, expect, test } from "bun:test";
import { parseTerminalManifest, TERMINAL_MANIFEST_VERSION } from "../src/manifest";
import { usageCheckAnswers, usageCheckReport } from "../src/usage-check";
import { syntheticRun } from "./plan-fixtures";

const manifest = (reports: unknown[]) =>
  parseTerminalManifest({
    ...syntheticRun(),
    manifestVersion: TERMINAL_MANIFEST_VERSION,
    providerOutcome: "success",
    artifacts: [],
    units: [],
    ranges: [],
    transformations: [],
    reports,
  });

describe("usageCheckReport", () => {
  test("states a check as one run-level report", () => {
    expect(usageCheckReport("term-deposit", "in_use")).toEqual({
      reportRef: "usage-check.term-deposit",
      reportKind: "usage-check",
      scope: "run",
      outcome: "partial",
    });
    expect(usageCheckReport("card-loan", "unused", "card.1").reportRef).toBe(
      "usage-check.card-loan.card.1",
    );
  });

  test("every answer survives the terminal contract, beside the run's own reports", () => {
    const parsed = manifest([
      { reportRef: "terminal", reportKind: "terminal", scope: "run", outcome: "success" },
      usageCheckReport("a", "unused"),
      usageCheckReport("b", "in_use", "card.1"),
      usageCheckReport("b", "unreadable", "card.2"),
    ]);
    expect(parsed.providerOutcome).toBe("success");
    expect(usageCheckAnswers(parsed)).toEqual([
      { check: "a", scope: "", result: "unused" },
      { check: "b", scope: "card.1", result: "in_use" },
      { check: "b", scope: "card.2", result: "unreadable" },
    ]);
  });

  test("refuses a name or a scope that is no code", () => {
    for (const name of ["", "Term", "定期", "a.b", "1a", "x".repeat(65)])
      expect(() => usageCheckReport(name, "unused")).toThrow("invalid_usage_check");
    for (const scope of ["", "a b", ".a", "x".repeat(101)])
      expect(() => usageCheckReport("a", "unused", scope)).toThrow("invalid_usage_check_scope");
  });

  test("the longest name and scope still make a valid terminal", () => {
    const parsed = manifest([usageCheckReport("x".repeat(64), "unused", "y".repeat(100))]);
    expect(usageCheckAnswers(parsed)).toHaveLength(1);
  });

  test("a hand-made report with another reference is no answer", () => {
    const reports = [
      { reportRef: "term-deposit", reportKind: "usage-check", scope: "run", outcome: "success" },
    ];
    expect(usageCheckAnswers(manifest(reports))).toEqual([]);
  });
});
