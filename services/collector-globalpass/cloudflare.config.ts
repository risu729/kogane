import { bindings, defineConfig, defineContainer, exports } from "cf/config";

const collectorContainer = defineContainer({
  name: "kogane-globalpass-collector-poc-globalpasscollectorcontainer",
  image: { dockerfile: "./Dockerfile", buildContext: "." },
  maxInstances: 2,
  instanceType: "basic",
  schedulingPolicy: "default",
  constraints: { regions: ["APAC"] },
  // Every release replaces the container. Leave one alone for its first 300
  // seconds, while a usual collection runs (ADR 0085, amendment 2026-12-24).
  rollout: { activeGracePeriod: 300 },
});

// Replaces the one above (ADR 0043, amendment of 2026-12-24).
const managedContainer = defineContainer({
  name: "kogane-globalpass-collector",
  schedulingPolicy: "durable-object",
  images: { collector: { dockerfile: "./Dockerfile", buildContext: "." } },
});

export default defineConfig({
  containers: [collectorContainer, managedContainer],
  accountId: "59ea63cc00914b30ca410b062ae2bb7f",
  worker: {
    name: "kogane-globalpass-collector-poc",
    compatibilityDate: "2026-08-27",
    compatibilityFlags: ["nodejs_compat"],
    entrypoint: "src/schedule-entrypoint.ts",
    previewUrls: false,
    placement: {
      region: "aws:ap-northeast-1",
    },
    observability: {
      enabled: true,
      logs: {
        enabled: true,
        invocationLogs: true,
        headSamplingRate: 1,
      },
      issues: { enabled: true },
    },
    env: {
      COLLECTOR_SCHEMA_VERSION: bindings.text("globalpass-browser-poc-v3"),
      RELAY_PUBLIC_URL: bindings.text(
        "wss://kogane-globalpass-collector-poc.takuanimal.workers.dev/tcp",
      ),
      SCHEDULE_DB: bindings.d1({
        name: "kogane-raw-evidence",
        id: "b335a887-250d-45c9-bd72-af83f35fdc60",
      }),
      DATA: bindings.r2({
        name: "kogane-raw-evidence",
      }),
      MESH: bindings.vpcNetwork({
        tunnelId: "6b0ccf30-68b2-494e-baa8-f4f9f3e46b33",
        dev: {
          remote: true,
        },
      }),
      CF_EGRESS: bindings.vpcNetwork({
        networkId: "cf1:network",
        dev: {
          remote: true,
        },
      }),
      COLLECTOR_CONTAINER: bindings.durableObject({
        worker: "kogane-globalpass-collector-poc",
        exportName: "GlobalPassCollectorContainer",
      }),
      COLLECTOR: bindings.durableObject({
        worker: "kogane-globalpass-collector-poc",
        exportName: "GlobalPassCollector",
      }),
      CF_VERSION_METADATA: bindings.versionMetadata(),
      BROWSER: bindings.browser({}),
      // The vault finds the login by the sign-in page's address (ADR 0160).
      LOGIN: bindings.worker({
        worker: "recludat-vault",
        exportName: "KoganeLogin",
        props: {
          consumer: "kogane",
          url: "https://www.debit.vpass.ne.jp/p/login/RW1312010001?cc=01006",
        },
      }),
      IDENTITY: bindings.oidcToken({ audience: "recludat-vault/kogane-login-v1" }),
    },

    exports: {
      GlobalPassCollectorContainer: exports.durableObject({
        storage: "sqlite",
        container: collectorContainer,
      }),
      GlobalPassCollector: exports.durableObject({
        storage: "sqlite",
        container: managedContainer,
      }),
    },
  },
});
