import { describe, expect, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync } from "node:fs";
import { realpathSync, chmodSync, symlinkSync, openSync, renameSync } from "node:fs";
import { execFileSync, spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { parseJsonc } from "../../scripts/jsonc.ts";
import {
  DEFAULT_TARGET_NODE_OPTIONS,
  target,
  withDefaultTargets,
} from "./default-container-target.ts";
import { REPO_ROOT } from "./repo-root.ts";
import { workflowSteps, readDeployOrder } from "./deploy-order.ts";
import { releaseProgress } from "./ci/release-ledger.mjs";
import {
  CONTAINER_TARGETS,
  requireExportsWrangler,
  normalizeContainerRollback,
  localContainerImages,
  verifyLocalContainerImages,
  dockerImageId,
  dockerImageIdentity,
  sameDockerImageIdentity,
  containerInputDigest,
  readRegularFile,
  applicationSnapshot,
  isBasicApplicationConfiguration,
  verifyApplicationIdentity,
  verifyApplicationBaseline,
  verifyApplicationRollout,
  waitForApplicationRollout,
  waitForApplicationPostcheck,
  CONTAINER_POSTCHECK_TIMEOUT_MS,
  registryImage,
  verifyRegistryImage,
  cloudflareApi,
  containerProgress,
  managedOnly,
  managedSnapshot,
  managedApplicationPending,
  preparedImageTags,
  samePreparedImages,
  readApplication,
  verifyManagedRegistryImage,
} from "./ci/cf-container-release.mjs";

const hash = (value: string | Uint8Array) =>
  `sha256:${createHash("sha256").update(value).digest("hex")}`;
const imageId = `sha256:${"a".repeat(64)}`;
const account = "b".repeat(32);
const namespace = "c".repeat(32);
const app = () => ({
  id: target.appId,
  name: target.appName,
  account_id: account,
  scheduling_policy: "default",
  max_instances: target.maxInstances,
  configuration: {
    vcpu: 0.25,
    memory_mib: 1024,
    disk: { size_mb: 4000 },
    image: `registry.cloudflare.com/${account}/${target.appName}@${imageId}`,
  },
  constraints: { regions: ["APAC"] },
  durable_objects: { namespace_id: namespace },
  version: 3,
  active_rollout_id: null,
});
// A target may own other classes beside the one with the container.
const bindings = () =>
  target.classes.map((className, index) => ({
    type: "durable_object_namespace",
    name: index === 0 ? "COLLECTOR_CONTAINER" : `OTHER_${index}`,
    class_name: className,
    script_name: target.worker,
    namespace_id: index === 0 ? namespace : String(index).repeat(32),
  }));

describe("only the three admitted Container configurations change deployment backend", () => {
  const order = readDeployOrder();
  const workflow = readFileSync(
    resolve(REPO_ROOT, ".github/workflows/_deploy-workers.yml"),
    "utf8",
  );
  const steps = workflowSteps(workflow);
  test("all deployed Workers use cf; the Container owners use full deploy and consent to trigger synchronization", () => {
    expect(order.workers.filter((entry) => entry.deployBackend === "cf")).toHaveLength(
      order.workers.filter((entry) => entry.deploy).length,
    );
    // ADR 0040's 2026-11-13 amendment moves every cf Worker to full deploy; after
    // phase 3 none remains on the versions strategy.
    expect(
      order.workers
        .filter((entry) => entry.deployBackend === "cf" && entry.productionStrategy !== "deploy")
        .map((entry) => entry.name),
    ).toEqual([]);
    for (const item of CONTAINER_TARGETS) {
      const deploy = steps.find((step) => step.body.includes(`id: cf-deploy-${item.name}\n`))!;
      const verify = steps.find((step) =>
        step.body.includes(`id: verify-container-${item.name}\n`),
      )!;
      expect(deploy.body).toContain("production-strategy: deploy");
      expect(deploy.body).toMatch(/^\s*deploy-triggers: (["'])true\1\s*$/mu);
      expect(deploy.body).toMatch(/^\s*uses: risu729\/wrangler-deploy-action@v4\.\d+\.\d+$/mu);
      const between = steps.slice(steps.indexOf(deploy) + 1, steps.indexOf(verify));
      expect(
        between.map(
          (step) => step.body.includes("checkpoint") || step.body.includes("capture " + item.name),
        ),
      ).toEqual([true, true, true]);
      expect(between.some((step) => /id: (?:cf-)?deploy-/u.test(step.body))).toBe(false);
    }
  });
  for (const item of CONTAINER_TARGETS) {
    test(`${item.name} preserves existing app/settings/bindings and SQLite storage`, async () => {
      const old = parseJsonc(readFileSync(resolve(REPO_ROOT, item.path, "wrangler.jsonc"), "utf8"));
      const config = (await import(`${REPO_ROOT}/${item.path}/cloudflare.config.ts`)).default;
      const loaderPath = resolve(
        realpathSync(resolve(REPO_ROOT, "node_modules/cf")),
        "../@cloudflare/config/dist/index.mjs",
      );
      const converted = JSON.parse(
        execFileSync(
          "node",
          [
            "--input-type=module",
            "-e",
            `
        const {loadAndParseConfig,convertToWranglerConfig}=await import(process.argv[1]);
        // Throws on an invalid config.
        const {config}=await loadAndParseConfig(process.argv[2],{mode:"production",isPreview:false});
        process.stdout.write(JSON.stringify(convertToWranglerConfig(config)));
      `,
            loaderPath,
            resolve(REPO_ROOT, item.path, "cloudflare.config.ts"),
          ],
          { encoding: "utf8" },
        ),
      );
      // A clean-up leaves the managed application, and the earlier class without a container.
      const cleanedUp = managedOnly(item);
      const { retired } = item as { retired?: { className: string } };
      const managed = config.containers[cleanedUp ? 0 : 1];
      expect(config.containers).toHaveLength(item.managed && !cleanedUp ? 2 : 1);
      if (!cleanedUp)
        expect(config.containers[0]).toMatchObject({
          name: item.appName,
          schedulingPolicy: "default",
          instanceType: "basic",
          maxInstances: item.maxInstances,
          constraints: { regions: ["APAC"] },
          // Longer than a usual collection, and half of the 600-second rollout check.
          rollout: { activeGracePeriod: 300 },
        });
      expect(config.worker.name).toBe(old.name);
      for (const cls of item.classes)
        expect(config.worker.exports[cls]).toMatchObject({
          type: "durable-object",
          storage: "sqlite",
        });
      if (!cleanedUp)
        expect(config.worker.exports[item.className].container.name).toBe(item.appName);
      expect(old.migrations).toEqual([
        {
          tag: "v1",
          new_sqlite_classes: [...(retired ? [retired.className] : []), ...item.classes],
        },
        ...(item.managed ? [{ tag: "v2", new_sqlite_classes: [item.managed.className] }] : []),
      ]);
      if (item.managed) {
        expect(managed).toEqual({
          name: item.managed.appName,
          schedulingPolicy: "durable-object",
          // The image of the default application, under the one name the guard admits.
          images: {
            collector: cleanedUp
              ? { dockerfile: "./Dockerfile", buildContext: "." }
              : config.containers[0].image,
          },
        });
        expect(converted.exports[item.managed.className]).toEqual({
          type: "durable-object",
          storage: "sqlite",
          container: item.managed.appName,
        });
      }
      // Separate code-only parity suite still covers every non-Container Worker.
      if (retired)
        expect(converted.exports[retired.className]).toEqual({
          type: "durable-object",
          storage: "sqlite",
        });
      if (!cleanedUp)
        expect(converted.exports[item.className]).toMatchObject({
          type: "durable-object",
          storage: "sqlite",
          container: item.appName,
        });
      // The converter makes self-worker script_name explicit. No other canonical field may drift.
      const normalize = (value: any) => {
        const result = structuredClone(value);
        delete result.$schema;
        if (JSON.stringify(result.triggers) === JSON.stringify({ crons: [] }))
          delete result.triggers;
        delete result.migrations;
        delete result.exports;
        for (const binding of result.durable_objects?.bindings ?? [])
          if (binding.script_name === result.name) delete binding.script_name;
        for (const container of result.containers ?? []) {
          delete container.name;
          delete container.class_name;
          if (container.scheduling_policy === "default") delete container.scheduling_policy;
          if (container.image_build_context === ".") delete container.image_build_context;
        }
        return result;
      };
      expect(normalize(converted)).toEqual(normalize(old));
      expect(containerInputDigest(REPO_ROOT, item)).toMatch(/^[a-f0-9]{64}$/u);
    });
  }
  test("trusted helper is fetched before old target checkout; image record is bound and checked", () => {
    const names = steps.map((step) => step.name);
    expect(names.indexOf("Load the trusted Container compatibility adapter")).toBeLessThan(
      names.indexOf("Checkout the exact commit"),
    );
    expect(workflow).toContain("${{ github.workflow_sha }}");
    expect(names.indexOf("Normalize admitted Container rollback exports")).toBeLessThan(
      names.indexOf("Build every deployable bundle"),
    );
    expect(
      names.indexOf("Bind the Container image manifest to the release record"),
    ).toBeGreaterThan(names.indexOf("Compute the release manifest"));
    expect(workflow).toContain('node "${CONTAINER_GUARD}" verify-pre');
  });
});

describe("legacy SQLite rollback conversion fails closed", () => {
  test("minimum pinned Wrangler is supported without installing an override", () => {
    for (const value of ["4.145.0", "4.146.0"])
      expect(() => requireExportsWrangler(value)).not.toThrow();
    for (const value of ["4.144.9", "^4.145.0", "4.145.0-beta.1", "5.0.0", null])
      expect(() => requireExportsWrangler(value)).toThrow("wrangler_exports_unsupported");
  });
  for (const item of CONTAINER_TARGETS.filter((entry) => !managedOnly(entry)))
    test(`${item.name} converts only exact known history and retains every class`, () => {
      const current = parseJsonc(
        readFileSync(resolve(REPO_ROOT, item.path, "wrangler.jsonc"), "utf8"),
      );
      // The configuration from before the managed application was added.
      const old = {
        ...current,
        migrations: current.migrations.slice(0, 1),
        containers: current.containers.slice(0, 1),
        durable_objects: {
          bindings: current.durable_objects.bindings.filter((binding: { class_name: string }) =>
            item.classes.includes(binding.class_name),
          ),
        },
      };
      expect(() => normalizeContainerRollback(item, old)).toThrow("rollback_predates_managed");
      const { migrations: _history, ...rest } = old;
      withDefaultTargets(() => {
        expect(normalizeContainerRollback(item, old)).toEqual({
          ...rest,
          exports: Object.fromEntries(
            item.classes.map((name) => [name, { type: "durable-object", storage: "sqlite" }]),
          ),
        });
        for (const patch of [
          { migrations: [{ tag: "v2", new_sqlite_classes: item.classes }] },
          { migrations: [...old.migrations, { tag: "v2", deleted_classes: item.classes }] },
          { exports: {} },
          { name: "another-worker" },
          { durable_objects: { bindings: [] } },
          { containers: [{ ...old.containers[0], scheduling_policy: "durable_object" }] },
        ])
          expect(() => normalizeContainerRollback(item, { ...old, ...patch })).toThrow();
      });
    });
});

describe("immutable local image and application identity", () => {
  test("daemon descriptors type config, manifest and index IDs before publication", () => {
    const tag = `cloudflare-build/${"d".repeat(12)}/${target.appName}:${"e".repeat(12)}`;
    const inspect = (descriptor: unknown, os = "linux", arch = "amd64") =>
      dockerImageIdentity(tag, () =>
        JSON.stringify([{ Id: imageId, Descriptor: descriptor, Os: os, Architecture: arch }]),
      );
    expect(inspect(null)).toEqual({ imageId, imageIdKind: "config" });
    expect(inspect(undefined)).toEqual({ imageId, imageIdKind: "config" });
    for (const [mediaType, imageIdKind] of [
      ["application/vnd.oci.image.manifest.v1+json", "manifest"],
      ["application/vnd.docker.distribution.manifest.v2+json", "manifest"],
      ["application/vnd.oci.image.index.v1+json", "index"],
      ["application/vnd.docker.distribution.manifest.list.v2+json", "index"],
    ])
      expect(inspect({ digest: imageId, mediaType })).toEqual({ imageId, imageIdKind });
    for (const descriptor of [
      {},
      { digest: hash("other") },
      { digest: imageId, mediaType: "unknown" },
    ])
      expect(() => inspect(descriptor)).toThrow("local_image_invalid");
    expect(() => inspect(null, "linux", "arm64")).toThrow("local_image_invalid");
    expect(() => inspect(null, "windows")).toThrow("local_image_invalid");
    expect(() => dockerImageIdentity(tag, () => "secret malformed response")).toThrow(
      "local_image_invalid",
    );
    expect(sameDockerImageIdentity({ imageId }, { imageId, imageIdKind: "config" })).toBe(true);
    expect(sameDockerImageIdentity({ imageId }, { imageId, imageIdKind: "manifest" })).toBe(false);
    expect(
      sameDockerImageIdentity({ imageId, imageIdKind: null }, { imageId, imageIdKind: "config" }),
    ).toBe(false);
    expect(
      sameDockerImageIdentity(
        { imageId, imageIdKind: "manifest" },
        { imageId, imageIdKind: "config" },
      ),
    ).toBe(false);
  });

  test("Docker CLI boundary reads one raw JSON image including omitted classic Descriptor", () => {
    const tag = `cloudflare-build/${"d".repeat(12)}/${target.appName}:${"e".repeat(12)}`;
    const response = {
      Id: imageId,
      Os: "linux",
      Architecture: "amd64",
      Config: { Env: ["SYNTHETIC_UNRELATED=never-return-this-metadata"] },
    };
    const actual = dockerImageIdentity(tag, (command, args) => {
      expect(command).toBe("docker");
      expect(args).toEqual(["image", "inspect", tag]);
      return JSON.stringify([response]);
    });
    expect(actual).toEqual({ imageId, imageIdKind: "config" });
    for (const invalid of [
      [],
      [response, response],
      response,
      [null],
      [[]],
      [{ ...response, Id: undefined }],
      [{ ...response, Id: "invalid" }],
      [{ ...response, Descriptor: [] }],
      [{ ...response, Descriptor: "invalid" }],
    ])
      expect(() => dockerImageIdentity(tag, () => JSON.stringify(invalid))).toThrow(
        "cf_container_local_image_invalid",
      );
  });
  test("tag swaps and child errors cannot pass or leak raw credentials", () => {
    const tag = `cloudflare-build/${"d".repeat(12)}/${target.appName}:${"e".repeat(12)}`;
    expect(
      dockerImageId(tag, () =>
        JSON.stringify([{ Id: imageId, Os: "linux", Architecture: "amd64" }]),
      ),
    ).toBe(imageId);
    expect(() =>
      dockerImageId(tag, () => {
        throw new Error("secret-token stdout");
      }),
    ).toThrow("cf_container_local_image_unavailable");
    expect(() => dockerImageId("otherhost/image:latest", () => imageId)).toThrow(
      "local_tag_invalid",
    );
    expect(() => verifyLocalContainerImages({ imageId }, { imageId: hash("changed") })).toThrow(
      "local_image_changed",
    );
  });
  test("build output requires exact app/policy/resources and one local image", () => {
    const root = mkdtempSync(resolve(tmpdir(), "container-guard-"));
    try {
      const dir = resolve(root, target.path, ".cloudflare/output/v1/containers/app");
      mkdirSync(dir, { recursive: true });
      const path = resolve(dir, "container.config.json");
      const config = {
        name: target.appName,
        schedulingPolicy: "default",
        maxInstances: target.maxInstances,
        instanceType: "basic",
        constraints: { regions: ["APAC"] },
        image: {
          localReference: `cloudflare-build/${"d".repeat(12)}/${target.appName}:${"e".repeat(12)}`,
        },
      };
      writeFileSync(path, JSON.stringify(config));
      expect(
        localContainerImages(root, target, () => ({ imageId, imageIdKind: "config" })),
      ).toMatchObject({
        imageId,
        appId: target.appId,
      });
      writeFileSync(path, JSON.stringify({ ...config, maxInstances: 3 }));
      expect(() =>
        localContainerImages(root, target, () => ({ imageId, imageIdKind: "config" })),
      ).toThrow("output_identity");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
  test("namespace/app identity changes and uncompleted rollouts fail, sleeping instances are irrelevant", () => {
    const before = applicationSnapshot(target, app(), bindings(), account);
    verifyApplicationRollout(before, [
      { version: 3, percentage: 100, configuration: { image: before.image } },
    ]);
    for (const patch of [{ activeRolloutId: "pending" }, { version: 4 }])
      expect(() =>
        verifyApplicationRollout({ ...before, ...patch }, [
          { version: 3, percentage: 100, configuration: { image: before.image } },
        ]),
      ).toThrow();
    expect(() =>
      verifyApplicationRollout(before, [
        { version: 3, percentage: 90, configuration: { image: before.image } },
        { version: 2, percentage: 10, configuration: { image: before.image } },
      ]),
    ).toThrow("rollout_unverified");
    expect(() =>
      applicationSnapshot(target, { ...app(), max_instances: 3 }, bindings(), account),
    ).toThrow("application_identity");
    expect(() =>
      verifyApplicationIdentity(before, {
        ...before,
        namespaces: before.namespaces.map((entry: { className: string }) =>
          entry.className === target.className ? { ...entry, namespaceId: "f".repeat(32) } : entry,
        ),
      }),
    ).toThrow("namespace_changed");
  });
  test("unverified Container publication remains failed in legacy release ledger", () => {
    for (const verification of [undefined, "failure", "skipped", "success"]) {
      const context = {
        [`cf-deploy-${target.name}`]: { outcome: "success" },
        ...(verification ? { [`verify-container-${target.name}`]: { outcome: verification } } : {}),
      };
      const adapted = containerProgress(context);
      const record = {
        recordVersion: "release-record-v2",
        sha: "a".repeat(40),
        workers: [{ name: target.name, sha: "a".repeat(40), outcome: "planned" }],
        coreMigrations: [],
        readMigrations: null,
      };
      expect(releaseProgress(record, adapted).workers[0].outcome).toBe(
        verification === "success" ? "deployed" : "failed",
      );
    }
  });
});

describe("registry verification keeps credentials on the controlled host and repository", () => {
  const manifest = JSON.stringify({ schemaVersion: 2, config: { digest: imageId } });
  const digest = hash(manifest);
  const image = `registry.cloudflare.com/${account}/${target.appName}@${digest}`;
  const args = {
    target,
    image,
    imageId,
    registryNamespace: account,
    username: "synthetic-user",
    password: "synthetic-token",
  };
  test("exact manifest and config digest match the local Docker image ID", async () => {
    await verifyRegistryImage({
      ...args,
      fetchImpl: async (url, options) => {
        expect(url).toBe(
          `https://registry.cloudflare.com/v2/${account}/${target.appName}/manifests/${digest}`,
        );
        expect(options.redirect).toBe("manual");
        expect(options.signal).toBeDefined();
        return new Response(manifest);
      },
    });
  });

  test("typed identity proves the recorded kind, never whichever digest happens to match", async () => {
    const bytes = JSON.stringify({
      schemaVersion: 2,
      mediaType: "application/vnd.oci.image.manifest.v1+json",
      config: { digest: imageId },
    });
    const child = hash(bytes);
    const index = JSON.stringify({
      schemaVersion: 2,
      mediaType: "application/vnd.oci.image.index.v1+json",
      manifests: [
        { digest: child, platform: { os: "linux", architecture: "amd64" } },
        { digest: hash("arm"), platform: { os: "linux", architecture: "arm64" } },
      ],
    });
    const root = hash(index);
    const run = (id: string, kind: string | undefined | null, indexed = false) =>
      verifyRegistryImage({
        ...args,
        image: `registry.cloudflare.com/${account}/${target.appName}@${indexed ? root : child}`,
        imageId: id,
        imageIdKind: kind,
        fetchImpl: async (url) => new Response(url.endsWith(root) ? index : bytes),
      });
    await run(imageId, "config");
    await run(child, "manifest");
    await run(child, "manifest", true);
    await run(root, "index", true);
    await run(imageId, undefined, true);
    for (const [id, kind, indexed] of [
      [child, undefined, false],
      [child, "config", false],
      [imageId, "manifest", false],
      [child, "index", false],
      [child, "index", true],
      [root, "manifest", true],
      [hash("unrelated"), "manifest", false],
      [hash("unrelated"), "index", true],
    ] as const)
      await expect(run(id, kind, indexed)).rejects.toThrow("registry_image_mismatch");
    await expect(run(child, "unknown")).rejects.toThrow("registry_identity_invalid");
    await expect(run(child, null)).rejects.toThrow("registry_identity_invalid");
    for (const malformed of [
      { schemaVersion: 2, mediaType: "unknown", config: { digest: imageId } },
      {
        schemaVersion: 2,
        mediaType: "application/vnd.oci.image.manifest.v1+json",
        config: { digest: "invalid" },
      },
      {
        schemaVersion: 1,
        mediaType: "application/vnd.oci.image.manifest.v1+json",
        config: { digest: imageId },
      },
    ]) {
      const data = JSON.stringify(malformed);
      await expect(
        verifyRegistryImage({
          ...args,
          imageId: hash(data),
          imageIdKind: "manifest",
          image: `registry.cloudflare.com/${account}/${target.appName}@${hash(data)}`,
          fetchImpl: async () => new Response(data),
        }),
      ).rejects.toThrow("registry_identity_invalid");
    }
    for (const entries of [
      [{ digest: child, platform: { os: "linux", architecture: "arm64" } }],
      [{ digest: child, platform: { os: "linux", architecture: "amd64", variant: "v3" } }],
      Array(2).fill({ digest: child, platform: { os: "linux", architecture: "amd64" } }),
    ]) {
      const data = JSON.stringify({
        schemaVersion: 2,
        mediaType: "application/vnd.oci.image.index.v1+json",
        manifests: entries,
      });
      await expect(
        verifyRegistryImage({
          ...args,
          imageId: hash(data),
          imageIdKind: "index",
          image: `registry.cloudflare.com/${account}/${target.appName}@${hash(data)}`,
          fetchImpl: async () => new Response(data),
        }),
      ).rejects.toThrow("registry_platform_unknown");
    }
    await expect(
      verifyRegistryImage({
        ...args,
        imageId: root,
        imageIdKind: "index",
        image: `registry.cloudflare.com/${account}/${target.appName}@${root}`,
        fetchImpl: async (url) => new Response(url.endsWith(root) ? index : "{}"),
      }),
    ).rejects.toThrow("registry_digest_mismatch");
  });
  test("uncontrolled hosts/accounts/repositories/tags are refused before fetch", () => {
    for (const bad of [
      image.replace("registry.cloudflare.com", "attacker.test"),
      image.replace(account, "other"),
      image.replace(target.appName, "other-app"),
      image.replace(digest, "latest"),
    ])
      expect(() => registryImage(target, bad, account)).toThrow("registry_image_invalid");
  });
  test("redirects, digest mismatch and wrong image fail closed", async () => {
    for (const response of [new Response("", { status: 302 }), new Response("{}")])
      await expect(
        verifyRegistryImage({ ...args, fetchImpl: async () => response }),
      ).rejects.toThrow();
    await expect(
      verifyRegistryImage({
        ...args,
        imageId: hash("other"),
        fetchImpl: async () => new Response(manifest),
      }),
    ).rejects.toThrow("registry_image_mismatch");
  });
  test("OCI index admits exactly linux/amd64 and verifies both immutable manifests", async () => {
    const index = JSON.stringify({
      manifests: [
        { digest, platform: { os: "linux", architecture: "amd64" } },
        { digest: hash("arm"), platform: { os: "linux", architecture: "arm64" } },
      ],
    });
    await verifyRegistryImage({
      ...args,
      image: `registry.cloudflare.com/${account}/${target.appName}@${hash(index)}`,
      fetchImpl: async (url) => new Response(url.endsWith(hash(index)) ? index : manifest),
    });
    const bad = JSON.stringify({
      manifests: [{ digest, platform: { os: "linux", architecture: "arm64" } }],
    });
    await expect(
      verifyRegistryImage({
        ...args,
        image: `registry.cloudflare.com/${account}/${target.appName}@${hash(bad)}`,
        fetchImpl: async () => new Response(bad),
      }),
    ).rejects.toThrow("registry_platform_unknown");
  });
  test("API diagnostics distinguish only admitted operations, methods and HTTP status", async () => {
    const version = "dddddddd-dddd-4ddd-addd-dddddddddddd";
    const cases = [
      ["containers/me", undefined, "containers_account", "GET"],
      [`containers/applications/${target.appId}`, undefined, "application", "GET"],
      [
        `containers/applications/${target.appId}/versions`,
        undefined,
        "application_versions",
        "GET",
      ],
      [`workers/scripts/${target.worker}/deployments`, undefined, "worker_deployments", "GET"],
      [`workers/scripts/${target.worker}/versions/${version}`, undefined, "worker_version", "GET"],
      [
        "containers/registries/registry.cloudflare.com/credentials",
        { expiration_minutes: 5, permissions: ["pull"] },
        "registry_pull_credentials",
        "POST",
      ],
    ] as const;
    for (const [path, body, operation, method] of cases) {
      for (const status of method === "POST"
        ? [202, 204, 302, 401, 403, 429, 500]
        : [201, 202, 204, 302, 401, 403, 429, 500]) {
        const diagnostics: unknown[] = [];
        let calls = 0;
        const api = cloudflareApi({
          accountId: account,
          token: "synthetic-private-token",
          reportDiagnostic: (entry: unknown) => diagnostics.push(entry),
          fetchImpl: async (_url: string, init: RequestInit) => {
            calls++;
            expect(init.method).toBe(method);
            expect(init.redirect).toBe("manual");
            return {
              status,
              json: async () => {
                throw new Error("unexpected private body read");
              },
            };
          },
        });
        await expect(api(path, body)).rejects.toThrow("cf_container_api_http");
        expect(calls).toBe(1);
        expect(diagnostics).toEqual([
          { code: "cf_container_api_http", operation, method, httpStatus: status },
        ]);
        expect(JSON.stringify(diagnostics)).not.toContain("synthetic-private");
        expect(JSON.stringify(diagnostics)).not.toContain(target.worker);
        expect(JSON.stringify(diagnostics)).not.toContain(target.appId);
      }
    }
  });
  test("API failures sanitize transport and malformed envelopes without reading non-200 bodies", async () => {
    for (const failure of ["transport", "json", "envelope", "status"]) {
      const diagnostics: unknown[] = [];
      let readBody = false;
      const api = cloudflareApi({
        accountId: account,
        token: "synthetic-private-token",
        reportDiagnostic: (entry: unknown) => diagnostics.push(entry),
        fetchImpl: async () => {
          if (failure === "transport") throw new Error("synthetic-private-token");
          return {
            status: failure === "status" ? 403 : 200,
            json: async () => {
              readBody = true;
              if (failure === "json") throw new Error("synthetic-private-body");
              return { success: false, errors: [{ message: "synthetic-private-body" }] };
            },
          };
        },
      });
      const code =
        failure === "transport"
          ? "api_unavailable"
          : failure === "status"
            ? "api_http"
            : "api_response";
      await expect(api("containers/me")).rejects.toThrow(`cf_container_${code}`);
      expect(diagnostics).toEqual([
        {
          code: `cf_container_${code}`,
          operation: "containers_account",
          method: "GET",
          httpStatus: failure === "transport" ? null : failure === "status" ? 403 : 200,
        },
      ]);
      expect(readBody).toBe(failure === "json" || failure === "envelope");
    }
  });
  test("API refuses unadmitted routes and credential parameters before sending the token", async () => {
    let calls = 0;
    const api = cloudflareApi({
      accountId: account,
      token: "synthetic-token",
      fetchImpl: async () => {
        calls++;
        return Response.json({ success: true, result: {} });
      },
    });
    for (const [path, body] of [
      ["containers/applications/unknown", undefined],
      [`workers/scripts/${target.worker}/versions/unknown`, undefined],
      ["containers/me", {}],
      [
        "containers/registries/registry.cloudflare.com/credentials",
        { expiration_minutes: 5, permissions: ["push"] },
      ],
      [
        "containers/registries/registry.cloudflare.com/credentials",
        { expiration_minutes: 10, permissions: ["pull"] },
      ],
      [
        "containers/registries/example.invalid/credentials",
        { expiration_minutes: 5, permissions: ["pull"] },
      ],
    ])
      await expect(api(path, body)).rejects.toThrow("cf_container_api_request_unknown");
    expect(calls).toBe(0);
  });
  test("only the fixed credential POST accepts validated 200 or 201 and reports actual metadata", async () => {
    const result = {
      account_id: "synthetic-internal-id",
      username: "synthetic-private-user",
      password: "synthetic-private-password",
      registry_host: "registry.cloudflare.com",
    };
    for (const status of [200, 201]) {
      const metadata: unknown[] = [];
      const diagnostics: unknown[] = [];
      const api = cloudflareApi({
        accountId: account,
        token: "synthetic-private-token",
        reportDiagnostic: (entry: unknown) => diagnostics.push(entry),
        reportResponse: (entry: unknown) => metadata.push(entry),
        fetchImpl: async () => Response.json({ success: true, result }, { status }),
      });
      expect(
        await api("containers/registries/registry.cloudflare.com/credentials", {
          expiration_minutes: 5,
          permissions: ["pull"],
        }),
      ).toEqual(result);
      expect(metadata).toEqual([
        { operation: "registry_pull_credentials", method: "POST", httpStatus: status },
      ]);
      expect(diagnostics).toEqual([]);
      expect(JSON.stringify(metadata)).not.toContain("synthetic-private");
      expect(JSON.stringify(metadata)).not.toContain(result.account_id);
    }
  });
  test("credential 201 fails closed for malformed envelope or response shape before success metadata", async () => {
    const valid = {
      account_id: "private-account",
      username: "private-user",
      password: "private-password",
      registry_host: "registry.cloudflare.com",
    };
    const cases = [
      ["not-json", "api_response"],
      [
        JSON.stringify({
          success: false,
          result: valid,
          errors: [{ message: "private-provider-text" }],
        }),
        "api_response",
      ],
      [JSON.stringify({ success: true }), "api_response"],
      ...[
        null,
        [],
        "private-provider-text",
        {},
        { ...valid, account_id: "" },
        { ...valid, username: null },
        { ...valid, password: 0 },
        { ...valid, registry_host: "example.invalid" },
      ].map((result) => [JSON.stringify({ success: true, result }), "registry_credential_shape"]),
    ];
    for (const [body, code] of cases) {
      const metadata: unknown[] = [],
        diagnostics: unknown[] = [];
      const api = cloudflareApi({
        accountId: account,
        token: "private-token",
        reportResponse: (entry: unknown) => metadata.push(entry),
        reportDiagnostic: (entry: unknown) => diagnostics.push(entry),
        fetchImpl: async () => new Response(body, { status: 201 }),
      });
      await expect(
        api("containers/registries/registry.cloudflare.com/credentials", {
          expiration_minutes: 5,
          permissions: ["pull"],
        }),
      ).rejects.toThrow(`cf_container_${code}`);
      expect(metadata).toEqual([]);
      expect(diagnostics).toEqual([
        {
          code: `cf_container_${code}`,
          operation: "registry_pull_credentials",
          method: "POST",
          httpStatus: 201,
        },
      ]);
      expect(JSON.stringify(diagnostics)).not.toContain("private-");
    }
  });
  test("API errors expose closed codes only", async () => {
    const api = cloudflareApi({
      accountId: account,
      token: "synthetic-token",
      reportDiagnostic: () => {},
      fetchImpl: async () => {
        throw new Error("synthetic-token private-data");
      },
    });
    await expect(api("containers/me")).rejects.toThrow("cf_container_api_unavailable");
  });
});

test("real Node CLI binds and rechecks the image manifest, daemon, source and tag", () => {
  const root = mkdtempSync(resolve(tmpdir(), "container-cli-"));
  try {
    const temp = resolve(root, "temp");
    const tools = resolve(root, "bin");
    mkdirSync(temp, { recursive: true });
    mkdirSync(tools, { recursive: true });
    mkdirSync(resolve(root, "infra"));
    writeFileSync(
      resolve(root, "infra/deploy-order.json"),
      JSON.stringify({ workers: [{ name: target.name, deployBackend: "cf" }] }),
    );
    writeFileSync(resolve(temp, "release-plan.json"), JSON.stringify({ selected: [target.name] }));
    writeFileSync(resolve(temp, "release-record.json"), "{}");
    const service = resolve(root, target.path);
    mkdirSync(resolve(service, "container"), { recursive: true });
    writeFileSync(
      resolve(service, "Dockerfile"),
      "FROM scratch\nCOPY container/source.mjs /source.mjs\n",
    );
    writeFileSync(resolve(service, "container/source.mjs"), "synthetic source");
    const output = resolve(service, ".cloudflare/output/v1/containers/app");
    mkdirSync(output, { recursive: true });
    writeFileSync(
      resolve(output, "container.config.json"),
      JSON.stringify({
        name: target.appName,
        schedulingPolicy: "default",
        maxInstances: target.maxInstances,
        instanceType: "basic",
        constraints: { regions: ["APAC"] },
        image: {
          localReference: `cloudflare-build/${"d".repeat(12)}/${target.appName}:${"e".repeat(12)}`,
        },
      }),
    );
    writeFileSync(
      resolve(tools, "docker"),
      '#!/bin/sh\ncase "$1 $2" in "info --format") printf "%s\\n" "$MOCK_DAEMON" ;; "image inspect") test "$#" -eq 3 || exit 1; printf "%s\\n" "$MOCK_IMAGE_ID" ;; *) exit 1 ;; esac\n',
    );
    chmodSync(resolve(tools, "docker"), 0o755);
    const guard = resolve(REPO_ROOT, "mise-tasks/_lib/ci/cf-container-release.mjs");
    const env = {
      ...process.env,
      NODE_OPTIONS: DEFAULT_TARGET_NODE_OPTIONS,
      PATH: `${tools}:${process.env.PATH}`,
      RUNNER_TEMP: temp,
      MOCK_DAEMON: "synthetic-daemon",
      MOCK_IMAGE_ID: JSON.stringify([{ Id: imageId, Os: "linux", Architecture: "amd64" }]),
    };
    const run = (command: string, patch = {}) =>
      spawnSync("node", [guard, command], {
        cwd: root,
        env: { ...env, ...patch },
        encoding: "utf8",
      });
    expect(run("capture").status).toBe(0);
    expect(run("bind").status).toBe(0);
    expect(run("verify-pre").status).toBe(0);
    expect(
      run("verify-pre", {
        MOCK_IMAGE_ID: JSON.stringify([{ Id: hash("swap"), Os: "linux", Architecture: "amd64" }]),
      }).stderr.trim(),
    ).toBe("cf_container_local_image_changed");
    expect(run("verify-pre", { MOCK_DAEMON: "another-daemon" }).stderr.trim()).toBe(
      "cf_container_local_image_changed",
    );
    writeFileSync(resolve(service, "container/source.mjs"), "changed source");
    expect(run("verify-pre").stderr.trim()).toBe("cf_container_local_image_changed");
    const recorded = JSON.parse(readFileSync(resolve(temp, "container-manifest.json"), "utf8"));
    expect(recorded[0].daemonId).toBe("synthetic-daemon");
    expect(recorded[0].imageIdKind).toBe("config");
    writeFileSync(resolve(service, "container/source.mjs"), "synthetic source");
    const typedImage = JSON.stringify([
      {
        Id: imageId,
        Descriptor: {
          digest: imageId,
          mediaType: "application/vnd.oci.image.manifest.v1+json",
        },
        Os: "linux",
        Architecture: "amd64",
      },
    ]);
    expect(run("capture", { MOCK_IMAGE_ID: typedImage }).status).toBe(0);
    expect(run("bind").status).toBe(0);
    expect(run("verify-pre", { MOCK_IMAGE_ID: typedImage }).status).toBe(0);
    expect(run("verify-pre").stderr.trim()).toBe("cf_container_local_image_changed");
    expect(
      JSON.parse(readFileSync(resolve(temp, "container-manifest.json"), "utf8"))[0].imageIdKind,
    ).toBe("manifest");
    writeFileSync(resolve(temp, "container-manifest.json"), "[]");
    expect(run("verify-pre").stderr.trim()).toBe("cf_container_manifest_changed");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
  // Eleven real Node processes in sequence, each reading the state the one
  // before it wrote: 1.2 to 1.7 seconds alone and 3 seconds beside the
  // processor suite, and it ran past Bun's five-second default under the full
  // verification load.
}, 30_000);

test("generated dependencies are excluded; every COPY source must remain a regular file", () => {
  const root = mkdtempSync(resolve(tmpdir(), "container-inputs-"));
  try {
    const service = resolve(root, target.path);
    mkdirSync(resolve(service, "container"), { recursive: true });
    const dockerfile = resolve(service, "Dockerfile");
    const source = resolve(service, "container/source.mjs");
    writeFileSync(dockerfile, "FROM scratch\nCOPY container/source.mjs /source.mjs\n");
    writeFileSync(source, "original source");
    const before = containerInputDigest(root, target);
    mkdirSync(resolve(service, "container/node_modules/.bin"), { recursive: true });
    symlinkSync("../package/tool.js", resolve(service, "container/node_modules/.bin/tool"));
    expect(containerInputDigest(root, target)).toBe(before);
    writeFileSync(source, "changed consumed source");
    expect(containerInputDigest(root, target)).not.toBe(before);
    writeFileSync(dockerfile, "FROM scratch\nCOPY container/node_modules /dependencies\n");
    expect(() => containerInputDigest(root, target)).toThrow("context_shape");
    rmSync(resolve(service, "container/node_modules"), { recursive: true });
    writeFileSync(resolve(service, "container/node_modules"), "regular consumed file");
    const fileBefore = containerInputDigest(root, target);
    writeFileSync(resolve(service, "container/node_modules"), "changed consumed file");
    expect(containerInputDigest(root, target)).not.toBe(fileBefore);
    writeFileSync(dockerfile, "FROM scratch\nCOPY container/source.mjs /source.mjs\n");
    symlinkSync("source.mjs", resolve(service, "container/linked.mjs"));
    expect(() => containerInputDigest(root, target)).toThrow("context_symlink");
    writeFileSync(dockerfile, "FROM scratch\nCOPY container/linked.mjs /linked.mjs\n");
    expect(() => containerInputDigest(root, target)).toThrow("context_symlink");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("input measurement reads the same opened inode and rejects symlinks", () => {
  const root = mkdtempSync(resolve(tmpdir(), "container-open-"));
  try {
    const path = resolve(root, "source");
    const other = resolve(root, "other");
    writeFileSync(path, "measured source");
    writeFileSync(other, "unrelated source");
    const bytes = readRegularFile(path, {
      openImpl: (file, flags) => {
        const fd = openSync(file, flags);
        renameSync(path, resolve(root, "original"));
        symlinkSync(other, path);
        return fd;
      },
    });
    expect(bytes.toString()).toBe("measured source");
    expect(() => readRegularFile(path)).toThrow("context_symlink");
    expect(() => readRegularFile(root)).toThrow("context_shape");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("application snapshots reject text and unknown image/rollout shapes before persistence", () => {
  for (const altered of [
    {
      ...app(),
      configuration: { ...app().configuration, image: "https://uncontrolled.invalid/source" },
    },
    { ...app(), version: "3" },
    { ...app(), active_rollout_id: "provider text" },
  ])
    expect(() => applicationSnapshot(target, altered, bindings(), account)).toThrow(
      "snapshot_shape",
    );
  const closed = applicationSnapshot(
    target,
    { ...app(), provider_text: "untrusted" },
    bindings(),
    account,
  );
  expect(Object.keys(closed).sort()).toEqual([
    "activeRolloutId",
    "appId",
    "appName",
    "image",
    "name",
    "namespaces",
    "version",
  ]);
});

test("the basic application preset requires all three exact expanded numeric resources", () => {
  const expanded = { vcpu: 0.25, memory_mib: 1024, disk: { size_mb: 4000 } };
  expect(isBasicApplicationConfiguration(expanded)).toBe(true);
  expect(isBasicApplicationConfiguration({ ...expanded, instance_type: "basic" })).toBe(true);
  for (const invalid of [
    null,
    { instance_type: "basic" },
    { ...expanded, instance_type: null },
    { ...expanded, instance_type: "lite" },
    { ...expanded, instance_type: "standard" },
    { ...expanded, vcpu: "0.25" },
    { ...expanded, vcpu: undefined },
    { ...expanded, vcpu: 0.5 },
    { ...expanded, memory_mib: "1024" },
    { ...expanded, memory_mib: undefined },
    { ...expanded, memory_mib: 2048 },
    { ...expanded, disk: undefined },
    { ...expanded, disk: { size_mb: "4000" } },
    { ...expanded, disk: { size_mb: 4096 } },
    { ...expanded, instance_type: "basic", vcpu: 1 },
  ]) {
    expect(isBasicApplicationConfiguration(invalid)).toBe(false);
    expect(() =>
      applicationSnapshot(
        target,
        {
          ...app(),
          configuration: {
            ...app().configuration,
            vcpu: undefined,
            memory_mib: undefined,
            disk: undefined,
            ...invalid,
          },
        },
        bindings(),
        account,
      ),
    ).toThrow("application_identity");
  }
});

describe("rollout polling uses the 600-second deadline rather than a shorter attempt cap", () => {
  const state = (pending: boolean, verified = true) => {
    const snapshot = applicationSnapshot(target, app(), bindings(), account);
    return {
      snapshot: {
        ...snapshot,
        activeRolloutId: pending ? "00000000-0000-4000-8000-000000000001" : null,
      },
      versions: verified
        ? [{ version: snapshot.version, configuration: { image: snapshot.image }, percentage: 100 }]
        : [],
    };
  };

  test("a rollout completing after the old 25th poll succeeds within 600 seconds", async () => {
    let elapsed = 0;
    let reads = 0;
    const deadlines: number[] = [];
    const snapshot = await waitForApplicationRollout(
      async (deadline: number) => {
        deadlines.push(deadline);
        reads++;
        return state(elapsed < 130000);
      },
      {
        now: () => elapsed,
        wait: async (ms: number) => {
          elapsed += ms;
        },
      },
    );
    expect(elapsed).toBe(130000);
    expect(reads).toBe(27);
    expect(new Set(deadlines)).toEqual(new Set([600000]));
    expect(snapshot.activeRolloutId).toBeNull();
  });

  for (const mode of ["pending", "unverified"] as const) {
    test(mode + " stops at the 600-second deadline", async () => {
      let elapsed = 0;
      let reads = 0;
      await expect(
        waitForApplicationRollout(
          async () => {
            reads++;
            return state(mode === "pending", mode !== "unverified");
          },
          {
            now: () => elapsed,
            wait: async (ms: number) => {
              elapsed += ms;
            },
          },
        ),
      ).rejects.toThrow("cf_container_rollout_pending");
      expect(elapsed).toBe(600000);
      expect(reads).toBe(120);
    });
  }

  test("slow reads clip the last wait and cannot confirm success after the deadline", async () => {
    let elapsed = 0;
    const waits: number[] = [];
    await expect(
      waitForApplicationRollout(
        async () => {
          elapsed += 599000;
          return state(true);
        },
        {
          now: () => elapsed,
          wait: async (ms: number) => {
            waits.push(ms);
            elapsed += ms;
          },
        },
      ),
    ).rejects.toThrow("cf_container_rollout_pending");
    expect(elapsed).toBe(600000);
    expect(waits.at(-1)).toBe(1000);
    elapsed = 0;
    await expect(
      waitForApplicationRollout(
        async () => {
          elapsed = 600001;
          return state(false);
        },
        { now: () => elapsed },
      ),
    ).rejects.toThrow("cf_container_rollout_pending");
  });

  test("identity and API failures propagate without polling again", async () => {
    for (const code of ["cf_container_application_identity", "cf_container_api_http"]) {
      let reads = 0;
      let waits = 0;
      await expect(
        waitForApplicationRollout(
          async () => {
            reads++;
            throw new Error(code);
          },
          {
            now: () => 0,
            wait: async () => {
              waits++;
            },
          },
        ),
      ).rejects.toThrow(code);
      expect(reads).toBe(1);
      expect(waits).toBe(0);
    }
  });

  test("control-plane calls cannot begin or confirm results beyond their shared deadline", async () => {
    let elapsed = 600000;
    let requests = 0;
    const api = cloudflareApi({
      accountId: account,
      token: "synthetic-token",
      deadline: 600000,
      now: () => elapsed,
      reportDiagnostic: () => {},
      fetchImpl: async () => {
        requests++;
        elapsed = 600001;
        return new Response(JSON.stringify({ success: true, result: {} }));
      },
    });
    await expect(api(`containers/applications/${target.appId}`)).rejects.toThrow(
      "cf_container_rollout_pending",
    );
    expect(requests).toBe(0);
    elapsed = 599999;
    await expect(api(`containers/applications/${target.appId}`)).rejects.toThrow(
      "cf_container_rollout_pending",
    );
    expect(requests).toBe(1);
  });

  test("the native signal aborts a pending read at its remaining budget; ordinary calls retain 30 seconds", async () => {
    const timeoutValues: number[] = [];
    const nativeTimeout = AbortSignal.timeout.bind(AbortSignal);
    const timeoutSpy = spyOn(AbortSignal, "timeout").mockImplementation((ms: number) => {
      timeoutValues.push(ms);
      return nativeTimeout(ms);
    });
    try {
      // Keep the logical deadline stable until the real native timer aborts.
      // This avoids a loaded test host consuming the budget before fetch starts.
      let clock = 599900;
      let signalAborted = false;
      let reads = 0;
      const limitedApi = cloudflareApi({
        accountId: account,
        token: "synthetic-token",
        deadline: 600000,
        now: () => clock,
        reportDiagnostic: () => {},
        fetchImpl: async (_url: string, init: RequestInit) =>
          new Promise<Response>((_resolve, reject) => {
            reads++;
            const signal = init.signal!;
            // Only a hang safeguard, not the mechanism that completes this read.
            const watchdog = setTimeout(() => reject(new Error("test_signal_not_aborted")), 2000);
            signal.addEventListener(
              "abort",
              () => {
                clearTimeout(watchdog);
                signalAborted = signal.aborted;
                clock = 600000;
                reject(signal.reason);
              },
              { once: true },
            );
          }),
      });
      await expect(limitedApi(`containers/applications/${target.appId}`)).rejects.toThrow(
        "cf_container_rollout_pending",
      );
      expect(reads).toBe(1);
      expect(signalAborted).toBe(true);
      expect(timeoutValues).toEqual([100]);

      const ordinaryApi = cloudflareApi({
        accountId: account,
        token: "synthetic-token",
        reportDiagnostic: () => {},
        fetchImpl: async (_url: string, init: RequestInit) => {
          expect(init.signal?.aborted).toBe(false);
          return new Response(JSON.stringify({ success: true, result: { synthetic: true } }));
        },
      });
      expect(await ordinaryApi(`containers/applications/${target.appId}`)).toEqual({
        synthetic: true,
      });
      expect(timeoutValues).toEqual([100, 30000]);
    } finally {
      timeoutSpy.mockRestore();
    }
  });
});

describe("the total postcheck budget includes registry proof and final live state", () => {
  const complete = () => {
    const snapshot = applicationSnapshot(target, app(), bindings(), account);
    return {
      snapshot,
      versions: [
        { version: snapshot.version, configuration: { image: snapshot.image }, percentage: 100 },
      ],
    };
  };
  test("a target completing after 180 seconds succeeds, with no deadline reset for proof", async () => {
    let clock = 0,
      reads = 0,
      proofs = 0;
    const deadlines: number[] = [];
    const snapshot = await waitForApplicationPostcheck(
      async (deadline: number) => {
        deadlines.push(deadline);
        reads++;
        const state = complete();
        if (clock < 590000) state.snapshot.activeRolloutId = "00000000-0000-4000-8000-000000000001";
        return state;
      },
      async (_snapshot: unknown, deadline: number) => {
        deadlines.push(deadline);
        proofs++;
        clock += 9999;
      },
      {
        now: () => clock,
        wait: async (ms: number) => {
          clock += ms;
        },
      },
    );
    expect(CONTAINER_POSTCHECK_TIMEOUT_MS).toBe(600000);
    expect(clock).toBe(599999);
    expect(proofs).toBe(1);
    expect(reads).toBe(120); // 119 convergence reads plus the final complete readback
    expect(new Set(deadlines)).toEqual(new Set([600000]));
    expect(snapshot.activeRolloutId).toBeNull();
  });
  test("an inherited deadline covers slow initial reads, proof and final response", async () => {
    for (const latePhase of ["initial", "proof", "final"]) {
      let clock = 599990,
        reads = 0,
        proofs = 0;
      await expect(
        waitForApplicationPostcheck(
          async (deadline: number) => {
            expect(deadline).toBe(600000);
            reads++;
            if ((latePhase === "initial" && reads === 1) || (latePhase === "final" && reads === 2))
              clock = 600000;
            return complete();
          },
          async (_snapshot: unknown, deadline: number) => {
            expect(deadline).toBe(600000);
            proofs++;
            if (latePhase === "proof") clock = 600000;
          },
          { deadline: 600000, now: () => clock },
        ),
      ).rejects.toThrow("cf_container_rollout_pending");
      expect(proofs).toBe(latePhase === "initial" ? 0 : 1);
      expect(reads).toBe(latePhase === "final" ? 2 : 1);
    }
  });
  test("a final pending state polls within the same budget and cannot gain another 600 seconds", async () => {
    let clock = 595000,
      reads = 0,
      proofs = 0;
    const deadlines: number[] = [];
    await expect(
      waitForApplicationPostcheck(
        async (deadline: number) => {
          deadlines.push(deadline);
          reads++;
          const state = complete();
          if (reads === 2) state.snapshot.activeRolloutId = "00000000-0000-4000-8000-000000000001";
          return state;
        },
        async () => {
          proofs++;
        },
        {
          deadline: 600000,
          now: () => clock,
          wait: async (ms: number) => {
            clock += ms;
          },
        },
      ),
    ).rejects.toThrow("cf_container_rollout_pending");
    expect(clock).toBe(600000);
    expect(reads).toBe(2);
    expect(proofs).toBe(1);
    expect(new Set(deadlines)).toEqual(new Set([600000]));
  });
  test("registry errors and final identity failures never become another polling attempt", async () => {
    for (const phase of ["proof", "final"]) {
      let reads = 0,
        proofs = 0,
        waits = 0;
      await expect(
        waitForApplicationPostcheck(
          async () => {
            reads++;
            if (phase === "final" && reads === 2)
              throw Error("cf_container_publication_superseded");
            return complete();
          },
          async () => {
            proofs++;
            if (phase === "proof") throw Error("cf_container_registry_image_mismatch");
          },
          {
            now: () => 0,
            wait: async () => {
              waits++;
            },
          },
        ),
      ).rejects.toThrow(phase === "proof" ? "registry_image_mismatch" : "publication_superseded");
      expect(proofs).toBe(1);
      expect(waits).toBe(0);
      expect(reads).toBe(phase === "proof" ? 1 : 2);
    }
  });
});

test("malformed inactive allocation entries fail immediately even beside a bound complete target", async () => {
  const snapshot = applicationSnapshot(target, app(), bindings(), account);
  const valid = {
    version: snapshot.version,
    percentage: 100,
    configuration: { image: snapshot.image },
  };
  for (const versions of [
    { versions: [valid] },
    [valid, { version: "bogus", percentage: 0, configuration: { image: snapshot.image } }],
    [valid, { version: 2, percentage: 0 }],
  ]) {
    let reads = 0,
      waits = 0,
      proofs = 0;
    await expect(
      waitForApplicationPostcheck(
        async () => {
          reads++;
          return { snapshot, versions };
        },
        async () => {
          proofs++;
        },
        {
          now: () => 0,
          wait: async () => {
            waits++;
          },
        },
      ),
    ).rejects.toThrow("cf_container_version_shape");
    expect(reads).toBe(1);
    expect(waits).toBe(0);
    expect(proofs).toBe(0);
  }
});

// These cases add a managed application to a copy of a target without one.
describe("managed application beside the default one", () => {
  const managedName = "kogane-globalpass-collector";
  const moving = {
    ...target,
    managed: { className: "GlobalPassCollector", appName: managedName },
  };
  const managedNamespace = "9".repeat(32);
  const repository = `cloudflare-build/${"d".repeat(12)}/${managedName}-collector`;
  const managedImage = `registry.cloudflare.com/synthetic/${repository}@${imageId}`;
  const managedBindings = () => [
    ...bindings(),
    {
      type: "durable_object_namespace",
      name: "COLLECTOR",
      class_name: moving.managed.className,
      namespace_id: managedNamespace,
    },
  ];
  const resources = (images: unknown = { collector: managedImage }) => ({
    bindings: managedBindings(),
    script_runtime: {
      containers: [
        { name: target.appName, class_name: target.className },
        { name: managedName, class_name: moving.managed.className, images },
      ],
    },
  });
  const managedApp = () => ({
    id: managedNamespace,
    name: managedName,
    account_id: account,
    scheduling_policy: "durable_object",
    durable_objects: { namespace_id: managedNamespace },
  });
  const present = { namespaceId: managedNamespace, image: managedImage, application: true };

  test("the class is absent, then has its version's image, then its application", () => {
    const before = { bindings: bindings(), script_runtime: { containers: [] } };
    expect(managedSnapshot(moving, before, null, account)).toBeNull();
    expect(managedSnapshot(moving, resources(), null, account)).toEqual({
      ...present,
      application: false,
    });
    expect(managedSnapshot(moving, resources(), managedApp(), account)).toEqual(present);
    expect(managedApplicationPending(moving, { managed: null })).toBe(true);
    expect(managedApplicationPending(moving, { managed: { ...present, application: false } })).toBe(
      true,
    );
    expect(managedApplicationPending(moving, { managed: present })).toBe(false);
    expect(managedApplicationPending(target, {})).toBe(false);
  });
  test("a different application, namespace, class or image is refused", () => {
    for (const patch of [
      { id: "8".repeat(32) },
      { name: target.appName },
      { account_id: "8".repeat(32) },
      { scheduling_policy: "default" },
      { durable_objects: { namespace_id: namespace } },
    ])
      expect(() =>
        managedSnapshot(moving, resources(), { ...managedApp(), ...patch }, account),
      ).toThrow("managed_application_identity");
    for (const images of [
      undefined,
      {},
      { other: managedImage },
      { collector: managedImage, other: managedImage },
      { collector: managedImage.replace("@sha256:", ":") },
      { collector: managedImage.replace(managedName, "foreign") },
      { collector: managedImage.replace("registry.cloudflare.com", "example.invalid") },
    ])
      expect(() =>
        managedSnapshot(
          moving,
          resources(images === undefined ? null : images),
          managedApp(),
          account,
        ),
      ).toThrow("managed_version");
    // Declared by the version, but its class is not bound.
    expect(() =>
      managedSnapshot(moving, { ...resources(), bindings: bindings() }, null, account),
    ).toThrow("managed_version");
  });
  test("the default application still has exactly its own bindings", () => {
    expect(applicationSnapshot(moving, app(), managedBindings(), account)).toEqual(
      applicationSnapshot(target, app(), bindings(), account),
    );
    expect(applicationSnapshot(moving, app(), bindings(), account)).toEqual(
      applicationSnapshot(target, app(), bindings(), account),
    );
    // A target without a managed entry refuses the second class, as before.
    expect(() => applicationSnapshot(target, app(), managedBindings(), account)).toThrow(
      "namespace_binding_set",
    );
    expect(() =>
      applicationSnapshot(
        moving,
        app(),
        [...managedBindings(), { ...bindings()[0], class_name: "Unknown" }],
        account,
      ),
    ).toThrow("namespace_binding_set");
  });
  test("a managed class may appear, but never move or disappear during a release", () => {
    const base = applicationSnapshot(moving, app(), bindings(), account);
    const absent = { ...base, managed: null };
    const uploaded = { ...base, managed: { ...present, application: false } };
    const live = { ...base, managed: present };
    for (const [before, after] of [
      [absent, absent],
      [absent, live],
      [uploaded, live],
      [live, { ...base, managed: { ...present, image: "next" } }],
      // Read as absent for a moment: awaited by the publication reads.
      [live, uploaded],
    ])
      verifyApplicationIdentity(before, after);
    for (const [before, after] of [
      [live, absent],
      [live, base],
      [live, { ...base, managed: { ...present, namespaceId: "8".repeat(32) } }],
    ])
      expect(() => verifyApplicationIdentity(before, after)).toThrow("namespace_changed");
    // Nothing may change between the baseline and the publication.
    const versions = [{ version: 3, percentage: 100, configuration: { image: base.image } }];
    verifyApplicationBaseline(live, live, versions);
    for (const [before, after] of [
      [live, uploaded],
      [uploaded, live],
    ])
      expect(() => verifyApplicationBaseline(before, after, versions)).toThrow("baseline_changed");
  });
  test("the live read follows the active version and accepts a missing application only as 404", async () => {
    const version = "dddddddd-dddd-4ddd-addd-dddddddddddd";
    const read = (managedStatus: number, versionResources: unknown) => {
      const paths: string[] = [];
      const api = cloudflareApi({
        accountId: account,
        token: "synthetic-token",
        reportDiagnostic: () => {},
        fetchImpl: async (url: string) => {
          const path = url.split(`/accounts/${account}/`)[1]!;
          paths.push(path);
          if (path.endsWith("/deployments"))
            return Response.json({
              success: true,
              result: {
                deployments: [{ versions: [{ version_id: version, percentage: 100 }] }],
              },
            });
          if (path.includes("/versions/"))
            return Response.json({ success: true, result: { resources: versionResources } });
          if (path === `containers/applications/${target.appId}`)
            return Response.json({ success: true, result: app() });
          return Response.json(
            { success: managedStatus === 200, result: managedApp() },
            { status: managedStatus },
          );
        },
      });
      return { paths, result: readApplication(moving, api, account) };
    };
    const live = read(200, resources());
    expect((await live.result).managed).toEqual(present);
    expect(live.paths).toContain(`containers/applications/${managedNamespace}`);
    expect((await read(404, resources()).result).managed).toEqual({
      ...present,
      application: false,
    });
    await expect(read(403, resources()).result).rejects.toThrow("api_http");
    const before = read(200, { bindings: bindings(), script_runtime: {} });
    expect((await before.result).managed).toBeNull();
    expect(before.paths).toHaveLength(3);
  });
  test("build output needs both applications, and older sources cannot be rolled back to", () => {
    const root = mkdtempSync(resolve(tmpdir(), "container-managed-"));
    try {
      const directory = resolve(root, target.path, ".cloudflare/output/v1/containers");
      const writeConfig = (name: string, config: unknown) => {
        mkdirSync(resolve(directory, name), { recursive: true });
        writeFileSync(resolve(directory, name, "container.config.json"), JSON.stringify(config));
      };
      const localTag = `cloudflare-build/${"d".repeat(12)}/${target.appName}:${"e".repeat(12)}`;
      writeConfig("old", {
        name: target.appName,
        schedulingPolicy: "default",
        maxInstances: target.maxInstances,
        instanceType: "basic",
        constraints: { regions: ["APAC"] },
        image: { localReference: localTag },
      });
      const inspected: string[] = [];
      const inspect = (tag: string) => {
        inspected.push(tag);
        return { imageId, imageIdKind: "config" };
      };
      expect(() => localContainerImages(root, moving, inspect)).toThrow(
        "rollback_predates_managed",
      );
      expect(() => normalizeContainerRollback(moving, {})).toThrow("rollback_predates_managed");
      const config = {
        name: managedName,
        schedulingPolicy: "durable-object",
        images: { collector: { localReference: `${repository}:${"e".repeat(12)}` } },
      };
      writeConfig("new", config);
      const image = localContainerImages(root, moving, inspect);
      expect(image).toMatchObject({
        localTag,
        managed: { localTag: `${repository}:${"e".repeat(12)}`, imageId },
      });
      expect(preparedImageTags(image)).toEqual([localTag, `${repository}:${"e".repeat(12)}`]);
      expect(samePreparedImages(image, inspect)).toBe(true);
      expect(
        samePreparedImages(image, (tag: string) => ({
          ...inspect(tag),
          ...(tag === localTag ? {} : { imageId: hash("changed") }),
        })),
      ).toBe(false);
      // Without a managed entry the second application is refused.
      expect(() => localContainerImages(root, target, inspect)).toThrow("output_shape");
      for (const patch of [
        { schedulingPolicy: "default" },
        { images: {} },
        { images: { ...config.images, other: config.images.collector } },
        { images: { collector: { reference: managedImage } } },
      ]) {
        writeConfig("new", { ...config, ...patch });
        expect(() => localContainerImages(root, moving, inspect)).toThrow(
          "managed_output_identity",
        );
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
  test("the published managed image must be the one this release built", async () => {
    const manifest = JSON.stringify({
      schemaVersion: 2,
      mediaType: "application/vnd.oci.image.manifest.v1+json",
      config: { digest: imageId },
    });
    const urls: string[] = [];
    const verify = (
      image: string,
      localTag = `${repository}:${"e".repeat(12)}`,
      local = { imageId, imageIdKind: "config" },
    ) =>
      verifyManagedRegistryImage({
        target: moving,
        image: { managed: { localTag, ...local } },
        snapshot: { managed: { ...present, image } },
        registryNamespace: "synthetic",
        username: "synthetic-user",
        password: "synthetic-password",
        fetchImpl: async (url: string) => {
          urls.push(url);
          return new Response(manifest);
        },
      });
    const published = managedImage.replace(imageId, hash(manifest));
    await verify(published);
    expect(urls).toEqual([
      `https://registry.cloudflare.com/v2/synthetic/${repository}/manifests/${hash(manifest)}`,
    ]);
    // Another build's repository, or content that does not match its digest.
    await expect(
      verify(published, `cloudflare-build/${"0".repeat(12)}/${managedName}-collector:tag`),
    ).rejects.toThrow("registry_image_invalid");
    await expect(verify(managedImage)).rejects.toThrow("registry_digest_mismatch");
    // The daemon may identify its image by manifest; another image never passes.
    await verify(published, undefined, { imageId: hash(manifest), imageIdKind: "manifest" });
    await expect(
      verify(published, undefined, { imageId: hash("another build"), imageIdKind: "config" }),
    ).rejects.toThrow("registry_image_mismatch");
    await expect(
      verifyManagedRegistryImage({ target: moving, image: {}, snapshot: { managed: present } }),
    ).rejects.toThrow("managed_version");
    await verifyManagedRegistryImage({ target, image: {}, snapshot: {} });
  });
  test("the postcheck waits for the application within its one deadline", async () => {
    const base = applicationSnapshot(moving, app(), managedBindings(), account);
    const versions = [{ version: 3, percentage: 100, configuration: { image: base.image } }];
    let clock = 0;
    const run = (readyAt: number) => {
      clock = 0;
      return waitForApplicationRollout(
        async () => ({
          snapshot: { ...base, managed: { ...present, application: clock >= readyAt } },
          versions,
        }),
        {
          publication: { ...base, managed: present },
          deadline: 20000,
          now: () => clock,
          wait: async (ms: number) => {
            clock += ms;
          },
        },
      );
    };
    expect((await run(10000)).managed.application).toBe(true);
    await expect(run(30000)).rejects.toThrow("rollout_pending");
  });
});
