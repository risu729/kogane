import { bindings, defineConfig } from "cf/config";

// Code-only deployment reuses the provisioned legacy Durable Object namespace.
// Lifecycle migrations stay in wrangler.jsonc and are not applied by this config.
export default defineConfig({
  accountId: "59ea63cc00914b30ca410b062ae2bb7f",
  worker: {
    name: "kogane-sbi-vc-session-poc",
    compatibilityDate: "2026-08-30",
    compatibilityFlags: ["nodejs_compat"],
    entrypoint: "src/schedule-entrypoint.ts",
    previewUrls: false,
    observability: {
      enabled: true,
      logs: { enabled: true, invocationLogs: true, headSamplingRate: 1 },
      issues: { enabled: true },
    },
    env: {
      SESSION_SEED: bindings.secret(),
      SESSION_ENCRYPTION_KEY: bindings.secret(),

      COLLECTOR_SCHEMA_VERSION: bindings.text("sbi-vc-trade-worker-poc-v1"),
      // The vault finds the passkey by the sign-in page's address (ADR 0160).
      LOGIN: bindings.worker({
        worker: "recludat-vault",
        exportName: "KoganeLogin",
        props: { consumer: "kogane", url: "https://simple.sbivc.co.jp/login" },
      }),
      IDENTITY: bindings.oidcToken({ audience: "recludat-vault/kogane-login-v1" }),
      DATA: bindings.r2({ name: "kogane-raw-evidence" }),
      TAMIA: bindings.vpcNetwork({
        tunnelId: "6b0ccf30-68b2-494e-baa8-f4f9f3e46b33",
        dev: { remote: true },
      }),
      SCHEDULE_DB: bindings.d1({
        name: "kogane-raw-evidence",
        id: "b335a887-250d-45c9-bd72-af83f35fdc60",
      }),
      SESSION_STATE: bindings.durableObject({
        worker: "kogane-sbi-vc-session-poc",
        exportName: "SbiVcSessionState",
      }),
    },
  },
});
