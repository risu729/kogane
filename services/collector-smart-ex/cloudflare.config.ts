import { readFileSync } from "node:fs";
import { URL } from "node:url";
import { parseJsonc } from "../../scripts/jsonc.ts";
import { bindings, defineConfig } from "cf/config";

const legacyConfig = parseJsonc(
  readFileSync(new URL("./wrangler.jsonc", import.meta.url), "utf8"),
  "wrangler.jsonc",
) as { vars: { RELEASE_SHA: string } };

export default defineConfig({
  accountId: "59ea63cc00914b30ca410b062ae2bb7f",
  worker: {
    name: "kogane-smart-ex-collector",
    compatibilityDate: "2026-09-07",
    compatibilityFlags: ["nodejs_compat"],
    entrypoint: "src/schedule-entrypoint.ts",
    previewUrls: false,
    observability: { enabled: true, issues: { enabled: true } },
    env: {
      RELEASE_SHA: bindings.text(legacyConfig.vars.RELEASE_SHA),
      COLLECTOR_SCHEMA_VERSION: bindings.text("smart-ex-collector-v1"),
      BROWSER: bindings.browser({}),
      // The vault finds the member login by the sign-in page's address (ADR 0160).
      LOGIN: bindings.worker({
        worker: "recludat-vault",
        exportName: "KoganeLogin",
        props: {
          consumer: "kogane",
          url: "https://shinkansen2.jr-central.co.jp/RSV_P/smart_index.htm",
        },
      }),
      IDENTITY: bindings.oidcToken({ audience: "recludat-vault/kogane-login-v1" }),
      DATA: bindings.r2({ name: "kogane-raw-evidence" }),
      SCHEDULE_DB: bindings.d1({
        name: "kogane-raw-evidence",
        id: "b335a887-250d-45c9-bd72-af83f35fdc60",
      }),
    },
  },
});
