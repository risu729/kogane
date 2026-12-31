// The release guard commands as the workflow runs them, for a target that has a
// Durable Object-managed application beside its default one (ADR 0043,
// amendment of 2026-12-24). Each Node process gets a synthetic `managed` entry
// before the command starts, so the cases do not depend on which target has one.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { CONTAINER_TARGETS } from "./ci/cf-container-release.mjs";
import { canonicalJson } from "./ci/release-manifest.mjs";
import { verifyReceipt } from "./ci/release-resume.mjs";
import { REPO_ROOT } from "./repo-root.ts";

const guard = resolve(REPO_ROOT, "mise-tasks/_lib/ci/cf-container-release.mjs");
const resume = resolve(REPO_ROOT, "mise-tasks/_lib/ci/release-resume.mjs");
const target = CONTAINER_TARGETS.at(-1)!;
const managed = { className: "SyntheticCollector", appName: "synthetic-collector" };
const account = "b".repeat(32);
const namespaceId = "e".repeat(32);
const managedNamespaceId = "9".repeat(32);
// The target may own other classes beside the one with the container.
const namespaces = target.classes.map((className, index) => ({
  className,
  namespaceId: className === target.className ? namespaceId : String(index).repeat(32),
}));
const oldWorker = "cccccccc-cccc-4ccc-accc-cccccccccccc";
const newWorker = "dddddddd-dddd-4ddd-addd-dddddddddddd";
const sha = "a".repeat(40);
const trustedSha = "f".repeat(40);
const digest = (value: string) => `sha256:${createHash("sha256").update(value).digest("hex")}`;
const manifestOf = (imageId: string) =>
  JSON.stringify({
    schemaVersion: 2,
    mediaType: "application/vnd.oci.image.manifest.v1+json",
    config: { digest: imageId },
  });
const defaultId = digest("default image");
const managedId = digest("managed image");
const defaultManifest = manifestOf(defaultId);
const managedManifest = manifestOf(managedId);
const oldImage = `registry.cloudflare.com/synthetic/${target.appName}@${digest("old")}`;
const newImage = `registry.cloudflare.com/synthetic/${target.appName}@${digest(defaultManifest)}`;
const repository = `cloudflare-build/${"d".repeat(12)}/${managed.appName}-collector`;
const managedImage = `registry.cloudflare.com/synthetic/${repository}@${digest(managedManifest)}`;
const localTag = `cloudflare-build/${"d".repeat(12)}/${target.appName}:${"e".repeat(12)}`;
const managedTag = `${repository}:${"e".repeat(12)}`;

const baseline = (live: "absent" | "present") => ({
  name: target.name,
  appId: target.appId,
  appName: target.appName,
  namespaces,
  version: 3,
  image: oldImage,
  activeRolloutId: null,
  managed:
    live === "absent"
      ? null
      : {
          namespaceId: managedNamespaceId,
          image: `registry.cloudflare.com/synthetic/${repository}@${digest("old")}`,
          application: true,
        },
  workerVersion: oldWorker,
});
const bound = {
  ...baseline("present"),
  version: 4,
  image: newImage,
  managed: { namespaceId: managedNamespaceId, image: managedImage, application: true },
  workerVersion: newWorker,
};
const record = {
  manifestVersion: "release-manifest-v2",
  sha,
  runId: "123",
  workers: [{ name: target.name, outcome: "planned" }],
  resume: { runId: "123", sha, trustedSha, attempt: 1 },
};
const steps = { [`cf-deploy-${target.name}`]: { outcome: "success", outputs: {} } };

let bootstrap = "";
let shared = "";
beforeAll(() => {
  shared = mkdtempSync(resolve(tmpdir(), "kogane-managed-shared-"));
  bootstrap = resolve(shared, "bootstrap.mjs");
  // The module below reads every value as data: none of them becomes code.
  writeFileSync(
    resolve(shared, "fixture.json"),
    JSON.stringify({
      guardUrl: pathToFileURL(guard).href,
      account,
      defaultManifest,
      managed,
      managedImage,
      managedManifest,
      managedNamespaceId,
      namespaceId,
      namespaces,
      newImage,
      newWorker,
      oldImage,
      repository,
      target,
    }),
  );
  writeFileSync(
    bootstrap,
    `
    import { registerHooks } from "node:module";
    import { readFileSync } from "node:fs";
    const fixture = JSON.parse(readFileSync(new URL("fixture.json", import.meta.url), "utf8"));
    // The guard is the main module of the postcheck, so its target changes as
    // the module loads, just before the command starts.
    registerHooks({
      load(url, context, nextLoad) {
        const loaded = nextLoad(url, context);
        if (url !== fixture.guardUrl) return loaded;
        const parts = String(loaded.source).split("\\nif (invokedDirectly()) {");
        if (parts.length !== 2) throw new Error("guard entry not found");
        const entry = "\\nCONTAINER_TARGETS.at(-1).managed = " + JSON.stringify(fixture.managed) + ";\\nif (invokedDirectly()) {";
        return { ...loaded, source: parts.join(entry) };
      },
    });
    let clock = 0, managedReads = 0;
    Date.now = () => clock;
    globalThis.setTimeout = (done, ms) => { clock += ms; queueMicrotask(done); return { unref() {} }; };
    const { MOCK_MISSING, MOCK_TAMPER, MOCK_PUBLISHED } = process.env;
    const image = (reference) => ({ configuration: { image: reference } });
    const binding = (class_name, namespace_id) => ({ type: "durable_object_namespace", class_name, namespace_id });
    globalThis.fetch = async (url) => {
      const text = String(url);
      const ok = (result) => Response.json({ success: true, result });
      if (text.startsWith("https://registry.cloudflare.com/")) {
        const isManaged = text.includes(fixture.repository);
        if (isManaged && MOCK_TAMPER) return new Response("another image");
        return new Response(isManaged ? fixture.managedManifest : fixture.defaultManifest);
      }
      if (text.endsWith("/containers/me")) return ok({ external_account_id: "synthetic" });
      if (text.endsWith("/credentials"))
        return ok({ account_id: "synthetic", registry_host: "registry.cloudflare.com", username: "synthetic", password: "synthetic" });
      if (text.endsWith("/deployments"))
        return ok({ deployments: [{ versions: [{ version_id: fixture.newWorker, percentage: 100 }] }] });
      if (text.includes("/workers/scripts/"))
        return ok({ resources: {
          bindings: [...fixture.namespaces.map((entry) => binding(entry.className, entry.namespaceId)), binding(fixture.managed.className, fixture.managedNamespaceId)],
          script_runtime: { containers: [
            { name: fixture.target.appName, class_name: fixture.target.className },
            { name: fixture.managed.appName, class_name: fixture.managed.className, images: { collector: fixture.managedImage } },
          ] },
        } });
      if (text.endsWith("/versions"))
        return ok([
          { version: 3, percentage: MOCK_PUBLISHED ? 0 : 100, ...image(fixture.oldImage) },
          { version: 4, percentage: MOCK_PUBLISHED ? 100 : 0, ...image(fixture.newImage) },
        ]);
      if (text.endsWith("/containers/applications/" + fixture.managedNamespaceId)) {
        managedReads += 1;
        if (managedReads <= Number(MOCK_MISSING ?? 0)) return Response.json({ success: false }, { status: 404 });
        return ok({ id: fixture.managedNamespaceId, name: fixture.managed.appName, account_id: fixture.account, scheduling_policy: "durable_object", durable_objects: { namespace_id: fixture.managedNamespaceId } });
      }
      if (text.endsWith("/containers/applications/" + fixture.target.appId))
        return ok({ id: fixture.target.appId, name: fixture.target.appName, account_id: fixture.account, scheduling_policy: "default", max_instances: fixture.target.maxInstances, configuration: { vcpu: 0.25, memory_mib: 1024, disk: { size_mb: 4000 }, image: MOCK_PUBLISHED ? fixture.newImage : fixture.oldImage }, constraints: { regions: ["APAC"] }, durable_objects: { namespace_id: fixture.namespaceId }, version: MOCK_PUBLISHED ? 4 : 3, active_rollout_id: null });
      throw new Error("unexpected request");
    };`,
  );
});
afterAll(() => {
  if (shared !== "") rmSync(shared, { recursive: true, force: true });
});

const withTemp = (action: (temp: string) => void) => {
  const temp = mkdtempSync(resolve(tmpdir(), "kogane-managed-"));
  try {
    action(temp);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
};
const run = (
  temp: string,
  live: "absent" | "present",
  command: "capture" | "post",
  mock: Record<string, string>,
) => {
  const files = {
    "container-baseline.json": { registryNamespace: "synthetic", snapshots: [baseline(live)] },
    "container-manifest.json": [
      {
        name: target.name,
        localTag,
        imageId: defaultId,
        imageIdKind: "config",
        managed: { localTag: managedTag, imageId: managedId, imageIdKind: "config" },
        legacy: false,
      },
    ],
    "release-record.json": record,
    "release-plan.json": { selected: [target.name] },
    ...(command === "post" ? { "resume-receipt.json": { targets: [bound] } } : {}),
  };
  for (const [name, value] of Object.entries(files))
    writeFileSync(resolve(temp, name), JSON.stringify(value));
  const result = spawnSync(
    "node",
    ["--import", bootstrap, command === "post" ? guard : resume, command, target.name],
    {
      cwd: REPO_ROOT,
      env: {
        ...process.env,
        RUNNER_TEMP: temp,
        GITHUB_RUN_ID: "123",
        GITHUB_RUN_ATTEMPT: "1",
        SHA: sha,
        TRUSTED_SHA: trustedSha,
        CLOUDFLARE_ACCOUNT_ID: account,
        CLOUDFLARE_API_TOKEN: "synthetic",
        PUBLISHED_WORKER_VERSION: newWorker,
        DEPLOYMENT_ID: "42",
        STEPS_JSON: JSON.stringify(steps),
        ...mock,
      },
      encoding: "utf8",
    },
  );
  expect(result.error).toBeUndefined();
  expect(result.signal).toBeNull();
  return result;
};
const read = (temp: string, name: string) => JSON.parse(readFileSync(resolve(temp, name), "utf8"));

test.each([
  ["the release that adds the application", "absent", "0"],
  ["the release that adds it, before it is visible", "absent", "2"],
  ["a later release", "present", "0"],
  ["a later release that reads a passing 404", "present", "2"],
] as const)("capture binds %s", (_name, live, missing) => {
  withTemp((temp) => {
    const result = run(temp, live, "capture", { MOCK_MISSING: missing });
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
    expect(read(temp, "resume-receipt.json").targets).toEqual([bound]);
  });
});
test("capture names a managed application that never appears", () => {
  withTemp((temp) => {
    const result = run(temp, "absent", "capture", { MOCK_MISSING: "99" });
    expect(result.status).toBe(1);
    const lines = result.stderr.trim().split("\n");
    expect(lines.at(-1)).toBe("release_resume_publication_pending");
    expect(JSON.parse(lines.at(-2)!)).toMatchObject({
      phase: "allocation",
      observed: { managedApplication: false },
    });
    expect(existsSync(resolve(temp, "resume-receipt.json"))).toBe(false);
  });
});
test("capture refuses a managed image this release did not build", () => {
  withTemp((temp) => {
    const result = run(temp, "present", "capture", { MOCK_TAMPER: "true" });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("cf_container_registry_digest_mismatch");
    expect(existsSync(resolve(temp, "resume-receipt.json"))).toBe(false);
  });
});
test.each([
  ["passes with both images proven", {}, null],
  ["waits through a passing 404", { MOCK_MISSING: "2" }, null],
  [
    "refuses a managed image this release did not build",
    { MOCK_TAMPER: "true" },
    "cf_container_registry_digest_mismatch",
  ],
  ["fails without the application", { MOCK_MISSING: "9999" }, "cf_container_rollout_pending"],
] as const)("the postcheck %s", (_name, mock, code) => {
  withTemp((temp) => {
    const result = run(temp, "present", "post", { ...mock, MOCK_PUBLISHED: "true" });
    const verified = resolve(temp, `container-${target.name}-verified.json`);
    if (code === null) {
      expect(result.stderr).toBe("");
      expect(result.status).toBe(0);
      expect(JSON.parse(readFileSync(verified, "utf8"))).toEqual(bound);
    } else {
      expect(result.status).toBe(1);
      expect(result.stderr).toContain(code);
      expect(existsSync(verified)).toBe(false);
    }
  });
});
test("the prepared artifact saves both images", () => {
  withTemp((directory) => {
    const root = resolve(directory, "checkout");
    const temp = resolve(directory, "temp");
    const tools = resolve(directory, "tools");
    for (const path of [root, temp, tools]) mkdirSync(path);
    const saved = resolve(directory, "saved");
    writeFileSync(
      resolve(tools, "docker"),
      `#!/bin/sh\nprintf archive > "$4"\nshift 4\nprintf "%s\\n" "$@" > "${saved}"\n`,
    );
    chmodSync(resolve(tools, "docker"), 0o755);
    writeFileSync(
      resolve(temp, "release-manifest.json"),
      JSON.stringify({ configs: [], bundles: [], workers: [] }),
    );
    writeFileSync(
      resolve(temp, "container-manifest.json"),
      JSON.stringify([{ name: target.name, localTag, managed: { localTag: managedTag } }]),
    );
    const result = spawnSync("node", [resume, "pack"], {
      cwd: root,
      env: { ...process.env, PATH: `${tools}:${process.env.PATH}`, RUNNER_TEMP: temp },
      encoding: "utf8",
    });
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
    expect(readFileSync(saved, "utf8").trim().split("\n")).toEqual([localTag, managedTag]);
  });
});
test("a receipt without the managed application cannot be resumed", () => {
  const deployment = { id: 42, sha, payload: record };
  const receipt = (entry: unknown) => ({
    version: "release-resume-v1",
    deploymentId: 42,
    recordSha256: createHash("sha256").update(canonicalJson(record)).digest("hex"),
    runId: "123",
    sha,
    trustedSha,
    originalAttempt: 1,
    attempt: 1,
    steps,
    targets: [entry],
  });
  const context = { runId: "123", sha, trustedSha, attempt: 2 };
  const moving = target as typeof target & { managed?: typeof managed };
  const released = moving.managed;
  moving.managed = managed;
  try {
    expect(verifyReceipt(receipt(bound), deployment, context)).toEqual([target.name]);
    for (const state of [null, { ...bound.managed, application: false }])
      expect(() =>
        verifyReceipt(receipt({ ...bound, managed: state }), deployment, context),
      ).toThrow("receipt_target");
  } finally {
    if (released === undefined) delete moving.managed;
    else moving.managed = released;
  }
});
