// The release guard for a target with only its default application. Every
// collector has a managed application beside it while the move of ADR 0043
// (amendment of 2026-12-24) lasts, so these tests take that entry away;
// `container-managed-release.test.ts` runs the guard with one.
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { CONTAINER_TARGETS } from "./ci/cf-container-release.mjs";
import { REPO_ROOT } from "./repo-root.ts";

const { managed: _managed, ...target } = CONTAINER_TARGETS.at(-1)!;
export { target };

const guard = pathToFileURL(resolve(REPO_ROOT, "mise-tasks/_lib/ci/cf-container-release.mjs")).href;
const hook = `
import { registerHooks } from "node:module";
registerHooks({
  load(url, context, nextLoad) {
    const loaded = nextLoad(url, context);
    if (url !== ${JSON.stringify(guard)}) return loaded;
    const parts = String(loaded.source).split("\\nif (invokedDirectly()) {");
    if (parts.length !== 2) throw new Error("guard entry not found");
    const entry = "\\nfor (const entry of CONTAINER_TARGETS) delete entry.managed;\\nif (invokedDirectly()) {";
    return { ...loaded, source: parts.join(entry) };
  },
});`;

/** NODE_OPTIONS of a Node process whose targets have no managed application. */
export const DEFAULT_TARGET_NODE_OPTIONS = `--import=data:text/javascript,${encodeURIComponent(hook)}`;

/** Runs `check` while the targets of this process have no managed application. */
export function withDefaultTargets(check: () => void): void {
  const managed = CONTAINER_TARGETS.map((entry) => entry.managed);
  for (const entry of CONTAINER_TARGETS) delete entry.managed;
  try {
    check();
  } finally {
    CONTAINER_TARGETS.forEach((entry, index) => {
      if (managed[index]) entry.managed = managed[index];
    });
  }
}
