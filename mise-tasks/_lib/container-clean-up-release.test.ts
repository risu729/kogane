// The release guard for a target whose clean-up ended its default application
// (ADR 0043, amendment of 2026-12-24): only the Durable Object-managed one is
// left, and `retire` deletes the earlier one. Each Node process gets a
// synthetic target of that shape before the command starts, so the cases do
// not depend on which collector is cleaned up.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
  CONTAINER_TARGETS,
  apiOperation,
  localContainerImages,
  managedOnly,
  preparedImageTags,
  retireApplication,
  samePreparedImages,
  verifyLocalContainerImages,
} from "./ci/cf-container-release.mjs";
import { canonicalJson } from "./ci/release-manifest.mjs";
import { verifyReceipt, verifyResumeContainerState } from "./ci/release-resume.mjs";
import { REPO_ROOT } from "./repo-root.ts";

const guard = resolve(REPO_ROOT, "mise-tasks/_lib/ci/cf-container-release.mjs");
const resume = resolve(REPO_ROOT, "mise-tasks/_lib/ci/release-resume.mjs");
const { name, path, worker } = CONTAINER_TARGETS.at(-1)!;
const target = {
  name,
  path,
  worker,
  classes: ["SyntheticState"],
  managed: { className: "SyntheticCollector", appName: "synthetic-collector" },
  retired: {
    className: "SyntheticCollectorContainer",
    appId: "11111111-1111-4111-a111-111111111111",
    appName: `${worker}-syntheticcollectorcontainer`,
  },
};
const account = "b".repeat(32);
const stateNamespace = "1".repeat(32);
const managedNamespace = "9".repeat(32);
const retiredNamespace = "e".repeat(32);
const oldWorker = "cccccccc-cccc-4ccc-accc-cccccccccccc";
const newWorker = "dddddddd-dddd-4ddd-addd-dddddddddddd";
const sha = "a".repeat(40);
const trustedSha = "f".repeat(40);
const digest = (value: string) => `sha256:${createHash("sha256").update(value).digest("hex")}`;
const imageId = digest("managed image");
const manifest = JSON.stringify({
  schemaVersion: 2,
  mediaType: "application/vnd.oci.image.manifest.v1+json",
  config: { digest: imageId },
});
const repository = `cloudflare-build/${"d".repeat(12)}/${target.managed.appName}-collector`;
const localTag = `${repository}:${"e".repeat(12)}`;
const oldImage = `registry.cloudflare.com/synthetic/${repository}@${digest("old")}`;
const newImage = `registry.cloudflare.com/synthetic/${repository}@${digest(manifest)}`;
const snapshot = (workerVersion: string, image: string) => ({
  name,
  namespaces: [{ className: "SyntheticState", namespaceId: stateNamespace }],
  managed: { namespaceId: managedNamespace, image, application: true },
  workerVersion,
});
const before = snapshot(oldWorker, oldImage);
const bound = snapshot(newWorker, newImage);
const record = {
  manifestVersion: "release-manifest-v2",
  sha,
  runId: "123",
  workers: [{ name, outcome: "planned" }],
  resume: { runId: "123", sha, trustedSha, attempt: 1 },
};
const steps = { [`cf-deploy-${name}`]: { outcome: "success", outputs: {} } };

let bootstrap = "";
let shared = "";
beforeAll(() => {
  shared = mkdtempSync(resolve(tmpdir(), "kogane-clean-up-shared-"));
  bootstrap = resolve(shared, "bootstrap.mjs");
  // The module below reads every value as data: none of them becomes code.
  writeFileSync(
    resolve(shared, "fixture.json"),
    JSON.stringify({
      guardUrl: pathToFileURL(guard).href,
      account,
      managedNamespace,
      manifest,
      newImage,
      newWorker,
      oldImage,
      oldWorker,
      retiredNamespace,
      stateNamespace,
      target,
    }),
  );
  writeFileSync(
    bootstrap,
    `
    import { registerHooks } from "node:module";
    import { appendFileSync, readFileSync } from "node:fs";
    const fixture = JSON.parse(readFileSync(new URL("fixture.json", import.meta.url), "utf8"));
    registerHooks({
      load(url, context, nextLoad) {
        const loaded = nextLoad(url, context);
        if (url !== fixture.guardUrl) return loaded;
        const parts = String(loaded.source).split("\\nif (invokedDirectly()) {");
        if (parts.length !== 2) throw new Error("guard entry not found");
        const entry = "\\nCONTAINER_TARGETS.splice(-1, 1, " + JSON.stringify(fixture.target) + ");\\nif (invokedDirectly()) {";
        return { ...loaded, source: parts.join(entry) };
      },
    });
    let clock = 0, managedReads = 0, retiredReads = 0, deleted = false;
    Date.now = () => clock;
    globalThis.setTimeout = (done, ms) => { clock += ms; queueMicrotask(done); return { unref() {} }; };
    const { MOCK_MISSING, MOCK_TAMPER, MOCK_LIVE, MOCK_BOUND, MOCK_DECLARED, MOCK_ALIEN, MOCK_RETIRED, MOCK_SPLIT, MOCK_REGISTRY, REQUESTS } = process.env;
    const isOld = () => MOCK_LIVE === "old" || (MOCK_LIVE === "drifts" && deployments > 1);
    let deployments = 0;
    const binding = (class_name, namespace_id) => ({ type: "durable_object_namespace", class_name, namespace_id });
    const missing = () => Response.json({ success: false }, { status: 404 });
    globalThis.fetch = async (url, options = {}) => {
      const text = String(url);
      const ok = (result) => Response.json({ success: true, result });
      appendFileSync(REQUESTS, (options.method ?? "GET") + " " + text.split("/").slice(-2).join("/") + "\\n");
      if (text.startsWith("https://registry.cloudflare.com/"))
        return new Response(MOCK_TAMPER ? "another image" : fixture.manifest);
      if (text.endsWith("/containers/me")) return ok({ external_account_id: MOCK_REGISTRY ?? "synthetic" });
      if (text.endsWith("/credentials"))
        return ok({ account_id: "synthetic", registry_host: "registry.cloudflare.com", username: "synthetic", password: "synthetic" });
      if (text.endsWith("/deployments")) {
        deployments += 1;
        const version_id = isOld() ? fixture.oldWorker : fixture.newWorker;
        return ok({ deployments: [{ versions: MOCK_SPLIT ? [{ version_id, percentage: 50 }, { version_id, percentage: 50 }] : [{ version_id, percentage: 100 }] }] });
      }
      if (text.includes("/workers/scripts/"))
        return ok({ resources: {
          bindings: [
            binding("SyntheticState", fixture.stateNamespace),
            binding("SyntheticCollector", fixture.managedNamespace),
            ...(MOCK_BOUND ? [binding("SyntheticCollectorContainer", fixture.retiredNamespace)] : []),
            ...(MOCK_ALIEN ? [binding("SomethingElse", "7".repeat(32))] : []),
          ],
          script_runtime: { containers: [
            { name: "synthetic-collector", class_name: "SyntheticCollector", images: { collector: isOld() ? fixture.oldImage : fixture.newImage } },
            ...(MOCK_DECLARED ? [{ name: fixture.target.retired.appName, class_name: "SyntheticCollectorContainer" }] : []),
          ] },
        } });
      if (text.endsWith("/containers/applications/" + fixture.managedNamespace)) {
        managedReads += 1;
        if (managedReads <= Number(MOCK_MISSING ?? 0)) return missing();
        return ok({ id: fixture.managedNamespace, name: "synthetic-collector", account_id: fixture.account, scheduling_policy: "durable_object", durable_objects: { namespace_id: fixture.managedNamespace } });
      }
      if (text.endsWith("/containers/applications/" + fixture.target.retired.appId)) {
        if (options.method === "DELETE") {
          if (MOCK_RETIRED === "refused") return Response.json({ success: false }, { status: 403 });
          deleted = true;
          if (MOCK_RETIRED === "raced") return missing();
          return new Response(null, { status: MOCK_RETIRED === "empty" ? 204 : 200 });
        }
        if (deleted) retiredReads += 1;
        if (MOCK_RETIRED === "gone" || (deleted && retiredReads > (MOCK_RETIRED === "stays" ? 99 : 1))) return missing();
        return ok({
          id: MOCK_RETIRED === "id" ? "another" : fixture.target.retired.appId,
          name: MOCK_RETIRED === "name" ? "another" : fixture.target.retired.appName,
          account_id: MOCK_RETIRED === "account" ? "another" : fixture.account,
          scheduling_policy: MOCK_RETIRED === "policy" ? "durable_object" : "default",
        });
      }
      throw new Error("unexpected request");
    };`,
  );
});
afterAll(() => {
  if (shared !== "") rmSync(shared, { recursive: true, force: true });
});

interface Outcome {
  status: number | null;
  stderr: string;
  stdout: string;
  requests: string[];
  file: (file: string) => unknown;
}
const run = (command: string, mock: Record<string, string> = {}, selected = [name]): Outcome => {
  const temp = mkdtempSync(resolve(tmpdir(), "kogane-clean-up-"));
  try {
    const files = {
      ...(command === "prepare"
        ? {}
        : {
            "container-baseline.json": { registryNamespace: "synthetic", snapshots: [before] },
          }),
      "container-manifest.json": [
        { name, managed: { localTag, imageId, imageIdKind: "config" }, legacy: false },
      ],
      "release-record.json": record,
      "release-plan.json": { selected },
      ...(command === "post" ? { "resume-receipt.json": { targets: [bound] } } : {}),
    };
    for (const [file, value] of Object.entries(files))
      writeFileSync(resolve(temp, file), JSON.stringify(value));
    const requests = resolve(temp, "requests.txt");
    writeFileSync(requests, "");
    const helper = ["capture", "verify-publication-baseline"].includes(command) ? resume : guard;
    const result = spawnSync("node", ["--import", bootstrap, helper, command, name], {
      cwd: REPO_ROOT,
      env: {
        ...process.env,
        RUNNER_TEMP: temp,
        REQUESTS: requests,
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
    });
    expect(result.error).toBeUndefined();
    expect(result.signal).toBeNull();
    const saved = new Map<string, unknown>();
    for (const file of [
      "container-baseline.json",
      "resume-receipt.json",
      `container-${name}-verified.json`,
    ])
      if (existsSync(resolve(temp, file)))
        saved.set(file, JSON.parse(readFileSync(resolve(temp, file), "utf8")));
    return {
      status: result.status,
      stderr: result.stderr,
      stdout: result.stdout,
      requests: readFileSync(requests, "utf8").trim().split("\n"),
      file: (file) => saved.get(file),
    };
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
};

describe("a release of a target with only the managed application", () => {
  test.each([
    ["the clean-up itself, from a version that still binds the earlier class", { MOCK_BOUND: "1" }],
    ["a later release", {}],
  ])("records the baseline of %s", (_name, mock) => {
    const result = run("prepare", { MOCK_LIVE: "old", ...mock });
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
    expect(result.file("container-baseline.json")).toEqual({
      registryNamespace: "synthetic",
      snapshots: [before],
    });
  });
  test("refuses a class that the target does not name", () => {
    const result = run("prepare", { MOCK_LIVE: "old", MOCK_ALIEN: "1" });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("cf_container_namespace_binding_set");
  });
  test("the baseline must still be live right before the publication", () => {
    expect(run("verify-publication-baseline", { MOCK_LIVE: "old" })).toMatchObject({
      status: 0,
      stderr: "",
    });
    const changed = run("verify-publication-baseline");
    expect(changed.status).toBe(1);
    expect(changed.stderr).toContain("cf_container_baseline_changed");
  });
  test.each([["0"], ["2"]])("capture binds the Worker version (%s late reads)", (missing) => {
    const result = run("capture", { MOCK_MISSING: missing });
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
    expect((result.file("resume-receipt.json") as { targets: unknown }).targets).toEqual([bound]);
    expect(result.requests.some((request) => request.endsWith("/versions"))).toBe(false);
  });
  test.each([
    ["another live version", { MOCK_LIVE: "old" }, "release_resume_published_worker_mismatch"],
    [
      "a version that changes during the proof",
      { MOCK_LIVE: "drifts" },
      "cf_container_publication_superseded",
    ],
    [
      "an image this release did not build",
      { MOCK_TAMPER: "1" },
      "cf_container_registry_digest_mismatch",
    ],
    [
      "an application that never appears",
      { MOCK_MISSING: "99" },
      "release_resume_publication_pending",
    ],
  ])("capture refuses %s", (_name, mock, code) => {
    const result = run("capture", mock);
    expect(result.status).toBe(1);
    expect(result.stderr.trim().split("\n").at(-1)).toBe(code);
    expect(result.file("resume-receipt.json")).toBeUndefined();
  });
  test.each([
    ["passes", {}, null],
    ["waits for the application", { MOCK_MISSING: "2" }, null],
    ["refuses another live version", { MOCK_LIVE: "old" }, "cf_container_publication_superseded"],
    [
      "refuses a version that changes during the proof",
      { MOCK_LIVE: "drifts" },
      "cf_container_publication_superseded",
    ],
    [
      "refuses another registry namespace",
      { MOCK_REGISTRY: "another" },
      "cf_container_registry_namespace_changed",
    ],
    ["refuses another image", { MOCK_TAMPER: "1" }, "cf_container_registry_digest_mismatch"],
    ["ends without the application", { MOCK_MISSING: "9999" }, "cf_container_rollout_pending"],
  ])("the postcheck %s", (_name, mock, code) => {
    const result = run("post", mock);
    const verified = result.file(`container-${name}-verified.json`);
    if (code === null) {
      expect(result.stderr).toBe("");
      expect(result.status).toBe(0);
      expect(verified).toEqual(bound);
    } else {
      expect(result.status).toBe(1);
      expect(result.stderr).toContain(code);
      expect(verified).toBeUndefined();
    }
  });
});

describe("the retired application", () => {
  const deletion = `DELETE applications/${target.retired.appId}`;
  test.each(["", "empty", "raced"])("is deleted once and read back as gone (%s)", (state) => {
    const result = run("retire", { MOCK_RETIRED: state });
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
    expect(result.stdout).toContain(`${target.retired.appName}: deleted`);
    expect(result.requests.filter((request) => request === deletion)).toHaveLength(1);
    expect(result.requests.at(-1)).toBe(`GET applications/${target.retired.appId}`);
  });
  test("stays gone in later releases", () => {
    const result = run("retire", { MOCK_RETIRED: "gone" });
    expect(result.status).toBe(0);
    expect(result.stdout).toContain(`${target.retired.appName}: already gone`);
    expect(result.requests).not.toContain(deletion);
  });
  test("is left alone by a release that does not select its collector", () => {
    const result = run("retire", {}, []);
    expect(result.status).toBe(0);
    expect(result.requests).toEqual([""]);
  });
  test.each([
    ["the live version binds its class", { MOCK_BOUND: "1" }, "cf_container_retirement_in_use"],
    ["the live version declares it", { MOCK_DECLARED: "1" }, "cf_container_retirement_in_use"],
    ["its ID differs", { MOCK_RETIRED: "id" }, "cf_container_retirement_identity"],
    ["its name differs", { MOCK_RETIRED: "name" }, "cf_container_retirement_identity"],
    ["its account differs", { MOCK_RETIRED: "account" }, "cf_container_retirement_identity"],
    ["its policy differs", { MOCK_RETIRED: "policy" }, "cf_container_retirement_identity"],
    ["two versions are live", { MOCK_SPLIT: "1" }, "cf_container_worker_allocation"],
    ["an unknown class is bound", { MOCK_ALIEN: "1" }, "cf_container_namespace_binding_set"],
  ])("is kept while %s", (_name, mock, code) => {
    const result = run("retire", mock);
    expect(result.status).toBe(1);
    expect(result.stderr.trim()).toBe(code);
    expect(result.requests).not.toContain(deletion);
  });
  test.each([
    ["refused", "cf_container_api_http"],
    ["stays", "cf_container_retirement_pending"],
  ])("a deletion that did not work fails the release (%s)", (state, code) => {
    const result = run("retire", { MOCK_RETIRED: state });
    expect(result.status).toBe(1);
    expect(result.stderr.trim().split("\n").at(-1)).toBe(code);
  });
  test("must belong to its own target", async () => {
    const api = () => {
      throw new Error("unexpected request");
    };
    const other = CONTAINER_TARGETS.find((entry) => !managedOnly(entry))!;
    for (const wrong of [
      { ...target, retired: undefined },
      { ...target, appId: target.retired.appId },
      { ...target, retired: { ...target.retired, appName: "another-application" } },
      { ...target, retired: { ...target.retired, appId: other.appId } },
    ])
      await expect(retireApplication(wrong, api, account)).rejects.toThrow("retirement_target");
  });
  test("is the only thing the guard may delete", () => {
    const targets = CONTAINER_TARGETS as { retired?: typeof target.retired }[];
    const last = targets.length - 1;
    const original = targets[last]!;
    targets[last] = target;
    try {
      const retired = `containers/applications/${target.retired.appId}`;
      expect(apiOperation(retired, undefined, "DELETE")).toBe("retired_application_deletion");
      expect(apiOperation(retired)).toBe("retired_application");
      for (const other of [
        `containers/applications/${managedNamespace}`,
        `${retired}/versions`,
        `workers/scripts/${worker}`,
        "containers/me",
      ])
        expect(() => apiOperation(other, undefined, "DELETE")).toThrow("api_request_unknown");
      expect(() => apiOperation(retired, {}, "DELETE")).toThrow("api_request_unknown");
      expect(() => apiOperation(retired, undefined, "PATCH")).toThrow("api_request_unknown");
    } finally {
      targets[last] = original;
    }
    for (const live of CONTAINER_TARGETS.filter((entry) => !managedOnly(entry)))
      expect(() =>
        apiOperation(`containers/applications/${live.appId}`, undefined, "DELETE"),
      ).toThrow("api_request_unknown");
  });
});

test("every target has exactly one of the two shapes", () => {
  for (const entry of CONTAINER_TARGETS as Record<string, any>[]) {
    const own = ["className", "appId", "appName", "maxInstances"];
    const earlier = entry["retired"] ?? entry;
    expect(own.filter((key) => key in entry)).toEqual(entry["retired"] ? [] : own);
    expect(entry["classes"].includes(earlier.className)).toBe(!entry["retired"]);
    expect(earlier.appName).toBe(`${entry["worker"]}-${earlier.className.toLowerCase()}`);
  }
});

test("the build has one image, and a source with the earlier application is refused", () => {
  const root = mkdtempSync(resolve(tmpdir(), "kogane-clean-up-build-"));
  const inspect = () => ({ imageId, imageIdKind: "config" });
  const output = (directory: string, config: unknown) => {
    const folder = resolve(root, path, ".cloudflare/output/v1/containers", directory);
    mkdirSync(folder, { recursive: true });
    writeFileSync(resolve(folder, "container.config.json"), JSON.stringify(config));
  };
  try {
    output("managed", {
      name: "synthetic-collector",
      schedulingPolicy: "durable-object",
      images: { collector: { localReference: localTag } },
    });
    const image = localContainerImages(root, target, inspect);
    expect(image).toEqual({ name, managed: { localTag, imageId, imageIdKind: "config" } });
    expect(preparedImageTags(image)).toEqual([localTag]);
    expect(samePreparedImages(image, inspect)).toBe(true);
    expect(samePreparedImages(image, () => ({ imageId: digest("x"), imageIdKind: "config" }))).toBe(
      false,
    );
    expect(samePreparedImages({ name }, inspect)).toBe(false);
    expect(() => verifyLocalContainerImages(image, image)).not.toThrow();
    output("earlier", { name: target.retired.appName, schedulingPolicy: "default" });
    expect(() => localContainerImages(root, target, inspect)).toThrow("rollback_predates_clean_up");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a resumed release accepts only the bound or the untouched state", () => {
  expect(() => verifyResumeContainerState(before, bound, bound, null)).not.toThrow();
  expect(() => verifyResumeContainerState(before, undefined, before, null)).not.toThrow();
  expect(() => verifyResumeContainerState(before, bound, before, null)).toThrow(
    "publication_superseded",
  );
  expect(() => verifyResumeContainerState(before, undefined, bound, null)).toThrow(
    "baseline_changed",
  );
  const targets = CONTAINER_TARGETS as unknown[];
  const last = targets.length - 1;
  const original = targets[last];
  targets[last] = target;
  try {
    const deployment = { id: 42, sha, payload: record };
    const context = { runId: "123", sha, trustedSha, attempt: 2 };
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
    expect(verifyReceipt(receipt(bound), deployment, context)).toEqual([name]);
    for (const entry of [
      { ...bound, version: 4, image: newImage },
      { ...bound, managed: { ...bound.managed, application: false } },
      { ...bound, workerVersion: "" },
    ])
      expect(() => verifyReceipt(receipt(entry), deployment, context)).toThrow("receipt_target");
  } finally {
    targets[last] = original;
  }
});
