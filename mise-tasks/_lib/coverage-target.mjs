// A suite names both its runner and execution environment. The existing
// "vitest" entries run in workerd. Node suites use the same Istanbul format
// but have their own reports and never load the Workers plugin.
export function coverageTarget(suite) {
  switch (suite) {
    case "bun":
      return { runtime: "bun-host", directory: "bun", label: "Bun host" };
    case "vitest":
      return { runtime: "workerd", directory: "workerd", label: "workerd / Istanbul" };
    case "vitest-node":
      return { runtime: "node", directory: "node", label: "Node / Istanbul" };
    default:
      throw new Error("Unknown native coverage suite: " + suite);
  }
}
