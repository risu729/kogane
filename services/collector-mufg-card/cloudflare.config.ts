import { readFileSync } from "node:fs";
import { URL } from "node:url";
import { parseJsonc } from "../../scripts/jsonc.ts";
import { bindings, defineConfig } from "cf/config";

const legacyConfig = parseJsonc(
  readFileSync(new URL("./wrangler.jsonc", import.meta.url), "utf8"),
  "wrangler.jsonc",
) as { vars: { RELEASE_SHA: string; HELD_CARD: string } };

export default defineConfig({
  accountId: "59ea63cc00914b30ca410b062ae2bb7f",
  worker: {
    name: "kogane-mufg-card-collector",
    compatibilityDate: "2026-09-07",
    compatibilityFlags: ["nodejs_compat"],
    entrypoint: "src/schedule-entrypoint.ts",
    previewUrls: false,
    observability: { enabled: true, issues: { enabled: true } },
    env: {
      RELEASE_SHA: bindings.text(legacyConfig.vars.RELEASE_SHA),
      COLLECTOR_SCHEMA_VERSION: bindings.text("mufg-card-collector-v1"),
      HELD_CARD: bindings.text(legacyConfig.vars.HELD_CARD),
      BROWSER: bindings.browser({}),
      // The vault finds the member logins by the sign-in page's address (ADR 0160).
      LOGIN: bindings.worker({
        worker: "recludat-vault",
        exportName: "KoganeLogin",
        props: {
          consumer: "kogane",
          url: "https://www2.cr.mufg.jp/newsplus/?cardBrand=0011",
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
