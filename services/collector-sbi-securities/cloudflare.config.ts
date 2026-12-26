import { bindings, defineConfig } from "cf/config";

export default defineConfig({
  accountId: "59ea63cc00914b30ca410b062ae2bb7f",
  worker: {
    name: "kogane-sbi-collector-poc",
    compatibilityDate: "2026-08-26",
    compatibilityFlags: ["nodejs_compat"],
    entrypoint: "src/schedule-entrypoint.ts",
    previewUrls: false,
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
      COLLECTOR_SCHEMA_VERSION: bindings.text("sbi-worker-poc-v1"),
      // The vault finds the passkey by the sign-in page's address (ADR 0160).
      LOGIN: bindings.worker({
        worker: "recludat-vault",
        exportName: "KoganeLogin",
        props: { consumer: "kogane", url: "https://login.sbisec.co.jp/login/entry" },
      }),
      IDENTITY: bindings.oidcToken({ audience: "recludat-vault/kogane-login-v1" }),
      SCHEDULE_DB: bindings.d1({
        name: "kogane-raw-evidence",
        id: "b335a887-250d-45c9-bd72-af83f35fdc60",
      }),
      DATA: bindings.r2({
        name: "kogane-raw-evidence",
      }),
    },
  },
});
