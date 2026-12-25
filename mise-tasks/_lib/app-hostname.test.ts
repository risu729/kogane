import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import { parseJsonc } from "../../scripts/jsonc.ts";
import { readDeployOrder, workflowSteps } from "./deploy-order.ts";
import { REPO_ROOT } from "./repo-root.ts";

const CF = "services/app/cloudflare.config.ts";
const WRANGLER = "services/app/wrangler.jsonc";
const steps = workflowSteps(
  readFileSync(`${REPO_ROOT}/.github/workflows/_deploy-workers.yml`, "utf8"),
);
const names = steps.map((step) => step.name);
const gate = steps.find(
  (step) => step.name === "Drop the hostname that infra manages from an older target",
);
const command = (gate?.body.split("        run: |-\n")[1] ?? "")
  .split("\n")
  .map((line) => line.slice(10))
  .join("\n");

/** Runs the step on a checkout with these two files, or without the cf one. */
function run(cf: string | null, wrangler: string) {
  const root = mkdtempSync(join(tmpdir(), "kogane-app-hostname-"));
  try {
    mkdirSync(join(root, "services/app"), { recursive: true });
    if (cf !== null) writeFileSync(join(root, CF), cf);
    writeFileSync(join(root, WRANGLER), wrangler);
    const { exitCode } = Bun.spawnSync(["bash", "-eo", "pipefail", "-c", command], { cwd: root });
    return {
      exitCode,
      cf: cf === null ? null : readFileSync(join(root, CF), "utf8"),
      wrangler: readFileSync(join(root, WRANGLER), "utf8"),
    };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

const current = {
  cf: readFileSync(`${REPO_ROOT}/${CF}`, "utf8"),
  wrangler: readFileSync(`${REPO_ROOT}/${WRANGLER}`, "utf8"),
};
/** The two files as every commit before 2026-12-25 that a rollback admits has them. */
const old = {
  cf: current.cf.replace(
    "    previewUrls: false,\n",
    '    previewUrls: false,\n    domains: ["kogane-mcp.takuk.me"],\n',
  ),
  wrangler: current.wrangler.replace(
    '  "preview_urls": false,\n',
    '  "preview_urls": false,\n  "routes": [{ "pattern": "kogane-mcp.takuk.me", "custom_domain": true }],\n',
  ),
};

describe("infra manages the App's hostname, not this repository", () => {
  test("no deployed configuration declares a hostname, and the App says so about workers.dev", async () => {
    for (const worker of readDeployOrder().workers.filter((entry) => entry.deploy)) {
      const config = parseJsonc(
        readFileSync(`${REPO_ROOT}/${worker.path}/${worker.config}`, "utf8"),
      ) as Record<string, unknown>;
      expect(config["routes"] ?? config["route"] ?? []).toEqual([]);
    }
    const app = (await import(`${REPO_ROOT}/${CF}`)).default.worker;
    expect(app.domains).toBeUndefined();
    expect(app.routes).toBeUndefined();
    // cf defaults workers.dev from the declared routes, so it stays explicit: the
    // web pages, the release postcheck and the alarm bootstrap use that address.
    expect(app.workersDev).toBe(true);
    expect(app.previewUrls).toBe(false);
  });

  test("every run that deploys rewrites its checkout, a resumed one after the restore", () => {
    expect(command).not.toBe("");
    // No mode and no resume condition: the manifest hashes both files each time.
    expect(gate?.body).toContain("if: ${{ steps.decide.outputs.proceed == 'true' }}\n");
    const index = names.indexOf(gate?.name ?? "");
    for (const earlier of [
      "Checkout the exact commit",
      "Restore the original prepared release without rebuilding",
    ])
      expect(index).toBeGreaterThan(names.indexOf(earlier));
    for (const later of [
      "Stamp the release sha into the deployed configurations",
      "Build every deployable bundle",
      "Compute the release manifest",
      "Re-verify the release manifest",
    ])
      expect(index).toBeLessThan(names.indexOf(later));
  });

  test("an older target loses its hostname and nothing else", () => {
    expect(old.cf).not.toBe(current.cf);
    expect(old.wrangler).not.toBe(current.wrangler);
    expect(run(old.cf, old.wrangler)).toEqual({ exitCode: 0, ...current });
  });

  test("a target from before cf loses the Wrangler declaration", () => {
    expect(run(null, old.wrangler)).toEqual({ exitCode: 0, cf: null, wrangler: current.wrangler });
  });

  test("a target without the hostname is unchanged", () => {
    expect(run(current.cf, current.wrangler)).toEqual({ exitCode: 0, ...current });
  });

  test("a declaration in another form is refused", () => {
    expect(run(old.cf.replace("domains: [", "domains: [\n      "), old.wrangler).exitCode).toBe(1);
    expect(run(old.cf, old.wrangler.replace(', "custom_domain": true', "")).exitCode).toBe(1);
  });
});
