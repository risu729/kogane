// Container deployment guards. No collector is invoked.
//
// Every target starts with one application on the `default` scheduling policy.
// While a collector moves to the `durable_object` policy (ADR 0043, amendment
// of 2026-12-24), its Worker also declares a second class whose Durable Object
// starts the container itself: the target's `managed` entry,
// `{ className, appName }`. Cloudflare keeps that application under its
// namespace ID, and its image belongs to the Worker version, so neither is
// pinned here.
//
// The clean-up of a collector ends the default application. Its target then
// has no `className`, `appId`, `appName` or `maxInstances` of its own, its
// `classes` no longer name the earlier class, and
// `retired: { className, appId, appName }` names the application that `retire`
// deletes after the release. Such a target has no application versions and no
// rollout: its image goes live with the Worker version.
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import {
  readFileSync,
  readdirSync,
  writeFileSync,
  lstatSync,
  openSync,
  fstatSync,
  closeSync,
  constants,
  realpathSync,
} from "node:fs";
import { fileURLToPath } from "node:url";
import { parseJsonc } from "../../../scripts/jsonc.ts";
import { resolve } from "node:path";

export const CONTAINER_POSTCHECK_TIMEOUT_MS = 600000;

export const CONTAINER_TARGETS = [
  {
    name: "globalpass-worker",
    path: "services/collector-globalpass",
    worker: "kogane-globalpass-collector-poc",
    className: "GlobalPassCollectorContainer",
    classes: ["GlobalPassCollectorContainer"],
    appName: "kogane-globalpass-collector-poc-globalpasscollectorcontainer",
    appId: "a03ac341-52a7-4e81-9a7c-279a90cc4b0c",
    maxInstances: 2,
    managed: { className: "GlobalPassCollector", appName: "kogane-globalpass-collector" },
  },
  {
    name: "sbi-shinsei-worker",
    path: "services/collector-sbi-shinsei",
    worker: "kogane-sbi-shinsei-collector-poc",
    className: "SbiShinseiCollectorContainer",
    classes: ["SbiShinseiCollectorContainer"],
    appName: "kogane-sbi-shinsei-collector-poc-sbishinseicollectorcontainer",
    appId: "a03d0e7f-2b1f-4650-a8e6-b78123d53aa5",
    maxInstances: 2,
    managed: { className: "SbiShinseiCollector", appName: "kogane-sbi-shinsei-collector" },
  },
  {
    name: "st-george-worker",
    path: "services/collector-st-george",
    worker: "kogane-st-george-collector",
    className: "StGeorgeCollectorContainer",
    classes: ["StGeorgeCollectorContainer", "StGeorgeCollectionState"],
    appName: "kogane-st-george-collector-stgeorgecollectorcontainer",
    appId: "a032f0dd-e68f-4c69-9f25-901ae7422e74",
    maxInstances: 1,
    managed: { className: "StGeorgeCollector", appName: "kogane-st-george-collector" },
  },
];
const digestPattern = /^sha256:[a-f0-9]{64}$/u;
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const fail = (code) => {
  throw new Error(`cf_container_${code}`);
};

/** Whether the target's only application is the Durable Object-managed one. */
export function managedOnly(target) {
  return target.appId === undefined;
}

/** The first admitted alarm rollback target pins 4.145.0. No tool is installed. */
export function requireExportsWrangler(version) {
  const found = /^(4)\.(\d+)\.(\d+)$/u.exec(version ?? "");
  if (!found || Number(found[2]) < 145) fail("wrangler_exports_unsupported");
}

/** Only the exact three known v1 histories may become equivalent SQLite exports. */
export function normalizeContainerRollback(target, config) {
  if (target.managed) fail("rollback_predates_managed");
  if (!CONTAINER_TARGETS.includes(target)) fail("rollback_target_unknown");
  if (
    config.name !== target.worker ||
    config.exports !== undefined ||
    !same(config.migrations, [{ tag: "v1", new_sqlite_classes: target.classes }])
  )
    fail("rollback_history_unknown");
  const bindings = config.durable_objects?.bindings;
  if (
    !Array.isArray(bindings) ||
    bindings.length !== target.classes.length ||
    !same(bindings.map((binding) => binding.class_name).sort(), [...target.classes].sort()) ||
    bindings.some(
      (binding) =>
        typeof binding.name !== "string" ||
        (binding.script_name !== undefined && binding.script_name !== target.worker),
    )
  )
    fail("rollback_binding_unknown");
  const containers = config.containers;
  if (
    !Array.isArray(containers) ||
    containers.length !== 1 ||
    containers[0].class_name !== target.className ||
    (containers[0].name !== undefined && containers[0].name !== target.appName) ||
    (containers[0].scheduling_policy !== undefined && containers[0].scheduling_policy !== "default")
  )
    fail("rollback_container_unknown");
  const { migrations: _history, ...normalized } = config;
  return {
    ...normalized,
    exports: Object.fromEntries(
      target.classes.map((name) => [name, { type: "durable-object", storage: "sqlite" }]),
    ),
  };
}

const manifestTypes = new Set([
  "application/vnd.oci.image.manifest.v1+json",
  "application/vnd.docker.distribution.manifest.v2+json",
]);
const indexTypes = new Set([
  "application/vnd.oci.image.index.v1+json",
  "application/vnd.docker.distribution.manifest.list.v2+json",
]);

/** Capture the daemon's declared identity, never infer its kind from registry matches. */
export function dockerImageIdentity(tag, execImpl = execFileSync) {
  if (
    typeof tag !== "string" ||
    !/^(?:cloudflare-build\/[a-f0-9]{12}\/[a-z0-9._-]+:[a-f0-9]{12}|kogane-[a-z0-9-]+:rollback-[a-f0-9]{12})$/u.test(
      tag,
    )
  )
    fail("local_tag_invalid");
  let value;
  try {
    // Raw JSON avoids Go field-name/template fallback differences (.ID vs .Id).
    // Never print this response: it may contain unrelated image metadata.
    value = execImpl("docker", ["image", "inspect", tag], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  } catch {
    fail("local_image_unavailable");
  }
  let fields;
  try {
    fields = JSON.parse(value);
  } catch {
    fail("local_image_invalid");
  }
  if (
    !Array.isArray(fields) ||
    fields.length !== 1 ||
    !fields[0] ||
    typeof fields[0] !== "object" ||
    Array.isArray(fields[0])
  )
    fail("local_image_invalid");
  const { Id: imageId, Descriptor: descriptor, Os: os, Architecture: architecture } = fields[0];
  if (!digestPattern.test(imageId) || os !== "linux" || architecture !== "amd64")
    fail("local_image_invalid");
  if (descriptor === undefined || descriptor === null) return { imageId, imageIdKind: "config" };
  if (!descriptor || descriptor.digest !== imageId) fail("local_image_invalid");
  const imageIdKind = manifestTypes.has(descriptor.mediaType)
    ? "manifest"
    : indexTypes.has(descriptor.mediaType)
      ? "index"
      : null;
  if (!imageIdKind) fail("local_image_invalid");
  return { imageId, imageIdKind };
}

/** Retained for callers requiring only the digest; release guards compare both fields. */
export function dockerImageId(tag, execImpl = execFileSync) {
  return dockerImageIdentity(tag, execImpl).imageId;
}

export function sameDockerImageIdentity(recorded, actual) {
  return (
    recorded.imageId === actual.imageId &&
    (recorded.imageIdKind === undefined ? "config" : recorded.imageIdKind) === actual.imageIdKind
  );
}

export function localContainerImages(root, target, inspect = dockerImageIdentity) {
  const directory = resolve(root, target.path, ".cloudflare/output/v1/containers");
  let entries;
  try {
    entries = readdirSync(directory, { withFileTypes: true });
  } catch {
    fail("output_missing");
  }
  const configs = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) fail("output_shape");
    let config;
    try {
      config = JSON.parse(
        readFileSync(resolve(directory, entry.name, "container.config.json"), "utf8"),
      );
    } catch {
      fail("output_shape");
    }
    configs.push(config);
  }
  if (target.managed && !configs.some((config) => config?.name === target.managed.appName))
    fail("rollback_predates_managed");
  if (managedOnly(target)) {
    // An older source would create the retired application again.
    if (configs.length !== 1) fail("rollback_predates_clean_up");
    return { name: target.name, managed: localManagedImage(target.managed, configs, inspect) };
  }
  if (configs.length !== (target.managed ? 2 : 1)) fail("output_shape");
  const config = configs.find((entry) => entry?.name === target.appName);
  if (
    config === undefined ||
    config.schedulingPolicy !== "default" ||
    config.maxInstances !== target.maxInstances ||
    config.instanceType !== "basic" ||
    !same(config.constraints?.regions, ["APAC"]) ||
    typeof config.image?.localReference !== "string"
  )
    fail("output_identity");
  const tag = config.image.localReference;
  return {
    name: target.name,
    appId: target.appId,
    appName: target.appName,
    localTag: tag,
    ...inspect(tag),
    ...(target.managed ? { managed: localManagedImage(target.managed, configs, inspect) } : {}),
  };
}

/** The one named image every managed application of this repository starts. */
export const MANAGED_IMAGE_NAME = "collector";

function localManagedImage(managed, configs, inspect) {
  const config = configs.find((entry) => entry?.name === managed.appName);
  const tag = config?.images?.[MANAGED_IMAGE_NAME]?.localReference;
  if (
    config?.schedulingPolicy !== "durable-object" ||
    !same(Object.keys(config.images ?? {}), [MANAGED_IMAGE_NAME]) ||
    typeof tag !== "string"
  )
    fail("managed_output_identity");
  return { localTag: tag, ...inspect(tag) };
}

/** The images recorded for a target: its default application's, its managed one's, or both. */
const recordedImages = (image) => [
  ...(image.localTag === undefined ? [] : [image]),
  ...(image.managed ? [image.managed] : []),
];

/** Every local tag a prepared target needs on the daemon that publishes it. */
export function preparedImageTags(image) {
  return recordedImages(image).map((entry) => entry.localTag);
}

/** Whether the daemon still holds exactly the images recorded for the target. */
export function samePreparedImages(image, inspect = dockerImageIdentity) {
  const recorded = recordedImages(image);
  return (
    recorded.length > 0 &&
    recorded.every((entry) => sameDockerImageIdentity(entry, inspect(entry.localTag)))
  );
}

export function verifyLocalContainerImages(recorded, actual) {
  const expected =
    recorded.imageId === undefined || recorded.imageIdKind !== undefined
      ? recorded
      : { ...recorded, imageIdKind: "config" };
  if (!same(expected, actual)) fail("local_image_changed");
}

/** GET applications expands the documented basic preset into these exact quantities. */
export function isBasicApplicationConfiguration(config) {
  return (
    config != null &&
    (config.instance_type === undefined || config.instance_type === "basic") &&
    config.vcpu === 0.25 &&
    config.memory_mib === 1024 &&
    config.disk?.size_mb === 4000
  );
}

function namespaceBindings(target, bindings, className) {
  return bindings.filter(
    (b) =>
      b.type === "durable_object_namespace" &&
      b.class_name === className &&
      (b.script_name === undefined || b.script_name === target.worker),
  );
}

function boundNamespaceId(target, bindings, className) {
  const found = namespaceBindings(target, bindings, className);
  if (found.length !== 1 || !/^[a-f0-9]{32}$/u.test(found[0].namespace_id ?? ""))
    fail("namespace_binding");
  return found[0].namespace_id;
}

/** `null` while the active Worker version does not have the managed class yet. */
function managedNamespaceId(target, bindings) {
  if (!Array.isArray(bindings)) fail("namespace_binding_set");
  if (namespaceBindings(target, bindings, target.managed.className).length === 0) return null;
  return boundNamespaceId(target, bindings, target.managed.className);
}

/**
 * The managed application of the active Worker version: `null` before the
 * version that adds its class, otherwise the namespace, the image that version
 * carries, and whether the application exists. Wrangler creates it after the
 * Worker upload, so a publication that stopped in between leaves a version
 * without one; the next publication creates it.
 */
export function managedSnapshot(target, resources, app, accountId) {
  const namespaceId = managedNamespaceId(target, resources?.bindings);
  const containers = resources?.script_runtime?.containers;
  const declared = Array.isArray(containers)
    ? containers.filter((entry) => entry?.name === target.managed.appName)
    : [];
  if (namespaceId === null) {
    if (declared.length > 0) fail("managed_version");
    return null;
  }
  if (
    declared.length !== 1 ||
    declared[0].class_name !== target.managed.className ||
    !same(Object.keys(declared[0].images ?? {}), [MANAGED_IMAGE_NAME])
  )
    fail("managed_version");
  const image = declared[0].images[MANAGED_IMAGE_NAME];
  if (typeof image !== "string" || !managedImagePattern(target).test(image))
    fail("managed_version");
  if (
    app !== null &&
    (app.id !== namespaceId ||
      app.name !== target.managed.appName ||
      app.account_id !== accountId ||
      app.scheduling_policy !== "durable_object" ||
      app.durable_objects?.namespace_id !== namespaceId)
  )
    fail("managed_application_identity");
  return { namespaceId, image, application: app !== null };
}

/**
 * Unlike a `default` application's image, a named image keeps the local
 * build's whole repository name in the registry.
 */
const managedImagePattern = (target) =>
  new RegExp(
    `^registry\\.cloudflare\\.com/[a-z0-9_-]{1,64}/cloudflare-build/[a-f0-9]{12}/${target.managed.appName}-${MANAGED_IMAGE_NAME}@sha256:[a-f0-9]{64}$`,
    "u",
  );

/** Whether the publication that `snapshot` describes still lacks its application. */
export function managedApplicationPending(target, snapshot) {
  return target.managed !== undefined && snapshot.managed?.application !== true;
}

/** Prove that the live version starts the image this release built. */
export async function verifyManagedRegistryImage({ target, image, snapshot, ...options }) {
  if (!target.managed) return;
  const repository = image.managed?.localTag?.replace(/:[^:/]+$/u, "");
  if (!repository || !snapshot.managed) fail("managed_version");
  await verifyRegistryImage({
    ...options,
    target: { appName: repository },
    image: snapshot.managed.image,
    imageId: image.managed.imageId,
    imageIdKind: image.managed.imageIdKind,
  });
}

/**
 * The namespaces of a managed-only target. The retired class may still be
 * bound: the release that removes the binding starts from a version with it.
 */
export function managedOnlySnapshot(target, bindings) {
  if (!Array.isArray(bindings)) fail("namespace_binding_set");
  const classes = [target.managed.className, ...target.classes];
  const known = target.retired ? [...classes, target.retired.className] : classes;
  if (
    bindings.some(
      (binding) =>
        binding.type === "durable_object_namespace" && !known.includes(binding.class_name),
    )
  )
    fail("namespace_binding_set");
  // The managed class was there before the clean-up, so it is required here.
  boundNamespaceId(target, bindings, target.managed.className);
  return {
    name: target.name,
    namespaces: target.classes.map((className) => ({
      className,
      namespaceId: boundNamespaceId(target, bindings, className),
    })),
  };
}

/** Capture only operational IDs and configuration; no health/provider text. */
export function applicationSnapshot(target, app, bindings, accountId) {
  if (
    app.id !== target.appId ||
    app.name !== target.appName ||
    app.account_id !== accountId ||
    app.scheduling_policy !== "default" ||
    app.max_instances !== target.maxInstances ||
    !isBasicApplicationConfiguration(app.configuration) ||
    !same(app.constraints?.regions, ["APAC"])
  )
    fail("application_identity");
  // The class of a managed application is absent until its first publication.
  const classes =
    target.managed && managedNamespaceId(target, bindings) !== null
      ? [...target.classes, target.managed.className]
      : target.classes;
  if (
    !Array.isArray(bindings) ||
    bindings.filter((b) => b.type === "durable_object_namespace").length !== classes.length
  )
    fail("namespace_binding_set");
  const namespaces = target.classes.map((className) => ({
    className,
    namespaceId: boundNamespaceId(target, bindings, className),
  }));
  if (
    app.durable_objects?.namespace_id !==
    namespaces.find((n) => n.className === target.className).namespaceId
  )
    fail("application_namespace");
  if (
    typeof app.configuration.image !== "string" ||
    !new RegExp(
      `^registry\\.cloudflare\\.com/[a-z0-9_-]{1,64}/${target.appName}@sha256:[a-f0-9]{64}$`,
      "u",
    ).test(app.configuration.image) ||
    !Number.isSafeInteger(app.version) ||
    app.version < 0 ||
    (app.active_rollout_id != null &&
      !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u.test(app.active_rollout_id))
  )
    fail("application_snapshot_shape");
  return {
    name: target.name,
    appId: target.appId,
    appName: target.appName,
    namespaces,
    image: app.configuration.image,
    version: app.version,
    activeRolloutId: app.active_rollout_id ?? null,
  };
}

export function verifyApplicationIdentity(before, after) {
  for (const key of ["name", "appId", "appName", "namespaces"])
    if (!same(before[key], after[key])) fail("namespace_changed");
  // A managed class may appear, but never disappear or move to another
  // namespace. Its application can read as absent for a moment (ADR 0060,
  // amendment of 2026-12-12), so the publication reads await it instead.
  if (before.managed && before.managed.namespaceId !== after.managed?.namespaceId)
    fail("namespace_changed");
}

/** Unknown allocation entries are never evidence, including inactive zero-percent entries. */
export function verifyApplicationVersions(versions) {
  if (
    !Array.isArray(versions) ||
    versions.some(
      (entry) =>
        !entry ||
        typeof entry !== "object" ||
        typeof entry.configuration?.image !== "string" ||
        !entry.configuration.image ||
        !Number.isSafeInteger(entry.version) ||
        entry.version < 0 ||
        !Number.isFinite(entry.percentage) ||
        entry.percentage < 0 ||
        entry.percentage > 100,
    )
  )
    fail("version_shape");
}

/** Control-plane completion only; zero sleeping instances do not need waking. */
export function verifyApplicationRollout(snapshot, versions) {
  verifyApplicationVersions(versions);
  if (snapshot.activeRolloutId !== null) fail("rollout_pending");
  if (
    !Number.isInteger(snapshot.version) ||
    snapshot.version < 0 ||
    !Array.isArray(versions) ||
    versions.filter(
      (version) =>
        version.version === snapshot.version &&
        version.configuration?.image === snapshot.image &&
        version.percentage === 100,
    ).length !== 1 ||
    versions.some((version) => version.version !== snapshot.version && version.percentage !== 0)
  )
    fail("rollout_unverified");
}

/** Reject unstable or changed original targets before any new Container publication. */
export function verifyApplicationBaseline(before, current, versions) {
  verifyApplicationIdentity(before, current);
  if (
    current.workerVersion !== before.workerVersion ||
    current.version !== before.version ||
    current.image !== before.image ||
    current.managed?.application !== before.managed?.application
  )
    fail("baseline_changed");
  // A managed-only target has no application versions.
  if (versions === null && before.version === undefined) return;
  verifyApplicationVersions(versions);
  if (versions.some((entry) => entry.version > before.version)) fail("baseline_changed");
  verifyApplicationRollout(current, versions);
}

/** All reads and waits consume one absolute postcheck deadline; never reset it. */
export async function waitForApplicationRollout(
  readState,
  {
    now = Date.now,
    wait = (ms) => new Promise((resolveWait) => setTimeout(resolveWait, ms)),
    publication,
    deadline = now() + CONTAINER_POSTCHECK_TIMEOUT_MS,
  } = {},
) {
  while (now() < deadline) {
    const { snapshot, versions } = await readState(deadline);
    if (now() >= deadline) fail("rollout_pending");
    try {
      if (
        publication &&
        (snapshot.version !== publication.version || snapshot.image !== publication.image)
      )
        fail("rollout_pending");
      if (publication?.managed && !snapshot.managed?.application) fail("rollout_pending");
      verifyApplicationRollout(snapshot, versions);
      return snapshot;
    } catch (error) {
      if (
        !["cf_container_rollout_pending", "cf_container_rollout_unverified"].includes(error.message)
      )
        throw error;
    }
    const remaining = deadline - now();
    if (remaining <= 0) break;
    await wait(Math.min(5000, remaining));
  }
  fail("rollout_pending");
}

/** A managed-only publication is live once its Worker version and application are. */
export function verifyManagedPublication(publication, snapshot) {
  verifyApplicationIdentity(publication, snapshot);
  if (
    snapshot.workerVersion !== publication.workerVersion ||
    snapshot.managed.image !== publication.managed.image
  )
    fail("publication_superseded");
}

/**
 * The postcheck of a managed-only target. There is no rollout to await; only
 * the application may still be invisible (ADR 0060, amendment of 2026-12-12).
 */
export async function waitForManagedPostcheck(
  readSnapshot,
  verifyImage,
  {
    publication,
    deadline,
    now = Date.now,
    wait = (ms) => new Promise((resolveWait) => setTimeout(resolveWait, ms)),
  },
) {
  while (now() < deadline) {
    const snapshot = await readSnapshot();
    verifyManagedPublication(publication, snapshot);
    if (snapshot.managed.application) {
      await verifyImage(snapshot);
      const final = await readSnapshot();
      verifyManagedPublication(publication, final);
      if (now() >= deadline) break;
      if (final.managed.application) return final;
    }
    const remaining = deadline - now();
    if (remaining <= 0) break;
    await wait(Math.min(5000, remaining));
  }
  fail("rollout_pending");
}

/** Registry proof and the final complete readback share the original polling budget. */
export async function waitForApplicationPostcheck(
  readState,
  verifyImage,
  { now = Date.now, wait, publication, deadline = now() + CONTAINER_POSTCHECK_TIMEOUT_MS } = {},
) {
  return waitForApplicationRollout(
    async (sharedDeadline) => {
      const state = await readState(sharedDeadline);
      if (now() >= sharedDeadline) fail("rollout_pending");
      if (
        publication &&
        (state.snapshot.version !== publication.version ||
          state.snapshot.image !== publication.image)
      )
        return state;
      try {
        verifyApplicationRollout(state.snapshot, state.versions);
      } catch (error) {
        if (
          !["cf_container_rollout_pending", "cf_container_rollout_unverified"].includes(
            error.message,
          )
        )
          throw error;
        return state;
      }
      await verifyImage(state.snapshot, sharedDeadline);
      if (now() >= sharedDeadline) fail("rollout_pending");
      // A registry-time replacement or resumed rollout must never become verified.
      return readState(sharedDeadline);
    },
    { now, wait, publication, deadline },
  );
}

/** Use the authenticated current namespace, while refusing any baseline drift. */
export async function currentRegistryNamespace(api, expected) {
  const current = (await api("containers/me")).external_account_id;
  if (!/^[a-z0-9_-]{1,64}$/u.test(current ?? "")) fail("registry_namespace_invalid");
  if (current !== expected) fail("registry_namespace_changed");
  return current;
}

export function registryImage(target, image, registryNamespace) {
  if (!/^[a-z0-9_-]{1,64}$/u.test(registryNamespace ?? "")) fail("registry_namespace_invalid");
  const prefix = `registry.cloudflare.com/${registryNamespace}/${target.appName}@`;
  if (
    typeof image !== "string" ||
    !image.startsWith(prefix) ||
    !digestPattern.test(image.slice(prefix.length))
  )
    fail("registry_image_invalid");
  return {
    repository: `${registryNamespace}/${target.appName}`,
    digest: image.slice(prefix.length),
  };
}

/** Read the exact immutable manifest. Tokens never follow redirects or another host. */
export async function verifyRegistryImage({
  target,
  image,
  imageId,
  imageIdKind = "config",
  registryNamespace,
  username,
  password,
  fetchImpl = fetch,
  deadline,
  now = Date.now,
}) {
  if (
    !digestPattern.test(imageId) ||
    typeof username !== "string" ||
    !username ||
    typeof password !== "string" ||
    !password
  )
    fail("registry_credentials_invalid");
  if (!["config", "manifest", "index"].includes(imageIdKind)) fail("registry_identity_invalid");
  const ref = registryImage(target, image, registryNamespace);
  const authorization = `Basic ${Buffer.from(`${username}:${password}`).toString("base64")}`;
  const manifest = async (digest) => {
    if (!digestPattern.test(digest)) fail("registry_digest_invalid");
    const remaining = deadline === undefined ? 30000 : Math.min(30000, Math.ceil(deadline - now()));
    if (remaining <= 0) fail("rollout_pending");
    let response;
    try {
      response = await fetchImpl(
        `https://registry.cloudflare.com/v2/${ref.repository}/manifests/${digest}`,
        {
          redirect: "manual",
          signal: AbortSignal.timeout(remaining),
          headers: {
            Authorization: authorization,
            Accept:
              "application/vnd.oci.image.manifest.v1+json, application/vnd.oci.image.index.v1+json, application/vnd.docker.distribution.manifest.v2+json, application/vnd.docker.distribution.manifest.list.v2+json",
          },
        },
      );
    } catch {
      if (deadline !== undefined && now() >= deadline) fail("rollout_pending");
      fail("registry_unavailable");
    }
    if (deadline !== undefined && now() >= deadline) fail("rollout_pending");
    if (response.status !== 200) fail("registry_http");
    let bytes;
    try {
      const reader = response.body.getReader();
      const chunks = [];
      let size = 0;
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.length;
        if (size > 4 * 1024 * 1024) {
          await reader.cancel();
          fail("registry_response");
        }
        chunks.push(Buffer.from(value));
      }
      bytes = Buffer.concat(chunks);
    } catch {
      if (deadline !== undefined && now() >= deadline) fail("rollout_pending");
      fail("registry_response");
    }
    if (deadline !== undefined && now() >= deadline) fail("rollout_pending");
    if (
      bytes.length > 4 * 1024 * 1024 ||
      `sha256:${createHash("sha256").update(bytes).digest("hex")}` !== digest
    )
      fail("registry_digest_mismatch");
    try {
      return JSON.parse(bytes.toString("utf8"));
    } catch {
      fail("registry_response");
    }
  };
  let found = await manifest(ref.digest);
  let selectedDigest = ref.digest;
  const isIndex = Array.isArray(found?.manifests);
  if (
    imageIdKind !== "config" &&
    (found?.schemaVersion !== 2 || !(isIndex ? indexTypes : manifestTypes).has(found?.mediaType))
  )
    fail("registry_identity_invalid");
  if (isIndex) {
    const platform = found.manifests.filter(
      (entry) =>
        entry.platform?.os === "linux" &&
        entry.platform?.architecture === "amd64" &&
        !entry.platform.variant,
    );
    if (platform.length !== 1) fail("registry_platform_unknown");
    selectedDigest = platform[0].digest;
    found = await manifest(selectedDigest);
  }
  if (
    imageIdKind !== "config" &&
    (found?.schemaVersion !== 2 ||
      !manifestTypes.has(found?.mediaType) ||
      Array.isArray(found?.manifests) ||
      !digestPattern.test(found?.config?.digest))
  )
    fail("registry_identity_invalid");
  // The prepublication record chooses exactly one proof, not an OR of digest matches.
  const expected =
    imageIdKind === "config"
      ? found?.config?.digest
      : imageIdKind === "manifest"
        ? selectedDigest
        : isIndex
          ? ref.digest
          : null;
  if (expected !== imageId) fail("registry_image_mismatch");
}

/** Only the files these three Dockerfiles consume. Symlinks are refused. */
/** Open once: neither symlink replacement nor a path swap changes the measured inode. */
export function readRegularFile(path, { openImpl = openSync, allowAbsent = false } = {}) {
  let fd;
  try {
    fd = openImpl(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    if (!fstatSync(fd).isFile()) fail("context_shape");
    return readFileSync(fd);
  } catch (error) {
    if (allowAbsent && error?.code === "ENOENT") return null;
    if (error?.message?.startsWith("cf_container_")) throw error;
    fail(error?.code === "ELOOP" ? "context_symlink" : "context_shape");
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

export function containerInputDigest(root, target) {
  const dockerfile = readRegularFile(resolve(root, target.path, "Dockerfile")).toString("utf8");
  // The hash covers all COPY sources of the three admitted single-stage images.
  if (/^\s*ADD\s/imu.test(dockerfile)) fail("context_instruction_unknown");
  const copies = [...dockerfile.matchAll(/^\s*COPY\s+(.+)$/gimu)];
  if (copies.length === 0 || copies.some(([, text]) => /\\\s*$/u.test(text)))
    fail("context_instruction_unknown");
  for (const [, text] of copies) {
    const sources = text.trim().split(/\s+/u).slice(0, -1);
    if (sources.length === 0) fail("context_instruction_unknown");
    for (const source of sources) {
      if (!/^container\/[a-z0-9._-]+$/u.test(source)) fail("context_instruction_unknown");
      let stat;
      try {
        stat = lstatSync(resolve(root, target.path, source));
      } catch {
        fail("context_shape");
      }
      if (!stat.isFile()) fail(stat.isSymbolicLink() ? "context_symlink" : "context_shape");
    }
  }
  const files = ["Dockerfile", ".dockerignore"];
  const walk = (directory) => {
    for (const entry of readdirSync(resolve(root, target.path, directory), {
      withFileTypes: true,
    }).sort((a, b) => a.name.localeCompare(b.name))) {
      const relative = `${directory}/${entry.name}`;
      // npm ci creates this tree and .bin symlinks; none is an admitted COPY source.
      if (relative === "container/node_modules" && entry.isDirectory()) continue;
      if (entry.isSymbolicLink()) fail("context_symlink");
      if (entry.isDirectory()) walk(relative);
      else if (entry.isFile()) files.push(relative);
      else fail("context_shape");
    }
  };
  if (
    !lstatSync(resolve(root, target.path, "container")).isDirectory() ||
    lstatSync(resolve(root, target.path, "container")).isSymbolicLink()
  )
    fail("context_symlink");
  walk("container");
  return createHash("sha256")
    .update(
      files
        .sort()
        .map((file) => {
          const path = resolve(root, target.path, file);
          const bytes = readRegularFile(path, { allowAbsent: file === ".dockerignore" });
          if (bytes === null) return `${file} absent\n`;
          return `${file} ${createHash("sha256").update(bytes).digest("hex")}\n`;
        })
        .join(""),
    )
    .digest("hex");
}

export function containerProgress(steps) {
  const result = structuredClone(steps);
  for (const [key, value] of Object.entries(steps)) {
    if (key.startsWith("cf-deploy-") && value.outcome !== "skipped")
      result[key.replace(/^cf-deploy-/u, "deploy-")] = value;
  }
  for (const target of CONTAINER_TARGETS) {
    const deploy = result[`deploy-${target.name}`];
    if (
      deploy?.outcome === "success" &&
      steps[`verify-container-${target.name}`]?.outcome !== "success"
    )
      deploy.outcome = "failure";
  }
  return result;
}

export function apiOperation(path, body, method = body === undefined ? "GET" : "POST") {
  const retired = CONTAINER_TARGETS.some(
    (target) => target.retired && path === `containers/applications/${target.retired.appId}`,
  );
  // The only deletion: an application that a target names as retired.
  if (method === "DELETE") {
    if (retired && body === undefined) return "retired_application_deletion";
    fail("api_request_unknown");
  }
  if (method !== (body === undefined ? "GET" : "POST")) fail("api_request_unknown");
  if (body !== undefined) {
    if (
      path === "containers/registries/registry.cloudflare.com/credentials" &&
      same(body, { expiration_minutes: 5, permissions: ["pull"] })
    )
      return "registry_pull_credentials";
    fail("api_request_unknown");
  }
  if (path === "containers/me") return "containers_account";
  if (retired) return "retired_application";
  for (const target of CONTAINER_TARGETS) {
    if (!managedOnly(target)) {
      if (path === `containers/applications/${target.appId}`) return "application";
      if (path === `containers/applications/${target.appId}/versions`)
        return "application_versions";
    }
    if (path === `workers/scripts/${target.worker}/deployments`) return "worker_deployments";
    const prefix = `workers/scripts/${target.worker}/versions/`;
    if (
      path.startsWith(prefix) &&
      /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u.test(path.slice(prefix.length))
    )
      return "worker_version";
  }
  if (/^containers\/applications\/[a-f0-9]{32}$/u.test(path)) return "managed_application";
  fail("api_request_unknown");
}

/** Failure diagnostics contain only allowlisted operations, closed codes and status numbers. */
export function cloudflareApi({
  accountId,
  token,
  deadline,
  now = Date.now,
  fetchImpl = fetch,
  reportDiagnostic = (diagnostic) => console.error(JSON.stringify(diagnostic)),
  reportResponse = () => {},
}) {
  if (!/^[a-f0-9]{32}$/u.test(accountId ?? "") || !token) fail("credentials_missing");
  return async (path, body, method = body === undefined ? "GET" : "POST") => {
    const operation = apiOperation(path, body, method);
    const reject = (code, status = null) => {
      reportDiagnostic({
        code: `cf_container_${code}`,
        operation,
        method,
        httpStatus: Number.isInteger(status) && status >= 100 && status <= 599 ? status : null,
      });
      fail(code);
    };
    const remaining = deadline === undefined ? 30000 : Math.min(30000, Math.ceil(deadline - now()));
    if (remaining <= 0) fail("rollout_pending");
    let response;
    try {
      response = await fetchImpl(
        `https://api.cloudflare.com/client/v4/accounts/${accountId}/${path}`,
        {
          method,
          redirect: "manual",
          signal: AbortSignal.timeout(remaining),
          headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        },
      );
    } catch {
      if (deadline !== undefined && now() >= deadline) fail("rollout_pending");
      reject("api_unavailable");
    }
    if (deadline !== undefined && now() >= deadline) fail("rollout_pending");
    // The managed one is absent until the publication that adds its class has
    // created it, the retired one once it is deleted.
    if (
      ["managed_application", "retired_application", "retired_application_deletion"].includes(
        operation,
      ) &&
      response.status === 404
    )
      return null;
    // What a deletion answers is not evidence; `retire` reads the application again.
    if (operation === "retired_application_deletion" && response.ok) return null;
    // Production credentials POST returns 201; every GET still requires 200.
    if (
      response.status !== 200 &&
      !(operation === "registry_pull_credentials" && response.status === 201)
    )
      reject("api_http", response.status);
    let envelope;
    try {
      envelope = await response.json();
    } catch {
      if (deadline !== undefined && now() >= deadline) fail("rollout_pending");
      reject("api_response", response.status);
    }
    if (deadline !== undefined && now() >= deadline) fail("rollout_pending");
    if (envelope?.success !== true || envelope.result === undefined)
      reject("api_response", response.status);
    if (operation === "registry_pull_credentials") {
      const result = envelope.result;
      if (
        !result ||
        typeof result !== "object" ||
        Array.isArray(result) ||
        !["account_id", "username", "password"].every(
          (key) => typeof result[key] === "string" && result[key].length > 0,
        ) ||
        result.registry_host !== "registry.cloudflare.com"
      )
        reject("registry_credential_shape", response.status);
    }
    // This callback cannot receive the result, credential values or provider text.
    reportResponse({ operation, method, httpStatus: response.status });
    return envelope.result;
  };
}

export async function readApplication(target, api, accountId) {
  const allocation = (await api(`workers/scripts/${target.worker}/deployments`)).deployments?.[0]
    ?.versions;
  if (
    !Array.isArray(allocation) ||
    allocation.length !== 1 ||
    allocation[0].percentage !== 100 ||
    !/^[a-f0-9-]{36}$/u.test(allocation[0].version_id ?? "")
  )
    fail("worker_allocation");
  const version = await api(
    `workers/scripts/${target.worker}/versions/${allocation[0].version_id}`,
  );
  const snapshot = managedOnly(target)
    ? managedOnlySnapshot(target, version.resources?.bindings)
    : applicationSnapshot(
        target,
        await api(`containers/applications/${target.appId}`),
        version.resources?.bindings,
        accountId,
      );
  const managed = target.managed
    ? { managed: await readManaged(target, version.resources, api, accountId) }
    : {};
  return { ...snapshot, ...managed, workerVersion: allocation[0].version_id };
}

/** `null` for a managed-only target, whose image belongs to the Worker version. */
export async function readApplicationVersions(target, api) {
  return managedOnly(target) ? null : api(`containers/applications/${target.appId}/versions`);
}

/**
 * Deletes the application that the clean-up of a collector left without a
 * class binding. It cannot be undone (owner approval of 2026-12-31), so the
 * live Worker version must neither bind the class nor declare the application,
 * and the application must be exactly the pinned one. Returns whether this call
 * deleted it; an application that is already gone is the normal later state.
 */
export async function retireApplication(
  target,
  api,
  accountId,
  { wait = (ms) => new Promise((done) => setTimeout(done, ms)), attempts = 6 } = {},
) {
  const { retired } = target;
  // A wrong entry must not reach another collector's application.
  if (
    !managedOnly(target) ||
    !retired ||
    retired.appName !== `${target.worker}-${retired.className.toLowerCase()}` ||
    CONTAINER_TARGETS.some((entry) => entry.appId === retired.appId)
  )
    fail("retirement_target");
  const path = `containers/applications/${retired.appId}`;
  const app = await api(path);
  if (app === null) return false;
  if (
    app.id !== retired.appId ||
    app.name !== retired.appName ||
    app.account_id !== accountId ||
    app.scheduling_policy !== "default"
  )
    fail("retirement_identity");
  const allocation = (await api(`workers/scripts/${target.worker}/deployments`)).deployments?.[0]
    ?.versions;
  if (!Array.isArray(allocation) || allocation.length !== 1 || allocation[0].percentage !== 100)
    fail("worker_allocation");
  const { resources } = await api(
    `workers/scripts/${target.worker}/versions/${allocation[0].version_id}`,
  );
  managedOnlySnapshot(target, resources?.bindings);
  const containers = resources?.script_runtime?.containers;
  if (
    namespaceBindings(target, resources.bindings, retired.className).length > 0 ||
    !Array.isArray(containers) ||
    containers.length !== 1 ||
    containers[0]?.name !== target.managed.appName
  )
    fail("retirement_in_use");
  await api(path, undefined, "DELETE");
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    if ((await api(path)) === null) return true;
    await wait(5000);
  }
  fail("retirement_pending");
}

async function readManaged(target, resources, api, accountId) {
  const namespaceId = managedNamespaceId(target, resources?.bindings);
  const app = namespaceId === null ? null : await api(`containers/applications/${namespaceId}`);
  return managedSnapshot(target, resources, app, accountId);
}

function quietExec(binary, args, options = {}) {
  try {
    return execFileSync(binary, args, {
      encoding: "utf8",
      stdio: ["pipe", "pipe", "pipe"],
      timeout: 1200000,
      maxBuffer: 16 * 1024 * 1024,
      ...options,
    });
  } catch {
    fail("cli_failed");
  }
}

/** No override/install: use the target's already locked Wrangler. */
function rollbackWrangler(root, target) {
  const version = JSON.parse(readFileSync(resolve(root, target.path, "package.json"), "utf8"))
    .devDependencies?.wrangler;
  requireExportsWrangler(version);
  const binary = resolve(root, target.path, "node_modules/wrangler/bin/wrangler.js");
  const installed = JSON.parse(
    readFileSync(resolve(root, target.path, "node_modules/wrangler/package.json"), "utf8"),
  ).version;
  if (installed !== version) fail("wrangler_pin_mismatch");
  return binary;
}

export function prepareRollbackConfig(root, target) {
  rollbackWrangler(root, target);
  const path = resolve(root, target.path, "wrangler.jsonc");
  const config = parseJsonc(readFileSync(path, "utf8"));
  const normalized = normalizeContainerRollback(target, config);
  const container = config.containers[0];
  if (
    container.image !== "./Dockerfile" ||
    (container.image_build_context !== undefined && container.image_build_context !== ".") ||
    container.image_vars !== undefined ||
    container.max_instances !== target.maxInstances ||
    container.instance_type !== "basic" ||
    !same(container.constraints?.regions, ["APAC"])
  )
    fail("rollback_build_unknown");
  writeFileSync(path, `${JSON.stringify(normalized, null, 2)}\n`);
}

async function main() {
  const [command, argument] = process.argv.slice(2);
  const root = process.cwd();
  if (command === "validate") {
    const target = CONTAINER_TARGETS.find((entry) => entry.name === argument);
    if (!target) fail("target_unknown");
    // Service mise tasks run from the service directory.
    const projectRoot = resolve(root, "../..");
    localContainerImages(projectRoot, target);
    containerInputDigest(projectRoot, target);
    console.log("Container build identity verified: 1 target.");
    return;
  }
  if (command === "preflight") {
    const accountId = process.env.CLOUDFLARE_ACCOUNT_ID;
    const api = cloudflareApi({ accountId, token: process.env.CLOUDFLARE_API_TOKEN });
    const account = await api("containers/me");
    const counts = {
      targets: 0,
      cloudflareAccountMatches: 0,
      internalAccountMatches: 0,
      externalRegistryMatches: 0,
    };
    for (const target of CONTAINER_TARGETS.filter((entry) => !managedOnly(entry))) {
      const app = await api(`containers/applications/${target.appId}`);
      if (app.id !== target.appId || app.name !== target.appName) fail("application_identity");
      counts.targets++;
      if (app.account_id === accountId) counts.cloudflareAccountMatches++;
      if (typeof account.id === "string" && app.account_id === account.id)
        counts.internalAccountMatches++;
      try {
        registryImage(target, app.configuration?.image, account.external_account_id);
        counts.externalRegistryMatches++;
      } catch {
        /* Report only the comparison count; do not expose the image or ID. */
      }
    }
    console.log(JSON.stringify(counts));
    return;
  }
  const postDeadline = command === "post" ? Date.now() + CONTAINER_POSTCHECK_TIMEOUT_MS : undefined;
  const temp = process.env.RUNNER_TEMP;
  const plan = JSON.parse(readFileSync(resolve(temp, "release-plan.json"), "utf8"));
  const order = JSON.parse(readFileSync(resolve(root, "infra/deploy-order.json"), "utf8"));
  const targets = CONTAINER_TARGETS.filter((target) => plan.selected.includes(target.name));
  const path = resolve(temp, "container-manifest.json");
  const baseline = resolve(temp, "container-baseline.json");
  const legacy = (target) =>
    order.workers.find((entry) => entry.name === target.name)?.deployBackend !== "cf";
  if (command === "normalize") {
    for (const target of targets.filter(legacy)) {
      if (process.env.MODE !== "rollback") fail("legacy_release_refused");
      prepareRollbackConfig(root, target);
    }
  } else if (command === "capture") {
    if (targets.length === 0) {
      writeFileSync(path, "[]");
      return;
    }
    const daemonId = quietExec("docker", ["info", "--format", "{{.ID}}"]).trim();
    if (!/^[a-zA-Z0-9:-]{1,200}$/u.test(daemonId)) fail("daemon_invalid");
    const images = targets.map((target) => {
      let image;
      if (legacy(target)) {
        const localTag = `${target.appName}:rollback-${process.env.SHA.slice(0, 12)}`;
        const context = resolve(root, target.path);
        // Exact Wrangler 4.145/4.146 constructBuildCommand for the whitelisted no-vars context.
        if (process.env.WRANGLER_CI_OVERRIDE_NETWORK_MODE_HOST) fail("network_override");
        quietExec(
          "docker",
          [
            "build",
            "--load",
            "-t",
            localTag,
            "--platform",
            "linux/amd64",
            "--provenance=false",
            "-f",
            "-",
            context,
          ],
          { input: readFileSync(resolve(context, "Dockerfile")) },
        );
        image = {
          name: target.name,
          appId: target.appId,
          appName: target.appName,
          localTag,
          ...dockerImageIdentity(localTag),
          legacy: true,
        };
      } else image = { ...localContainerImages(root, target), legacy: false };
      return { ...image, inputs: containerInputDigest(root, target), daemonId };
    });
    writeFileSync(path, JSON.stringify(images));
  } else if (command === "prepare") {
    const images = JSON.parse(readFileSync(path, "utf8"));
    const accountId = process.env.CLOUDFLARE_ACCOUNT_ID;
    const api = cloudflareApi({ accountId, token: process.env.CLOUDFLARE_API_TOKEN });
    const snapshots = [];
    for (const target of targets) {
      const snapshot = await readApplication(target, api, accountId);
      const versions = await readApplicationVersions(target, api);
      verifyApplicationBaseline(snapshot, snapshot, versions);
      snapshots.push(snapshot);
    }
    if (targets.length === 0) {
      writeFileSync(baseline, JSON.stringify({ registryNamespace: null, snapshots }));
      return;
    }
    const registryNamespace = (await api("containers/me")).external_account_id;
    if (!/^[a-z0-9_-]{1,64}$/u.test(registryNamespace ?? "")) fail("registry_namespace_invalid");
    for (const image of images.filter((entry) => entry.legacy)) {
      const target = targets.find((entry) => entry.name === image.name);
      if (
        !sameDockerImageIdentity(image, dockerImageIdentity(image.localTag)) ||
        containerInputDigest(root, target) !== image.inputs
      )
        fail("local_image_changed");
      quietExec(process.execPath, [
        rollbackWrangler(root, target),
        "containers",
        "push",
        image.localTag,
        "--config",
        resolve(root, target.path, "wrangler.jsonc"),
      ]);
      let digests;
      try {
        digests = JSON.parse(
          quietExec("docker", [
            "image",
            "inspect",
            "--format",
            "{{json .RepoDigests}}",
            `registry.cloudflare.com/${registryNamespace}/${image.localTag}`,
          ]),
        );
      } catch {
        fail("pushed_image_missing");
      }
      const found = digests.filter(
        (entry) =>
          typeof entry === "string" &&
          entry.startsWith(`registry.cloudflare.com/${registryNamespace}/${target.appName}@`),
      );
      if (found.length !== 1) fail("pushed_image_missing");
      const credentials = await api("containers/registries/registry.cloudflare.com/credentials", {
        expiration_minutes: 5,
        permissions: ["pull"],
      });
      await verifyRegistryImage({
        target,
        image: found[0],
        imageId: image.imageId,
        imageIdKind: image.imageIdKind,
        registryNamespace,
        ...credentials,
      });
      const configPath = resolve(root, target.path, "wrangler.jsonc");
      const config = parseJsonc(readFileSync(configPath, "utf8"));
      // Only the controlled registry/namespace/app and an immutable digest enter config.
      const immutable = registryImage(target, found[0], registryNamespace);
      config.containers[0].image = `registry.cloudflare.com/${immutable.repository}@${immutable.digest}`;
      writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`);
      image.registryImage = found[0];
    }
    writeFileSync(path, JSON.stringify(images));
    writeFileSync(baseline, JSON.stringify({ registryNamespace, snapshots }));
  } else if (command === "bind") {
    const recordPath = resolve(temp, "release-record.json");
    const record = JSON.parse(readFileSync(recordPath, "utf8"));
    record.containerManifestSha256 = createHash("sha256").update(readFileSync(path)).digest("hex");
    writeFileSync(recordPath, JSON.stringify(record));
  } else if (command === "verify-pre") {
    const record = JSON.parse(readFileSync(resolve(temp, "release-record.json"), "utf8"));
    if (
      record.containerManifestSha256 !==
      createHash("sha256").update(readFileSync(path)).digest("hex")
    )
      fail("manifest_changed");
    const images = JSON.parse(readFileSync(path, "utf8"));
    for (const image of images) {
      const target = targets.find((entry) => entry.name === image.name);
      if (
        !target ||
        (process.env.CONTAINER_RESTORED_DAEMON ?? image.daemonId) !==
          quietExec("docker", ["info", "--format", "{{.ID}}"]).trim() ||
        !samePreparedImages(image) ||
        image.inputs !== containerInputDigest(root, target)
      )
        fail("local_image_changed");
      if (!image.legacy)
        verifyLocalContainerImages(
          Object.fromEntries(
            Object.entries(image).filter(
              ([key]) => !["legacy", "inputs", "daemonId"].includes(key),
            ),
          ),
          localContainerImages(root, target),
        );
    }
  } else if (command === "post") {
    const target = targets.find((entry) => entry.name === argument);
    if (!target) fail("target_unknown");
    const image = JSON.parse(readFileSync(path, "utf8")).find((entry) => entry.name === argument);
    const before = JSON.parse(readFileSync(baseline, "utf8"));
    const original = before.snapshots.find((entry) => entry.name === argument);
    const receipt = JSON.parse(readFileSync(resolve(temp, "resume-receipt.json"), "utf8"));
    const bound = receipt.targets.find((entry) => entry.name === argument);
    if (!bound) fail("publication_receipt_missing");
    const accountId = process.env.CLOUDFLARE_ACCOUNT_ID;
    const api = cloudflareApi({
      accountId,
      token: process.env.CLOUDFLARE_API_TOKEN,
      deadline: postDeadline,
    });
    if (managedOnly(target)) {
      const verified = await waitForManagedPostcheck(
        async () => {
          await currentRegistryNamespace(api, before.registryNamespace);
          const current = await readApplication(target, api, accountId);
          verifyApplicationIdentity(original, current);
          return current;
        },
        async (current) => {
          const credentials = await api(
            "containers/registries/registry.cloudflare.com/credentials",
            { expiration_minutes: 5, permissions: ["pull"] },
          );
          await verifyManagedRegistryImage({
            target,
            image,
            snapshot: current,
            registryNamespace: before.registryNamespace,
            deadline: postDeadline,
            ...credentials,
          });
        },
        { publication: bound, deadline: postDeadline },
      );
      writeFileSync(resolve(temp, `container-${argument}-verified.json`), JSON.stringify(verified));
      console.log(`Container guard ${command}: ${targets.length} targets.`);
      return;
    }
    const snapshot = await waitForApplicationPostcheck(
      async (deadline) => {
        // Every initial/final identity and allocation read shares the entry budget.
        const rolloutApi = cloudflareApi({
          accountId,
          token: process.env.CLOUDFLARE_API_TOKEN,
          deadline,
        });
        await currentRegistryNamespace(rolloutApi, before.registryNamespace);
        const current = await readApplication(target, rolloutApi, accountId);
        verifyApplicationIdentity(original, current);
        const versions = await rolloutApi(`containers/applications/${target.appId}/versions`);
        verifyApplicationVersions(versions);
        if (
          current.workerVersion !== bound.workerVersion ||
          current.version < original.version ||
          (current.version === original.version && current.image !== original.image) ||
          current.version > bound.version ||
          versions.some((entry) => entry.version > bound.version) ||
          (current.version === bound.version && current.image !== bound.image)
        )
          fail("publication_superseded");
        // Completion is evaluated against the exact intended publication, even
        // while GET application still describes the previous desired version.
        return { snapshot: current, versions };
      },
      async (current, deadline) => {
        const credentials = await api("containers/registries/registry.cloudflare.com/credentials", {
          expiration_minutes: 5,
          permissions: ["pull"],
        });
        const registryNamespace = await currentRegistryNamespace(api, before.registryNamespace);
        await verifyRegistryImage({
          target,
          image: current.image,
          imageId: image.imageId,
          imageIdKind: image.imageIdKind,
          registryNamespace,
          deadline,
          ...credentials,
        });
        await verifyManagedRegistryImage({
          target,
          image,
          snapshot: current,
          registryNamespace,
          deadline,
          ...credentials,
        });
        if (image.legacy && image.registryImage !== current.image) fail("rollback_image_changed");
      },
      { publication: bound, deadline: postDeadline },
    );
    if (Date.now() >= postDeadline) fail("rollout_pending");
    // applicationSnapshot returned only validated operational IDs, digest and rollout scalars.
    writeFileSync(resolve(temp, `container-${argument}-verified.json`), JSON.stringify(snapshot));
  } else if (command === "retire") {
    const accountId = process.env.CLOUDFLARE_ACCOUNT_ID;
    const api = cloudflareApi({ accountId, token: process.env.CLOUDFLARE_API_TOKEN });
    for (const target of targets.filter((entry) => entry.retired))
      console.log(
        `${target.retired.appName}: ${(await retireApplication(target, api, accountId)) ? "deleted" : "already gone"}`,
      );
  } else if (command === "progress") {
    process.stdout.write(JSON.stringify(containerProgress(JSON.parse(process.env.STEPS_JSON))));
    return;
  } else fail("command_invalid");
  console.log(`Container guard ${command}: ${targets.length} targets.`);
}

/**
 * Whether node was started with this module, compared by real path: node
 * resolves the main module through symlinks but leaves `argv[1]` as given, and
 * a raw comparison would skip the command and exit 0 through a symlinked path.
 */
function invokedDirectly() {
  try {
    return (
      process.argv[1] !== undefined &&
      realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))
    );
  } catch {
    return false;
  }
}
if (invokedDirectly()) {
  try {
    await main();
  } catch (error) {
    console.error(
      /^cf_container_[a-z_]+$/u.test(error.message) ? error.message : "cf_container_guard_failed",
    );
    process.exitCode = 1;
  }
}
