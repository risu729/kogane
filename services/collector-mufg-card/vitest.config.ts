import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";
export default defineConfig({
  plugins: [
    cloudflareTest({
      miniflare: {
        compatibilityDate: "2026-09-07",
        compatibilityFlags: ["nodejs_compat"],
        r2Buckets: ["DATA"],
        bindings: {
          RELEASE_SHA: "0000000000000000000000000000000000000000",
          MUFG_CARD_CONNECTIONS_JSON: JSON.stringify([
            {
              card: "card-syntheticfixture",
              userId: "syntheticuserone",
              password: "syntheticpassone",
              phoneLast4: "7391",
            },
            {
              card: "card-syntheticseconds",
              userId: "syntheticusertwo",
              password: "syntheticpasstwo",
              phoneLast4: "7391",
            },
          ]),
          COLLECTOR_SCHEMA_VERSION: "mufg-card-collector-v1",
        },
      },
    }),
  ],
  test: {
    coverage: {
      provider: "istanbul",
      include: ["src/**/*.{ts,tsx,js,mjs}"],
      exclude: ["src/**/*.d.ts"],
      reportsDirectory: "coverage/workerd",
      reporter: ["text", "lcov", "json-summary", "json"],
      reportOnFailure: true,
    },
    include: ["worker-test/**/*.test.ts"],
  },
});
