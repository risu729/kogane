import { existsSync, readFileSync } from "node:fs";
import { describe, expect, test } from "bun:test";
import { parseJsonc } from "../../scripts/jsonc.ts";
import { readDeployOrder, workflowSteps } from "./deploy-order.ts";
import { REPO_ROOT } from "./repo-root.ts";
import { releaseProgress } from "./ci/release-ledger.mjs";
import { CONTAINER_TARGETS, containerProgress } from "./ci/cf-container-release.mjs";

const order = readDeployOrder();
// The EPOS Worker goes through the Wrangler step for one release (docs/ci-cd.md, "A Worker last
// edited in the dashboard"). It stays under every check here. Going back restores the
// ledger entry and removes this exception and the one in cf-container-release.test.ts.
const wranglerOnce = ["epos-worker"];
const allTargets = order.workers
  .filter((worker) => worker.deployBackend === "cf" || wranglerOnce.includes(worker.name))
  .map((worker) =>
    wranglerOnce.includes(worker.name)
      ? { ...worker, deployBackend: "cf" as const, productionStrategy: "deploy" as const }
      : worker,
  );
// Configuration parity covers every cf Worker except the Container owners, whatever its
// production strategy (ADR 0040, 2026-11-13 amendment).
const containerNames = CONTAINER_TARGETS.map((target: { name: string }) => target.name);
const targets = allTargets.filter((worker) => !containerNames.includes(worker.name));
const triggerSynchronized = (target: (typeof targets)[number]) =>
  target.productionStrategy === "deploy";
const workflow = readFileSync(`${REPO_ROOT}/.github/workflows/_deploy-workers.yml`, "utf8");
const steps = workflowSteps(workflow);
const camel = (value: unknown): any =>
  Array.isArray(value)
    ? value.map(camel)
    : value && typeof value === "object"
      ? Object.fromEntries(
          Object.entries(value).map(([key, item]) => [
            key.replace(/_([a-z])/gu, (_all, char) => char.toUpperCase()),
            camel(item),
          ]),
        )
      : value;

test("every cf-deployed Worker turns Workers Issues on in both configurations", async () => {
  expect(allTargets).toHaveLength(23);
  for (const target of allTargets) {
    const canonical = parseJsonc(
      readFileSync(`${REPO_ROOT}/${target.path}/${target.config}`, "utf8"),
    );
    expect(canonical.observability?.issues).toEqual({ enabled: true });
    const native = (await import(`${REPO_ROOT}/${target.path}/cloudflare.config.ts`)).default;
    expect(native.worker.observability?.issues).toEqual({ enabled: true });
  }
});

test("only the Worker last edited in the dashboard is off the cf step", () => {
  expect(
    order.workers
      .filter((worker) => worker.deploy && worker.deployBackend !== "cf")
      .map((worker) => worker.name),
  ).toEqual(wranglerOnce);
});

describe("cf migration preserves the canonical Wrangler deployment contract", () => {
  test("current cf deployments share one exact v4 tag and historical rollback retains v1", () => {
    const pins = new Set<string>();
    for (const target of allTargets) {
      const legacy = steps.find((step) => step.body.includes(`id: deploy-${target.name}\n`));
      const cf = steps.find((step) => step.body.includes(`id: cf-deploy-${target.name}\n`));
      expect(legacy?.body).toMatch(/^\s*uses: risu729\/wrangler-deploy-action@v1\.\d+\.\d+$/mu);
      const pin = /^\s*uses: (risu729\/wrangler-deploy-action@v4\.\d+\.\d+)$/mu.exec(
        cf?.body ?? "",
      );
      expect(pin).not.toBeNull();
      pins.add(pin![1]!);
    }
    expect(pins.size).toBe(1);
  });
  test("every non-Container cf Worker is under configuration parity", () => {
    expect(targets.map((worker) => worker.name)).toEqual([
      "mobile-suica-worker",
      "moneyforward-worker",
      "myjcb-worker",
      "sbi-securities-worker",
      "sbi-vc-trade-worker",
      "smbc-direct-backfill-worker",
      "mizuho-worker",
      "sony-bank-worker",
      "prestia-bank-worker",
      "epos-worker",
      "jal-mileage-bank-worker",
      "recruit-worker",
      "wester-points-worker",
      "yodobashi-worker",
      "smart-ex-worker",
      "mufg-card-worker",
      "vpass-json",
      "vpoint-worker",
      "processor",
      "app",
    ]);
  });
  test("full-deploy Workers opt into trigger synchronization", async () => {
    const opted = targets.filter((target) =>
      steps
        .find((step) => step.body.includes(`id: cf-deploy-${target.name}\n`))
        ?.body.match(/^\s*deploy-triggers: (["'])true\1\s*$/mu),
    );
    expect(opted.map((target) => target.name).sort()).toEqual(
      targets
        .filter(triggerSynchronized)
        .map((target) => target.name)
        .sort(),
    );
    const prestia = opted.find((target) => target.name === "prestia-bank-worker")!;
    const worker = (await import(`${REPO_ROOT}/${prestia.path}/cloudflare.config.ts`)).default
      .worker;
    expect(worker.name).toBe("kogane-prestia-bank-collector");
    // Unset, workers.dev is enabled because the Worker has no routes or domains.
    expect(worker.workersDev).toBeUndefined();
    expect(worker.previewUrls).toBe(false);
    expect(worker.routes ?? []).toEqual([]);
    expect(worker.domains ?? []).toEqual([]);
  });
  for (const target of targets) {
    test(`${target.name} keeps bindings, settings and existing exports`, async () => {
      const old = parseJsonc(readFileSync(`${REPO_ROOT}/${target.path}/${target.config}`, "utf8"));
      const config = (await import(`${REPO_ROOT}/${target.path}/cloudflare.config.ts`)).default;
      const worker = config.worker;
      expect(
        Object.keys(old).filter(
          (key) =>
            ![
              "$schema",
              "name",
              "account_id",
              "main",
              "compatibility_date",
              "compatibility_flags",
              "workers_dev",
              "preview_urls",
              "observability",
              "vars",
              "secrets",
              "r2_buckets",
              "browser",
              "triggers",
              "d1_databases",
              "exports",
              "durable_objects",
              "services",
              "assets",
              "migrations",
              "vpc_networks",
              "limits",
              "oidc_tokens",
              "queues",
              "routes",
            ].includes(key),
        ),
      ).toEqual([]);
      if (old.migrations) {
        expect(target.doLifecycle).toBe("preserve");
        expect(worker.exports).toBeUndefined();
        expect((worker as any).migrations).toBeUndefined();
      } else if (old.durable_objects) {
        // Exports owners have no migration history: each bound class is one SQLite export.
        expect(target.doLifecycle).toBe("exports");
        expect((worker as any).migrations).toBeUndefined();
        expect(Object.keys(worker.exports ?? {}).sort()).toEqual(
          old.durable_objects.bindings.map((binding: any) => binding.class_name).sort(),
        );
      } else expect(target.doLifecycle).toBeUndefined();
      const example = `${REPO_ROOT}/${target.path}/.dev.vars.example`;
      const inferredSecrets =
        target.doLifecycle === "preserve" && existsSync(example)
          ? [...readFileSync(example, "utf8").matchAll(/^([A-Z][A-Z0-9_]*)=/gmu)].map(
              (match) => match[1]!,
            )
          : [];
      const secretNames = [...new Set([...(old.secrets?.required ?? []), ...inferredSecrets])];
      expect(old.containers).toBeUndefined();
      expect(config.accountId).toBe(old.account_id);
      expect(worker.name).toBe(old.name);
      expect(worker.entrypoint).toBe(old.main);
      expect(worker.compatibilityDate).toBe(old.compatibility_date);
      expect(worker.compatibilityFlags).toEqual(old.compatibility_flags);
      expect(worker.workersDev).toBe(old.workers_dev);
      expect(worker.previewUrls).toBe(false);
      expect(worker.domains ?? []).toEqual(
        (old.routes ?? [])
          .filter((route: any) => route.custom_domain)
          .map((route: any) => route.pattern),
      );
      expect(worker.observability).toEqual(camel(old.observability));
      for (const [key, value] of Object.entries(old.vars ?? {}))
        expect(worker.env[key]).toEqual({ type: "text", value });
      for (const key of secretNames) expect(worker.env[key]).toEqual({ type: "secret" });
      for (const binding of old.r2_buckets ?? [])
        expect(worker.env[binding.binding]).toEqual({ type: "r2", name: binding.bucket_name });
      for (const binding of old.d1_databases ?? [])
        expect(worker.env[binding.binding]).toEqual({
          type: "d1",
          name: binding.database_name,
          id: binding.database_id,
        });
      for (const binding of old.services ?? [])
        expect(worker.env[binding.binding]).toEqual({
          type: "worker",
          worker: binding.service,
          ...(binding.entrypoint ? { exportName: binding.entrypoint } : {}),
          ...(binding.props ? { props: binding.props } : {}),
        });
      for (const { binding, ...token } of old.oidc_tokens ?? [])
        expect(worker.env[binding]).toEqual({ type: "oidc-token", ...token });
      for (const binding of old.durable_objects?.bindings ?? [])
        expect(worker.env[binding.name]).toEqual({
          type: "durable-object",
          worker: old.name,
          exportName: binding.class_name,
        });
      expect(worker.exports ?? {}).toEqual(old.exports ?? {});
      if (old.browser)
        expect(worker.env[old.browser.binding]).toEqual({
          type: "browser",
          ...(old.browser.remote ? { dev: { remote: true } } : {}),
        });
      if (old.assets) {
        expect(worker.env[old.assets.binding]).toEqual({ type: "assets" });
        expect(worker.assets).toEqual({
          runWorkerFirst: old.assets.run_worker_first,
          notFoundHandling: old.assets.not_found_handling,
        });
        const buildConfig = (await import(`${REPO_ROOT}/${target.path}/wrangler.config.ts`))
          .default;
        expect(buildConfig.assetsDirectory).toBe(old.assets.directory);
      }
      for (const binding of old.vpc_networks ?? [])
        expect(worker.env[binding.binding]).toEqual({
          type: "vpc-network",
          tunnelId: binding.tunnel_id,
          ...(binding.remote ? { dev: { remote: true } } : {}),
        });
      expect(worker.limits).toEqual(old.limits ? camel(old.limits) : undefined);
      expect(worker.triggers ?? []).toEqual(
        (old.queues?.consumers ?? []).map(({ queue, ...settings }: any) => ({
          type: "queue",
          name: queue,
          ...camel(settings),
        })),
      );
      expect(Object.keys(worker.env).sort()).toEqual(
        [
          ...Object.keys(old.vars ?? {}),
          ...secretNames,
          ...(old.r2_buckets ?? []).map((binding: any) => binding.binding),
          ...(old.d1_databases ?? []).map((binding: any) => binding.binding),
          ...(old.services ?? []).map((binding: any) => binding.binding),
          ...(old.oidc_tokens ?? []).map((binding: any) => binding.binding),
          ...(old.vpc_networks ?? []).map((binding: any) => binding.binding),
          ...(old.durable_objects?.bindings ?? []).map((binding: any) => binding.name),
          ...(old.browser ? [old.browser.binding] : []),
          ...(old.assets ? [old.assets.binding] : []),
        ].sort(),
      );
    });
    test(`${target.name} selects exactly one pinned backend for the target checkout`, () => {
      const legacy = steps.find((step) => step.body.includes(`id: deploy-${target.name}\n`));
      const cf = steps.find((step) => step.body.includes(`id: cf-deploy-${target.name}\n`));
      // The `if:` conditions are folded scalars: compare them with line breaks folded.
      const folded = (body: string | undefined) => body?.replace(/\n\s+/gu, " ");
      expect(folded(legacy?.body)).toContain(
        `!contains(fromJson(steps.select.outputs.cf-selected), '${target.name}')`,
      );
      expect(folded(cf?.body)).toContain(
        `&& contains(fromJson(steps.select.outputs.cf-selected), '${target.name}')`,
      );
      expect(cf?.body).toContain("mode: production");
      expect(cf?.body).toContain(`worker: ${target.worker}`);
      expect(cf?.body.match(/^\s*deploy-triggers: (["'])(true|false)\1\s*$/mu)?.[2]).toBe(
        triggerSynchronized(target) ? "true" : "false",
      );
      expect(cf?.body.includes("production-strategy: deploy")).toBe(
        target.productionStrategy === "deploy",
      );
      expect(steps.indexOf(cf!)).toBe(steps.indexOf(legacy!) + 1);
    });
  }
  test("the MCP application stays a separate audience, and no grant table is configured (ADR 0084)", () => {
    const old = parseJsonc(readFileSync(`${REPO_ROOT}/services/app/wrangler.jsonc`, "utf8"));
    expect(old.vars.AGENT_API_GRANTS).toBeUndefined();
    expect(old.vars.MCP_DELEGATIONS).toBeUndefined();
    expect(old.vars.ACCESS_MCP_AUDIENCE).not.toBe(old.vars.ACCESS_AUDIENCE);
    expect(old.vars.AGENT_GRANTS).toBe("");
  });
  test("legacy lifecycle stays canonical and is checked around publication", () => {
    const history: Record<string, unknown[]> = {
      "sbi-vc-trade-worker": [{ tag: "v1", new_sqlite_classes: ["SbiVcSessionState"] }],
      "smbc-direct-backfill-worker": [{ tag: "v1", new_sqlite_classes: ["SmbcBackfillSession"] }],
      processor: [{ tag: "alarm-v1", new_sqlite_classes: ["ScheduleAlarm"] }],
    };
    for (const target of targets.filter((entry) => entry.doLifecycle === "preserve")) {
      const old = parseJsonc(readFileSync(`${REPO_ROOT}/${target.path}/${target.config}`, "utf8"));
      expect(old.migrations).toEqual(history[target.name]);
    }
    const capture = steps.find(
      (step) => step.name === "Capture the existing DO namespaces and lifecycle",
    )!;
    const verify = steps.find(
      (step) => step.name === "Verify the existing DO namespaces and lifecycle",
    )!;
    expect(capture.body).toContain("cf-do-identity.mjs capture");
    // Targets from before the move to mise-tasks/ keep the helper in tasks/.
    for (const step of [capture, verify])
      expect(step.body).toContain("for dir in mise-tasks tasks; do");
    // A rollback target that predates the exports lifecycle cannot publish V Point.
    const gate = steps.find(
      (step) => step.name === "Refuse a V Point rollback that cannot be deployed safely",
    )!;
    expect(gate.body).toContain("inputs.mode == 'rollback'");
    for (const name of targets
      .filter((entry) => entry.doLifecycle === "exports")
      .map((entry) => entry.name))
      expect(gate.body).toContain(name);
    // Nor one that predates owner manifest 1.1.0 (ADR 0111), and the retired
    // V Point Pay Worker has no deploy step left to roll back with.
    expect(gate.body).toContain("services/collector-vpoint/src/vpoint-pay-offer.ts");
    expect(existsSync(`${REPO_ROOT}/services/collector-vpoint/src/vpoint-pay-offer.ts`)).toBe(true);
    expect(gate.body).toContain('index("vpoint-pay-worker")');
    expect(workflow).not.toContain("id: cf-deploy-vpoint-pay-worker");
    expect(steps.indexOf(gate)).toBeLessThan(steps.indexOf(capture));
    expect(verify.body).toContain("cf-do-identity.mjs verify");
    expect(steps.indexOf(capture)).toBeLessThan(
      steps.findIndex((step) => step.name === "Open the deployment record"),
    );
    expect(steps.indexOf(verify)).toBeGreaterThan(
      steps.findIndex((step) => step.body.includes("id: cf-deploy-app")),
    );
  });
  test("the trusted progress adapter works with a legacy ledger on rollback", () => {
    const progress = steps.find((step) => step.name === "Record what this run deployed")!;
    expect(progress.body).toContain('STEPS_JSON=$(node "${CONTAINER_GUARD}" progress)');
    for (const outcome of ["success", "failure", "skipped"]) {
      const context = { "deploy-app": { outcome: "skipped" }, "cf-deploy-app": { outcome } };
      const adapted = containerProgress(context);
      expect(adapted["deploy-app"].outcome).toBe(outcome);
      const record = {
        recordVersion: "release-record-v2",
        sha: "a".repeat(40),
        workers: [
          {
            name: "app",
            worker: "kogane-evidence-browser",
            sha: "a".repeat(40),
            outcome: "planned",
          },
        ],
        coreMigrations: [],
        readMigrations: null,
      };
      expect((releaseProgress(record, adapted).workers as any[])[0].outcome).toBe(
        outcome === "success" ? "deployed" : outcome === "failure" ? "failed" : "skipped",
      );
    }
    expect(workflow).toContain('select(.deployBackend == "cf")');
  });
});
