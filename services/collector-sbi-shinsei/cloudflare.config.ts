import { bindings, defineConfig, defineContainer, exports } from "cf/config";

const collectorContainer = defineContainer({
  name: "kogane-sbi-shinsei-collector-poc-sbishinseicollectorcontainer",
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
  name: "kogane-sbi-shinsei-collector",
  schedulingPolicy: "durable-object",
  images: { collector: { dockerfile: "./Dockerfile", buildContext: "." } },
});

export default defineConfig({
  containers: [collectorContainer, managedContainer],
  accountId: "59ea63cc00914b30ca410b062ae2bb7f",
  worker: {
    name: "kogane-sbi-shinsei-collector-poc",
    compatibilityDate: "2026-08-30",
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
      COLLECTOR_SCHEMA_VERSION: bindings.text("sbi-shinsei-worker-poc-v1"),
      RELAY_PUBLIC_URL: bindings.text(
        "wss://kogane-sbi-shinsei-collector-poc.takuanimal.workers.dev/tcp",
      ),
      // The vault finds the login by the sign-in page's address (ADR 0160).
      LOGIN: bindings.worker({
        worker: "recludat-vault",
        exportName: "KoganeLogin",
        props: {
          consumer: "kogane",
          url: "https://bk.web.sbishinseibank.co.jp/SFC/apps/services/www/SFC/desktopbrowser/default/login?mode=1",
        },
      }),
      IDENTITY: bindings.oidcToken({ audience: "recludat-vault/kogane-login-v1" }),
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
      COLLECTOR_CONTAINER: bindings.durableObject({
        worker: "kogane-sbi-shinsei-collector-poc",
        exportName: "SbiShinseiCollectorContainer",
      }),
      COLLECTOR: bindings.durableObject({
        worker: "kogane-sbi-shinsei-collector-poc",
        exportName: "SbiShinseiCollector",
      }),
      CF_VERSION_METADATA: bindings.versionMetadata(),
    },

    exports: {
      SbiShinseiCollectorContainer: exports.durableObject({
        storage: "sqlite",
        container: collectorContainer,
      }),
      SbiShinseiCollector: exports.durableObject({
        storage: "sqlite",
        container: managedContainer,
      }),
    },
  },
});
